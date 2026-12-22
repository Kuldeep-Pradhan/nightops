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

## Where to Inspect 6+ Hour Unattended Run Evidence

Committed autonomous shift artifacts live under [`runs/`](./runs):
- `runs/<runId>/night-shift.log` — Human-readable timestamped log across the full 6.5-hour shift.
- `runs/<runId>/shift.jsonl` — Structured, secret-redacted JSONL event stream.
- `runs/<runId>/ledger.json` — Atomic idempotency ledger (every task state, commit SHA, PR URL, Tirion session ID, token cost, and crash-recovery receipt).
- `runs/<runId>/morning-report.md` & `morning-report.html` — Honest Morning Handover Brief summarizing verified PRs, rolled-back items needing human review, and crash recoveries.
- `runs/<runId>/omega-workflow-runs.json` — Durable Omega workflow superstep checkpoint store.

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

## AI Coding Tools Disclosure (Hackathon FAQ #10)

- **Primary Builder & Runtime Coding Agent:** **Tirion** by Sonar (`v0.5.0.983`)
- **Helper Tools Used for Brainstorming, Architecture Planning & Review:** Google Antigravity and ChatGPT

## License

MIT — see [LICENSE](./LICENSE).
