import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTirionPrompt,
  parseTirionResultJson,
  TirionService
} from "../src/services/tirion.service.js";
import {
  buildNpmExecSpec,
  isProcessAlive,
  killProcessTree,
  resolveFixedBinary,
  WorktreeService
} from "../src/services/worktree.service.js";

describe("WorktreeService andOmega-supervised TirionService", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates isolated git worktrees, links node_modules, captures diffs, commits, and cleans up", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-wt-test-"));
    tempDirs.push(root);

    const baseRepo = path.join(root, "base");
    const worktreesDir = path.join(root, "worktrees");
    fs.mkdirSync(path.join(baseRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(baseRepo, "node_modules", "dummy-pkg"), { recursive: true });
    fs.writeFileSync(path.join(baseRepo, ".gitignore"), "node_modules/\n.tirion/\n", "utf8");
    fs.writeFileSync(path.join(baseRepo, "src", "calc.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(baseRepo, "node_modules", "dummy-pkg", "index.js"),
      "module.exports = 42;\n",
      "utf8"
    );

    execFileSync("git", ["init", "-b", "main"], { cwd: baseRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: baseRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: baseRepo });
    execFileSync("git", ["add", "."], { cwd: baseRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: baseRepo });

    const wtService = new WorktreeService({
      baseRepoDir: baseRepo,
      worktreesRootDir: worktreesDir,
      baseBranch: "main"
    });

    const head = wtService.ensureBaseRepository();
    expect(head).toHaveLength(40);

    const prepared = wtService.prepareWorktree("task-calc-1", "nightops/task-calc-1");
    expect(
      fs.existsSync(path.join(prepared.worktreePath, "node_modules", "dummy-pkg", "index.js"))
    ).toBe(true);

    fs.writeFileSync(
      path.join(prepared.worktreePath, "src", "calc.ts"),
      "export const v = 2;\n",
      "utf8"
    );
    fs.mkdirSync(path.join(prepared.worktreePath, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(prepared.worktreePath, "tests", "calc.test.ts"),
      "export const tested = true;\n",
      "utf8"
    );

    const diff = wtService.captureDiff(prepared.worktreePath, prepared.baseCommitSha);
    expect(diff.changedFiles).toEqual(["src/calc.ts", "tests/calc.test.ts"]);
    expect(diff.diffText).toContain("+export const v = 2;");

    const newSha = wtService.commitVerifiedChanges(
      prepared.worktreePath,
      prepared.baseCommitSha,
      "fix(src/calc.ts): update constant"
    );
    expect(newSha).not.toBe(prepared.baseCommitSha);

    wtService.cleanupWorktree(prepared.worktreePath);
    expect(fs.existsSync(prepared.worktreePath)).toBe(false);
    // Base node_modules must remain untouched after removing junction/symlink!
    expect(
      fs.existsSync(path.join(baseRepo, "node_modules", "dummy-pkg", "index.js"))
    ).toBe(true);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(-5)).toBe(false);
    expect(killProcessTree(-5)).toBe(false);

    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: process.platform !== "win32",
      windowsHide: true
    });
    expect(sleeper.pid).toBeDefined();
    if (sleeper.pid) {
      const exitedPromise = new Promise<void>((resolve) => {
        sleeper.once("exit", () => resolve());
      });
      expect(isProcessAlive(sleeper.pid)).toBe(true);
      expect(killProcessTree(sleeper.pid)).toBe(true);
      await exitedPromise;
      expect(isProcessAlive(sleeper.pid)).toBe(false);
    }

    expect(buildNpmExecSpec(["run", "test"], "win32", "C:\\Windows\\System32\\cmd.exe")).toEqual({
      executable: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npm", "run", "test"]
    });
    expect(buildNpmExecSpec(["ci"], "win32", "")).toEqual({
      executable: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npm", "ci"]
    });
    expect(buildNpmExecSpec(["run", "build"], "linux")).toEqual({
      executable: "/usr/bin/env",
      args: ["npm", "run", "build"]
    });
    expect(resolveFixedBinary(["/definitely/missing/bin"], "fallback-git")).toBe("fallback-git");
    expect(resolveFixedBinary([process.execPath], "fallback-node")).toBe(process.execPath);
  });

  it("formats headless Tirion prompts, parses result-json, and executes via Omega SubagentSupervisor", async () => {
    const task = {
      taskId: "task-tax-01",
      filePath: "src/modules/02-tax.ts",
      branchName: "nightops/task-tax-01",
      priorityScore: 125,
      createdAt: new Date().toISOString(),
      issues: [
        {
          key: "AX-2",
          rule: "typescript:S2688",
          severity: "CRITICAL" as const,
          type: "BUG" as const,
          component: "p:src/modules/02-tax.ts",
          filePath: "src/modules/02-tax.ts",
          line: 2,
          message: "Use Number.isNaN"
        }
      ]
    };

    const prompt = buildTirionPrompt({
      task,
      worktreePath: "/tmp/wt",
      attempt: 2,
      previousFeedback: "Unit test failed"
    });
    expect(prompt).toContain("typescript:S2688");
    expect(prompt).toContain("PREVIOUS ATTEMPT FAILED VERIFICATION");

    const parsed = parseTirionResultJson(
      JSON.stringify({
        session_id: "sess_abc123",
        final_text:
          "Replaced NaN comparison with Number.isNaN and added unit tests.Tirion runtime access rules revision 1, not written by the user: boilerplate",
        usage: {
          session: {
            input_tokens: 11968,
            output_tokens: 49,
            estimated_usd_micros: 3712
          }
        }
      })
    );
    expect(parsed.sessionId).toBe("sess_abc123");
    expect(parsed.summary).toBe("Replaced NaN comparison with Number.isNaN and added unit tests.");
    expect(parsed.tokenUsage.inputTokens).toBe(11968);
    expect(parsed.tokenUsage.outputTokens).toBe(49);
    expect(parsed.tokenUsage.costUsd).toBeCloseTo(0.003712, 6);

    const flatParsed = parseTirionResultJson(
      JSON.stringify({
        sessionId: "sess_flat",
        summary: "Fallback summary field",
        usage: { prompt_tokens: 200, completion_tokens: 40, cost_usd: 0.002 }
      })
    );
    expect(flatParsed.sessionId).toBe("sess_flat");
    expect(flatParsed.tokenUsage.inputTokens).toBe(200);
    expect(flatParsed.tokenUsage.outputTokens).toBe(40);
    expect(flatParsed.tokenUsage.costUsd).toBe(0.002);

    expect(parseTirionResultJson("", "Empty fallback").summary).toBe("Empty fallback");
    expect(parseTirionResultJson("not-json-payload").summary).toBe("not-json-payload");

    // Run real Omega SubagentSupervisor against node -e mock Tirion script
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-tirion-sup-"));
    tempDirs.push(root);

    const fakeTirionScript = path.join(root, "fake-tirion.mjs");
    fs.writeFileSync(
      fakeTirionScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const idx = args.indexOf("--result-file");
if (idx !== -1 && args[idx + 1]) {
  fs.writeFileSync(args[idx + 1], JSON.stringify({
    session_id: "sess_mock_99",
    final_text: "Applied safe fix via mock Tirion.",
    usage: { input_tokens: 500, output_tokens: 120, cost_usd: 0.0005 }
  }), "utf8");
}
`,
      "utf8"
    );

    // Wrap node invocation via platform script so command takes tirion CLI args
    const wrapperPath =
      process.platform === "win32"
        ? path.join(root, "fake-tirion.cmd")
        : path.join(root, "fake-tirion.sh");

    if (process.platform === "win32") {
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${fakeTirionScript}" %*\r\n`,
        "utf8"
      );
    } else {
      fs.writeFileSync(
        wrapperPath,
        `#!/usr/bin/env sh\n"${process.execPath}" "${fakeTirionScript}" "$@"\n`,
        { encoding: "utf8", mode: 0o755 }
      );
    }

    const service = new TirionService({
      tirionBin: wrapperPath,
      providerProfile: "google",
      model: "gemini-3.5-flash-lite",
      apiKey: "test-gemini-key",
      timeoutSeconds: 30,
      sessionsStorePath: path.join(root, "sessions.json")
    });

    let capturedPid = 0;
    const outcome = await service.executeTask({
      task,
      worktreePath: root,
      attempt: 1,
      onPidAssigned: (pid) => {
        capturedPid = pid;
      }
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.sessionId).toBe("sess_mock_99");
    expect(outcome.summary).toContain("Applied safe fix");
    expect(capturedPid).toBeGreaterThan(0);

    // Ensure subagent-sessions.json NEVER stores secret API keys on disk!
    const persistedSessions = fs.readFileSync(path.join(root, "sessions.json"), "utf8");
    expect(persistedSessions).not.toContain("test-gemini-key");

    const swept = await service.sweepOrphanedSessions();
    expect(swept).toBe(0);
    service.dispose();
  });
});
