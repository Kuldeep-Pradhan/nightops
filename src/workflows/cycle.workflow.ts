import type { JsonObject } from "@future-agi/omega-core";
import {
  buildPatrolCycleOmegaWorkflow,
  type NightOpsOmegaCrew
} from "../adapters/omega.adapter.js";
import { planFileGroupedTasks } from "../agents/tech-debt.agent.js";
import type { VerifierService } from "../agents/verifier.agent.js";
import type { NightOpsConfig } from "../config/env.js";
import type {
  FileMaintenanceTask,
  SonarIssue,
  TokenUsage
} from "../models/maintenance-task.js";
import { type LedgerStore, normalizeRepoFilePath } from "../persistence/ledger.store.js";
import type { RedactLogger } from "../persistence/redact-logger.js";
import type { GitHubService, OpenNightOpsPrSummary } from "../services/github.service.js";
import type { SonarService } from "../services/sonar.service.js";
import type { TirionRunnerPort } from "../services/tirion.service.js";
import {
  killProcessTree,
  type PreparedWorktree,
  type WorktreeService
} from "../services/worktree.service.js";

export interface CycleDependencies {
  readonly config: NightOpsConfig;
  readonly ledger: LedgerStore;
  readonly logger: RedactLogger;
  readonly sonar: SonarService;
  readonly github: GitHubService;
  readonly worktree: WorktreeService;
  readonly tirion: TirionRunnerPort & { sweepOrphanedSessions?: () => Promise<number> };
  readonly verifier: VerifierService;
  readonly crew: NightOpsOmegaCrew;
  readonly onReportRefresh?: () => Promise<void> | void;
}

export interface CycleSummary {
  readonly cycleNumber: number;
  readonly discoveredIssuesCount: number;
  readonly tasksAttempted: number;
  readonly prsVerifiedOrOpened: number;
  readonly tasksRejectedOrFailed: number;
  readonly waitingSonarResolved: number;
  readonly omegaRunId: string;
}

interface LocalVerificationLoopOutcome {
  readonly verifiedLocally: boolean;
  readonly rejectedByGuardrail: boolean;
  readonly lastTirionSummary: string;
  readonly lastFeedback?: string;
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: Math.round((a.costUsd + b.costUsd) * 1_000_000) / 1_000_000
  };
}

function buildRemoteCloneUrl(config: NightOpsConfig): string | undefined {
  if (!config.targetGithubOwner || !config.targetGithubRepo) {
    return undefined;
  }
  return config.githubToken
    ? `https://x-access-token:${config.githubToken}@github.com/${config.targetGithubOwner}/${config.targetGithubRepo}.git`
    : `https://github.com/${config.targetGithubOwner}/${config.targetGithubRepo}.git`;
}

export async function performStartupCrashRecovery(deps: CycleDependencies): Promise<void> {
  const interrupted = deps.ledger.findInterruptedTasks();
  const snapshot = deps.ledger.getSnapshot();
  const completedCount = Object.values(snapshot.tasks).filter((t) =>
    deps.ledger.isTaskTerminal(t.taskId)
  ).length;

  if (deps.tirion.sweepOrphanedSessions) {
    await deps.tirion.sweepOrphanedSessions();
  }

  if (interrupted.length === 0) {
    deps.worktree.pruneStaleWorktrees();
    return;
  }

  for (const record of interrupted) {
    let reapedPid: number | undefined;
    if (record.activeChildPid) {
      if (killProcessTree(record.activeChildPid)) {
        reapedPid = record.activeChildPid;
      }
      deps.ledger.clearTaskActivePid(record.taskId);
    }

    let cleanedWorktree: string | undefined;
    if (record.worktreePath) {
      deps.worktree.cleanupWorktree(record.worktreePath);
      cleanedWorktree = record.worktreePath;
    }

    deps.ledger.updateTask(record.taskId, { status: "DISCOVERED" });

    const event = deps.ledger.recordRecovery({
      ...(reapedPid !== undefined ? { reapedPid } : {}),
      ...(cleanedWorktree ? { cleanedWorktree } : {}),
      resumedTaskId: record.taskId,
      skippedCompletedCount: completedCount,
      note: `Recovered interrupted task ${record.taskId} (${record.filePath}); skipped ${completedCount} already-completed tasks.`
    });

    deps.logger.warn("crash_recovery.task_restored", event.note, {
      taskId: record.taskId,
      details: {
        reapedPid: reapedPid ?? null,
        cleanedWorktree: cleanedWorktree ?? null,
        skippedCompletedCount: completedCount
      }
    });
  }
}

