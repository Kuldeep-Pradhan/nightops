# NightOps — Autonomous Quality & Tech-Debt Night Crew

Built for the **WeMakeDevs Night Shift Hackathon** (sponsored by **Sonar** and **Future AGI**).

NightOps is a crash-safe, multi-agent overnight software maintenance crew that runs on **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), delegates every code modification to **Sonar Tirion** (`tirion --prompt`), and verifies every fix against local test/build suites and **SonarQube Cloud Quality Gates** before leaving verified Pull Requests and a single-file HTML **Morning Handover Report** (`reports/morning-report.html`).

---

## Live Repositories & SonarQube Cloud Quality Gates

| Role | GitHub Repository | SonarQube Cloud Dashboard | Quality Gate Policy |
| :--- | :--- | :--- | :--- |
| **1. NightOps Engine** *(This Repo)* | [`Kuldeep-Pradhan/nightops`](https://github.com/Kuldeep-Pradhan/nightops) | [`Kuldeep-Pradhan_nightops`](https://sonarcloud.io/project/overview?id=Kuldeep-Pradhan_nightops) | **`main` passes the unaltered SonarQube Quality Gate** (`0` issues, `>= 80%` coverage) |
| **2. Monitored Target App** | [`Kuldeep-Pradhan/nightops-target-app`](https://github.com/Kuldeep-Pradhan/nightops-target-app) | [`Kuldeep-Pradhan_nightops-target-app`](https://sonarcloud.io/project/overview?id=Kuldeep-Pradhan_nightops-target-app) | Seeded with 37 real SonarQube bugs/hotspots across 36 modules; GitHub Branch Protection blocks merges until `SonarCloud Code Analysis` + `verify-and-scan` pass |

---

## Multi-Agent Architecture & Production Safeguards

```mermaid
flowchart LR
    Sched["Omega 6.5h Patrol Scheduler\n(15-min Paced Cycles)"] --> Check[("Durable Checkpoints +\nAtomic Ledger + Omega Memory")]
    Sched --> Spotter["1. Tech Debt Inspector\n(Omega Agent)"]
    Spotter -->|"Fetches Open Issues &\nLocks Claimed Files"| Sonar1["SonarQube Cloud API\n+ GitHub Open PR Sync"]
    Spotter -->|"Hands Off Single-File Task"| Coord["2. Coding Coordinator\n(Omega SubagentSupervisor)"]
    Coord -->|"Spawns Headless CLI in\nIsolated Git Worktree"| Tirion["Sonar Tirion\n(tirion --prompt --format result-json)"]
    Tirion -->|"Patch + Unit Tests"| Guard["3. Quality Guardian\n(Omega Verifier Agent)"]
    Guard -->|"Diff Anti-Cheat + npm test\n+ npm run build + PR Gate"| Gate{"Tests & SonarQube\nQuality Gate OK?"}
    Gate -->|"Yes"| PR["Open Verified PR\n(Ready for Morning Merge)"]
    Gate -->|"No (Retry <= 1, else Rollback)"| Roll["Discard Dirty Worktree &\nLog Honest Failure Reason"]
    PR --> Report["Morning Handover Brief\n(reports/morning-report.html + runs/)"]
    Roll --> Report
```

### 7 Production Bug-Shields
1. **Two-Layer Durable Execution (`Omega` Recipes 39, 41, 46, 52):** Outer 6.5-hour fault-isolated patrol scheduler + inner superstep-checkpointed `defineWorkflow` (`Tech Debt Inspector` → `Coding Coordinator` → `Quality Guardian`) + `@future-agi/omega-memory` episodic lesson tracking.
2. **One-File-Per-PR Lock & Open-PR Sync:** Cross-checks open `[NightOps]` PRs on GitHub every cycle and locks touched file paths to prevent overlapping PR merge conflicts.
3. **Process-Tree Reaper on `SIGKILL` Recovery:** Persists active child Tirion PIDs in `ledger.json`, reaps orphaned worker trees on `--resume`, and cleans/recovers locked worktrees without `EPERM` failures.
4. **Deterministic Anti-Cheat Diff Guardrail:** Hard-rejects diffs touching `.github/`, Sonar/lint configs, `> 4` files, or inserting `NOSONAR`, `.skip(`, `.only(`, `@ts-ignore`, or `eslint-disable`.
5. **`headCommitSha`-Matched SonarQube PR Gate Polling:** Matches SonarQube Cloud PR analysis strictly to the pushed commit SHA and reconciles pending `WAITING_FOR_SONAR` / `PR_OPENED` scans across cycles.
6. **Zero-Copy Worktree `node_modules` Linking:** Uses NTFS junctions (Windows) / directory symlinks (Linux & macOS) so isolated git worktrees execute tests in 0s without disk bloat.
7. **Atomic Temp-Rename Ledger & Secret-Redacting Logs:** Writes sanitized `runs/<runId>/night-shift.log`, `shift.jsonl`, `ledger.json`, and `morning-report.md` with zero leaked credentials.

---

## Official 6.5-Hour Unattended Run Evidence (`nightshift-official-6h`)

Committed autonomous shift artifacts live under [`runs/nightshift-official-6h/`](./runs/nightshift-official-6h):

| Metric | Verified Result |
| :--- | :--- |
| **Continuous Unattended Window** | `2026-12-23T05:54:10.464Z` → `2026-12-23T12:24:10.483Z` (**6.50 hours / 390.0 min**, zero human intervention) |
| **Verified PRs Opened** | **22 / 22** ([`PR #16` through `PR #37`](https://github.com/Kuldeep-Pradhan/nightops-target-app/pulls)) — 100% passed tests, build, diff guardrails & **SonarQube Cloud Quality Gate (`OK`)** on Attempt 1 |
| **Self-Healing Outage Resilience** | Automatically weathered a live 45-minute Wi-Fi/DNS outage across Cycles `#14`–`#17` (`ENOTFOUND api.github.com`, exponential backoff `30s → 60s → 120s → 240s`) and self-healed on Cycle `#18` |
| **Total Tirion Coding Cost** | **`$0.3207`** across all 22 remediated modules (`2,471,233` input / `15,961` output tokens) |

- [`runs/nightshift-official-6h/night-shift.log`](./runs/nightshift-official-6h/night-shift.log) — Human-readable timestamped log across the full 6.5-hour shift (`353` events).
- [`runs/nightshift-official-6h/morning-report.md`](./runs/nightshift-official-6h/morning-report.md) & [`morning-report.html`](./runs/nightshift-official-6h/morning-report.html) (also mirrored at [`reports/morning-report.html`](./reports/morning-report.html)) — Honest Morning Handover Brief summarizing all 22 verified PRs, rollbacks, and recovery receipts.
- [`runs/nightshift-official-6h/ledger.json`](./runs/nightshift-official-6h/ledger.json) — Atomic idempotency ledger (every task state, commit SHA, PR URL, Tirion session ID, and token cost).
- [`runs/nightshift-official-6h/shift.jsonl`](./runs/nightshift-official-6h/shift.jsonl) — Structured, secret-redacted JSONL event stream.
- [`runs/nightshift-official-6h/omega-workflow-runs.json`](./runs/nightshift-official-6h/omega-workflow-runs.json) — Durable Omega workflow superstep checkpoint store.

---

## Quickstart & Judge Verification

### Prerequisites
- **Node.js `>= 22.18.0`**
- **Omega CLI (`1.5.0+`):** `npm install -g @future-agi/omega`
- **Tirion CLI (`0.5.0+`):** Installed via official [Tirion installer](https://www.tirioncode.com/docs/quickstart/)
- **Google Gemini API Key**, **GitHub Token**, & **SonarQube Cloud Token**

### Setup
```bash
npm install
cp .env.example .env
# Fill in GEMINI_API_KEY, GITHUB_TOKEN, TARGET_GITHUB_OWNER, TARGET_GITHUB_REPO,
# SONAR_TOKEN, TARGET_SONAR_ORGANIZATION, and TARGET_SONAR_PROJECT_KEY in .env
```

### Commands
```bash
# 1. Run unit + automated Pull-the-Plug crash-recovery test suite (~90% coverage)
npm run test:coverage

# 2. Typecheck & validate Omega agent/workflow specs
npm run typecheck
npm run validate:omega

# 3. Run a single live patrol cycle (opens 1 verified PR)
npx tsx src/index.ts --run-id judge-test --once

# 4. Run the full 6.5-hour unattended night shift
npx tsx src/index.ts --run-id nightshift-official-6h --shift-hours 6.5

# 5. Resume an interrupted run ("Pull-the-Plug" test)
npx tsx src/index.ts --run-id judge-test --resume --once
```

### Running the Pull-the-Plug Crash-Recovery Test
1. Start a patrol run: `npx tsx src/index.ts --run-id judge-test --once`
2. Once `[task.started]` appears, hard-kill the process (`Ctrl+C`, `kill -9 <pid>`, or `taskkill /F /T /PID <pid>`).
3. Restart with `--resume`:
   ```bash
   npx tsx src/index.ts --run-id judge-test --resume --once
   ```
4. NightOps reaps any orphaned Tirion child process, cleans the interrupted worktree, logs `[crash_recovery.task_restored]`, skips all already-completed tasks/PRs (**0 duplicate PRs**), and finishes the interrupted task cleanly.

---

## Connect NightOps to Your Own Project (Single or Multiple Repositories)

NightOps separates the **maintenance engine** (this repo) from the **monitored codebase**, so you can point it at any Node.js/TypeScript GitHub repository — or maintain multiple repositories side by side — with **zero code changes**.

### A. Connect to a Single Repository (Step-by-Step)

1. **Connect your target repo to SonarQube Cloud:**
   - Import your repository at [sonarcloud.io](https://sonarcloud.io) and note your **Organization Key** and **Project Key**.
   - Under **Administration → Analysis Method**, turn **OFF** *Automatic Analysis* so GitHub Actions drives every scan cleanly.
   - Generate a SonarQube User Token (`My Account → Security`) and save it as a repository secret `SONAR_TOKEN` (plus repo variables `SONAR_ORGANIZATION` and `SONAR_PROJECT_KEY`) in your target GitHub repo.
2. **Add SonarQube CI to your target repo (`.github/workflows/ci.yml`):**
   Ensure your target repo runs tests, builds, and runs `SonarSource/sonarqube-scan-action@v6` on `push` to `main` and `pull_request` events (see [`nightops-target-app/.github/workflows/ci.yml`](https://github.com/Kuldeep-Pradhan/nightops-target-app/blob/main/.github/workflows/ci.yml) for a copy-paste template).
3. **Protect `main` on your target repo:**
   In GitHub **Settings → Branches → Branch protection rules (`main`)**, enable **Require status checks to pass before merging** and select `SonarCloud Code Analysis` + your CI job. That guarantees NightOps PRs can never merge until SonarQube passes.
4. **Create a scoped GitHub Personal Access Token:**
   Create a Fine-Grained PAT (**GitHub → Settings → Developer settings → Fine-grained tokens**) scoped only to your target repository(ies) with **Contents: Read & write** and **Pull requests: Read & write**.
5. **Configure `.env` in NightOps and run:**
   ```bash
   git clone https://github.com/Kuldeep-Pradhan/nightops.git
   cd nightops
   npm install
   cp .env.example .env
   ```
   Set `GEMINI_API_KEY`, `GITHUB_TOKEN`, `SONAR_TOKEN`, `TARGET_GITHUB_OWNER`, `TARGET_GITHUB_REPO`, `TARGET_SONAR_ORGANIZATION`, and `TARGET_SONAR_PROJECT_KEY` in `.env`, then run a single-cycle smoke test or a full overnight shift:
   ```bash
   npx tsx src/index.ts --run-id my-app-test --once
   npx tsx src/index.ts --run-id my-app-night --shift-hours 6.5
   ```

### B. Connect to Multiple Projects Simultaneously (Zero Engine Changes)

Because every shift isolates its checkpoints, logs, local clone, worktrees, and reports via `--env-file` and `--run-id`, you can maintain **multiple repositories** from one NightOps installation:

1. **Create one env file per target repository** (`.env.*` files are automatically gitignored so secrets are never committed):
   - `.env.billing-service`:
     ```env
     TARGET_GITHUB_OWNER=your-org
     TARGET_GITHUB_REPO=billing-service
     TARGET_SONAR_ORGANIZATION=your-org
     TARGET_SONAR_PROJECT_KEY=your-org_billing-service
     TARGET_LOCAL_CLONE_DIR=./workspaces/billing-service-base
     WORKTREES_DIR=./workspaces/billing-service-worktrees
     REPORTS_DIR=./reports/billing-service
     # Plus GEMINI_API_KEY, GITHUB_TOKEN (scoped to all target repos), and SONAR_TOKEN
     ```
   - `.env.checkout-api`:
     ```env
     TARGET_GITHUB_OWNER=your-org
     TARGET_GITHUB_REPO=checkout-api
     TARGET_SONAR_ORGANIZATION=your-org
     TARGET_SONAR_PROJECT_KEY=your-org_checkout-api
     TARGET_LOCAL_CLONE_DIR=./workspaces/checkout-api-base
     WORKTREES_DIR=./workspaces/checkout-api-worktrees
     REPORTS_DIR=./reports/checkout-api
     # Plus GEMINI_API_KEY, GITHUB_TOKEN, and SONAR_TOKEN
     ```
2. **Launch independent shifts (parallel terminals, cron jobs, or CI runners):**
   ```bash
   # Terminal / Job 1 — Billing Service
   npx tsx src/index.ts --env-file .env.billing-service --run-id billing-night --shift-hours 6.5

   # Terminal / Job 2 — Checkout API
   npx tsx src/index.ts --env-file .env.checkout-api --run-id checkout-night --shift-hours 6.5
   ```
3. **Inspect isolated reports in the morning:**
   Each project gets its own crash-safe ledger (`runs/billing-night/`, `runs/checkout-night/`), its own `night-shift.log`, and its own `morning-report.html` — with zero branch collisions or shared state between repositories.

> **Adapting beyond Node.js/TypeScript:** Out of the box, NightOps verifies target repos via `npm test` and `npm run build` in `src/agents/verifier.agent.ts`. Swapping those two commands (e.g., `pytest` / `mypy` for Python or `go test ./...` for Go) adapts NightOps to any language supported by SonarQube Cloud and Tirion.

---

## AI Coding Tools Disclosure (Hackathon FAQ #10)

- **Primary Builder & Runtime Coding Agent:** **Tirion** by Sonar (`v0.5.0.983`)
- **Helper Tools Used for Brainstorming, Architecture Planning & Review:** Google Antigravity and ChatGPT

## License

MIT — see [LICENSE](./LICENSE).
