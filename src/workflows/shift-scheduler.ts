import {
  type CycleDependencies,
  type CycleSummary,
  performStartupCrashRecovery,
  runSinglePatrolCycle
} from "./cycle.workflow.js";

export interface ShiftRunOptions {
  readonly once?: boolean;
  readonly shiftHours?: number;
  readonly cycleIntervalMs?: number;
  readonly maxCycles?: number;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly onShiftComplete?: () => Promise<void> | void;
}

export interface ShiftRunResult {
  readonly runId: string;
  readonly cyclesExecuted: number;
  readonly summaries: readonly CycleSummary[];
}

export function isRateLimitOrTransientError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(429|502|503|504|rate limit|secondary rate limit|abuse detection|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed)\b/i.test(
    msg
  );
}

export function isFatalAuthenticationError(error: unknown): boolean {
  if (isRateLimitOrTransientError(error)) {
    return false;
  }
  const status =
    error !== null && typeof error === "object" && "status" in error
      ? Number((error as { status?: unknown }).status)
      : Number.NaN;
  if (status === 401) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(HTTP 401|status 401|Bad credentials|Unauthorized|API key not valid|authentication failed)\b/i.test(
    msg
  );
}

export async function runNightShift(
  deps: CycleDependencies,
  options: ShiftRunOptions = {}
): Promise<ShiftRunResult> {
  const now = options.nowFn ?? (() => Date.now());
  const sleep =
    options.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const shiftHours = options.shiftHours ?? deps.config.shiftHours;
  const cycleIntervalMs =
    options.cycleIntervalMs ?? deps.config.cycleIntervalMinutes * 60 * 1000;
  const runId = deps.ledger.getSnapshot().runId;

  const shiftStartMs = now();
  const shiftDeadlineMs = shiftStartMs + shiftHours * 60 * 60 * 1000;

  deps.logger.info(
    "shift.started",
    `NightOps shift ${runId} started (${
      options.once ? "single-cycle mode" : `${shiftHours}h continuous shift`
    }).`,
    {
      details: {
        shiftHours,
        cycleIntervalMs,
        targetRepo: `${deps.config.targetGithubOwner}/${deps.config.targetGithubRepo}`
      }
    }
  );

  await performStartupCrashRecovery(deps);

  const summaries: CycleSummary[] = [];
  let consecutiveTransientErrors = 0;
  let cycleNumber = deps.ledger.getSnapshot().completedCycles + 1;

  while (true) {
    const cycleStartMs = now();
    deps.logger.info("cycle.started", `Starting patrol cycle #${cycleNumber}.`, {
      cycle: cycleNumber
    });

    try {
      const summary = await runSinglePatrolCycle(deps, cycleNumber);
      summaries.push(summary);
      consecutiveTransientErrors = 0;

      deps.logger.info(
        "cycle.completed",
        `Cycle #${cycleNumber} finished: attempted=${summary.tasksAttempted}, verifiedOrOpened=${summary.prsVerifiedOrOpened}, rejected=${summary.tasksRejectedOrFailed}.`,
        { cycle: cycleNumber, details: { ...summary } }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isFatalAuthenticationError(err) && summaries.length === 0) {
        deps.logger.error(
          "shift.auth_failure",
          `Fatal authentication error on cycle #${cycleNumber} (${message}). Refresh GITHUB_TOKEN / SONAR_TOKEN in .env before starting the shift.`,
          { cycle: cycleNumber }
        );
        throw err;
      }
      if (isRateLimitOrTransientError(err) || isFatalAuthenticationError(err)) {
        consecutiveTransientErrors += 1;
        const backoffMs = Math.min(300_000, 30_000 * 2 ** (consecutiveTransientErrors - 1));
        deps.logger.warn(
          "cycle.transient_error_backoff",
          `Cycle #${cycleNumber} hit transient error (${message}). Backing off ${Math.round(
            backoffMs / 1000
          )}s without terminating shift.`,
          { cycle: cycleNumber }
        );
        if (!options.once && now() + backoffMs < shiftDeadlineMs) {
          await sleep(backoffMs);
        }
      } else {
        deps.logger.error(
          "cycle.fault_isolated",
          `Cycle #${cycleNumber} isolated unexpected error (${message}); continuing shift schedule.`,
          { cycle: cycleNumber }
        );
      }
    }

    if (options.once) {
      break;
    }
    if (options.maxCycles !== undefined && summaries.length >= options.maxCycles) {
      break;
    }

    const currentMs = now();
    if (currentMs >= shiftDeadlineMs) {
      break;
    }

    const elapsedInCycle = Math.max(0, currentMs - cycleStartMs);
    const remainingUntilNextCycle = Math.max(1000, cycleIntervalMs - elapsedInCycle);
    const remainingInShift = Math.max(0, shiftDeadlineMs - currentMs);
    const waitMs = Math.min(remainingUntilNextCycle, remainingInShift);

    if (waitMs > 0 && currentMs + waitMs <= shiftDeadlineMs) {
      deps.logger.info(
        "shift.pacing_wait",
        `Cycle #${cycleNumber} complete; sleeping ${Math.round(
          waitMs / 1000
        )}s until next patrol cycle.`,
        { cycle: cycleNumber }
      );
      await sleep(waitMs);
    }

    if (now() >= shiftDeadlineMs) {
      break;
    }
    cycleNumber += 1;
  }

  if (deps.onReportRefresh) {
    await deps.onReportRefresh();
  }
  if (options.onShiftComplete) {
    await options.onShiftComplete();
  }

  const totalElapsedMin = Math.round(((now() - shiftStartMs) / 60_000) * 10) / 10;
  deps.logger.info(
    "shift.completed",
    `NightOps shift ${runId} completed cleanly after ${summaries.length} cycle(s) (${totalElapsedMin} min).`,
    { details: { cyclesExecuted: summaries.length, totalElapsedMin } }
  );

  return {
    runId,
    cyclesExecuted: summaries.length,
    summaries
  };
}
