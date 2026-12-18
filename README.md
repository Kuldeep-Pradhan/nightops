# NightOps — Autonomous Quality & Tech-Debt Night Crew

Built for the **WeMakeDevs Night Shift Hackathon** (sponsored by **Sonar** and **Future AGI**).

NightOps is a crash-safe, multi-agent overnight software maintenance crew that runs on **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), delegates every code modification to **Sonar Tirion** (`tirion --prompt`), and verifies every fix against local test/build suites and **SonarQube Cloud Quality Gates** before leaving verified Pull Requests and a single-file HTML **Morning Handover Report** (`reports/morning-report.html`).

---

## Architecture & Production Safeguards

1. **Two-Layer Durable Execution (`Omega`):**
   - **Outer 6.5-Hour Patrol Scheduler:** Executes paced 15-minute patrol cycles across a continuous 6.5-hour unattended window, logging secret-scrubbed timestamped events to `runs/<runId>/shift.jsonl`.
   - **Inner Checkpointed Workflow (`defineWorkflow` + `AgentWorkflowRunner`):** Coordinates multi-agent triage (`Tech Debt Inspector`), supervised headless `Tirion` coding (`SubagentSupervisor` / `CommandSubagentRunner`), and independent verification (`Quality Guardian`).
2. **7 Production Bug-Shields:**
   - **One-File-Per-PR Lock & Open-PR Sync:** Prevents re-picking unmerged `main` issues or creating morning merge conflicts across overlapping PRs.
   - **Process-Tree Reaper on `SIGKILL` Recovery:** Tracks child Tirion PIDs in an atomic `ledger.json` and terminates orphaned worker trees + resets dirty git worktrees upon restart.
   - **Deterministic Anti-Cheat Diff Guardrail:** Rejects diffs touching `.github/`, Sonar/lint configs, `> 4` files, or inserting `NOSONAR`, `.skip(`, `.only(`, `@ts-ignore`, or `eslint-disable`.
   - **`headCommitSha`-Matched SonarQube PR Gate Polling:** Avoids stale Quality Gate reads on retries and carries `WAITING_FOR_SONAR` PRs cleanly into the next patrol cycle.
   - **Zero-Copy Worktree `node_modules` Linking:** Uses directory junctions (Windows) / symlinks (Linux & macOS) so isolated git worktrees run `npm test` immediately without 15 GB disk bloat.
   - **Atomic Temp-Rename Ledger & Secret-Redacting JSONL Logger:** Safe under `kill -9` (`SIGKILL`) and safe to commit `runs/` directly to public GitHub.

---

## Quickstart

### Prerequisites
- **Node.js `>= 22.18.0`**
- **Omega CLI (`1.5.0+`):** `npm install -g @future-agi/omega`
- **Tirion CLI (`0.5.0+`):** Installed via official [Tirion installer](https://www.tirioncode.com/docs/quickstart/)
- **Google Gemini API Key** (powers both Omega and Tirion)
- **GitHub Token** & **SonarQube Cloud Token** for your target repository

### Setup

```bash
npm install
cp .env.example .env
# Fill in GEMINI_API_KEY, GITHUB_TOKEN, TARGET_GITHUB_OWNER, TARGET_GITHUB_REPO,
# SONAR_TOKEN, TARGET_SONAR_ORGANIZATION, and TARGET_SONAR_PROJECT_KEY in .env
```

### Commands

```bash
# Run unit + crash-recovery test suite with lcov coverage
npm run test:coverage

# Typecheck & validate Omega agent/workflow specs
npm run typecheck
npm run validate:omega

# Run a single patrol cycle (smoke test / demo)
npm run shift:once

# Run the full 6.5-hour unattended night shift
npm run shift

# Resume an interrupted run ("Pull-the-Plug" test)
npx tsx src/index.ts --run-id <RUN_ID> --resume
```

---

## Pull-the-Plug Crash Recovery Test

1. Start NightOps (`npm run shift` or `npx tsx src/index.ts --run-id night-demo --shift-hours 6.5`).
2. While Tirion or verification is mid-task, terminate the process (`Ctrl+C` or `kill -9 <pid>` / `Stop-Process -Force`).
3. Restart with the same `--run-id`:
   ```bash
   npx tsx src/index.ts --run-id night-demo --resume
   ```
4. NightOps reaps any orphaned child process, cleans the interrupted worktree, skips all completed tasks/PRs in `runs/night-demo/ledger.json`, and resumes at the exact unfinished task with **zero duplicate PRs**.

---

## AI Coding Tools Disclosure (Hackathon FAQ #10)

- **Primary Builder & Runtime Coding Agent:** **Tirion** by Sonar (`v0.5.0.983`)
- **Helper Tools Used for Brainstorming, Architecture Planning & Review:** Google Antigravity and ChatGPT

## License

MIT — see [LICENSE](./LICENSE).