async function refreshWaitingSonarTasks(
  deps: CycleDependencies,
  cycleNumber: number
): Promise<number> {
  const waitingTasks = deps.ledger.findTasksWaitingForSonar();
  let resolvedCount = 0;

  for (const task of waitingTasks) {
    if (!task.prNumber) {
      continue;
    }
    const gate = await deps.sonar.getPullRequestQualityGate(task.prNumber, task.commitSha);
    if (gate.status === "OK") {
      deps.ledger.updateTask(task.taskId, {
        status: "VERIFIED_READY_FOR_MORNING_MERGE",
        sonarGateStatus: "OK"
      });
      deps.logger.info(
        "sonar.async_gate_passed",
        `PR #${task.prNumber} (${task.filePath}) passed SonarQube Cloud Quality Gate.`,
        { cycle: cycleNumber, taskId: task.taskId }
      );
      resolvedCount += 1;
    } else if (gate.status === "ERROR") {
      const reason = `SonarQube Quality Gate failed (${gate.failedConditions.join(", ") || "ERROR"}).`;
      await deps.github.closeFailedPullRequest(task.prNumber, reason);
      deps.ledger.updateTask(task.taskId, {
        status: "SONAR_GATE_FAILED",
        sonarGateStatus: "ERROR",
        failureReason: reason
      });
      deps.logger.warn(
        "sonar.async_gate_failed",
        `Closed PR #${task.prNumber} (${task.filePath}): ${reason}`,
        { cycle: cycleNumber, taskId: task.taskId }
      );
      resolvedCount += 1;
    }
  }

  return resolvedCount;
}

