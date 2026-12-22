import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectKnownSecrets, loadConfig } from "../src/config/env.js";
import { parseCliArgs } from "../src/index.js";
import { RedactLogger, redactText, redactUnknown } from "../src/persistence/redact-logger.js";

describe("env configuration and secret-redacting logger", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bridges GEMINI_API_KEY and falls back to echo model when no API key is set", () => {
    const offlineCfg = loadConfig({
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      TARGET_GITHUB_OWNER: "acme"
    });
    expect(offlineCfg.omegaModel).toBe("echo");
    expect(offlineCfg.targetGithubOwner).toBe("acme");

    const liveCfg = loadConfig({
      GEMINI_API_KEY: "AIzaSyFakeSecretKeyForTesting0123456789",
      GITHUB_TOKEN: "ghp_1234567890abcdefghijklmnop",
      SONAR_TOKEN: "squ_0123456789abcdef0123456789abcdef"
    });
    expect(liveCfg.omegaModel).toBe("google:gemini-3.5-flash-lite");
    const secrets = collectKnownSecrets(liveCfg);
    expect(secrets).toHaveLength(3);
  });

  it("parses CLI flags cleanly", () => {
    const parsed = parseCliArgs([
      "--run-id",
      "shift-42",
      "--once",
      "--resume",
      "--shift-hours",
      "6.5",
      "--env-file",
      ".env.billing"
    ]);
    expect(parsed).toEqual({
      runId: "shift-42",
      once: true,
      resume: true,
      shiftHours: 6.5,
      envFile: ".env.billing"
    });

    const autoNamed = parseCliArgs([]);
    expect(autoNamed.runId.startsWith("nightshift-")).toBe(true);
    expect(autoNamed.once).toBe(false);
  });

  it("redacts known secrets, token patterns, and sensitive object keys in JSONL logs", () => {
    const customSecret = "my-ultra-secret-webhook-998877";
    const sample = `Auth Bearer ghp_abcdefghijklmnopqrstuvwxyz123456 and AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6 and AQ.AbCdEfGhIjKlMnOpQrStUvWxYz012345 and https://x-access-token:superSecretGitTok@github.com/acme/repo.git and ${customSecret}`;
    const cleaned = redactText(sample, [customSecret]);
    expect(cleaned).not.toContain("ghp_");
    expect(cleaned).not.toContain("AIzaSy");
    expect(cleaned).not.toContain("AQ.AbCd");
    expect(cleaned).not.toContain("superSecretGitTok");
    expect(cleaned).toContain("https://x-access-token:[REDACTED]@github.com");
    expect(cleaned).not.toContain(customSecret);
    expect(cleaned).toContain("Bearer [REDACTED]");

    const nested = redactUnknown(
      {
        githubToken: "secret123",
        apiKey: "secret456",
        tokenUsage: { inputTokens: 120, outputTokens: 45 },
        notes: [`squ_11223344556677889900aabbccddeeff`]
      },
      []
    ) as Record<string, unknown>;

    expect(nested.githubToken).toBe("[REDACTED]");
    expect(nested.apiKey).toBe("[REDACTED]");
    expect(nested.tokenUsage).toEqual({ inputTokens: 120, outputTokens: 45 });
    expect((nested.notes as string[])[0]).toBe("[REDACTED]");

    const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-log-test-"));
    tempDirs.push(tmpRuns);

    const logger = new RedactLogger({
      runsDir: tmpRuns,
      runId: "run-01",
      knownSecrets: [customSecret],
      silentConsole: true
    });
    logger.info("test.info", `Using ${customSecret}`, {
      cycle: 1,
      taskId: "task-1",
      details: { sonarToken: "squ_11223344556677889900aabbccddeeff" }
    });
    logger.warn("test.warn", "Warn message");
    logger.error("test.err", "Error message");

    const entries = logger.readAll();
    expect(entries).toHaveLength(3);
    const rawOnDisk = fs.readFileSync(logger.getFilePath(), "utf8");
    expect(rawOnDisk).not.toContain(customSecret);
    expect(rawOnDisk).not.toContain("squ_");
    const plainOnDisk = fs.readFileSync(logger.getPlainLogFilePath(), "utf8");
    expect(plainOnDisk).toContain("[INFO] [test.info]");
    expect(plainOnDisk).not.toContain(customSecret);
  });
});
