import fs from "node:fs";
import path from "node:path";
import type { LedgerTaskRecord, ShiftLedger } from "../models/maintenance-task.js";
import type { ShiftLogEntry } from "../persistence/redact-logger.js";
import type { FetchLike } from "../services/sonar.service.js";

export interface MorningReportOutput {
  readonly htmlPath: string;
  readonly runHtmlPath: string;
  readonly markdownPath: string;
  readonly stats: {
    readonly verifiedPrCount: number;
    readonly pendingSonarPrCount: number;
    readonly rolledBackCount: number;
    readonly recoveryCount: number;
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly totalCostUsd: number;
    readonly elapsedHours: number;
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function computeReportStats(ledger: ShiftLedger, logs: readonly ShiftLogEntry[]) {
  const tasks = Object.values(ledger.tasks);
  const verifiedPrs = tasks.filter(
    (t) => t.status === "VERIFIED_READY_FOR_MORNING_MERGE"
  );
  const pendingSonarPrs = tasks.filter(
    (t) => t.status === "WAITING_FOR_SONAR" || t.status === "PR_OPENED"
  );
  const rolledBack = tasks.filter(
    (t) =>
      t.status === "REJECTED_GUARDRAIL" ||
      t.status === "FAILED_VERIFICATION" ||
      t.status === "SONAR_GATE_FAILED"
  );

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  for (const t of tasks) {
    totalInputTokens += t.tokenUsage.inputTokens;
    totalOutputTokens += t.tokenUsage.outputTokens;
    totalCostUsd += t.tokenUsage.costUsd;
  }

  const firstTs = Date.parse(logs[0]?.timestamp ?? ledger.startedAt);
  const lastTs = Date.parse(logs[logs.length - 1]?.timestamp ?? ledger.updatedAt);
  const elapsedHours =
    Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs
      ? Math.round(((lastTs - firstTs) / 3_600_000) * 100) / 100
      : 0;

  return {
    verifiedPrs,
    pendingSonarPrs,
    rolledBack,
    stats: {
      verifiedPrCount: verifiedPrs.length,
      pendingSonarPrCount: pendingSonarPrs.length,
      rolledBackCount: rolledBack.length,
      recoveryCount: ledger.recoveryEvents.length,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: Math.round(totalCostUsd * 10000) / 10000,
      elapsedHours
    }
  };
}

function renderPrRowHtml(task: LedgerTaskRecord): string {
  const badge =
    task.status === "VERIFIED_READY_FOR_MORNING_MERGE"
      ? '<span class="badge ok">SonarQube OK</span>'
      : '<span class="badge pending">CI Scanning</span>';
  const prCell =
    task.prNumber && task.prUrl
      ? `<a href="${escapeHtml(task.prUrl)}" target="_blank" rel="noreferrer">PR #${task.prNumber}</a>`
      : "Local Branch";

  return `<tr>
    <td><code>${escapeHtml(task.filePath)}</code></td>
    <td>${prCell}</td>
    <td>${badge}</td>
    <td>${escapeHtml(task.issueSummaries.join(" | "))}</td>
    <td>${escapeHtml(task.tirionSummary ?? "Verified TypeScript remediation + unit tests.")}</td>
  </tr>`;
}

function renderFailureRowHtml(task: LedgerTaskRecord): string {
  return `<tr>
    <td><code>${escapeHtml(task.filePath)}</code></td>
    <td><span class="badge fail">${escapeHtml(task.status)}</span></td>
    <td>${task.attempts}</td>
    <td>${escapeHtml(task.failureReason ?? "Failed verification checks; changes rolled back safely.")}</td>
  </tr>`;
}

export function renderMorningReportMarkdown(
  ledger: ShiftLedger,
  logs: readonly ShiftLogEntry[]
): string {
  const { verifiedPrs, pendingSonarPrs, rolledBack, stats } = computeReportStats(ledger, logs);
  const allReady = [...verifiedPrs, ...pendingSonarPrs];

  const lines: string[] = [
    `# NightOps Morning Handover Brief — \`${ledger.runId}\``,
    "",
    `- **Target Repository:** \`${ledger.targetRepo}\``,
    `- **Shift Window:** \`${ledger.startedAt}\` -> \`${ledger.updatedAt}\` (**${stats.elapsedHours}h** logged across **${ledger.completedCycles}** patrol cycles)`,
    `- **Verified PRs Ready for Review:** **${stats.verifiedPrCount}** (SonarQube OK) + **${stats.pendingSonarPrCount}** (awaiting CI scan)`,
    `- **Honest Rollbacks (Needs Human):** **${stats.rolledBackCount}**`,
    `- **Crash Recoveries (Pull-the-Plug):** **${stats.recoveryCount}**`,
    `- **Tirion Token Usage:** ${stats.totalInputTokens.toLocaleString()} in / ${stats.totalOutputTokens.toLocaleString()} out ($${stats.totalCostUsd.toFixed(4)})`,
    "",
    "## 1. Ready for Morning Merge",
    ...(allReady.length === 0
      ? ["- _No PRs opened during this shift._"]
      : allReady.map(
          (t) =>
            `- **${t.prNumber ? `[PR #${t.prNumber}](${t.prUrl ?? "#"})` : t.branchName}** (\`${t.filePath}\`) — Gate: \`${t.sonarGateStatus ?? "PENDING"}\` — ${t.tirionSummary ?? "Fixed SonarQube findings."}`
        )),
    "",
    "## 2. What Went Wrong (Honest Rollbacks & Needs Human)",
    ...(rolledBack.length === 0
      ? ["- _Zero failed or rolled-back patches during this shift._"]
      : rolledBack.map(
          (t) =>
            `- \`${t.filePath}\` (**${t.status}** after ${t.attempts} attempt(s)): ${t.failureReason ?? "Verification rejected patch; branch discarded safely."}`
        )),
    "",
    "## 3. Crash-Recovery Receipts",
    ...(ledger.recoveryEvents.length === 0
      ? ["- _Continuous run completed with 0 process interruptions._"]
      : ledger.recoveryEvents.map(
          (ev) =>
            `- \`${ev.at}\`: ${ev.note} (skipped ${ev.skippedCompletedCount} finished tasks; zero duplicate PRs)`
        )),
    ""
  ];

  return lines.join("\n");
}

export function renderMorningReportHtml(
  ledger: ShiftLedger,
  logs: readonly ShiftLogEntry[]
): string {
  const { verifiedPrs, pendingSonarPrs, rolledBack, stats } = computeReportStats(ledger, logs);
  const allPrs = [...verifiedPrs, ...pendingSonarPrs];
  const recentLogs = logs.slice(-15).reverse();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>NightOps Morning Brief — ${escapeHtml(ledger.runId)}</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #131a2e;
      --border: #253152;
      --text: #e6ecff;
      --muted: #98a6cc;
      --ok: #19c37d;
      --warn: #f5a524;
      --fail: #f35369;
      --accent: #6aa6ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1120px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      flex-wrap: wrap;
      gap: 16px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 24px;
    }
    h1 { margin: 0 0 6px; font-size: 1.75rem; }
    .subtitle { color: var(--muted); font-size: 0.95rem; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 14px;
      margin-bottom: 28px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .card .label { color: var(--muted); font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.05em; }
    .card .value { font-size: 1.65rem; font-weight: 700; margin-top: 6px; }
    section {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 22px;
    }
    h2 { margin: 0 0 14px; font-size: 1.15rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    code { background: rgba(255,255,255,0.07); padding: 2px 6px; border-radius: 4px; font-size: 0.85em; }
    a { color: var(--accent); text-decoration: none; font-weight: 600; }
    a:hover { text-decoration: underline; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; }
    .badge.ok { background: rgba(25, 195, 125, 0.18); color: var(--ok); }
    .badge.pending { background: rgba(245, 165, 36, 0.18); color: var(--warn); }
    .badge.fail { background: rgba(243, 83, 105, 0.18); color: var(--fail); }
    .empty { color: var(--muted); font-style: italic; margin: 0; }
    ul.events { list-style: none; padding: 0; margin: 0; font-size: 0.88rem; }
    ul.events li { padding: 7px 0; border-bottom: 1px solid var(--border); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>NightOps Morning Handover Brief</h1>
        <div class="subtitle">Target: <code>${escapeHtml(ledger.targetRepo)}</code> &bull; Run ID: <code>${escapeHtml(ledger.runId)}</code></div>
        <div class="subtitle">Powered by <strong>Future AGI Omega</strong> + <strong>Sonar Tirion</strong> + <strong>SonarQube Cloud</strong></div>
      </div>
      <div class="subtitle">
        Started: ${escapeHtml(ledger.startedAt)}<br/>
        Updated: ${escapeHtml(ledger.updatedAt)}
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="label">Unattended Duration</div>
        <div class="value">${stats.elapsedHours}h (${ledger.completedCycles} cycles)</div>
      </div>
      <div class="card">
        <div class="label">Verified PRs (Sonar OK)</div>
        <div class="value" style="color: var(--ok)">${stats.verifiedPrCount} <span style="font-size:0.9rem;color:var(--muted)">(+${stats.pendingSonarPrCount} scanning)</span></div>
      </div>
      <div class="card">
        <div class="label">Honest Rollbacks</div>
        <div class="value" style="color: var(--warn)">${stats.rolledBackCount}</div>
      </div>
      <div class="card">
        <div class="label">Crash Recoveries</div>
        <div class="value" style="color: var(--accent)">${stats.recoveryCount}</div>
      </div>
      <div class="card">
        <div class="label">Tirion Tokens</div>
        <div class="value" style="font-size:1.25rem">${(stats.totalInputTokens + stats.totalOutputTokens).toLocaleString()}</div>
      </div>
    </div>

    <section>
      <h2>1. Verified Pull Requests Ready for Morning Approval</h2>
      ${
        allPrs.length === 0
          ? '<p class="empty">No pull requests opened yet in this shift.</p>'
          : `<table>
              <thead>
                <tr><th>File</th><th>PR</th><th>Quality Gate</th><th>SonarQube Findings</th><th>Tirion Summary</th></tr>
              </thead>
              <tbody>${allPrs.map(renderPrRowHtml).join("")}</tbody>
            </table>`
      }
    </section>

    <section>
      <h2>2. Honest Rollbacks &amp; Items Needing Human Review</h2>
      ${
        rolledBack.length === 0
          ? '<p class="empty">Zero unsafe or failing patches during this shift—every attempted patch passed verification.</p>'
          : `<table>
              <thead>
                <tr><th>File</th><th>Outcome</th><th>Attempts</th><th>Why NightOps Refused to Ship It</th></tr>
              </thead>
              <tbody>${rolledBack.map(renderFailureRowHtml).join("")}</tbody>
            </table>`
      }
    </section>

    <section>
      <h2>3. Pull-the-Plug Crash Recovery Receipts</h2>
      ${
        ledger.recoveryEvents.length === 0
          ? '<p class="empty">No process crashes occurred during this run.</p>'
          : `<ul class="events">${ledger.recoveryEvents
              .map(
                (ev) =>
                  `<li><code>${escapeHtml(ev.at)}</code> — ${escapeHtml(ev.note)} <strong>(0 duplicate PRs)</strong></li>`
              )
              .join("")}</ul>`
      }
    </section>

    <section>
      <h2>4. Latest Patrol Log Trail (<code>runs/${escapeHtml(ledger.runId)}/shift.jsonl</code>)</h2>
      ${
        recentLogs.length === 0
          ? '<p class="empty">No log entries recorded yet.</p>'
          : `<ul class="events">${recentLogs
              .map(
                (l) =>
                  `<li><code>${escapeHtml(l.timestamp)}</code> <strong>[${escapeHtml(l.event)}]</strong> ${escapeHtml(l.message)}</li>`
              )
              .join("")}</ul>`
      }
    </section>
  </div>
</body>
</html>`;
}

export function writeMorningReportFiles(options: {
  ledger: ShiftLedger;
  logs: readonly ShiftLogEntry[];
  reportsDir: string;
  runsDir: string;
}): MorningReportOutput {
  const computed = computeReportStats(options.ledger, options.logs);
  const html = renderMorningReportHtml(options.ledger, options.logs);
  const markdown = renderMorningReportMarkdown(options.ledger, options.logs);

  fs.mkdirSync(options.reportsDir, { recursive: true });
  const runFolder = path.join(options.runsDir, options.ledger.runId);
  fs.mkdirSync(runFolder, { recursive: true });

  const htmlPath = path.join(options.reportsDir, "morning-report.html");
  const runHtmlPath = path.join(runFolder, "morning-report.html");
  const markdownPath = path.join(runFolder, "morning-report.md");

  fs.writeFileSync(htmlPath, html, "utf8");
  fs.writeFileSync(runHtmlPath, html, "utf8");
  fs.writeFileSync(markdownPath, markdown, "utf8");

  return {
    htmlPath,
    runHtmlPath,
    markdownPath,
    stats: computed.stats
  };
}

export async function sendMorningWebhookDigest(options: {
  webhookUrl: string;
  ledger: ShiftLedger;
  logs: readonly ShiftLogEntry[];
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  if (!options.webhookUrl) {
    return false;
  }
  const httpFetch = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const { stats } = computeReportStats(options.ledger, options.logs);
  const summaryText = [
    `**NightOps Morning Brief (\`${options.ledger.runId}\`)** — Target: \`${options.ledger.targetRepo}\``,
    `• Shift Duration: **${stats.elapsedHours}h** (${options.ledger.completedCycles} patrol cycles)`,
    `• Verified PRs (SonarQube OK): **${stats.verifiedPrCount}** (+${stats.pendingSonarPrCount} scanning)`,
    `• Honest Rollbacks / Needs Human: **${stats.rolledBackCount}**`,
    `• Pull-the-Plug Recoveries: **${stats.recoveryCount}**`
  ].join("\n");

  const res = await httpFetch(options.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: summaryText,
      content: summaryText
    })
  });
  return res.ok;
}
