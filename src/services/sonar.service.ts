import {
  type SonarIssue,
  type SonarIssueType,
  type SonarSeverity
} from "../models/maintenance-task.js";
import { normalizeRepoFilePath } from "../persistence/ledger.store.js";

export type SonarGateVerdict = "OK" | "ERROR" | "WARN" | "NONE" | "PENDING";

export interface SonarQualityGateEvaluation {
  readonly status: SonarGateVerdict;
  readonly analyzedSha?: string;
  readonly failedConditions: readonly string[];
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

interface RawSonarIssue {
  key?: string;
  rule?: string;
  severity?: string;
  type?: string;
  component?: string;
  line?: number;
  message?: string;
}

interface RawSonarHotspot {
  key?: string;
  ruleKey?: string;
  vulnerabilityProbability?: string;
  component?: string;
  line?: number;
  message?: string;
}

function mapSeverity(raw: string | undefined): SonarSeverity {
  const upper = (raw ?? "MAJOR").toUpperCase();
  if (
    upper === "BLOCKER" ||
    upper === "CRITICAL" ||
    upper === "MAJOR" ||
    upper === "MINOR" ||
    upper === "INFO"
  ) {
    return upper;
  }
  if (upper === "HIGH") {
    return "CRITICAL";
  }
  if (upper === "MEDIUM") {
    return "MAJOR";
  }
  return "MINOR";
}

function mapIssueType(raw: string | undefined): SonarIssueType {
  const upper = (raw ?? "CODE_SMELL").toUpperCase();
  if (
    upper === "BUG" ||
    upper === "VULNERABILITY" ||
    upper === "SECURITY_HOTSPOT" ||
    upper === "CODE_SMELL"
  ) {
    return upper;
  }
  return "CODE_SMELL";
}

export function extractFilePathFromComponent(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  const stripped = component.startsWith(prefix)
    ? component.slice(prefix.length)
    : component.includes(":")
      ? component.slice(component.indexOf(":") + 1)
      : component;
  return normalizeRepoFilePath(stripped);
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return url.slice(0, end);
}

export class SonarService {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly organization: string;
  private readonly projectKey: string;
  private readonly httpFetch: FetchLike;

