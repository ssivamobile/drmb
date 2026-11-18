# DRMB Runbook

The sequence a human runs, in order, with the reason each step exists. Nothing here is advisory: every
step either produces an artifact the next step reads, or it stops.

Before the first step, and again after each one, run `bash scripts/check_day1_readiness.sh`. It reads only
local state — no connection, no broker command, no secret value — and prints the remaining gaps in the
order below with one NEXT action. The six verification gates prove the config is honest; that script is
about the machine, the broker session and the placeholders, which the gates cannot see. It exits 0 when
nothing offline is missing, and it deliberately cannot be satisfied by automation alone: releasing the kill
switch stays a human decision (step 3).

---

## Step 1 — Day 1: verify the platform, then the broker

The user has authorized bounded local paper capability tests in `AGENTS.md`. The CLI probe and preflight
gate enforce `config/schedule.json → paper_account` for every guarded order, including closes and
cancellations. Another paper account is not an allowed fallback. This authorization does not release the
strategy kill switch or establish cloud runtime isolation.

**1a. Verify actual runtime tool grants.** `can_submit_orders` and `order_scope` in this repository are
local declarations, not fields supported by Forward Template runtime permissions. They cannot enforce
separation. Forward per-tool permission policies support `always_deny`, but a denied order tool does not
protect against an allowed Bash/CLI call or an indirect execution route.

The cloud templates now use the moomoo MCP connector, not a skill: each template has one `mcp_toolset`
whose default is `always_deny`, with the tools in `templates.*.mcp_allow` set to `always_allow` and
those in `mcp_deny` disabled. `tmpl_monitor_auditor` holds the paper-account reads, denies all three
order verbs, and has no Bash, so it has no shell, CLI or HTTP route around the toolset. The Day-1 check
is `templates.tmpl_monitor_auditor.open_risk.day1_verification`:

1. Read back each created template's effective config and compare its toolsets with `mcp_allow`/`mcp_deny`.
2. In a test session of the auditor, call `sim_trade_cancel_order` with a nonexistent order id on account
   5829941 and capture the platform's denial event. A denial raised before any broker call is the pass;
   a broker error such as "order not found" means the call reached Moomoo and is a fail.
3. Confirm the Vault credential is not readable from a shell in the environment.

Also settle `cloud_runtime.open_risks` (which token becomes `GH_TOKEN`, whether coordinator-level repo
mounts reach the child threads). Do not deploy the schedules until these pass.

Capture the effective tool grants and permission-denial events from negative tests intercepted before
any broker call. Only after those tests pass, record the evidence and date and set
`config/schedule.json → templates.tmpl_monitor_auditor.open_risk.status` to `verified-by-console`.
The offline validator requires the risk to be documented; it cannot establish runtime enforcement.

**1b. The moomoo CLI.** The local CLI was observed installed on 17 Nov 2026; confirm that the actual
execution environment has it on `PATH` and is authenticated. Cloud environments do not inherit local
OAuth credentials. If installation is needed, use Moomoo's official distribution. Then:

```bash
moomoo auth login            # OAuth in the browser; the token store stays outside this repo
```

The moomoo **MCP connector** is installed and ready on this machine, and it is *not* a substitute for this
step: it carries the same data reads (so Q1/Q3/Q4/Q5 can be answered through it if the CLI install is
blocked), but it cannot answer the CLI's own questions — `Q0d`–`Q0f`, the `--text` round-trip in `Q2c`,
exit codes, `--format`. It also carries live-order verbs that `AGENTS.md` §1 puts out of scope. Read
[mcp_surface.md](mcp_surface.md) before using it, and record which transport produced each answer.

**1c. Run the Day-1 probe.** Read [probe/README.md](../probe/README.md) first: it lists what each stage
settles and, just as importantly, what a green report does *not* settle — fill realism, quote entitlement
tiers, and whether the platform enforces `can_submit_orders` (that one is step 1a, a console check).

```bash
bash probe/selftest.sh                                   # offline; proves the probe itself works
bash scripts/selftest_universe.sh                          # offline; proves the universe builder refuses bad data
node probe/moomoo_sim_option_probe.mjs                   # read-only discovery, Q0a-Q7
DRMB_PROBE_AUTHORIZE=PAPER_OK node probe/moomoo_sim_option_probe.mjs --account <verified-paper-id> --execute   # authorised round-trip attempt
```

