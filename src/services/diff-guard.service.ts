import { normalizeRepoFilePath } from "../persistence/ledger.store.js";
import type { WorktreeDiffSnapshot } from "./worktree.service.js";

export type DiffViolationCode =
  | "NO_CHANGES_PRODUCED"
  | "TOO_MANY_FILES_CHANGED"
  | "FORBIDDEN_FILE_MODIFIED"
  | "SUPPRESSION_OR_TEST_SKIP_DETECTED";

export interface DiffGuardVerdict {
  readonly ok: boolean;
  readonly code?: DiffViolationCode;
  readonly reason?: string;
}

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /^\.github\//i,
  /(^|\/)sonar-project\.properties$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)package-lock\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)tsconfig(\..+)?\.json$/i,
  /(^|\/)vitest\.config\./i,
  /(^|\/)eslint\.config\./i,
  /(^|\/)\.eslintrc/i,
  /(^|\/)\.env(\..+)?$/i
];

const FORBIDDEN_ADDED_TOKENS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "NOSONAR", regex: /\bNOSONAR\b/i },
  { label: "@ts-ignore", regex: /@ts-ignore\b/ },
  { label: "@ts-expect-error", regex: /@ts-expect-error\b/ },
  { label: "eslint-disable", regex: /\beslint-disable\b/ },
  { label: "test .skip()", regex: /\b(it|test|describe)\.skip\s*\(/ },
  { label: "test .only()", regex: /\b(it|test|describe)\.only\s*\(/ }
];

export function evaluateWorktreeDiff(
  snapshot: WorktreeDiffSnapshot,
  options: { maxFilesChanged: number }
): DiffGuardVerdict {
  if (snapshot.changedFiles.length === 0) {
    return {
      ok: false,
      code: "NO_CHANGES_PRODUCED",
      reason: "Tirion completed without modifying any source or test files."
    };
  }

  if (snapshot.changedFiles.length > options.maxFilesChanged) {
    return {
      ok: false,
      code: "TOO_MANY_FILES_CHANGED",
      reason: `Changed ${snapshot.changedFiles.length} files, exceeding safety limit of ${options.maxFilesChanged}.`
    };
  }

  for (const rawFile of snapshot.changedFiles) {
    const normalized = normalizeRepoFilePath(rawFile);
    for (const forbidden of FORBIDDEN_PATH_PATTERNS) {
      if (forbidden.test(normalized)) {
        return {
          ok: false,
          code: "FORBIDDEN_FILE_MODIFIED",
          reason: `Diff modifies protected configuration/pipeline file: ${normalized}`
        };
      }
    }
  }

  const addedLines = snapshot.diffText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));

  for (const addedLine of addedLines) {
    for (const rule of FORBIDDEN_ADDED_TOKENS) {
      if (rule.regex.test(addedLine)) {
        return {
          ok: false,
          code: "SUPPRESSION_OR_TEST_SKIP_DETECTED",
          reason: `Diff introduces forbidden suppression or skipped test (${rule.label}).`
        };
      }
    }
  }

  return { ok: true };
}
