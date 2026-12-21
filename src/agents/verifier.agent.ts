import { spawnSync } from "node:child_process";
import {
  type DiffGuardVerdict,
  evaluateWorktreeDiff
} from "../services/diff-guard.service.js";
import type { WorktreeDiffSnapshot } from "../services/worktree.service.js";

export interface CommandCheckResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly output: string;
}

export type LocalCommandRunner = (
  cwd: string,
  scriptName: "test" | "build"
) => Promise<CommandCheckResult> | CommandCheckResult;

export function defaultNpmScriptRunner(
  cwd: string,
  scriptName: "test" | "build"
): CommandCheckResult {
  const isWin = process.platform === "win32";
  const executable = isWin
    ? process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe"
    : "/usr/bin/env";
  const args = isWin
    ? ["/d", "/s", "/c", "npm", "run", scriptName]
    : ["npm", "run", scriptName];

  const res = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true
  });

  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  const exitCode = res.status ?? (res.error ? 1 : 0);
  return {
    ok: exitCode === 0 && !res.error,
    exitCode,
    output: res.error ? `${combined}\n${res.error.message}`.trim() : combined
  };
}

export interface LocalVerificationResult {
  readonly ok: boolean;
  readonly failedStage?: "diff-guard" | "test" | "build";
  readonly diffVerdict: DiffGuardVerdict;
  readonly feedback?: string;
}

export class VerifierService {
  private readonly maxFilesChanged: number;
  private readonly runScript: LocalCommandRunner;

  constructor(options: {
    maxFilesChanged: number;
    commandRunner?: LocalCommandRunner;
  }) {
    this.maxFilesChanged = options.maxFilesChanged;
    this.runScript = options.commandRunner ?? defaultNpmScriptRunner;
  }

  async verifyWorktree(
    worktreePath: string,
    diffSnapshot: WorktreeDiffSnapshot
  ): Promise<LocalVerificationResult> {
    const diffVerdict = evaluateWorktreeDiff(diffSnapshot, {
      maxFilesChanged: this.maxFilesChanged
    });
    if (!diffVerdict.ok) {
      return {
        ok: false,
        failedStage: "diff-guard",
        diffVerdict,
        feedback: `Diff guardrail rejected changes (${diffVerdict.code}): ${diffVerdict.reason}`
      };
    }

    const testResult = await this.runScript(worktreePath, "test");
    if (!testResult.ok) {
      return {
        ok: false,
        failedStage: "test",
        diffVerdict,
        feedback: `Unit tests failed (exit ${testResult.exitCode}):\n${testResult.output.slice(-1800)}`
      };
    }

    const buildResult = await this.runScript(worktreePath, "build");
    if (!buildResult.ok) {
      return {
        ok: false,
        failedStage: "build",
        diffVerdict,
        feedback: `TypeScript build failed (exit ${buildResult.exitCode}):\n${buildResult.output.slice(-1800)}`
      };
    }

    return {
      ok: true,
      diffVerdict
    };
  }
}