async function runBoundedTirionLoop(
  deps: CycleDependencies,
  task: FileMaintenanceTask,
  prepared: PreparedWorktree,
  cycleNumber: number
): Promise<LocalVerificationLoopOutcome> {
  let cumulativeUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let lastFeedback: string | undefined;
  let lastTirionSummary = "";
  let lastSessionId: string | undefined;
  let rejectedByGuardrail = false;
  const maxAttempts = 1 + deps.config.maxTirionRetries;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    deps.ledger.updateTask(task.taskId, {
      status: "TIRION_RUNNING",
      attempts: attempt
    });

    const tirionOutcome = await deps.tirion.executeTask({
      task,
      worktreePath: prepared.worktreePath,
      attempt,
      ...(lastFeedback ? { previousFeedback: lastFeedback } : {}),
      onPidAssigned: (pid) => {
        deps.ledger.updateTask(task.taskId, { activeChildPid: pid });
      }
    });

    deps.ledger.clearTaskActivePid(task.taskId);
    cumulativeUsage = addUsage(cumulativeUsage, tirionOutcome.tokenUsage);
    lastTirionSummary = tirionOutcome.summary;
    if (tirionOutcome.sessionId) {
      lastSessionId = tirionOutcome.sessionId;
    }

    deps.ledger.updateTask(task.taskId, {
      status: "TIRION_DONE",
      tirionSummary: lastTirionSummary,
      ...(lastSessionId ? { tirionSessionId: lastSessionId } : {}),
      tokenUsage: cumulativeUsage
    });

    const diffSnapshot = deps.worktree.captureDiff(
      prepared.worktreePath,
      prepared.baseCommitSha
    );

    if (!tirionOutcome.ok && (tirionOutcome.timedOut || diffSnapshot.changedFiles.length === 0)) {
      lastFeedback = `Tirion exited with code ${tirionOutcome.exitCode}: ${tirionOutcome.summary}`;
      deps.logger.warn(
        "tirion.attempt_failed",
        `Attempt ${attempt}/${maxAttempts} failed in Tirion for ${task.filePath}.`,
        { cycle: cycleNumber, taskId: task.taskId, details: { exitCode: tirionOutcome.exitCode } }
      );
      continue;
    }

    if (!tirionOutcome.ok) {
      deps.logger.warn(
        "tirion.nonzero_exit_with_diff",
        `Tirion exited with code ${tirionOutcome.exitCode} after modifying ${diffSnapshot.changedFiles.length} file(s); handing diff to Quality Guardian verifier.`,
        { cycle: cycleNumber, taskId: task.taskId, details: { exitCode: tirionOutcome.exitCode } }
      );
    }

    const verification = await deps.verifier.verifyWorktree(
      prepared.worktreePath,
      diffSnapshot
    );

    if (verification.ok) {
      deps.ledger.updateTask(task.taskId, { status: "VERIFIED_LOCAL" });
      deps.logger.info(
        "verifier.local_passed",
        `Diff guardrail, unit tests, and build passed for ${task.filePath} on attempt ${attempt}.`,
        { cycle: cycleNumber, taskId: task.taskId }
      );
      return {
        verifiedLocally: true,
        rejectedByGuardrail: false,
        lastTirionSummary
      };
    }

    lastFeedback = verification.feedback ?? "Verification failed.";
    rejectedByGuardrail = verification.failedStage === "diff-guard";
    deps.logger.warn(
      "verifier.attempt_rejected",
      `Attempt ${attempt}/${maxAttempts} rejected at stage ${verification.failedStage}: ${lastFeedback}`,
      { cycle: cycleNumber, taskId: task.taskId }
    );
  }

  return {
    verifiedLocally: false,
    rejectedByGuardrail,
    lastTirionSummary,
    ...(lastFeedback ? { lastFeedback } : {})
  };
}