  constructor(options: {
    baseUrl: string;
    token: string;
    organization: string;
    projectKey: string;
    fetchImpl?: FetchLike;
  }) {
    this.baseUrl = stripTrailingSlashes(options.baseUrl);
    this.token = options.token;
    this.organization = options.organization;
    this.projectKey = options.projectKey;
    this.httpFetch = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json"
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async fetchOpenIssues(branch?: string): Promise<SonarIssue[]> {
    const collected: SonarIssue[] = [];
    const seenKeys = new Set<string>();

    const issueParams = new URLSearchParams({
      componentKeys: this.projectKey,
      resolved: "false",
      ps: "100"
    });
    if (this.organization) {
      issueParams.set("organization", this.organization);
    }
    if (branch) {
      issueParams.set("branch", branch);
    }

    const issuesRes = await this.httpFetch(
      `${this.baseUrl}/api/issues/search?${issueParams.toString()}`,
      { headers: this.buildHeaders() }
    );
    if (!issuesRes.ok) {
      const errBody = await issuesRes.text();
      throw new Error(`SonarQube issues search failed (${issuesRes.status}): ${errBody}`);
    }

    const issuesJson = (await issuesRes.json()) as { issues?: RawSonarIssue[] };
    for (const item of issuesJson.issues ?? []) {
      if (!item.key || !item.component || !item.message) {
        continue;
      }
      const filePath = extractFilePathFromComponent(item.component, this.projectKey);
      if (!filePath || seenKeys.has(item.key)) {
        continue;
      }
      seenKeys.add(item.key);
      collected.push({
        key: item.key,
        rule: item.rule ?? "sonar:unknown",
        severity: mapSeverity(item.severity),
        type: mapIssueType(item.type),
        component: item.component,
        filePath,
        ...(typeof item.line === "number" && item.line > 0 ? { line: item.line } : {}),
        message: item.message
      });
    }

    // Also pull unreviewed Security Hotspots (e.g. Math.random S2245, http:// S5332)
    const hotspotParams = new URLSearchParams({
      projectKey: this.projectKey,
      status: "TO_REVIEW",
      ps: "100"
    });
    if (this.organization) {
      hotspotParams.set("organization", this.organization);
    }
    if (branch) {
      hotspotParams.set("branch", branch);
    }

    try {
      const hotspotsRes = await this.httpFetch(
        `${this.baseUrl}/api/hotspots/search?${hotspotParams.toString()}`,
        { headers: this.buildHeaders() }
      );
      if (hotspotsRes.ok) {
        const hotspotsJson = (await hotspotsRes.json()) as { hotspots?: RawSonarHotspot[] };
        for (const hs of hotspotsJson.hotspots ?? []) {
          if (!hs.key || !hs.component || !hs.message || seenKeys.has(hs.key)) {
            continue;
          }
          const filePath = extractFilePathFromComponent(hs.component, this.projectKey);
          if (!filePath) {
            continue;
          }
          seenKeys.add(hs.key);
          collected.push({
            key: hs.key,
            rule: hs.ruleKey ?? "typescript:hotspot",
            severity: mapSeverity(hs.vulnerabilityProbability),
            type: "SECURITY_HOTSPOT",
            component: hs.component,
            filePath,
            ...(typeof hs.line === "number" && hs.line > 0 ? { line: hs.line } : {}),
            message: hs.message
          });
        }
      }
    } catch {
      // Hotspots endpoint is optional on certain Sonar tokens; issues remain primary
    }

    return collected;
  }

  async getPullRequestAnalyzedSha(prNumber: number): Promise<string | undefined> {
    const params = new URLSearchParams({ project: this.projectKey });
    const res = await this.httpFetch(
      `${this.baseUrl}/api/project_pull_requests/list?${params.toString()}`,
      { headers: this.buildHeaders() }
    );
    if (!res.ok) {
      return undefined;
    }
    const payload = (await res.json()) as {
      pullRequests?: Array<{ key?: string; commit?: { sha?: string } }>;
    };
    const match = (payload.pullRequests ?? []).find((pr) => pr.key === String(prNumber));
    return match?.commit?.sha;
  }

  async getPullRequestQualityGate(
    prNumber: number,
    expectedCommitSha?: string
  ): Promise<SonarQualityGateEvaluation> {
    const analyzedSha = await this.getPullRequestAnalyzedSha(prNumber);
    if (expectedCommitSha && analyzedSha && analyzedSha !== expectedCommitSha) {
      return {
        status: "PENDING",
        analyzedSha,
        failedConditions: []
      };
    }

    const params = new URLSearchParams({
      projectKey: this.projectKey,
      pullRequest: String(prNumber)
    });
    const res = await this.httpFetch(
      `${this.baseUrl}/api/qualitygates/project_status?${params.toString()}`,
      { headers: this.buildHeaders() }
    );

    if (res.status === 404) {
      return { status: "PENDING", analyzedSha, failedConditions: [] };
    }
    if (!res.ok) {
      return { status: "PENDING", analyzedSha, failedConditions: [] };
    }

    const data = (await res.json()) as {
      projectStatus?: {
        status?: string;
        conditions?: Array<{ status?: string; metricKey?: string; actualValue?: string }>;
      };
    };

    const rawStatus = (data.projectStatus?.status ?? "NONE").toUpperCase();
    if (rawStatus === "NONE" && !analyzedSha) {
      return { status: "PENDING", failedConditions: [] };
    }

    const failedConditions = (data.projectStatus?.conditions ?? [])
      .filter((c) => c.status && c.status !== "OK")
      .map((c) => `${c.metricKey ?? "metric"}=${c.actualValue ?? "?"} (${c.status})`);

    const status: SonarGateVerdict =
      rawStatus === "OK"
        ? "OK"
        : rawStatus === "ERROR"
          ? "ERROR"
          : rawStatus === "WARN"
            ? "WARN"
            : "PENDING";

    return {
      status,
      ...(analyzedSha ? { analyzedSha } : {}),
      failedConditions
    };
  }

  async pollPullRequestQualityGate(
    prNumber: number,
    expectedCommitSha: string | undefined,
    options: {
      timeoutMs: number;
      intervalMs: number;
      sleepFn?: (ms: number) => Promise<void>;
    }
  ): Promise<SonarQualityGateEvaluation> {
    const sleep =
      options.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = Date.now() + options.timeoutMs;

    while (Date.now() <= deadline) {
      const evaluation = await this.getPullRequestQualityGate(prNumber, expectedCommitSha);
      if (evaluation.status === "OK" || evaluation.status === "ERROR") {
        return evaluation;
      }
      if (Date.now() + options.intervalMs > deadline) {
        break;
      }
      await sleep(options.intervalMs);
    }

    return { status: "PENDING", failedConditions: [] };
  }
}
