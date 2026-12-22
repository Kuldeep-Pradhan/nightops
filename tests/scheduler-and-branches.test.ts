import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNightOpsOmegaCrew, resolveOmegaProvider } from "../src/adapters/omega.adapter.js";
import { defaultNpmScriptRunner, VerifierService } from "../src/agents/verifier.agent.js";
import { loadConfig } from "../src/config/env.js";
import { LedgerStore } from "../src/persistence/ledger.store.js";
import { RedactLogger } from "../src/persistence/redact-logger.js";
import {
  renderMorningReportHtml,
  renderMorningReportMarkdown
} from "../src/reports/morning-report.js";
import { GitHubService, type OctokitLike } from "../src/services/github.service.js";
import { SonarService } from "../src/services/sonar.service.js";
import { WorktreeService } from "../src/services/worktree.service.js";
import {
  isFatalAuthenticationError,
  isRateLimitOrTransientError,
  runNightShift
} from "../src/workflows/shift-scheduler.js";

describe("Shift scheduler fault isolation, async SonarQube gate follow-up, and report branches", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies rate-limit/network errors, backs off without crashing shift, and isolates unexpected faults", async () => {
    expect(isRateLimitOrTransientError(new Error("HTTP 429 Too Many Requests"))).toBe(true);
    expect(isRateLimitOrTransientError(new Error("You have exceeded a secondary rate limit"))).toBe(true);
    expect(isRateLimitOrTransientError(new Error("ETIMEDOUT upstream"))).toBe(true);
    expect(isRateLimitOrTransientError(new Error("SyntaxError: invalid token"))).toBe(false);
    expect(isFatalAuthenticationError(Object.assign(new Error("Bad credentials"), { status: 401 }))).toBe(true);
    expect(
      isFatalAuthenticationError(
        Object.assign(new Error("You have exceeded a secondary rate limit"), { status: 403 })
      )
    ).toBe(false);
    expect(isFatalAuthenticationError(new Error("Normal transient glitch at line 403"))).toBe(false);

    const providerResolved = resolveOmegaProvider("google:gemini-3.5-flash-lite", "AIzaFakeKey1234567890");
    expect(providerResolved.modelId).toBe("google:gemini-3.5-flash-lite");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-sched-"));
    tempDirs.push(root);
    const runsDir = path.join(root, "runs");
    const runId = "sched-backoff-test";

    const config = loadConfig({
      GEMINI_API_KEY: "",
      RUNS_DIR: runsDir,
      REPORTS_DIR: path.join(root, "reports"),
      TARGET_LOCAL_CLONE_DIR: path.join(root, "missing-clone"),
      WORKTREES_DIR: path.join(root, "wt")
    });

    const logger = new RedactLogger({ runsDir, runId, silentConsole: true });
    const ledger = new LedgerStore({ runsDir, runId, targetRepo: "acme/repo" });
    const crew = createNightOpsOmegaCrew({ omegaModel: "echo", apiKey: "", runsDir, runId });

    let callNum = 0;
    const sonar = new SonarService({
      baseUrl: "https://sonarcloud.io",
      token: "",
      organization: "acme",
      projectKey: "proj",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => "429 rate limit",
        json: async () => ({})
      })
    });
    const github = new GitHubService({
      token: "",
      owner: "acme",
      repo: "repo",
      octokit: {
        pulls: {
          list: async () => {
            callNum += 1;
            if (callNum === 1) {
              throw new Error("HTTP 429 rate limit");
            }
            throw new Error("Unexpected schema failure");
          },
          listFiles: async () => ({ data: [] }),
          create: async () => ({ data: { number: 1, html_url: "", head: { sha: "" } } }),
          update: async () => ({})
        },
        issues: { createComment: async () => ({}) }
      } satisfies OctokitLike
    });

    const worktree = {
      ensureBaseRepository: () => "sha",
      pruneStaleWorktrees: () => {},
      prepareWorktree: () => ({ worktreePath: root, branchName: "b", baseCommitSha: "sha" }),
      captureDiff: () => ({ baseCommitSha: "sha", changedFiles: [], diffText: "" }),
      commitVerifiedChanges: () => "sha",
      pushBranch: () => {},
      cleanupWorktree: () => {}
    } as unknown as WorktreeService;

    let fakeNow = 1_000_000;
    const sleptIntervals: number[] = [];
    await runNightShift(
      {
        config,
        ledger,
        logger,
        sonar,
        github,
        worktree,
        tirion: { executeTask: async () => ({ ok: true, exitCode: 0, summary: "", tokenUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, timedOut: false }) },
        verifier: new VerifierService({ maxFilesChanged: 4 }),
        crew
      },
      {
        shiftHours: 0.01, // 36 seconds total window
        cycleIntervalMs: 15_000,
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
          sleptIntervals.push(ms);
          fakeNow += ms + 20_000;
        }
      }
    );

    const events = logger.readAll().map((e) => e.event);
    expect(events).toContain("cycle.transient_error_backoff");

    // Verify empty-state report rendering branches and defaultNpmScriptRunner graceful failure on missing dir
    const emptyHtml = renderMorningReportHtml(ledger.getSnapshot(), []);
    const emptyMd = renderMorningReportMarkdown(ledger.getSnapshot(), []);
    expect(emptyHtml).toContain("No pull requests opened yet");
    expect(emptyMd).toContain("No PRs opened during this shift");

    const scriptFail = defaultNpmScriptRunner(root, "test");
    expect(scriptFail.ok).toBe(false);
  });

  it("resolves WAITING_FOR_SONAR PRs on subsequent patrol cycles (OK and ERROR close)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-waiting-"));
    tempDirs.push(root);
    const runsDir = path.join(root, "runs");
    const runId = "waiting-sonar-run";

    const config = loadConfig({
      GEMINI_API_KEY: "",
      RUNS_DIR: runsDir,
      REPORTS_DIR: path.join(root, "reports"),
      TARGET_LOCAL_CLONE_DIR: root,
      WORKTREES_DIR: path.join(root, "wt")
    });

    const logger = new RedactLogger({ runsDir, runId, silentConsole: true });
    const ledger = new LedgerStore({ runsDir, runId, targetRepo: "acme/repo" });

    ledger.ensureTask({
      taskId: "task-wait-ok",
      filePath: "src/modules/a.ts",
      branchName: "nightops/a",
      priorityScore: 50,
      createdAt: new Date().toISOString(),
      issues: [
        {
          key: "K1",
          rule: "r1",
          severity: "MAJOR",
          type: "CODE_SMELL",
          component: "p:src/modules/a.ts",
          filePath: "src/modules/a.ts",
          message: "m1"
        }
      ]
    });
    ledger.updateTask("task-wait-ok", {
      status: "WAITING_FOR_SONAR",
      prNumber: 10,
      commitSha: "sha10"
    });

    ledger.ensureTask({
      taskId: "task-wait-err",
      filePath: "src/modules/b.ts",
      branchName: "nightops/b",
      priorityScore: 50,
      createdAt: new Date().toISOString(),
      issues: [
        {
          key: "K2",
          rule: "r2",
          severity: "MAJOR",
          type: "CODE_SMELL",
          component: "p:src/modules/b.ts",
          filePath: "src/modules/b.ts",
          message: "m2"
        }
      ]
    });
    ledger.updateTask("task-wait-err", {
      status: "WAITING_FOR_SONAR",
      prNumber: 11,
      commitSha: "sha11"
    });

    const closedPrs: number[] = [];
    const sonar = new SonarService({
      baseUrl: "https://sonarcloud.io",
      token: "squ_mock",
      organization: "acme",
      projectKey: "proj",
      fetchImpl: async (url) => {
        if (url.includes("pullRequest=10")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({ projectStatus: { status: "OK", conditions: [] } })
          };
        }
        if (url.includes("pullRequest=11")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              projectStatus: {
                status: "ERROR",
                conditions: [{ status: "ERROR", metricKey: "new_reliability_rating", actualValue: "3" }]
              }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ issues: [], hotspots: [], pullRequests: [] })
        };
      }
    });

    const github = new GitHubService({
      token: "ghp_mock",
      owner: "acme",
      repo: "repo",
      octokit: {
        pulls: {
          list: async () => ({ data: [] }),
          listFiles: async () => ({ data: [] }),
          create: async () => ({ data: { number: 1, html_url: "", head: { sha: "" } } }),
          update: async (p) => {
            if (p.state === "closed") {
              closedPrs.push(p.pull_number);
            }
            return {};
          }
        },
        issues: { createComment: async () => ({}) }
      }
    });

    const worktree = {
      ensureBaseRepository: () => "sha",
      pruneStaleWorktrees: () => {},
      cleanupWorktree: () => {}
    } as unknown as WorktreeService;

    const crew = createNightOpsOmegaCrew({ omegaModel: "echo", apiKey: "", runsDir, runId });
    await runNightShift(
      {
        config,
        ledger,
        logger,
        sonar,
        github,
        worktree,
        tirion: { executeTask: async () => ({ ok: true, exitCode: 0, summary: "", tokenUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, timedOut: false }) },
        verifier: new VerifierService({ maxFilesChanged: 4 }),
        crew
      },
      { once: true }
    );

    const snap = ledger.getSnapshot();
    expect(snap.tasks["task-wait-ok"]?.status).toBe("VERIFIED_READY_FOR_MORNING_MERGE");
    expect(snap.tasks["task-wait-err"]?.status).toBe("SONAR_GATE_FAILED");
    expect(closedPrs).toEqual([11]);
  });
});