async function publishAndVerifyPullRequest(
  deps: CycleDependencies,
  task: FileMaintenanceTask,
  prepared: PreparedWorktree,
  tirionSummary: string,
  cycleNumber: number,
  authenticatedRemoteUrl?: string
): Promise<"verified_or_opened" | "failed"> {
  const commitMsg = `fix(${task.filePath}): remediate SonarQube findings (${task.issues
    .map((i) => i.rule)
    .join(", ")})`;
  const commitSha = deps.worktree.commitVerifiedChanges(
    prepared.worktreePath,
    prepared.baseCommitSha,
    commitMsg
  );

  deps.worktree.pushBranch(prepared.worktreePath, task.branchName, authenticatedRemoteUrl);

  const prBody = [
    `## NightOps Automated Remediation — \`${task.filePath}\``,
    "",
    "### SonarQube Findings Addressed",
    ...task.issues.map(
      (i) => `- **${i.type} (${i.severity})** \`${i.rule}\` (key \`${i.key}\`): ${i.message}`
    ),
    "",
    "### Tirion Worker Summary",
    tirionSummary || "Applied minimal safe TypeScript fix and unit test coverage.",
    "",
    "### Pre-PR Verification Receipts",
    "- Anti-cheat diff guardrail: **PASSED** (`0` forbidden config edits or suppressions)",
    "- Unit test suite (`npm test`): **PASSED**",
    "- TypeScript build (`npm run build`): **PASSED**"
  ].join("\n");

  const prResult = await deps.github.ensurePullRequest({
    branchName: task.branchName,
    baseBranch: deps.config.targetBaseBranch,
    filePath: task.filePath,
    issueKeys: task.issues.map((i) => i.key),
    title: `[NightOps] Fix SonarQube findings in ${task.filePath}`,
    summaryBody: prBody
  });

  deps.ledger.updateTask(task.taskId, {
    status: "PR_OPENED",
    commitSha,
    prNumber: prResult.prNumber,
    prUrl: prResult.prUrl
  });

  deps.logger.info(
    "github.pr_ensured",
    `${prResult.createdNew ? "Opened" : "Reused existing"} PR #${prResult.prNumber} for ${task.filePath}.`,
    {
      cycle: cycleNumber,
      taskId: task.taskId,
      details: { prNumber: prResult.prNumber, prUrl: prResult.prUrl, commitSha }
    }
  );

  const sonarGate = await deps.sonar.pollPullRequestQualityGate(prResult.prNumber, commitSha, {
    timeoutMs: deps.config.sonarGatePollTimeoutMs,
    intervalMs: deps.config.sonarGatePollIntervalMs
  });

  if (sonarGate.status === "OK") {
    deps.ledger.updateTask(task.taskId, {
      status: "VERIFIED_READY_FOR_MORNING_MERGE",
      sonarGateStatus: "OK"
    });
    deps.logger.info(
      "sonar.pr_gate_passed",
      `PR #${prResult.prNumber} passed SonarQube Cloud Quality Gate (OK).`,
      { cycle: cycleNumber, taskId: task.taskId }
    );
    return "verified_or_opened";
  }

  if (sonarGate.status === "ERROR") {
    const reason = `SonarQube Cloud PR Quality Gate returned ERROR (${
      sonarGate.failedConditions.join(", ") || "failing condition"
    }).`;
    await deps.github.closeFailedPullRequest(prResult.prNumber, reason);
    deps.ledger.updateTask(task.taskId, {
      status: "SONAR_GATE_FAILED",
      sonarGateStatus: "ERROR",
      failureReason: reason
    });
    deps.logger.warn("sonar.pr_gate_failed", `Closed PR #${prResult.prNumber}: ${reason}`, {
      cycle: cycleNumber,
      taskId: task.taskId
    });
    return "failed";
  }

  deps.ledger.updateTask(task.taskId, {
    status: "WAITING_FOR_SONAR",
    sonarGateStatus: "PENDING"
  });
  deps.logger.info(
    "sonar.pr_gate_pending",
    `PR #${prResult.prNumber} queued for SonarQube Cloud CI scan; will confirm in next patrol cycle.`,
    { cycle: cycleNumber, taskId: task.taskId }
  );
  return "verified_or_opened";
}

async function processSingleMaintenanceTask(
  deps: CycleDependencies,
  task: FileMaintenanceTask,
  cycleNumber: number,
  authenticatedRemoteUrl?: string
): Promise<"verified_or_opened" | "failed"> {
  if (deps.ledger.isTaskTerminal(task.taskId)) {
    deps.logger.info(
      "task.skipped_already_completed",
      `Skipping already-completed task ${task.taskId}.`,
      { cycle: cycleNumber, taskId: task.taskId }
    );
    return "verified_or_opened";
  }

  deps.ledger.ensureTask(task);
  deps.logger.info(
    "task.started",
    `Starting remediation for ${task.filePath} (${task.issues.length} SonarQube finding(s)).`,
    {
      cycle: cycleNumber,
      taskId: task.taskId,
      details: { filePath: task.filePath, issueKeys: task.issues.map((i) => i.key) }
    }
  );

  const prepared = deps.worktree.prepareWorktree(task.taskId, task.branchName);
  deps.ledger.updateTask(task.taskId, {
    status: "WORKTREE_READY",
    worktreePath: prepared.worktreePath
  });

  try {
    const loopOutcome = await runBoundedTirionLoop(deps, task, prepared, cycleNumber);
    if (loopOutcome.verifiedLocally) {
      await deps.crew.recordEpisodicLesson(
        `Verified remediation for ${task.filePath} (${task.issues.map((i) => i.rule).join(", ")})`,
        task.issues.map((i) => i.rule)
      );
    } else {
      const finalStatus = loopOutcome.rejectedByGuardrail
        ? "REJECTED_GUARDRAIL"
        : "FAILED_VERIFICATION";
      const reason = loopOutcome.lastFeedback ?? "Exhausted maximum remediation attempts.";
      await deps.crew.recordEpisodicLesson(
        `Rolled back ${task.filePath} (${finalStatus}): ${reason.slice(0, 240)}`,
        [finalStatus]
      );
      deps.ledger.updateTask(task.taskId, {
        status: finalStatus,
        failureReason: reason
      });
      deps.logger.warn(
        "task.rolled_back",
        `Discarded unsafe changes for ${task.filePath}: ${reason}`,
        { cycle: cycleNumber, taskId: task.taskId }
      );
      return "failed";
    }

    return await publishAndVerifyPullRequest(
      deps,
      task,
      prepared,
      loopOutcome.lastTirionSummary,
      cycleNumber,
      authenticatedRemoteUrl
    );
  } finally {
    deps.worktree.cleanupWorktree(prepared.worktreePath);
  }
}

