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
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true
      });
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
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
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
      execFileSync("git", ["clone", "--branch", this.baseBranch, remoteCloneUrl, this.baseRepoDir], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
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
      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
      const lockExists = fs.existsSync(path.join(this.baseRepoDir, "package-lock.json"));
      execFileSync(npmCmd, [lockExists ? "ci" : "install"], {
        cwd: this.baseRepoDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32"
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
    const worktreePath = path.join(this.worktreesRootDir, safeDirName);

    if (fs.existsSync(worktreePath)) {
      this.cleanupWorktree(worktreePath);
    }

    const startPoint = this.resolveStartPoint();
    const baseCommitSha = runGit(this.baseRepoDir, ["rev-parse", startPoint]);

    runGit(this.baseRepoDir, [
      "worktree",
      "add",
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
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    this.pruneStaleWorktrees();
  }
}
