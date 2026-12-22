import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  FileSubagentSessionStore,
  SubagentSupervisor
} from "@future-agi/omega-core/subagents";
import type {
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand
} from "@future-agi/omega-core";
import type {
  FileMaintenanceTask,
  TirionExecutionOutcome,
  TokenUsage
} from "../models/maintenance-task.js";

export interface TirionRunRequest {
  readonly task: FileMaintenanceTask;
  readonly worktreePath: string;
  readonly attempt: number;
  readonly previousFeedback?: string;
  readonly onPidAssigned?: (pid: number) => void;
}

export interface TirionRunnerPort {
  executeTask(request: TirionRunRequest): Promise<TirionExecutionOutcome>;
}

export function buildTirionPrompt(request: TirionRunRequest): string {
  const issueLines = request.task.issues
    .map(
      (issue, idx) =>
        `${idx + 1}. [${issue.type} / ${issue.severity}] Rule ${issue.rule}${
          issue.line ? ` (line ${issue.line})` : ""
        }: ${issue.message}`
    )
    .join("\n");

  const retryBlock = request.previousFeedback
    ? [
        "",
        "PREVIOUS ATTEMPT FAILED VERIFICATION — FIX THIS ERROR:",
        request.previousFeedback.slice(0, 2000)
      ].join("\n")
    : "";

  return [
    "You are NightOps Coding Worker operating inside an isolated Node.js TypeScript git worktree.",
    `Target file to remediate: ${request.task.filePath}`,
    "",
    "Assigned SonarQube findings in this file:",
    issueLines,
    retryBlock,
    "",
    "Strict Engineering Requirements:",
    `1. Inspect ${request.task.filePath} and existing tests under tests/.`,
    "2. Implement the smallest, safest, idiomatic TypeScript fix that resolves every listed SonarQube finding while preserving intended domain behavior.",
    "3. Add or update focused unit tests in tests/ covering the fixed behavior and edge cases.",
    "4. Verify TypeScript compilation using `node ./node_modules/typescript/bin/tsc --noEmit` ONLY. Do NOT run `npm`, `npx`, or `vitest` inside your restricted workspace sandbox — the external NightOps Quality Guardian verifier automatically runs `npm test` and `npm run build` immediately after you finish.",
    "5. NEVER add `// NOSONAR`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `.skip(`, or `.only(`.",
    "6. NEVER modify `.github/`, `sonar-project.properties`, `package.json`, or `tsconfig.json`.",
    "7. Do NOT run `git commit` or `git push`.",
    "8. Reply with a concise 2-4 sentence summary of the root cause, the fix applied, and tests added."
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function cleanTirionSummaryText(text: string): string {
  return text
    .replace(/Tirion runtime access rules revision \d+, not written by the user:[\s\S]*$/i, "")
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function pickFirstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickFirstPositiveNumber(
  records: readonly Record<string, unknown>[],
  keys: readonly string[]
): number {
  for (const rec of records) {
    for (const key of keys) {
      const num = Number(rec[key]);
      if (Number.isFinite(num) && num > 0) {
        return num;
      }
    }
  }
  return 0;
}

export function parseTirionResultJson(rawText: string, fallbackSummary = ""): {
  sessionId?: string;
  summary: string;
  tokenUsage: TokenUsage;
} {
  const defaultUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { summary: fallbackSummary || "No output returned by Tirion.", tokenUsage: defaultUsage };
  }

  try {
    const parsed = asRecord(JSON.parse(trimmed));
    const sessionId = pickFirstString(parsed, ["session_id", "sessionId"]);
    const rawSummary =
      pickFirstString(parsed, ["final_text", "finalText", "summary"]) ??
      (fallbackSummary || trimmed.slice(0, 600));
    const summary = cleanTirionSummaryText(rawSummary) || fallbackSummary || "Completed task.";

    const rootUsage = asRecord(parsed.usage);
    const nestedUsage = asRecord(rootUsage.session ?? rootUsage.turn ?? rootUsage);
    const sources = [nestedUsage, rootUsage];

    const inputTokens = Math.floor(
      pickFirstPositiveNumber(sources, ["input_tokens", "inputTokens", "prompt_tokens"])
    );
    const outputTokens = Math.floor(
      pickFirstPositiveNumber(sources, ["output_tokens", "outputTokens", "completion_tokens"])
    );
    const usdMicros = pickFirstPositiveNumber(sources, ["estimated_usd_micros"]);
    const costUsd =
      usdMicros > 0
        ? usdMicros / 1_000_000
        : pickFirstPositiveNumber(sources, ["cost_usd", "costUsd", "total_cost_usd"]);

    return {
      ...(sessionId ? { sessionId } : {}),
      summary,
      tokenUsage: {
        inputTokens,
        outputTokens,
        costUsd
      }
    };
  } catch {
    return {
      summary: cleanTirionSummaryText(fallbackSummary || trimmed.slice(0, 600)),
      tokenUsage: defaultUsage
    };
  }
}

export class TirionService implements TirionRunnerPort {
  private readonly tirionBin: string;
  private readonly providerProfile: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutSeconds: number;
  private readonly supervisor: SubagentSupervisor;
  private readonly tempDir: string;
  private readonly mcpConfigJson?: string;

  constructor(options: {
    tirionBin: string;
    providerProfile: string;
    model: string;
    apiKey: string;
    timeoutSeconds: number;
    sessionsStorePath: string;
    mcpConfigJson?: string;
  }) {
    this.tirionBin = options.tirionBin;
    this.providerProfile = options.providerProfile;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.timeoutSeconds = options.timeoutSeconds;
    this.mcpConfigJson = options.mcpConfigJson;
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightops-tirion-"));

    fs.mkdirSync(path.dirname(options.sessionsStorePath), { recursive: true });
    const store = new FileSubagentSessionStore(options.sessionsStorePath);
    const runner = new CommandSubagentRunner({
      defaultTimeoutMs: (options.timeoutSeconds + 30) * 1000,
      previewChars: 2000
    });
    this.supervisor = new SubagentSupervisor({
      runner,
      store,
      supervisorId: "nightops-tirion-supervisor",
      maxDepth: 2,
      maxConcurrent: 2
    });
  }

  async sweepOrphanedSessions(): Promise<number> {
    const swept = await this.supervisor.sweepStaleSessions(
      "NightOps startup crash-recovery sweep"
    );
    return swept.length;
  }

  dispose(): void {
    this.supervisor.dispose();
  }

  private buildChildEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, val] of Object.entries(process.env)) {
      if (typeof val === "string") {
        env[key] = val;
      }
    }
    if (this.apiKey) {
      env.GEMINI_API_KEY = this.apiKey;
      env.GOOGLE_API_KEY = this.apiKey;
      env.TIRION_GOOGLE_KEY = this.apiKey;
    }
    return env;
  }

  private buildCliArgs(
    worktreePath: string,
    promptFilePath: string,
    resultFilePath: string
  ): string[] {
    const args: string[] = [
      "--in-process",
      "--cd",
      worktreePath,
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "auto-approve-ask",
      "--no-subagents",
      "--no-memory-auto-save",
      "--ephemeral",
      "--max-model-requests",
      "25",
      "--timeout",
      String(this.timeoutSeconds),
      "--format",
      "result-json",
      "--result-file",
      resultFilePath
    ];

    if (this.providerProfile) {
      args.push("--build-provider-profile", this.providerProfile);
    }
    if (this.model) {
      args.push("--build-base-model", this.model);
    }
    if (this.mcpConfigJson) {
      args.push("--mcp-config", this.mcpConfigJson);
    }

    args.push("--prompt", `@${promptFilePath}`);
    return args;
  }

  async executeTask(request: TirionRunRequest): Promise<TirionExecutionOutcome> {
    const stamp = `${request.task.taskId}-a${request.attempt}-${Date.now()}`;
    const promptFilePath = path.join(this.tempDir, `${stamp}-prompt.md`);
    const resultFilePath = path.join(this.tempDir, `${stamp}-result.json`);
    const promptText = buildTirionPrompt(request);
    fs.writeFileSync(promptFilePath, promptText, "utf8");

    const args = this.buildCliArgs(request.worktreePath, promptFilePath, resultFilePath);
    const childEnv = this.buildChildEnv();

    const profile = createShellSubagentProfile({
      id: `tirion-${request.task.taskId}`,
      name: "Tirion Headless Coding Worker",
      runtime: "code-agent",
      command: this.tirionBin,
      args,
      cwd: request.worktreePath,
      timeoutMs: (this.timeoutSeconds + 30) * 1000,
      description: `Fix SonarQube issues in ${request.task.filePath}`
    });

    // Bridge custom PID-capturing Sandbox into Omega's SubagentSupervisor so Omega records full session evidence while LedgerStore records the live OS PID for SIGKILL recovery!
    const pidCapturingSandbox: Sandbox = {
      mode: "local",
      readFile: async (p: string) =>
        fs.promises.readFile(path.resolve(request.worktreePath, p), "utf8"),
      writeFile: async (p: string, c: string) => {
        await fs.promises.writeFile(path.resolve(request.worktreePath, p), c, "utf8");
      },
      listFiles: async (p: string) =>
        fs.promises.readdir(path.resolve(request.worktreePath, p)),
      run: async (cmdSpec: SandboxRunCommand): Promise<SandboxCommandResult> =>
        new Promise((resolve) => {
          const isCmdScript =
            process.platform === "win32" && /\.(cmd|bat)$/i.test(cmdSpec.command);
          const child = spawn(cmdSpec.command, [...(cmdSpec.args ?? [])], {
            cwd: cmdSpec.cwd
              ? path.resolve(request.worktreePath, cmdSpec.cwd)
              : request.worktreePath,
            env: { ...childEnv, ...(cmdSpec.env ?? {}) },
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
            shell: isCmdScript,
            windowsHide: true
          });

          if (child.pid && request.onPidAssigned) {
            request.onPidAssigned(child.pid);
          }

          let stdout = "";
          let stderr = "";
          let timedOut = false;

          const effectiveTimeout =
            cmdSpec.timeoutMs && cmdSpec.timeoutMs > 0
              ? cmdSpec.timeoutMs
              : (this.timeoutSeconds + 30) * 1000;

          const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
          }, effectiveTimeout);

          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });

          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({
              exitCode: timedOut ? 143 : (code ?? 1),
              stdout,
              stderr,
              timedOut
            });
          });

          child.on("error", (err) => {
            clearTimeout(timer);
            resolve({
              exitCode: 1,
              stdout,
              stderr: `${stderr}\n${err.message}`.trim(),
              timedOut: false
            });
          });
        })
    };

    try {
      // Never pass secret-bearing childEnv into supervisor.start (which persists env to subagent-sessions.json);
      // pidCapturingSandbox injects childEnv directly into the ephemeral child process memory only.
      const startedRecord = await this.supervisor.start({
        task: `Remediate ${request.task.filePath}`,
        profile,
        sandbox: pidCapturingSandbox,
        cwd: request.worktreePath,
        timeoutMs: (this.timeoutSeconds + 30) * 1000
      });
      const finishedRecord = await this.supervisor.wait(startedRecord.id);
      const subResult = finishedRecord.result;

      const resultPayload = fs.existsSync(resultFilePath)
        ? fs.readFileSync(resultFilePath, "utf8")
        : (subResult?.stdout ?? "");

      const parsed = parseTirionResultJson(
        resultPayload,
        subResult?.stderr?.slice(0, 400) ?? ""
      );
      const exitCode = subResult?.exitCode ?? 1;
      const timedOut = Boolean(subResult?.timedOut || exitCode === 143);

      return {
        ok: exitCode === 0 && !timedOut,
        exitCode,
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        summary: parsed.summary,
        tokenUsage: parsed.tokenUsage,
        timedOut
      };
    } finally {
      for (const tempFile of [promptFilePath, resultFilePath]) {
        if (fs.existsSync(tempFile)) {
          fs.rmSync(tempFile, { force: true });
        }
      }
    }
  }
}