function collectExcludedFilesAndIssues(
  openPrs: readonly OpenNightOpsPrSummary[],
  ledger: LedgerStore
): { lockedFiles: Set<string>; excludedIssueKeys: Set<string> } {
  const lockedFiles = new Set<string>();
  const excludedIssueKeys = new Set<string>();

  for (const pr of openPrs) {
    for (const f of pr.lockedFiles) {
      lockedFiles.add(normalizeRepoFilePath(f));
    }
    for (const k of pr.claimedIssueKeys) {
      excludedIssueKeys.add(k);
    }
  }

  const ledgerSnapshot = ledger.getSnapshot();
  for (const record of Object.values(ledgerSnapshot.tasks)) {
    if (ledger.isFileLocked(record.filePath)) {
      lockedFiles.add(normalizeRepoFilePath(record.filePath));
    }
    if (ledger.isTaskTerminal(record.taskId)) {
      for (const key of record.issueKeys) {
        excludedIssueKeys.add(key);
      }
    }
  }

  return { lockedFiles, excludedIssueKeys };
}

function selectCycleTasks(
  deps: CycleDependencies,
  openIssues: readonly SonarIssue[],
  lockedFiles: Set<string>,
  excludedIssueKeys: ReadonlySet<string>
): FileMaintenanceTask[] {
  const recoveredRecords = deps.ledger
    .findInterruptedTasks()
    .filter((r) => !lockedFiles.has(normalizeRepoFilePath(r.filePath)));

  const plannedTasks: FileMaintenanceTask[] = [];
  for (const rec of recoveredRecords.slice(0, deps.config.maxTasksPerCycle)) {
    const matchingIssues = openIssues.filter(
      (i) => normalizeRepoFilePath(i.filePath) === normalizeRepoFilePath(rec.filePath)
    );
    if (matchingIssues.length > 0) {
      plannedTasks.push({
        taskId: rec.taskId,
        filePath: rec.filePath,
        branchName: rec.branchName,
        issues: matchingIssues,
        priorityScore: 999,
        createdAt: rec.updatedAt
      });
      lockedFiles.add(normalizeRepoFilePath(rec.filePath));
    }
  }

  if (plannedTasks.length < deps.config.maxTasksPerCycle) {
    const fresh = planFileGroupedTasks({
      issues: openIssues,
      lockedFiles,
      excludedIssueKeys,
      maxTasks: deps.config.maxTasksPerCycle - plannedTasks.length
    });
    plannedTasks.push(...fresh);
  }

  return plannedTasks;
}

