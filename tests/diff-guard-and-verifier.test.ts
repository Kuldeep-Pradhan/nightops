import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultNpmScriptRunner, VerifierService } from "../src/agents/verifier.agent.js";
import { evaluateWorktreeDiff } from "../src/services/diff-guard.service.js";

describe("Diff Anti-Cheat Guardrail and VerifierService", () => {
  it("rejects empty diffs, oversized file blasts, forbidden config files, and suppression tokens", () => {
    expect(
      evaluateWorktreeDiff(
        { baseCommitSha: "abc", changedFiles: [], diffText: "" },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("NO_CHANGES_PRODUCED");

    expect(
      evaluateWorktreeDiff(
        {
          baseCommitSha: "abc",
          changedFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
          diffText: "+const x = 1;"
        },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("TOO_MANY_FILES_CHANGED");

    expect(
      evaluateWorktreeDiff(
        {
          baseCommitSha: "abc",
          changedFiles: [".github/workflows/ci.yml"],
          diffText: "+run: echo skip"
        },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("FORBIDDEN_FILE_MODIFIED");

    expect(
      evaluateWorktreeDiff(
        {
          baseCommitSha: "abc",
          changedFiles: ["sonar-project.properties"],
          diffText: "+sonar.exclusions=**/*"
        },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("FORBIDDEN_FILE_MODIFIED");

    expect(
      evaluateWorktreeDiff(
        {
          baseCommitSha: "abc",
          changedFiles: ["src/modules/pricing.ts"],
          diffText: "+const y = 1; // NOSONAR"
        },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("SUPPRESSION_OR_TEST_SKIP_DETECTED");

    expect(
      evaluateWorktreeDiff(
        {
          baseCommitSha: "abc",
          changedFiles: ["tests/pricing.test.ts"],
          diffText: '+it.skip("breaks", () => {});'
        },
        { maxFilesChanged: 4 }
      ).code
    ).toBe("SUPPRESSION_OR_TEST_SKIP_DETECTED");
  });

  it("passes clean source/test diffs and runs test -> build pipeline in VerifierService", async () => {
    const cleanSnap = {
      baseCommitSha: "abc",
      changedFiles: ["src/modules/pricing.ts", "tests/pricing.test.ts"],
      diffText: "--- a/src/modules/pricing.ts\n+++ b/src/modules/pricing.ts\n+return subtotal * 0.1;"
    };

    const failingTestVerifier = new VerifierService({
      maxFilesChanged: 4,
      commandRunner: (_cwd, script) =>
        script === "test"
          ? { ok: false, exitCode: 1, output: "AssertionError: expected 10 to be 12" }
          : { ok: true, exitCode: 0, output: "" }
    });
    const testFail = await failingTestVerifier.verifyWorktree("/tmp/wt", cleanSnap);
    expect(testFail.ok).toBe(false);
    expect(testFail.failedStage).toBe("test");

    const failingBuildVerifier = new VerifierService({
      maxFilesChanged: 4,
      commandRunner: (_cwd, script) =>
        script === "build"
          ? { ok: false, exitCode: 2, output: "TS2322: Type string is not assignable to number" }
          : { ok: true, exitCode: 0, output: "Tests passed" }
    });
    const buildFail = await failingBuildVerifier.verifyWorktree("/tmp/wt", cleanSnap);
    expect(buildFail.ok).toBe(false);
    expect(buildFail.failedStage).toBe("build");

    const passingVerifier = new VerifierService({
      maxFilesChanged: 4,
      commandRunner: () => ({ ok: true, exitCode: 0, output: "OK" })
    });
    const passed = await passingVerifier.verifyWorktree("/tmp/wt", cleanSnap);
    expect(passed.ok).toBe(true);

    const tmpPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-npm-runner-"));
    try {
      fs.writeFileSync(
        path.join(tmpPkgDir, "package.json"),
        JSON.stringify({
          name: "tmp-runner-check",
          version: "1.0.0",
          scripts: {
            test: 'node -e "console.log(\'runner-ok\')"'
          }
        }),
        "utf8"
      );
      const realRun = defaultNpmScriptRunner(tmpPkgDir, "test");
      expect(realRun.ok).toBe(true);
      expect(realRun.output).toContain("runner-ok");
    } finally {
      fs.rmSync(tmpPkgDir, { recursive: true, force: true });
    }
  });
});