Stage 0b (`Q0d`-`Q0f`) costs no API calls: it reads `moomoo --help` and each dependent command's help and
checks them against [docs/cli_surface.md](cli_surface.md). Read it before anything else, because a command
name that is wrong there is wrong in five prompts too. If `Q0e` prints `ROOT ABSENT` for `quote`,
`snapshot`, `kline`, `basicinfo`, `check` or `version`, those are unverified citations being falsified —
fix the prompts and the table in the same commit, and re-run `bash scripts/check_cli_citations.sh`.

The last command requires separate order authorization, both the flag and environment variable, and an
explicit competition paper-account id. It attempts one limit buy and closes only confirmed sellable
holdings. A timeout or incomplete close is not retried; reconcile the account before repeating it.
Q2c pins the account without submitting. Q6 reads back the remark if available, never testing broker
deduplication with duplicate orders. Keep the premium ceiling unchanged and verify the account in the UI.
Record the actual broker verdicts separately from fixture findings.

**1d. Resolve application prerequisites and fill the placeholders** in `config/schedule.json` and
`state/budget.json`. Forward needs an existing business Identity; its exposed tools cannot create that
Identity, upload file bytes, import Skills, or provision Vault credentials. Prepare those in the app,
then use returned resource IDs. Bind project files by existing File ID, not local filenames. Resolve
cloud Skill IDs and immutable numeric-string versions separately from local installation provenance.
Shared state is a second private repo (`drmb-state`, read/write) mounted beside the read-only source
repo; `scripts/cloud_state.sh pull|push` links and commits it (`bash scripts/selftest_cloud_state.sh`).

| Field | From |
|---|---|
| `defaults.identity_id`, `environment_id` | the Qoder console, after creating them |
| `templates.*.template_id` | console, after creating each template |
| `templates.mcp_server.credential` | the Vault id holding the Moomoo MCP OAuth credential |
| `budget.account_id`, `account_kind` | probe Q2a / Q2c — `account_kind` must be `SIMULATE` or nothing else runs |
| `budget.regime`, `equity`, `cash` | live broker values, not assumptions |

The six Forward Templates were created on 18 Nov 2026 and their ids are recorded in
`config/schedule.json → templates.*.template_id`. Each Moomoo `mcp_toolset` is `always_deny` by default
with per-tool allows; the auditor's three order tools are disabled. As of that date the templates have
no Vault, `github_repositories` or Identity bound, and the environment does not yet allow MCP servers or
github.com. Read the templates back with `get_forward_template` before trusting this paragraph.

**1e. Universe and sector map from the broker, not from memory:**

```bash
bash scripts/refresh_universe.sh --refresh
```

This writes `state/universe.json` and `config/members/sector_map.json` from `moomoo plate --view list`
and `plate --view stocks`. Do not hand-write either file; a remembered constituent list rots silently and the first
ineligible name in it becomes a violation the judge finds before we do.

Three things about how it runs, because each one cost a debugging session:

* It is **two passes**. A constituent row carries identity only — no price, no market cap, no volume — so
  membership comes from the plate walk and the floors come from batched `snapshot` afterwards
  (`docs/cli_surface.md` → "Response shapes"). `adv20` has no field anywhere, so the file says
  `floors_not_applied: ["adv20"]` and that floor is enforced at audit time only.
* It walks **every** industry plate the broker reports (145 on 17 Nov 2026), which takes about seven
  minutes at the `params.funnel.request_min_interval_ms` throttle. `--plates=N` still exists for debugging
  and is now refused by default: coverage of the taxonomy is what the 6% heat cap is measured against, so a
  narrowed walk is not a smaller universe but a book with blind spots. Both artifacts carry
  `walk: { plates_available, plates_walked, partial, unreadable }`, and `check_day1_readiness.sh` fails a
  file that is partial or unstamped.
* `--sort-field MARKET_VAL` sorts **ascending** unless `--ascend=false`, and `--limit` defaults to 200 — the
  builder passes both explicitly. Without them every large plate contributes its microcaps and none of its
  leaders, which is how eight of the largest software names were once missing from a universe that looked
  healthy. `selftest_universe.sh` pins the flags by inspecting the calls the stub received.

## Step 2 — settle the calendar

