import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNightOpsOmegaCrew } from "../../src/adapters/omega.adapter.js";
import { VerifierService } from "../../src/agents/verifier.agent.js";
import { loadConfig } from "../../src/config/env.js";
import { LedgerStore } from "../../src/persistence/ledger.store.js";
import { RedactLogger } from "../../src/persistence/redact-logger.js";
import {
  sendMorningWebhookDigest,
  writeMorningReportFiles
} from "../../src/reports/morning-report.js";
import { GitHubService, type OctokitLike } from "../../src/services/github.service.js";
import { SonarService } from "../../src/services/sonar.service.js";
import type { TirionRunnerPort } from "../../src/services/tirion.service.js";
import { WorktreeService } from "../../src/services/worktree.service.js";
import { runNightShift } from "../../src/workflows/shift-scheduler.js";

describe("End-to-End Pull-the-Plug Crash Recovery & Two-Layer Omega Workflow", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes after a mid-task crash without repeating completed tasks or duplicating PRs, rolls back cheating diffs, and generates an honest Morning Report", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-e2e-crash-"));
    tempDirs.push(root);

    // 1. Set up bare "origin" git repo + local target base clone with 3 files
    const bareRemote = path.join(root, "origin.git");
    const seedClone = path.join(root, "seed");
    const baseClone = path.join(root, "target-base");
    const worktreesDir = path.join(root, "worktrees");
    const runsDir = path.join(root, "runs");
    const reportsDir = path.join(root, "reports");

    execFileSync("git", ["init", "--bare", bareRemote]);
    fs.mkdirSync(path.join(seedClone, "src", "modules"), { recursive: true });
    fs.writeFileSync(path.join(seedClone, ".gitignore"), "node_modules/\n", "utf8");
    fs.writeFileSync(
      path.join(seedClone, "src", "modules", "01-pricing.ts"),
      "export const discount = (x: number) => x * 0.1;\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(seedClone, "src", "modules", "02-tax.ts"),
      "export const tax = (x: number) => x * 0.18;\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(seedClone, "src", "modules", "03-cheat.ts"),
      "export const risky = () => 1;\n",
      "utf8"
    );

    execFileSync("git", ["init", "-b", "main"], { cwd: seedClone });
    execFileSync("git", ["config", "user.name", "Seed"], { cwd: seedClone });
    execFileSync("git", ["config", "user.email", "seed@example.com"], { cwd: seedClone });
    execFileSync("git", ["add", "."], { cwd: seedClone });
    execFileSync("git", ["commit", "-m", "initial target repo"], { cwd: seedClone });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: seedClone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedClone });
    execFileSync("git", ["clone", "--branch", "main", bareRemote, baseClone]);

    const runId = "shift-pull-plug-01";
    const config = {
      ...loadConfig({
        GEMINI_API_KEY: "",
        TARGET_GITHUB_OWNER: "",
        TARGET_GITHUB_REPO: "nightops-target-app",
        TARGET_LOCAL_CLONE_DIR: baseClone,
        WORKTREES_DIR: worktreesDir,
        RUNS_DIR: runsDir,
        REPORTS_DIR: reportsDir,
        MAX_TASKS_PER_CYCLE: "1",
        MAX_TIRION_RETRIES: "1",
        SONAR_GATE_POLL_TIMEOUT_MS: "2000",
        SONAR_GATE_POLL_INTERVAL_MS: "500"
      })
    };

    const openedPrs: Array<{ number: number; head: string; file: string; body: string }> = [];
    const mockOctokit: OctokitLike = {
      pulls: {
        list: async (params) => {
          const filtered = params.head
            ? openedPrs.filter((p) => `acme:${p.head}` === params.head)
            : openedPrs;
          return {
            data: filtered.map((p) => ({
              number: p.number,
              html_url: `https://github.com/acme/nightops-target-app/pull/${p.number}`,
              title: `[NightOps] Fix ${p.file}`,
              body: p.body,
              head: { ref: p.head, sha: "sha-ok" }
            }))
          };
        },
        listFiles: async () => ({ data: [] }),
        create: async (params) => {
          const prNum = openedPrs.length + 1;
          openedPrs.push({
            number: prNum,
            head: params.head,
            file: params.title,
            body: params.body
          });
          return {
            data: {
              number: prNum,
              html_url: `https://github.com/acme/nightops-target-app/pull/${prNum}`,
              head: { sha: "sha-ok" }
            }
          };
        },
        update: async () => ({})
      },
      issues: { createComment: async () => ({}) }
    };

    const sonar = new SonarService({
      baseUrl: "https://sonarcloud.io",
      token: "squ_mock",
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
                  key: "ISS-01",
                  rule: "typescript:S1862",
                  severity: "BLOCKER",
                  type: "BUG",
                  component: "acme_target:src/modules/01-pricing.ts",
                  message: "Fix duplicate branch in pricing"
                },
                {
                  key: "ISS-02",
                  rule: "typescript:S2688",
                  severity: "CRITICAL",
                  type: "BUG",
                  component: "acme_target:src/modules/02-tax.ts",
                  message: "Fix NaN check in tax"
                },
                {
                  key: "ISS-03",
                  rule: "typescript:S1854",
                  severity: "MAJOR",
                  type: "CODE_SMELL",
                  component: "acme_target:src/modules/03-cheat.ts",
                  message: "Remove dead store"
                }
              ]
            })
          };
        }
        if (url.includes("/api/hotspots/search")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ hotspots: [] }) };
        }
        if (url.includes("/api/project_pull_requests/list")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ pullRequests: [] }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ projectStatus: { status: "OK", conditions: [] } })
        };
      }
    });

    const tirionCallsByFile: Record<string, number> = {};
    let simulateCrashOnNextTaxRun = false;
    const mockTirion: TirionRunnerPort = {
      executeTask: async (req) => {
        if (simulateCrashOnNextTaxRun && req.task.filePath === "src/modules/02-tax.ts") {
          simulateCrashOnNextTaxRun = false;
          req.onPidAssigned?.(99999999);
          throw new Error("SIMULATED_SIGKILL_MID_TIRION");
        }
        tirionCallsByFile[req.task.filePath] = (tirionCallsByFile[req.task.filePath] ?? 0) + 1;
        const targetAbs = path.join(req.worktreePath, req.task.filePath);

        if (req.task.filePath.includes("03-cheat.ts")) {
          if (req.attempt === 1) {
            // Simulate Tirion exiting non-zero before producing any file changes on attempt 1
            return {
              ok: false,
              exitCode: 1,
              summary: "Transient sandbox exit without edits.",
              tokenUsage: { inputTokens: 100, outputTokens: 20, costUsd: 0.0001 },
              timedOut: false
            };
          }
          // Simulate an AI shortcut attempt on attempt 2 that Diff Anti-Cheat Guardrail must reject!
          fs.writeFileSync(targetAbs, "export const risky = () => 1; // NOSONAR\n", "utf8");
        } else {
          fs.writeFileSync(
            targetAbs,
            `export const fixed = true; // Remediated ${req.task.taskId}\n`,
            "utf8"
          );
        }

        // For 02-tax.ts, simulate Tirion exiting code 1 after already writing a valid patch so VerifierService rescues it!
        const nonZeroWithValidDiff = req.task.filePath === "src/modules/02-tax.ts";
        return {
          ok: !nonZeroWithValidDiff,
          exitCode: nonZeroWithValidDiff ? 1 : 0,
          sessionId: `sess_${req.task.taskId}`,
          summary: `Fixed ${req.task.filePath} safely.`,
          tokenUsage: { inputTokens: 800, outputTokens: 200, costUsd: 0.0008 },
          timedOut: false
        };
      }
    };

    const makeDeps = () => {
      const logger = new RedactLogger({ runsDir, runId, silentConsole: true });
      const ledger = new LedgerStore({
        runsDir,
        runId,
        targetRepo: "acme/nightops-target-app"
      });
      const github = new GitHubService({
        token: "ghp_mock",
        owner: "acme",
        repo: "nightops-target-app",
        octokit: mockOctokit
      });
      const worktree = new WorktreeService({
        baseRepoDir: baseClone,
        worktreesRootDir: worktreesDir,
        baseBranch: "main"
      });
      const verifier = new VerifierService({
        maxFilesChanged: 4,
        commandRunner: () => ({ ok: true, exitCode: 0, output: "Tests & build green" })
      });
      const crew = createNightOpsOmegaCrew({
        omegaModel: "echo",
        apiKey: "",
        runsDir,
        runId
      });
      return {
        config,
        ledger,
        logger,
        sonar,
        github,
        worktree,
        tirion: mockTirion,
        verifier,
        crew,
        onReportRefresh: () => {
          writeMorningReportFiles({
            ledger: ledger.getSnapshot(),
            logs: logger.readAll(),
            reportsDir,
            runsDir
          });
        }
      };
    };

    // === PHASE 1: Run Cycle 1 to completion (fixes 01-pricing.ts and opens PR #1) ===
    const deps1 = makeDeps();
    await runNightShift(deps1, { once: true });
    expect(openedPrs).toHaveLength(1);
    expect(tirionCallsByFile["src/modules/01-pricing.ts"]).toBe(1);

    // === PHASE 2: Run Cycle 2 into Superstep 3 (checkpointing Supersteps 1 & 2 on disk) and crash mid-Tirion on Task 2 (02-tax.ts) ===
    simulateCrashOnNextTaxRun = true;
    const depsCrash = makeDeps();
    await runNightShift(depsCrash, { once: true });
    // Leave dirty worktree + TIRION_RUNNING state matching abrupt OS SIGKILL where finally blocks never ran
    const crashedTask = Object.values(depsCrash.ledger.getSnapshot().tasks).find(
      (t) => t.filePath === "src/modules/02-tax.ts"
    );
    expect(crashedTask).toBeDefined();
    const crashedTaskId = crashedTask!.taskId;
    const dirtyWt = depsCrash.worktree.prepareWorktree(crashedTaskId, crashedTask!.branchName);
    fs.writeFileSync(
      path.join(dirtyWt.worktreePath, "src", "modules", "02-tax.ts"),
      "// half-written corrupted crash edit\n",
      "utf8"
    );
    depsCrash.ledger.updateTask(crashedTaskId, {
      status: "TIRION_RUNNING",
      worktreePath: dirtyWt.worktreePath,
      activeChildPid: 99999999
    });

    // === PHASE 3: Restart NightOps in a fresh runtime instance & run 2 cycles (resumes Cycle 2 checkpoint -> recovers 02-tax.ts + rejects cheating 03-cheat.ts) ===
    const deps2 = makeDeps();
    const resumedResult = await runNightShift(deps2, {
      maxCycles: 2,
      cycleIntervalMs: 10,
      sleepFn: async () => {}
    });

    expect(resumedResult.cyclesExecuted).toBe(2);

    // CRITICAL ASSERTIONS FOR PULL-THE-PLUG JUDGE TEST:
    // 1. Task 1 (01-pricing.ts) was NEVER re-executed and NEVER duplicated!
    expect(tirionCallsByFile["src/modules/01-pricing.ts"]).toBe(1);
    // 2. Interrupted Task 2 (02-tax.ts) resumed cleanly from persisted Omega Cycle 2 checkpoint and opened PR #2!
    expect(tirionCallsByFile["src/modules/02-tax.ts"]).toBe(1);
    expect(openedPrs).toHaveLength(2);
    // 3. Cheating Task 3 (03-cheat.ts: attempt 1 empty exit 1, attempt 2 // NOSONAR) was blocked by Diff Guardrail and NOT pushed as a PR!
    expect(tirionCallsByFile["src/modules/03-cheat.ts"]).toBe(2);

    const finalLedger = deps2.ledger.getSnapshot();
    expect(finalLedger.recoveryEvents).toHaveLength(1);
    expect(finalLedger.recoveryEvents[0]?.resumedTaskId).toBe(crashedTaskId);
    expect(finalLedger.recoveryEvents[0]?.skippedCompletedCount).toBe(1);

    const tasks = Object.values(finalLedger.tasks);
    expect(
      tasks.filter((t) => t.status === "VERIFIED_READY_FOR_MORNING_MERGE")
    ).toHaveLength(2);
    expect(tasks.filter((t) => t.status === "REJECTED_GUARDRAIL")).toHaveLength(1);

    // 4. Verify Omega durable workflow store + Omega episodic memory + Morning Report HTML & Markdown exist!
    const storedLessons = await deps2.crew.memory.list("workspace");
    expect(storedLessons.length).toBeGreaterThanOrEqual(2);
    expect(
      fs.existsSync(path.join(runsDir, runId, "omega-workflow-runs.json"))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(runsDir, runId, "night-shift.log"))
    ).toBe(true);
    const htmlReport = fs.readFileSync(path.join(reportsDir, "morning-report.html"), "utf8");
    expect(htmlReport).toContain("NightOps Morning Handover Brief");
    expect(htmlReport).toContain("0 duplicate PRs");
    expect(htmlReport).toContain("REJECTED_GUARDRAIL");

    let webhookCalled = false;
    const webhookOk = await sendMorningWebhookDigest({
      webhookUrl: "https://hooks.example.test/morning",
      ledger: finalLedger,
      logs: deps2.logger.readAll(),
      fetchImpl: async () => {
        webhookCalled = true;
        return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
      }
    });
    expect(webhookOk).toBe(true);
    expect(webhookCalled).toBe(true);
  });
});
