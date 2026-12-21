import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeRepoFilePath } from "../persistence/ledger.store.js";

export interface PreparedWorktree {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseCommitSha: string;
}

export interface WorktreeDiffSnapshot {
  readonly baseCommitSha: string;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
}

export function resolveFixedBinary(candidates: readonly string[], fallback: string): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export const SAFE_SYSTEM_PATH =
  process.platform === "win32"
    ? "C:\\Windows\\System32;C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Program Files\\nodejs"
    : "/usr/local/bin:/usr/bin:/bin";

export function buildNpmExecSpec(
  npmArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec
): { executable: string; args: string[] } {
  if (platform === "win32") {
    return {
      executable: comspec || "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npm", ...npmArgs]
    };
  }
  return {
    executable: "/usr/bin/env",
    args: ["npm", ...npmArgs]
  };
}

const GIT_EXECUTABLE = resolveFixedBinary(
  [
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files\\Git\\bin\\git.exe",
    "/usr/bin/git",
    "/usr/local/bin/git",
    "/opt/homebrew/bin/git"
  ],
  process.platform === "win32" ? "git.exe" : "git"
);

const TASKKILL_EXECUTABLE = "C:\\Windows\\System32\\taskkill.exe";

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killProcessTree(pid: number): boolean {
  if (!isProcessAlive(pid)) {
    return false;
  }
  try {
    if (process.platform === "win32") {
      spawnSync(TASKKILL_EXECUTABLE, ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, PATH: SAFE_SYSTEM_PATH }
      });
      for (let i = 0; i < 15 && isProcessAlive(pid); i += 1) {
        sleepSyncMs(100);
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
    return true;
  } catch {
    return false;
  }
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync(GIT_EXECUTABLE, [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, PATH: SAFE_SYSTEM_PATH }
  }).trim();
}

function unlinkJunctionOrSymlinkSafe(linkPath: string): void {
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    } else if (process.platform === "win32" && stat.isDirectory()) {
      // On Windows NTFS junctions, rmdirSync removes the junction reparse point without deleting target contents
      fs.rmdirSync(linkPath);
    }
  } catch {
    // Link absent
  }
}

export class WorktreeService {
  private readonly baseRepoDir: string;
  private readonly worktreesRootDir: string;
  private readonly baseBranch: string;

  constructor(options: {
    baseRepoDir: string;
    worktreesRootDir: string;
    baseBranch: string;
  }) {
    this.baseRepoDir = path.resolve(options.baseRepoDir);
    this.worktreesRootDir = path.resolve(options.worktreesRootDir);
    this.baseBranch = options.baseBranch;
    fs.mkdirSync(this.worktreesRootDir, { recursive: true });
  }

