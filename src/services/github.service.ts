import { Octokit } from "@octokit/rest";
import { normalizeRepoFilePath } from "../persistence/ledger.store.js";

export interface OpenNightOpsPrSummary {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly branchName: string;
  readonly headSha: string;
  readonly lockedFiles: readonly string[];
  readonly claimedIssueKeys: readonly string[];
}

export interface EnsurePrInput {
  readonly branchName: string;
  readonly baseBranch: string;
  readonly filePath: string;
  readonly issueKeys: readonly string[];
  readonly title: string;
  readonly summaryBody: string;
}

export interface EnsurePrResult {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headSha: string;
  readonly createdNew: boolean;
}

export interface OctokitLike {
  pulls: {
    list(params: {
      owner: string;
      repo: string;
      state: "open";
      head?: string;
      per_page?: number;
    }): Promise<{
      data: Array<{
        number: number;
        html_url: string;
        title: string;
        body: string | null;
        head: { ref: string; sha: string };
      }>;
    }>;
    listFiles(params: {
      owner: string;
      repo: string;
      pull_number: number;
      per_page?: number;
    }): Promise<{ data: Array<{ filename: string }> }>;
    create(params: {
      owner: string;
      repo: string;
      title: string;
      head: string;
      base: string;
      body: string;
    }): Promise<{
      data: { number: number; html_url: string; head: { sha: string } };
    }>;
    update(params: {
      owner: string;
      repo: string;
      pull_number: number;
      state?: "closed" | "open";
    }): Promise<unknown>;
  };
  issues: {
    createComment(params: {
      owner: string;
      repo: string;
      issue_number: number;
      body: string;
    }): Promise<unknown>;
  };
}

const FILE_MARKER_PREFIX = "<!-- nightops-file:";
const ISSUES_MARKER_PREFIX = "<!-- nightops-issues:";

export function buildPrMetadataFooter(
  filePath: string,
  issueKeys: readonly string[]
): string {
  const normalizedFile = normalizeRepoFilePath(filePath);
  return [
    "",
    "---",
    "*Automated by **NightOps** (Omega Orchestrator + Headless Sonar Tirion + SonarQube Quality Gate)*",
    `<!-- nightops-file: ${normalizedFile} -->`,
    `<!-- nightops-issues: ${issueKeys.join(",")} -->`
  ].join("\n");
}

export function extractMarkersFromPrBody(body: string | null | undefined): {
  files: string[];
  issueKeys: string[];
} {
  if (!body) {
    return { files: [], issueKeys: [] };
  }
  const files = new Set<string>();
  const issueKeys = new Set<string>();

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    const lower = line.toLowerCase();
    if (lower.startsWith(FILE_MARKER_PREFIX) && line.endsWith("-->")) {
      const inner = line.slice(FILE_MARKER_PREFIX.length, -3).trim();
      if (inner) {
        files.add(normalizeRepoFilePath(inner));
      }
    } else if (lower.startsWith(ISSUES_MARKER_PREFIX) && line.endsWith("-->")) {
      const inner = line.slice(ISSUES_MARKER_PREFIX.length, -3).trim();
      for (const key of inner.split(",")) {
        const trimmed = key.trim();
        if (trimmed) {
          issueKeys.add(trimmed);
        }
      }
    }
  }
  return { files: [...files], issueKeys: [...issueKeys] };
}

export class GitHubService {
  private readonly owner: string;
  private readonly repo: string;
  private readonly client: OctokitLike;

  constructor(options: {
    token: string;
    owner: string;
    repo: string;
    octokit?: OctokitLike;
  }) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.client = options.octokit ?? (new Octokit({ auth: options.token }) as unknown as OctokitLike);
  }

  async syncOpenNightOpsPullRequests(): Promise<OpenNightOpsPrSummary[]> {
    const response = await this.client.pulls.list({
      owner: this.owner,
      repo: this.repo,
      state: "open",
      per_page: 100
    });

    const nightOpsPrs = response.data.filter(
      (pr) => pr.head.ref.startsWith("nightops/") || pr.title.startsWith("[NightOps]")
    );

    const summaries: OpenNightOpsPrSummary[] = [];
    for (const pr of nightOpsPrs) {
      const markers = extractMarkersFromPrBody(pr.body);
      const lockedSet = new Set<string>(markers.files);

      if (lockedSet.size === 0) {
        const filesRes = await this.client.pulls.listFiles({
          owner: this.owner,
          repo: this.repo,
          pull_number: pr.number,
          per_page: 50
        });
        for (const f of filesRes.data) {
          lockedSet.add(normalizeRepoFilePath(f.filename));
        }
      }

      summaries.push({
        prNumber: pr.number,
        prUrl: pr.html_url,
        branchName: pr.head.ref,
        headSha: pr.head.sha,
        lockedFiles: [...lockedSet],
        claimedIssueKeys: markers.issueKeys
      });
    }

    return summaries;
  }

  async ensurePullRequest(input: EnsurePrInput): Promise<EnsurePrResult> {
    const existing = await this.client.pulls.list({
      owner: this.owner,
      repo: this.repo,
      state: "open",
      head: `${this.owner}:${input.branchName}`,
      per_page: 5
    });

    const match = existing.data[0];
    if (match) {
      return {
        prNumber: match.number,
        prUrl: match.html_url,
        headSha: match.head.sha,
        createdNew: false
      };
    }

    const fullBody = `${input.summaryBody.trim()}\n${buildPrMetadataFooter(
      input.filePath,
      input.issueKeys
    )}`;

    const created = await this.client.pulls.create({
      owner: this.owner,
      repo: this.repo,
      title: input.title,
      head: input.branchName,
      base: input.baseBranch,
      body: fullBody
    });

    return {
      prNumber: created.data.number,
      prUrl: created.data.html_url,
      headSha: created.data.head.sha,
      createdNew: true
    };
  }

  async closeFailedPullRequest(prNumber: number, reason: string): Promise<void> {
    await this.client.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: prNumber,
      body: `**NightOps Quality Guardian Rollback:** Closing this PR automatically because verification failed:\n\n> ${reason}`
    });
    await this.client.pulls.update({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      state: "closed"
    });
  }
}
