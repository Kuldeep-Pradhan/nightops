import { z } from "zod";

export const SonarIssueTypeSchema = z.enum([
  "BUG",
  "VULNERABILITY",
  "SECURITY_HOTSPOT",
  "CODE_SMELL"
]);
export type SonarIssueType = z.infer<typeof SonarIssueTypeSchema>;

export const SonarSeveritySchema = z.enum([
  "BLOCKER",
  "CRITICAL",
  "MAJOR",
  "MINOR",
  "INFO"
]);
export type SonarSeverity = z.infer<typeof SonarSeveritySchema>;

export const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  severity: SonarSeveritySchema,
  type: SonarIssueTypeSchema,
  component: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string().min(1)
});
export type SonarIssue = z.infer<typeof SonarIssueSchema>;

export const FileMaintenanceTaskSchema = z.object({
  taskId: z.string().min(1),
  filePath: z.string().min(1),
  branchName: z.string().min(1),
  issues: z.array(SonarIssueSchema).min(1),
  priorityScore: z.number().nonnegative(),
  createdAt: z.string().min(1)
});
export type FileMaintenanceTask = z.infer<typeof FileMaintenanceTaskSchema>;

export const TaskLifecycleStatusSchema = z.enum([
  "DISCOVERED",
  "WORKTREE_READY",
  "TIRION_RUNNING",
  "TIRION_DONE",
  "VERIFIED_LOCAL",
  "PR_OPENED",
  "WAITING_FOR_SONAR",
  "VERIFIED_READY_FOR_MORNING_MERGE",
  "REJECTED_GUARDRAIL",
  "FAILED_VERIFICATION",
  "SONAR_GATE_FAILED"
]);
export type TaskLifecycleStatus = z.infer<typeof TaskLifecycleStatusSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0)
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const LedgerTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  filePath: z.string().min(1),
  branchName: z.string().min(1),
  issueKeys: z.array(z.string().min(1)),
  issueSummaries: z.array(z.string()),
  status: TaskLifecycleStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  worktreePath: z.string().optional(),
  activeChildPid: z.number().int().positive().optional(),
  tirionSessionId: z.string().optional(),
  tirionSummary: z.string().optional(),
  commitSha: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().optional(),
  sonarGateStatus: z.enum(["OK", "ERROR", "WARN", "NONE", "PENDING"]).optional(),
  tokenUsage: TokenUsageSchema.default({ inputTokens: 0, outputTokens: 0, costUsd: 0 }),
  failureReason: z.string().optional(),
  updatedAt: z.string().min(1)
});
export type LedgerTaskRecord = z.infer<typeof LedgerTaskRecordSchema>;

export const RecoveryEventSchema = z.object({
  at: z.string().min(1),
  reapedPid: z.number().int().positive().optional(),
  cleanedWorktree: z.string().optional(),
  resumedTaskId: z.string().optional(),
  skippedCompletedCount: z.number().int().nonnegative(),
  note: z.string().min(1)
});
export type RecoveryEvent = z.infer<typeof RecoveryEventSchema>;

export const ShiftLedgerSchema = z.object({
  runId: z.string().min(1),
  targetRepo: z.string().min(1),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedCycles: z.number().int().nonnegative().default(0),
  recoveryEvents: z.array(RecoveryEventSchema).default([]),
  tasks: z.record(z.string(), LedgerTaskRecordSchema).default({})
});
export type ShiftLedger = z.infer<typeof ShiftLedgerSchema>;

export interface TirionExecutionOutcome {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly sessionId?: string;
  readonly summary: string;
  readonly tokenUsage: TokenUsage;
  readonly timedOut: boolean;
}