export async function runSinglePatrolCycle(
  deps: CycleDependencies,
  cycleNumber: number
): Promise<CycleSummary> {
  let summaryHolder: Omit<CycleSummary, "omegaRunId"> = {
    cycleNumber,
    discoveredIssuesCount: 0,
    tasksAttempted: 0,
    prsVerifiedOrOpened: 0,
    tasksRejectedOrFailed: 0,
    waitingSonarResolved: 0
  };

  const remoteCloneUrl = buildRemoteCloneUrl(deps.config);
  let capturedStepError: unknown;
  let plannedTasksForCycle: FileMaintenanceTask[] = [];
  let discoveredCount = 0;
  let waitingResolvedCount = 0;
  let didHydrateCyclePlan = false;

  const hydrateCyclePlanIfNeeded = async (): Promise<void> => {
    if (didHydrateCyclePlan) {
      return;
    }
    deps.worktree.ensureBaseRepository(remoteCloneUrl);
    const openPrs = await deps.github.syncOpenNightOpsPullRequests();
    waitingResolvedCount = await refreshWaitingSonarTasks(deps, cycleNumber);

    const { lockedFiles, excludedIssueKeys } = collectExcludedFilesAndIssues(
      openPrs,
      deps.ledger
    );
    const openIssues = await deps.sonar.fetchOpenIssues(deps.config.targetBaseBranch);
    discoveredCount = openIssues.length;
    plannedTasksForCycle = selectCycleTasks(
      deps,
      openIssues,
      lockedFiles,
      excludedIssueKeys
    );
    didHydrateCyclePlan = true;
  };

  const workflow = buildPatrolCycleOmegaWorkflow({
    crew: deps.crew,
    discoverCycleStep: async (): Promise<JsonObject> => {
      try {
        await hydrateCyclePlanIfNeeded();

        return {
          cycleNumber,
          discoveredIssuesCount: discoveredCount,
          selectedTasks: plannedTasksForCycle.map((t) => ({
            taskId: t.taskId,
            filePath: t.filePath,
            rules: t.issues.map((i) => i.rule)
          }))
        };
      } catch (err) {
        capturedStepError = err;
        throw err;
      }
    },
    executeCycleStep: async (): Promise<JsonObject> => {
      try {
        // Re-hydrate planned tasks if resuming in a fresh OS process after Superstep 1/2 checkpoint
        await hydrateCyclePlanIfNeeded();

        let prsVerifiedOrOpened = 0;
        let tasksRejectedOrFailed = 0;

        for (const task of plannedTasksForCycle) {
          const outcome = await processSingleMaintenanceTask(
            deps,
            task,
            cycleNumber,
            remoteCloneUrl
          );
          if (outcome === "verified_or_opened") {
            prsVerifiedOrOpened += 1;
          } else {
            tasksRejectedOrFailed += 1;
          }
        }

        waitingResolvedCount += await refreshWaitingSonarTasks(deps, cycleNumber);
        deps.ledger.incrementCompletedCycles();
        if (deps.onReportRefresh) {
          await deps.onReportRefresh();
        }

        summaryHolder = {
          cycleNumber,
          discoveredIssuesCount: discoveredCount,
          tasksAttempted: plannedTasksForCycle.length,
          prsVerifiedOrOpened,
          tasksRejectedOrFailed,
          waitingSonarResolved: waitingResolvedCount
        };

        return { ...summaryHolder };
      } catch (err) {
        capturedStepError = err;
        throw err;
      }
    }
  });

  const wfRun = await deps.crew.app.runWorkflow(
    workflow,
    {
      cycleNumber,
      targetRepo: `${deps.config.targetGithubOwner}/${deps.config.targetGithubRepo}`
    },
    {
      threadId: `${deps.ledger.getSnapshot().runId}-cycle-${cycleNumber}`,
      checkpointer: deps.crew.checkpointer,
      onEvent: (ev) => {
        if (ev.kind === "workflow.checkpointed") {
          deps.logger.info(
            "omega.workflow_checkpointed",
            `Saved Omega workflow superstep checkpoint for cycle ${cycleNumber}.`,
            { cycle: cycleNumber }
          );
        }
      }
    }
  );

  if (capturedStepError !== undefined) {
    throw capturedStepError;
  }
  if (wfRun.status === "failed") {
    throw new Error(`Omega patrol cycle workflow ${wfRun.id} ended in failed state.`);
  }

  return {
    ...summaryHolder,
    omegaRunId: wfRun.id
  };
}
