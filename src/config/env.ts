import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

function resolveDefaultTirionBin(): string {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const winCandidate = path.join(process.env.LOCALAPPDATA, "Programs", "tirion", "tirion.exe");
    if (fs.existsSync(winCandidate)) {
      return winCandidate;
    }
  }
  return "tirion";
}

const RawEnvSchema = z.object({
  GEMINI_API_KEY: z.string().optional().default(""),
  GOOGLE_API_KEY: z.string().optional().default(""),
  OMEGA_MODEL: z.string().optional().default("google:gemini-3.5-flash-lite"),
  TIRION_PROVIDER_PROFILE: z.string().optional().default("google"),
  TIRION_MODEL: z.string().optional().default("gemini-3.5-flash-lite"),
  TIRION_BIN: z.string().optional().default(""),

  GITHUB_TOKEN: z.string().optional().default(""),
  TARGET_GITHUB_OWNER: z.string().optional().default(""),
  TARGET_GITHUB_REPO: z.string().optional().default("nightops-target-app"),
  TARGET_BASE_BRANCH: z.string().optional().default("main"),
  TARGET_LOCAL_CLONE_DIR: z.string().optional().default("./workspaces/target-base"),

  SONAR_TOKEN: z.string().optional().default(""),
  SONAR_BASE_URL: z.string().url().optional().default("https://sonarcloud.io"),
  TARGET_SONAR_ORGANIZATION: z.string().optional().default(""),
  TARGET_SONAR_PROJECT_KEY: z.string().optional().default(""),

  SHIFT_HOURS: z.coerce.number().positive().max(24).optional().default(6.5),
  CYCLE_INTERVAL_MINUTES: z.coerce.number().positive().max(120).optional().default(15),
  MAX_TASKS_PER_CYCLE: z.coerce.number().int().positive().max(10).optional().default(1),
  MAX_TIRION_RETRIES: z.coerce.number().int().min(0).max(3).optional().default(1),
  TIRION_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).optional().default(600),
  MAX_FILES_CHANGED_PER_TASK: z.coerce.number().int().min(1).max(20).optional().default(4),
  SONAR_GATE_POLL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).optional().default(240000),
  SONAR_GATE_POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).optional().default(15000),

  WORKTREES_DIR: z.string().optional().default("./workspaces/worktrees"),
  RUNS_DIR: z.string().optional().default("./runs"),
  REPORTS_DIR: z.string().optional().default("./reports"),
  MORNING_REPORT_WEBHOOK_URL: z.string().optional().default("")
});

export interface NightOpsConfig {
  readonly apiKey: string;
  readonly omegaModel: string;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly tirionBin: string;

  readonly githubToken: string;
  readonly targetGithubOwner: string;
  readonly targetGithubRepo: string;
  readonly targetBaseBranch: string;
  readonly targetLocalCloneDir: string;

  readonly sonarToken: string;
  readonly sonarBaseUrl: string;
  readonly targetSonarOrganization: string;
  readonly targetSonarProjectKey: string;

  readonly shiftHours: number;
  readonly cycleIntervalMinutes: number;
  readonly maxTasksPerCycle: number;
  readonly maxTirionRetries: number;
  readonly tirionTimeoutSeconds: number;
  readonly maxFilesChangedPerTask: number;
  readonly sonarGatePollTimeoutMs: number;
  readonly sonarGatePollIntervalMs: number;

  readonly worktreesDir: string;
  readonly runsDir: string;
  readonly reportsDir: string;
  readonly morningReportWebhookUrl: string;
}

function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return url.slice(0, end);
}

export function loadConfig(envSource: NodeJS.ProcessEnv = process.env): NightOpsConfig {
  const parsed = RawEnvSchema.parse(envSource);
  const apiKey = (parsed.GEMINI_API_KEY || parsed.GOOGLE_API_KEY).trim();
  const tirionBin = parsed.TIRION_BIN.trim() || resolveDefaultTirionBin();

  return {
    apiKey,
    omegaModel: apiKey ? parsed.OMEGA_MODEL : "echo",
    tirionProviderProfile: parsed.TIRION_PROVIDER_PROFILE,
    tirionModel: parsed.TIRION_MODEL,
    tirionBin,

    githubToken: parsed.GITHUB_TOKEN.trim(),
    targetGithubOwner: parsed.TARGET_GITHUB_OWNER.trim(),
    targetGithubRepo: parsed.TARGET_GITHUB_REPO.trim(),
    targetBaseBranch: parsed.TARGET_BASE_BRANCH.trim(),
    targetLocalCloneDir: path.resolve(parsed.TARGET_LOCAL_CLONE_DIR),

    sonarToken: parsed.SONAR_TOKEN.trim(),
    sonarBaseUrl: trimTrailingSlashes(parsed.SONAR_BASE_URL),
    targetSonarOrganization: parsed.TARGET_SONAR_ORGANIZATION.trim(),
    targetSonarProjectKey: parsed.TARGET_SONAR_PROJECT_KEY.trim(),

    shiftHours: parsed.SHIFT_HOURS,
    cycleIntervalMinutes: parsed.CYCLE_INTERVAL_MINUTES,
    maxTasksPerCycle: parsed.MAX_TASKS_PER_CYCLE,
    maxTirionRetries: parsed.MAX_TIRION_RETRIES,
    tirionTimeoutSeconds: parsed.TIRION_TIMEOUT_SECONDS,
    maxFilesChangedPerTask: parsed.MAX_FILES_CHANGED_PER_TASK,
    sonarGatePollTimeoutMs: parsed.SONAR_GATE_POLL_TIMEOUT_MS,
    sonarGatePollIntervalMs: parsed.SONAR_GATE_POLL_INTERVAL_MS,

    worktreesDir: path.resolve(parsed.WORKTREES_DIR),
    runsDir: path.resolve(parsed.RUNS_DIR),
    reportsDir: path.resolve(parsed.REPORTS_DIR),
    morningReportWebhookUrl: parsed.MORNING_REPORT_WEBHOOK_URL.trim()
  };
}

export function collectKnownSecrets(config: NightOpsConfig): string[] {
  return [
    config.apiKey,
    config.githubToken,
    config.sonarToken,
    config.morningReportWebhookUrl
  ].filter((secret) => secret.length >= 6);
}
