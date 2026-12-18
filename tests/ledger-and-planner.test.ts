import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planFileGroupedTasks } from "../src/agents/tech-debt.agent.js";
import type { SonarIssue } from "../src/models/maintenance-task.js";
import { LedgerStore, normalizeRepoFilePath } from "../src/persistence/ledger.store.js";

describe("LedgerStore durability and file-grouped task planning", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const sampleIssues: SonarIssue[] = [
    {
      key: "ISS-SMELL-1",
      rule: "typescript:S1854",
      severity: "MINOR",
      type: "CODE_SMELL",
      component: "proj:src/modules/loyalty.ts",
      filePath: "src\\modules\\loyalty.ts",
      line: 4,
      message: "Remove useless assignment"
    },
    {
      key: "ISS-BUG-1",
      rule: "typescript:S1862",
      severity: "CRITICAL",
      type: "BUG",
      component: "proj:src/modules/pricing.ts",
      filePath: "src/modules/pricing.ts",
      line: 11,
      message: "Duplicate condition in else-if"
    },
    {
      key: "ISS-BUG-2",
      rule: "typescript:S1764",
      severity: "MAJOR",
      type: "BUG",
      component: "proj:src/modules/pricing.ts",
      filePath: "./src/modules/pricing.ts",
      line: 18,
      message: "Identical expressions on both sides"
    },
    {
      key: "ISS-NON-SRC",
      rule: "typescript:S100",
      severity: "MINOR",
      type: "CODE_SMELL",
      component: "proj:scripts/build.ts",
      filePath: "scripts/build.ts",
      message: "Outside src/"
    }
  ];

  it("groups issues by normalized file path, prioritizes bugs over smells, and honors file locks", () => {
    expect(normalizeRepoFilePath(".\\src\\modules\\pricing.ts")).toBe("src/modules/pricing.ts");

    const tasks = planFileGroupedTasks({
      issues: sampleIssues,
      lockedFiles: new Set(),
      excludedIssueKeys: new Set(),
      maxTasks: 5
    });

    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.filePath).toBe("src/modules/pricing.ts");
    expect(tasks[0]?.issues).toHaveLength(2);
    expect(tasks[1]?.filePath).toBe("src/modules/loyalty.ts");

    const filtered = planFileGroupedTasks({
      issues: sampleIssues,
      lockedFiles: new Set(["src/modules/pricing.ts"]),
      excludedIssueKeys: new Set(["ISS-SMELL-1"]),
      maxTasks: 5
    });
    expect(filtered).toHaveLength(0);
  });

  it("persists task transitions atomically across restarts and tracks locks and PIDs", () => {
    const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-ledger-test-"));
    tempDirs.push(runsDir);

    const [pricingTask] = planFileGroupedTasks({
      issues: sampleIssues,
      lockedFiles: new Set(),
      excludedIssueKeys: new Set(),
      maxTasks: 1
    });
    expect(pricingTask).toBeDefined();

    const store1 = new LedgerStore({
      runsDir,
      runId: "shift-atomic",
      targetRepo: "kuldeep/nightops-target-app"
    });
    store1.ensureTask(pricingTask!);
    store1.updateTask(pricingTask!.taskId, {
      status: "TIRION_RUNNING",
      activeChildPid: 999999
    });
    expect(store1.findInterruptedTasks()).toHaveLength(1);

    // Reload from disk to simulate new process after crash
    const store2 = new LedgerStore({
      runsDir,
      runId: "shift-atomic",
      targetRepo: "kuldeep/nightops-target-app"
    });
    expect(store2.findInterruptedTasks()[0]?.activeChildPid).toBe(999999);

    store2.clearTaskActivePid(pricingTask!.taskId);
    store2.updateTask(pricingTask!.taskId, {
      status: "WAITING_FOR_SONAR",
      prNumber: 7,
      prUrl: "https://github.com/kuldeep/nightops-target-app/pull/7"
    });

    expect(store2.isFileLocked("src/modules/pricing.ts")).toBe(true);
    expect(store2.isIssueTerminal("ISS-BUG-1")).toBe(true);
    expect(store2.findTasksWaitingForSonar()).toHaveLength(1);
    expect(store2.incrementCompletedCycles()).toBe(1);
  });
});
