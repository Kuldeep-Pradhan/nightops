import dotenv from "dotenv";
import path from "node:path";
import { createNightOpsOmegaCrew } from "./adapters/omega.adapter.js";
import { VerifierService } from "./agents/verifier.agent.js";
import { collectKnownSecrets, loadConfig } from "./config/env.js";
import { LedgerStore } from "./persistence/ledger.store.js";
import { RedactLogger } from "./persistence/redact-logger.js";
import {
  sendMorningWebhookDigest,
  writeMorningReportFiles
} from "./reports/morning-report.js";
import { GitHubService } from "./services/github.service.js";
import { SonarService } from "./services/sonar.service.js";
import { TirionService } from "./services/tirion.service.js";
import { WorktreeService } from "./services/worktree.service.js";
import { runNightShift } from "./workflows/shift-scheduler.js";

export interface ParsedCliArgs {
  readonly runId: string;
  readonly once: boolean;
  readonly resume: boolean;
  readonly shiftHours?: number;
  readonly envFile?: string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let runId = "";
  let once = false;
  let resume = false;
  let shiftHours: number | undefined;
  let envFile: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--once") {
      once = true;
    } else if (arg === "--resume") {
      resume = true;
    } else if (arg === "--run-id" && argv[i + 1]) {
      runId = argv[i + 1]!.trim();
      i += 1;
    } else if (arg === "--shift-hours" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        shiftHours = parsed;
      }
      i += 1;
    } else if (arg === "--env-file" && argv[i + 1]) {
      envFile = argv[i + 1]!.trim();
      i += 1;
    }
  }

  if (!runId) {
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
    runId = `nightshift-${stamp}`;
  }

  return {
    runId,
    once,
    resume,
    ...(shiftHours !== undefined ? { shiftHours } : {}),
    ...(envFile ? { envFile } : {})
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.envFile) {
    dotenv.config({ path: path.resolve(cli.envFile), override: true });
  }
  const config = loadConfig();

  if (!config.targetGithubOwner || !config.targetSonarProjectKey) {
    console.error(
      "Missing TARGET_GITHUB_OWNER or TARGET_SONAR_PROJECT_KEY in .env. Copy .env.example to .env and configure your target repository."
    );
    process.exitCode = 1;
    return;
  }

  const targetRepoSlug = `${config.targetGithubOwner}/${config.targetGithubRepo}`;
  const logger = new RedactLogger({
    runsDir: config.runsDir,
    runId: cli.runId,
    knownSecrets: collectKnownSecrets(config)
  });

  const ledger = new LedgerStore({
    runsDir: config.runsDir,
    runId: cli.runId,
    targetRepo: targetRepoSlug
  });

  const sonar = new SonarService({
    baseUrl: config.sonarBaseUrl,
    token: config.sonarToken,
    organization: config.targetSonarOrganization,
    projectKey: config.targetSonarProjectKey
  });

  const github = new GitHubService({
    token: config.githubToken,
    owner: config.targetGithubOwner,
    repo: config.targetGithubRepo
  });

  const worktree = new WorktreeService({
    baseRepoDir: config.targetLocalCloneDir,
    worktreesRootDir: config.worktreesDir,
    baseBranch: config.targetBaseBranch
  });

  const tirion = new TirionService({
    tirionBin: config.tirionBin,
    providerProfile: config.tirionProviderProfile,
    model: config.tirionModel,
    apiKey: config.apiKey,
    timeoutSeconds: config.tirionTimeoutSeconds,
    sessionsStorePath: path.join(config.runsDir, cli.runId, "subagent-sessions.json")
  });

  const verifier = new VerifierService({
    maxFilesChanged: config.maxFilesChangedPerTask
  });

  const crew = createNightOpsOmegaCrew({
    omegaModel: config.omegaModel,
    apiKey: config.apiKey,
    runsDir: config.runsDir,
    runId: cli.runId
  });

  const refreshReport = () => {
    const out = writeMorningReportFiles({
      ledger: ledger.getSnapshot(),
      logs: logger.readAll(),
      reportsDir: config.reportsDir,
      runsDir: config.runsDir
    });
    logger.info("report.refreshed", `Updated Morning Report at ${out.htmlPath}`);
  };

  try {
    await runNightShift(
      {
        config,
        ledger,
        logger,
        sonar,
        github,
        worktree,
        tirion,
        verifier,
        crew,
        onReportRefresh: refreshReport
      },
      {
        once: cli.once,
        ...(cli.shiftHours !== undefined ? { shiftHours: cli.shiftHours } : {}),
        onShiftComplete: async () => {
          if (config.morningReportWebhookUrl) {
            await sendMorningWebhookDigest({
              webhookUrl: config.morningReportWebhookUrl,
              ledger: ledger.getSnapshot(),
              logs: logger.readAll()
            });
          }
        }
      }
    );
  } finally {
    tirion.dispose();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.normalize("src/index.ts").toLowerCase());

if (isDirectRun) {
  main().catch((err) => {
    console.error("NightOps fatal startup error:", err);
    process.exitCode = 1;
  });
}
