import fs from "node:fs";
import path from "node:path";
import {
  type FileMaintenanceTask,
  type LedgerTaskRecord,
  type RecoveryEvent,
  type ShiftLedger,
  ShiftLedgerSchema,
  type TaskLifecycleStatus
} from "../models/maintenance-task.js";

const LOCKED_FILE_STATUSES = new Set<TaskLifecycleStatus>([
  "PR_OPENED",
  "WAITING_FOR_SONAR",
  "VERIFIED_READY_FOR_MORNING_MERGE"
]);

const TERMINAL_TASK_STATUSES = new Set<TaskLifecycleStatus>([
  "PR_OPENED",
  "WAITING_FOR_SONAR",
  "VERIFIED_READY_FOR_MORNING_MERGE",
  "REJECTED_GUARDRAIL",
  "FAILED_VERIFICATION",
  "SONAR_GATE_FAILED"
]);

export function normalizeRepoFilePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.?\//, "");
}

export class LedgerStore {
  private readonly ledgerPath: string;
  private state: ShiftLedger;

  constructor(options: { runsDir: string; runId: string; targetRepo: string }) {
    const runFolder = path.join(options.runsDir, options.runId);
    fs.mkdirSync(runFolder, { recursive: true });
    this.ledgerPath = path.join(runFolder, "ledger.json");

    if (fs.existsSync(this.ledgerPath)) {
      const raw = JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")) as unknown;
      this.state = ShiftLedgerSchema.parse(raw);
    } else {
      const now = new Date().toISOString();
      this.state = {
        runId: options.runId,
        targetRepo: options.targetRepo,
        startedAt: now,
        updatedAt: now,
        completedCycles: 0,
        recoveryEvents: [],
        tasks: {}
      };
      this.flush();
    }
  }

  getFilePath(): string {
    return this.ledgerPath;
  }

  getSnapshot(): ShiftLedger {
    return structuredClone(this.state);
  }

  private flush(): void {
    this.state.updatedAt = new Date().toISOString();
    const tmpPath = `${this.ledgerPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.ledgerPath);
  }

  ensureTask(task: FileMaintenanceTask): LedgerTaskRecord {
    const existing = this.state.tasks[task.taskId];
    if (existing) {
      return structuredClone(existing);
    }
    const created: LedgerTaskRecord = {
      taskId: task.taskId,
      filePath: normalizeRepoFilePath(task.filePath),
      branchName: task.branchName,
      issueKeys: task.issues.map((i) => i.key),
      issueSummaries: task.issues.map((i) => `[${i.type}/${i.severity}] ${i.rule}: ${i.message}`),
      status: "DISCOVERED",
      attempts: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      updatedAt: new Date().toISOString()
    };
    this.state.tasks[task.taskId] = created;
    this.flush();
    return structuredClone(created);
  }

  updateTask(
    taskId: string,
    patch: Partial<Omit<LedgerTaskRecord, "taskId">>
  ): LedgerTaskRecord {
    const current = this.state.tasks[taskId];
    if (!current) {
      throw new Error(`Unknown taskId in ledger: ${taskId}`);
    }
    const updated: LedgerTaskRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.state.tasks[taskId] = updated;
    this.flush();
    return structuredClone(updated);
  }

  clearTaskActivePid(taskId: string): LedgerTaskRecord {
    const current = this.state.tasks[taskId];
    if (!current) {
      throw new Error(`Unknown taskId in ledger: ${taskId}`);
    }
    const { activeChildPid: _removed, ...rest } = current;
    const updated: LedgerTaskRecord = {
      ...rest,
      updatedAt: new Date().toISOString()
    };
    this.state.tasks[taskId] = updated;
    this.flush();
    return structuredClone(updated);
  }

  incrementCompletedCycles(): number {
    this.state.completedCycles += 1;
    this.flush();
    return this.state.completedCycles;
  }

  recordRecovery(event: Omit<RecoveryEvent, "at">): RecoveryEvent {
    const fullEvent: RecoveryEvent = {
      at: new Date().toISOString(),
      ...event
    };
    this.state.recoveryEvents.push(fullEvent);
    this.flush();
    return fullEvent;
  }

  isFileLocked(filePath: string): boolean {
    const normalized = normalizeRepoFilePath(filePath);
    return Object.values(this.state.tasks).some(
      (record) =>
        normalizeRepoFilePath(record.filePath) === normalized &&
        LOCKED_FILE_STATUSES.has(record.status)
    );
  }

  isIssueTerminal(issueKey: string): boolean {
    return Object.values(this.state.tasks).some(
      (record) =>
        record.issueKeys.includes(issueKey) && TERMINAL_TASK_STATUSES.has(record.status)
    );
  }

  isTaskTerminal(taskId: string): boolean {
    const record = this.state.tasks[taskId];
    return Boolean(record && TERMINAL_TASK_STATUSES.has(record.status));
  }

  findInterruptedTasks(): LedgerTaskRecord[] {
    return Object.values(this.state.tasks)
      .filter((record) => !TERMINAL_TASK_STATUSES.has(record.status))
      .map((record) => structuredClone(record));
  }

  findTasksWaitingForSonar(): LedgerTaskRecord[] {
    return Object.values(this.state.tasks)
      .filter(
        (record) =>
          (record.status === "WAITING_FOR_SONAR" || record.status === "PR_OPENED") &&
          record.prNumber !== undefined
      )
      .map((record) => structuredClone(record));
  }
}