Done for this window (2026-11-17, commit with `macro@0000001`): the rows were checked against the BLS, the
Federal Reserve and the NYSE/Nasdaq published schedules. The October CPI (10 Nov) and October PPI (13 Nov)
both print **before** the window and the November prints land after it, so those two rows were deleted
rather than corrected — there is no CPI or PPI inside 17-28 Nov. FOMC minutes of the 27-28 Oct meeting
release **Wed 18 Nov 14:00 ET** (the only macro print of the window), and Fri 27 Nov is a confirmed
13:00 ET close (13:15 for options). What remains to re-settle: run the `confirm_via` command
(`moomoo trading-days`) on Day 1 as the broker-side cross-check of the 27th, and treat any gate refusal
naming a blackout as real. If you re-add a row, it must name a source or a settle-command —
`verify_compliance.sh` fails a provisional row that names no way to settle it.

## Step 3 — validate before anything runs

```bash
bash scripts/validate_config.sh      # parses, resolves refs, checks thresholds agree, no dangling cites
bash scripts/verify_compliance.sh    # eligibility assertions, including the gate behaving both ways
bash scripts/selftest_gate.sh        # the deterministic gate, 30+ cases, authorize AND refuse
```

All three must exit 0. A compliance FAIL is not a warning to talk past — it means one of the claims in
`README.md` is false, and the judge can read that file too.

## Step 4 — create the identities, then the schedules

```bash
bash scripts/apply_schedules.sh               # prints the plan, POSTs nothing
bash scripts/apply_schedules.sh --yes         # apply
```

## Step 5 — smoke every schedule before leaving it unattended

A schedule that has never completed a run is not a control. For each, trigger it manually and read the
session result. Do `monitor_cycle` first: if the watchdog cannot tick, positions are unmonitored, and the
system must fail closed with `AUDIT_UNREACHABLE` rather than trade.

## The daily loop (what the agents do, for reference)

| ET | Actor | Produces |
|---|---|---|
| 07:00 | orchestrator | `state/budget.json`, regime, freshness of everything downstream |
| 07:15 | research | `state/candidates.jsonl` + decisions incl. rejects |
| 08:10 | screening | `state/shortlist.jsonl`, `approved_by_auditor: null` |
| 08:40 | auditor | approvals/vetoes + `state/rejections.jsonl` |
| 09:45–15:30 | execution | preflight → `sim order` → `state/orders.jsonl`, `fills.jsonl`, `positions.jsonl` |
| every 5 min | monitor | marks, exits, `state/PAUSE`, `state/flatten_instruction.json`, violations |
| 16:15 | reporting | `reports/daily/`, `reports/metrics.json` |
| 21:35 | reporting | weekly digest, after the organizer's 22:00 Fri cut |
| 22:05 | orchestrator | self-review, `params.yaml` revision bump |

## Flattening, on purpose

Two paths, and they are not the same:

- `/pause` in chat asks the orchestrator to flatten. `state/PAUSE` written by a monitor run means
  **flatten-only**: no new entries, exits still permitted. Deleting the file does not resume — an operator
  must `/unpause`, and a rung at −4% or −8% requires a human.
- A drawdown rung or an X7/X8/X9 rule makes the auditor write
  `state/flatten_instruction.json`. The executor obeys it verbatim within one cycle; it may not edit the
  position list or the size, and the gate refuses an instruction whose `session_kind` is not `auditor`.

## Final day (Fri 27 Nov, confirmed short session)

The last session is confirmed at a 13:00 ET close (13:15 for options) — see `config/macro_calendar.yaml`.
The `final_day_flatten` schedule fires 12:45 ET, ten minutes before the
`challenge_rules.yaml#G22.final_day_flatten_deadline_et` deadline. Flatten everything by that deadline: an
after-hours fill on the final day is invisible to scoring (G22) but still consumes real risk, so there is no
reason to be in a position afterwards. Then export the broker snapshot — the simulation record is what the
organizers audit (G25). Cross-check the close with `moomoo trading-days` on Day 1 and move the cron if the
broker's calendar differs.

## Submission (2026-11-30)

`reports/submission.md` is assembled by the reporting agent from the daily artifacts; it cites
`params@<revision>` for every number so a judge can attribute each trade to the parameter set that
produced it. Attach `state/*.jsonl` and the probe report. Nothing in the submission is written by hand
that a script can produce, because a hand-written number is the one that turns out to be wrong.

## If something is wrong

Stop trading: set `kill_switch: true` in `state/budget.json` (blocks opens, never blocks closes) or write
`state/PAUSE`. Then read `state/violations.jsonl` and the failing script's output. **Never** reach for a
Reset Card or any revival mechanism — that is G24, automatic disqualification, and no amount of
reconstructed equity is worth the entry.