  ensureBaseRepository(remoteCloneUrl?: string): string {
    const gitDir = path.join(this.baseRepoDir, ".git");
    if (!fs.existsSync(gitDir)) {
      if (!remoteCloneUrl) {
        throw new Error(
          `Base target clone not found at ${this.baseRepoDir} and no remote URL configured.`
        );
      }
      fs.mkdirSync(path.dirname(this.baseRepoDir), { recursive: true });
      execFileSync(
        GIT_EXECUTABLE,
        ["clone", "--branch", this.baseBranch, remoteCloneUrl, this.baseRepoDir],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, PATH: SAFE_SYSTEM_PATH }
        }
      );
    } else if (remoteCloneUrl) {
      try {
        runGit(this.baseRepoDir, ["fetch", "origin", this.baseBranch]);
        runGit(this.baseRepoDir, ["checkout", "-f", this.baseBranch]);
        runGit(this.baseRepoDir, ["reset", "--hard", `origin/${this.baseBranch}`]);
      } catch {
        // Offline / local-only git repo fallback
      }
    }

    const baseNodeModules = path.join(this.baseRepoDir, "node_modules");
    const pkgJson = path.join(this.baseRepoDir, "package.json");
    if (fs.existsSync(pkgJson) && !fs.existsSync(baseNodeModules)) {
      const lockExists = fs.existsSync(path.join(this.baseRepoDir, "package-lock.json"));
      const spec = buildNpmExecSpec([lockExists ? "ci" : "install"]);
      execFileSync(spec.executable, spec.args, {
        cwd: this.baseRepoDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PATH: SAFE_SYSTEM_PATH }
      });
    }

    this.pruneStaleWorktrees();
    return runGit(this.baseRepoDir, ["rev-parse", "HEAD"]);
  }

  pruneStaleWorktrees(): void {
    if (!fs.existsSync(path.join(this.baseRepoDir, ".git"))) {
      return;
    }
    try {
      runGit(this.baseRepoDir, ["worktree", "prune"]);
    } catch {
      // Ignore prune failures on cold init
    }
  }

  private resolveStartPoint(): string {
    try {
      runGit(this.baseRepoDir, ["rev-parse", "--verify", `origin/${this.baseBranch}`]);
      return `origin/${this.baseBranch}`;
    } catch {
      return this.baseBranch;
    }
  }

  prepareWorktree(taskId: string, branchName: string): PreparedWorktree {
    const safeDirName = taskId.replace(/[^a-zA-Z0-9_-]/g, "_");
    let worktreePath = path.join(this.worktreesRootDir, safeDirName);

    if (fs.existsSync(worktreePath)) {
      this.cleanupWorktree(worktreePath);
    }
    if (fs.existsSync(worktreePath)) {
      worktreePath = path.join(this.worktreesRootDir, `${safeDirName}-${Date.now()}`);
    }

    const startPoint = this.resolveStartPoint();
    const baseCommitSha = runGit(this.baseRepoDir, ["rev-parse", startPoint]);

    runGit(this.baseRepoDir, [
      "worktree",
      "add",
      "--force",
      "-B",
      branchName,
      worktreePath,
      startPoint
    ]);

    // Link base node_modules in 0ms without duplicating disk space (Bug-Shield #5)
    const baseNodeModules = path.join(this.baseRepoDir, "node_modules");
    const targetNodeModules = path.join(worktreePath, "node_modules");
    if (fs.existsSync(baseNodeModules) && !fs.existsSync(targetNodeModules)) {
      fs.symlinkSync(
        baseNodeModules,
        targetNodeModules,
        process.platform === "win32" ? "junction" : "dir"
      );
    }

    return {
      worktreePath,
      branchName,
      baseCommitSha
    };
  }

  captureDiff(worktreePath: string, baseCommitSha: string): WorktreeDiffSnapshot {
    // Stage untracked source/test additions (excluding node_modules, .tirion, coverage, dist) as intent-to-add so git diff sees new test files
    const untrackedRaw = runGit(worktreePath, [
      "ls-files",
      "--others",
      "--exclude-standard"
    ]);
    const untrackedFiles = untrackedRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (f) =>
          f.length > 0 &&
          !f.startsWith(".tirion") &&
          !f.startsWith("node_modules") &&
          !f.startsWith("coverage") &&
          !f.startsWith("dist")
      );

    for (const file of untrackedFiles) {
      runGit(worktreePath, ["add", "--intent-to-add", "--", file]);
    }

    const namesRaw = runGit(worktreePath, ["diff", "--name-only", baseCommitSha]);
    const changedFiles = namesRaw
      .split(/\r?\n/)
      .map((f) => normalizeRepoFilePath(f.trim()))
      .filter((f) => f.length > 0 && !f.startsWith(".tirion/"));

    const diffText = runGit(worktreePath, ["diff", baseCommitSha]);

    return {
      baseCommitSha,
      changedFiles,
      diffText
    };
  }

  commitVerifiedChanges(
    worktreePath: string,
    baseCommitSha: string,
    commitMessage: string
  ): string {
    const snapshot = this.captureDiff(worktreePath, baseCommitSha);
    if (snapshot.changedFiles.length === 0) {
      throw new Error("No file changes available to commit in worktree.");
    }

    for (const relPath of snapshot.changedFiles) {
      runGit(worktreePath, ["add", "--", relPath]);
    }

    // Check if staged changes exist beyond any commit Tirion may have created locally
    const stagedNames = runGit(worktreePath, ["diff", "--cached", "--name-only"]);
    if (stagedNames.length > 0) {
      runGit(worktreePath, [
        "-c",
        "user.name=NightOps Bot",
        "-c",
        "user.email=nightops-bot@users.noreply.github.com",
        "commit",
        "-m",
        commitMessage
      ]);
    }

    return runGit(worktreePath, ["rev-parse", "HEAD"]);
  }

  pushBranch(
    worktreePath: string,
    branchName: string,
    authenticatedRemoteUrl?: string
  ): void {
    const remoteTarget = authenticatedRemoteUrl ?? "origin";
    runGit(worktreePath, [
      "push",
      "--force",
      remoteTarget,
      `HEAD:refs/heads/${branchName}`
    ]);
  }

  cleanupWorktree(worktreePath: string): void {
    const resolved = path.resolve(worktreePath);
    const linkedNodeModules = path.join(resolved, "node_modules");
    unlinkJunctionOrSymlinkSafe(linkedNodeModules);

    if (fs.existsSync(path.join(this.baseRepoDir, ".git"))) {
      try {
        runGit(this.baseRepoDir, ["worktree", "remove", "--force", resolved]);
      } catch {
        // Fallback manual cleanup below
      }
    }
    if (fs.existsSync(resolved)) {
      try {
        fs.rmSync(resolved, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 150
        });
      } catch {
        // Stubborn Windows file handle lock; prepareWorktree falls back to a fresh path
      }
    }
    this.pruneStaleWorktrees();
  }
}
