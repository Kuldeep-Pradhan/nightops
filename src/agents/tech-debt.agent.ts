import crypto from "node:crypto";
import type {
  FileMaintenanceTask,
  SonarIssue,
  SonarIssueType,
  SonarSeverity
} from "../models/maintenance-task.js";
import { normalizeRepoFilePath } from "../persistence/ledger.store.js";

const TYPE_WEIGHT: Record<SonarIssueType, number> = {
  VULNERABILITY: 100,
  BUG: 85,
  SECURITY_HOTSPOT: 70,
  CODE_SMELL: 40
};

const SEVERITY_WEIGHT: Record<SonarSeverity, number> = {
  BLOCKER: 50,
  CRITICAL: 40,
  MAJOR: 25,
  MINOR: 10,
  INFO: 5
};

export function scoreSonarIssue(issue: SonarIssue): number {
  return TYPE_WEIGHT[issue.type] + SEVERITY_WEIGHT[issue.severity];
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function buildDeterministicTaskId(filePath: string, issueKeys: readonly string[]): string {
  const normalized = normalizeRepoFilePath(filePath);
  const withoutExt = normalized.includes(".")
    ? normalized.slice(0, normalized.lastIndexOf("."))
    : normalized;
  const rawSlug = withoutExt
    .replace(/^src\//, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .toLowerCase();
  const slug = trimHyphens(rawSlug).slice(0, 32);
  const orderedKeys = [...issueKeys].sort((a, b) => a.localeCompare(b));
  const digest = crypto
    .createHash("sha256")
    .update(`${normalized}::${orderedKeys.join(",")}`)
    .digest("hex")
    .slice(0, 8);
  return `task-${slug || "file"}-${digest}`;
}

export interface PlanMaintenanceTasksInput {
  readonly issues: readonly SonarIssue[];
  readonly lockedFiles: ReadonlySet<string>;
  readonly excludedIssueKeys: ReadonlySet<string>;
  readonly maxTasks: number;
}

export function planFileGroupedTasks(
  input: PlanMaintenanceTasksInput
): FileMaintenanceTask[] {
  const groupedByFile = new Map<string, SonarIssue[]>();

  for (const issue of input.issues) {
    const normalizedFile = normalizeRepoFilePath(issue.filePath);
    if (!normalizedFile.startsWith("src/")) {
      continue;
    }
    if (input.lockedFiles.has(normalizedFile)) {
      continue;
    }
    if (input.excludedIssueKeys.has(issue.key)) {
      continue;
    }

    const bucket = groupedByFile.get(normalizedFile) ?? [];
    bucket.push({ ...issue, filePath: normalizedFile });
    groupedByFile.set(normalizedFile, bucket);
  }

  const candidates: FileMaintenanceTask[] = [];
  const nowIso = new Date().toISOString();

  for (const [filePath, fileIssues] of groupedByFile.entries()) {
    const sortedIssues = [...fileIssues].sort(
      (a, b) => scoreSonarIssue(b) - scoreSonarIssue(a) || a.key.localeCompare(b.key)
    );
    const priorityScore = sortedIssues.reduce((sum, i) => sum + scoreSonarIssue(i), 0);
    const taskId = buildDeterministicTaskId(
      filePath,
      sortedIssues.map((i) => i.key)
    );
    candidates.push({
      taskId,
      filePath,
      branchName: `nightops/${taskId}`,
      issues: sortedIssues,
      priorityScore,
      createdAt: nowIso
    });
  }

  candidates.sort(
    (a, b) => b.priorityScore - a.priorityScore || a.filePath.localeCompare(b.filePath)
  );

  return candidates.slice(0, Math.max(0, input.maxTasks));
}
