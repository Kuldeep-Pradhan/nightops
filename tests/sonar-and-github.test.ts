import { describe, expect, it } from "vitest";
import {
  buildPrMetadataFooter,
  extractMarkersFromPrBody,
  GitHubService,
  type OctokitLike
} from "../src/services/github.service.js";
import {
  extractFilePathFromComponent,
  SonarService
} from "../src/services/sonar.service.js";

describe("SonarService and GitHubService", () => {
  it("fetches open issues + security hotspots and enforces commit-SHA matched Quality Gate polling", async () => {
    expect(
      extractFilePathFromComponent("acme_target:src/modules/01-pricing.ts", "acme_target")
    ).toBe("src/modules/01-pricing.ts");

    let gateChecks = 0;
    const sonar = new SonarService({
      baseUrl: "https://sonarcloud.io",
      token: "squ_test_token_1234567890abcdef",
      organization: "acme",
      projectKey: "acme_target",
      fetchImpl: async (url) => {
        if (url.includes("/api/issues/search")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              issues: [
                {
                  key: "AX-1",
                  rule: "typescript:S1862",
                  severity: "CRITICAL",
                  type: "BUG",
                  component: "acme_target:src/modules/01-pricing.ts",
                  line: 14,
                  message: "Duplicate condition"
                }
              ]
            })
          };
        }
        if (url.includes("/api/hotspots/search")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              hotspots: [
                {
                  key: "HS-1",
                  ruleKey: "typescript:S2245",
                  vulnerabilityProbability: "HIGH",
                  component: "acme_target:src/modules/13-token.ts",
                  line: 2,
                  message: "Make sure pseudorandom number generator is safe"
                }
              ]
            })
          };
        }
        if (url.includes("/api/project_pull_requests/list")) {
          gateChecks += 1;
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              pullRequests: [
                {
                  key: "12",
                  commit: { sha: gateChecks === 1 ? "stale-sha-000" : "target-sha-999" }
                }
              ]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({
            projectStatus: { status: "OK", conditions: [{ status: "OK", metricKey: "new_bugs" }] }
          })
        };
      }
    });

    const issues = await sonar.fetchOpenIssues("main");
    expect(issues).toHaveLength(2);
    expect(issues[0]?.type).toBe("BUG");
    expect(issues[1]?.type).toBe("SECURITY_HOTSPOT");

    const gate = await sonar.pollPullRequestQualityGate(12, "target-sha-999", {
      timeoutMs: 5000,
      intervalMs: 10,
      sleepFn: async () => {}
    });
    expect(gate.status).toBe("OK");
    expect(gateChecks).toBe(2);
  });

  it("syncs open NightOps PR file locks, ensures PRs idempotently, and closes failed PRs", async () => {
    const footer = buildPrMetadataFooter("src/modules/01-pricing.ts", ["AX-1", "AX-2"]);
    const parsed = extractMarkersFromPrBody(`Summary\n${footer}`);
    expect(parsed).toEqual({
      files: ["src/modules/01-pricing.ts"],
      issueKeys: ["AX-1", "AX-2"]
    });

    const createdPrs: Array<{ number: number; head: string; body: string }> = [];
    const closedPrs: number[] = [];

    const mockOctokit: OctokitLike = {
      pulls: {
        list: async (params) => {
          if (params.head === "acme:nightops/existing") {
            return {
              data: [
                {
                  number: 4,
                  html_url: "https://github.com/acme/repo/pull/4",
                  title: "[NightOps] Existing",
                  body: footer,
                  head: { ref: "nightops/existing", sha: "sha-existing" }
                }
              ]
            };
          }
          if (params.head) {
            return { data: [] };
          }
          return {
            data: [
              {
                number: 4,
                html_url: "https://github.com/acme/repo/pull/4",
                title: "[NightOps] Existing",
                body: footer,
                head: { ref: "nightops/existing", sha: "sha-existing" }
              }
            ]
          };
        },
        listFiles: async () => ({ data: [{ filename: "src/modules/fallback.ts" }] }),
        create: async (params) => {
          createdPrs.push({ number: 5, head: params.head, body: params.body });
          return {
            data: {
              number: 5,
              html_url: "https://github.com/acme/repo/pull/5",
              head: { sha: "sha-new-5" }
            }
          };
        },
        update: async (params) => {
          if (params.state === "closed") {
            closedPrs.push(params.pull_number);
          }
          return {};
        }
      },
      issues: {
        createComment: async () => ({})
      }
    };

    const gh = new GitHubService({
      token: "ghp_mock",
      owner: "acme",
      repo: "target",
      octokit: mockOctokit
    });

    const synced = await gh.syncOpenNightOpsPullRequests();
    expect(synced).toHaveLength(1);
    expect(synced[0]?.lockedFiles).toEqual(["src/modules/01-pricing.ts"]);

    const reused = await gh.ensurePullRequest({
      branchName: "nightops/existing",
      baseBranch: "main",
      filePath: "src/modules/01-pricing.ts",
      issueKeys: ["AX-1"],
      title: "[NightOps] Fix",
      summaryBody: "Fixed"
    });
    expect(reused.createdNew).toBe(false);
    expect(reused.prNumber).toBe(4);
    expect(createdPrs).toHaveLength(0);

    const fresh = await gh.ensurePullRequest({
      branchName: "nightops/new-branch",
      baseBranch: "main",
      filePath: "src/modules/02-tax.ts",
      issueKeys: ["AX-9"],
      title: "[NightOps] Fix tax",
      summaryBody: "Fixed NaN comparison"
    });
    expect(fresh.createdNew).toBe(true);
    expect(fresh.prNumber).toBe(5);
    expect(createdPrs).toHaveLength(1);

    await gh.closeFailedPullRequest(5, "Quality Gate ERROR");
    expect(closedPrs).toEqual([5]);
  });
});
