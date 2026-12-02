# DRMB Runbook

The sequence a human runs, in order, with the reason each step exists. Nothing here is advisory: every
step either produces an artifact the next step reads, or it stops.

Before the first step, and again after each one, run `bash scripts/check_day1_readiness.sh`. It reads only
local state and saved MCP evidence — no broker command, no connection, no secret value — and prints the
remaining gaps with one NEXT action. The seven verification gates prove the config is honest; that script is
about the broker session, completed monitoring, model entitlement and local automation state, which the
gates cannot see. It exits 0 when no readiness gap remains, and it deliberately cannot release the kill
switch or authorize an order.

### Current non-competition paper-testing lane — 30 Nov 2026

The 17–28 Nov competition record is frozen at [closeout/2026-11-30/submission.md](../closeout/2026-11-30/submission.md).
It is historical evidence, not a fallback account or a source of runtime state.

The current lane is explicitly authorized for non-competition implementation testing only:

- Account `2037813`, `SIMULATE`, broker `account_type: 1`, market `100`.
- State repository `drmb-state-2037813`, mounted at `/data/workspace/drmb-state-2037813`.
- The seed budget is unobserved and has `kill_switch: true`. There is no inherited heartbeat, `PAUSE`,
  position, order, decision, violation, candidate, shortlist, or report from competition account `5829941`.
- Monitor and entry automations remain disabled. No strategy, capability, or probe order may be submitted
  until the operator explicitly approves release of this lane's `kill_switch`.
- Config validation, readiness, the execution lease, monitor and both preflight modes require the exact
  account/type/market tuple. The historical account, broker type `2`, and futures market `11` are refusal
  cases in the regression suites.

**Retained controls and verified repairs:**

- Readiness requires a fresh model catalog, raw automation inventory, connector inventory and broker
  bundle. It classifies order capability from each saved task's actual `instruction.text`; enabled
  non-order tasks must use `efficient`, and every enabled task must have a successful latest run.
  Order-capable tasks stay disabled until the approved order model and account attestation are available.
- Broker evidence must include an accounts array, numeric-string cash fields, exact `US.SPY` market
  state, today's trading-day row and top-level `orders.pagination.has_more === false`. Direct account
  reads do not replace enumeration of the pinned account.
- Only `monitor_tick.mjs` may re-mark broker-observed budget fields and publish a completed-monitor
  heartbeat under the execution lease. Liveness-only jobs cannot write or impersonate that heartbeat.
- Closeout reporting remains frozen to the historical account and has a compact source-controlled
  fixture, so moving the live state links cannot alter or erase the competition closeout.
- `scripts/selftest_readiness.sh`, `scripts/selftest_closeout.sh`, the gate, monitor and cloud-state suites
  cover the new pin and the old-account/type/market refusals.

**External or operator prerequisites before any order:**

1. Capture a fresh read-only `2037813` bundle: account enumeration, cash, positions, complete order
   history, `US.SPY` market state, trading days, model catalog, automation inventory and connector
   inventory. Enumeration must show `account_type: 1` and `market_id: 100`.
2. Make the operator-selected `dfmodel` (DeepSeek-Flash) available. Never substitute another order model
   silently.
3. Restore successful latest runs for every enabled non-order automation. A successful liveness task
   proves only that task, not the others, and is not a completed monitor tick.
4. Configure and enable the monitor only after the preceding checks pass, then observe genuine completed
   ticks and a fresh budget/heartbeat. Enable entry only after account, model, universe, lease, budget,
   monitor and session checks pass.
5. Wait for a regular session and the configured internal entry window. Pre-market evidence is not
   permission to enter early.
6. Obtain explicit operator approval before changing `kill_switch`. No scheduled run may set or clear it.

**Deployed state at migration close (30 Nov 2026):**

- All six Forward system prompts and all twelve local automation prompts name the isolated `2037813`
  lane. Nine non-order local automations are enabled on `efficient`; monitor, entry and final flatten
  remain disabled. Heartbeat has a successful latest run; the other eight enabled tasks still fail with
  `CHAT_SESSION_AGENT_RUNTIME_UNAVAILABLE`.
- Local `dfmodel` is disabled for this account and cron rejects it, so the disabled order-capable tasks
  retain `auto` but must stop unless their saved model is `dfmodel`. Forward lists `dfmodel` but rejects
  saving it on the execution template. Its `sim_trade_input_order`, `sim_trade_cancel_order` and
  `sim_trade_modify_order` tools are therefore disabled with `always_deny`; read tools remain enabled.
  Do not use that template for execution until the approved model is actually saved and read back.
- The Forward coordinator's system prompt is migrated, but its repository binding still mounts historical
  `drmb-state`: replacement with `drmb-state-2037813` returned HTTP 400, and no credential for the new
  private repository has been supplied. The paused heartbeat Schedule's instructions now name the new
  lane and forbid historical state; it remains paused. No Forward Session or Schedule was started by this
  change.
- The fresh read-only bundle at `.run/readiness-20261130T115625Z-local-2037813` passed account, connector,
  pagination, model, automation and freshness checks. Readiness remained **NOT READY** for eight
  indeterminate broker orders, the operator-held kill switch, unobserved budget/heartbeat, unavailable
  `dfmodel`, failed local runtimes and pre-market state. Evidence is time-limited; recapture it rather
  than reusing that directory for a later run.

The Forward cloud lane remains separately blocked by missing sandbox repository mounts and unverified
runtime isolation. The coordinator's isolated state-repository binding must be corrected before any future
cloud use; that platform defect does not justify another smoke retry.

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
   2037813 and capture the platform's denial event. A denial raised before any broker call is the pass;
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

The moomoo **MCP connector** is the production transport for local automations. The CLI remains an
operator-only tool for the probe, CLI-specific discovery and the read-only universe refresh; it is not an
alternate order transport. Cloud environments do not inherit local OAuth credentials. The connector cannot
answer the CLI's own questions — `Q0d`–`Q0f`, the `--text` round-trip in `Q2c`, exit codes, `--format`.
Read [mcp_surface.md](mcp_surface.md) before using it, and record which transport produced each answer.
On 30 Nov the CLI had quote permission but no trade permission; that does not block read-only universe
refresh, and it is not a reason to route a scheduled run through the CLI.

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
deduplication with duplicate orders. The premium ceiling is `capability_probe.max_option_premium_usd`, read
from params by the probe: a run may not raise it, and `--max-premium` above the parameter is refused rather
than honoured. Record the actual broker verdicts separately from fixture findings.

**What the 18 Nov read-only pass settled about the defaults.** At `US.SPY` 732.44 no 21-45 DTE call in the
0.55-0.75 delta band was priced at or under the ceiling as it then stood ($2.00), so `Q3e` failed on the
default underlying while every other stage passed. `--underlying US.XLU` (43.42, present in
`config/universe.yaml#etfs.sector`) passed the whole read-only chain with **no ceiling changed**, and the
contract it read off the chain was `US.XLU261218C42000`. The ceiling is $5.00 from params@0000010, authorized
for one bounded lifecycle; the choice of underlying is still the cheap eligible one, because raising
`--max-premium` until Q3e goes green would lift the notional at risk inside a test whose authorization is
defined by that ceiling, which is the same mistake as editing an assertion to match behaviour. `Q4b`'s hint to "start `state/iv_cache.jsonl` today" is not a Day-1 prerequisite:
`schema/shortlist.schema.json` already makes `iv_rank` null below 120 observations and routes those
decisions through the absolute-IV gate with `NO_IV_HISTORY`, so the cache fills over time and must never be
back-filled from memory.

**1d. Resolve application prerequisites and fill the placeholders** in `config/schedule.json` and
`state/budget.json`. Forward needs an existing business Identity; its exposed tools cannot create that
Identity, upload file bytes, import Skills, or provision Vault credentials. Prepare those in the app,
then use returned resource IDs. Bind project files by existing File ID, not local filenames. Resolve
cloud Skill IDs and immutable numeric-string versions separately from local installation provenance.
The intended shared state is a second private repo (`drmb-state-2037813`, read/write) mounted beside the
read-only source repo; `scripts/cloud_state.sh pull|push` links and commits it
(`bash scripts/selftest_cloud_state.sh`). The coordinator's deployed binding is still blocked as recorded
in the migration-close addendum above.

| Field | From |
|---|---|
| `defaults.identity_id`, `environment_id` | the Qoder console, after creating them |
| `templates.*.template_id` | console, after creating each template |
| `templates.mcp_server.credential` | the Vault id holding the Moomoo MCP OAuth credential |
| `budget.account_id`, `account_kind` | probe Q2a / Q2c — `account_kind` must be `SIMULATE` or nothing else runs |
| `budget.regime`, `equity`, `cash` | live broker values, not assumptions |

The six Forward Templates were created on 18 Nov 2026 and their ids are recorded in
`config/schedule.json → templates.*.template_id`. Each Moomoo `mcp_toolset` is `always_deny` by default
with per-tool allows; the auditor's three order tools are disabled. Forward Vault
`vault_00vtpcejfjs3kw5jcd2h` (Moomoo MCP OAuth) is bound to all six; the Managed vault
`vault_00vtjm40ux729941xkx3` is not visible to Forward and must not be substituted. The source config
binds `drmb` (read) and `drmb-state-2037813` (read/write) through `github_repositories` and has the Schedule
managed capability on (`managed_tool_config.enabled_tools: ["schedule"]`); the deployed coordinator still
needs the isolated state-repository correction described above. The 18 Nov 2026 Environment
read-back reports limited networking, `allow_mcp_servers: false`, `allow_package_managers: false` and
`allowed_hosts: []`. The exposed update schema has no networking fields; do not copy the read config
into an update. The signed-in Environment editor was also inspected: it offers packages, setup/startup
scripts and OSS mounts, but no networking controls. Nothing was saved. Setup failure does not stop a
session according to that UI, so the script alone is not runtime isolation. These settings are acceptance
concerns, not evidence of a failed connection: MCP and github.com reachability still require a session.
Read the templates and Environment back before trusting this paragraph.

**Identity from the actual console.** On 18 Nov 2026, the signed-in Forward Identities page showed
"QCA Console Admin", `idn_a6928f77fdaae556496a9f1d`. That observed id is now in the local schedule
configuration; it was not inferred or created by this project. Session
`sess_00vv7bc5qsmpt7jnmjvz` was created under that Identity on 18 Nov 2026; creation succeeded, but
runtime acceptance failed. No exposed QCA tool creates an Identity. Slack authorization alone is not
an Identity: fixed/pairing channel bindings must resolve to one.

**Read-only smoke test failed.** After the user's explicit authorization on 18 Nov 2026, the
`DRMB_SETUP_READ_ONLY` coordinator system mode was saved and read back with existing grants, Vault,
repository bindings and child roster unchanged. Template version 6 started the one authorized Session
`sess_00vv7bc5qsmpt7jnmjvz`, which finished idle at 12:09:32Z and consumed 0.36 credits.

Actual tool results showed both configured repository paths absent and AGENTS.md unreadable. The
Session error reported Moomoo MCP initialization HTTP 401 Unauthorized with discovery retries exhausted;
all four broker/calendar/state checks remained UNKNOWN. This proves an authentication failure, not its
credential cause or a networking-policy cause. The reason the configured repositories were not mounted
is also unproved. No state writes, git sync, delegation, schedules or broker order calls appeared in the
event record. The agent did perform an extra directory diagnostic after the missing checks, instead of
stopping immediately; the restricted instruction is not a deterministic execution boundary.

**Authentication cause found and repaired in the console.** The vault detail page for
`vault_00vtpcejfjs3kw5jcd2h` showed `Credentials: 0`, so the Session had no credential to present to
`https://mcp.moomoo.com/mcp` — which is what a 401 during MCP `initialize` looks like. Handbook §4.1
requires credential type **MCP OAuth** (not Static Bearer) with the server URL typed as a custom URL and
Access Token plus OAuth client credentials left empty. On 18 Nov 2026 the operator completed that flow by
hand, including the Moomoo sign-in and consent, and the vault now lists one MCP OAuth credential marked
Active. Only a human can do that step: the credential itself is never readable or typeable from here, and
the console does not say which accounts it authorises. Confirm the account choice against the pinned
SIMULATE account during the smoke, not from this paragraph.

**Second smoke: mounts still absent, MCP never reached.** After both repository tokens were re-entered by
hand, the operator authorized exactly one more setup-only run. Session `sess_00vvaowgpnh8hg6s5u76`
(template version 8, same Identity, 0.2 credits, idle 12:47:49Z) reported check 1 FAIL: `/data/workspace`
existed but was empty, no `drmb` or `drmb-state` directory, no `.git`, and
`git -C /data/workspace/drmb rev-parse HEAD` exited 128. AGENTS.md was again unreadable. Because the
fail-closed rule stops there, checks 2–5 were NOT RUN rather than failed, so the new MCP OAuth credential
was never exercised — the absence of an HTTP 401 in that event list is a weak signal, not evidence.
Two runs with different credentials and the same empty workspace point away from the tokens and toward the
sandbox itself: `networking.type: "limited"` with `allowed_hosts: []` is consistent with an in-sandbox
`git clone` to github.com being refused, and the MCP 401 does not contradict that because MCP traffic goes
through the platform gateway rather than sandbox egress.

**Third smoke, created in the console UI: same result, and the cause narrowed.** The operator authorized
performing the console action in the browser, so a session was created from the Forward Sessions screen
(`sess_00vvd2wno8uf4jt1kv3h`, template v8, 0.2 credits, 13:13:24Z-13:13:47Z) with the same
`DRMB_SETUP_READ_ONLY` first message. It observed exactly the same thing: both directories absent, `git
rev-parse` exit 128, `/data/workspace` an empty root-owned directory, `/mnt` holding only
`memory`/`session`/`skills`, and it stopped at check 1 as designed.
Two facts came out of that run, and they contradict each other in a way we cannot resolve from this repo:

* `list_session_resources` returns, for **all three** Sessions including this one, two `github_repository`
  rows (`sesr_59a27b0cf5b729bf95e25be1` → `/data/workspace/drmb`, `sesr_aa943b9c4fe6df215913e190` →
  `/data/workspace/drmb-state`) with the right URLs and `created_at` equal to the session creation time, and
  `checkout: null` on every one of them. `get_session_resource` exposes no status or error field.
* `get_forward_session` returns `resources: []` for the same session, and `source_type` reads `api` even
  though the console created it — so "API-created Sessions do not inherit template mounts" is
  **falsified**: the console is the same API, the three records are indistinguishable, and there is no
  second creation path left to test.

The official Cloud Agents documentation puts repository cloning in the **Managed** layer
(`POST /api/v1/cloud/sessions` with a `github_repository` entry in `resources[]`, token supplied at
creation, and `networking` is not a field the Environment reference documents at all). Its Environment
`setup_script` example runs `git clone https://github.com/...`, which is also the strongest available
evidence that sandbox-to-github.com connectivity is expected to work — so the egress policy is no longer
the leading explanation either. What remains is a platform-side gap: the Forward layer records and displays
the mounts, the sandbox never receives them, and no error is surfaced anywhere in the session events. That
is a defect report for Qoder, not a repository fix, and `verify_compliance.sh` must not be relaxed to
accommodate it.

**Fourth smoke, 19 Nov 2026, after a fine-grained PAT.** The operator replaced the token on both
repository bindings and authorized one heartbeat-schedule smoke. `get_forward_template` read back
`tmpl_33baefdef8c69224e33433c2` with `updated_at` `2026-11-19T19:23:16+08:00` and
`authorization_token_configured: true` on both bindings. Run `srun_3c9e267f4bb6fb2356466026`
(session `sess_00vynztkiyo00ogbyapk`, template v10, 0.18 credits, 25.8s) reproduced the signature exactly:
the first `Read` of `/data/workspace/drmb/prompts/orchestrator.md` returned "File not found", `ls -la
/data/workspace/` showed an empty root-owned directory, `/mnt` held only `memory`/`session`/`skills`,
`list_session_resources` returned both `github_repository` rows with the correct URLs and `checkout: null`,
and `get_forward_session` returned `resources: []`. No clone attempt, and no error, appears in the event
list. **The token is now ruled out as the cause**: this run exercised a credential typed by hand into the
binding fields on the same template version the schedule uses, and the failure did not change. The count is
now four identical failures across three credential configurations (none, two earlier tokens, one
fine-grained PAT) and two creation paths (API, console). The schedule was re-paused afterwards so a
deterministic failure is not retried every 30 minutes at ~0.2 credits. Do not retry again on a timer; the
next step is a Qoder-side fix or a Forward-versus-Managed answer, not a repository change.

Do not retry the Session, substitute a CLI/HTTP transport, or run the conditionally authorized cloud
state-write tests on the strength of these four failures. The authentication repair is recorded above, and
the mount-delivery cause is still unproved: `authorization_token_configured: true` proves only that a token
string is stored, and a session-resource row with `checkout: null` proves only that the platform intended a
mount. Obtain
authorization for another smoke run before any cloud state-write or schedule
work. Child access, state persistence, lease contention, completed-monitor timing and auditor
denial interception remain unverified. Never print environment values or credentials.
Leave trading schedules **uncreated** until runtime acceptance and cross-session execution
serialization pass. `cloud_state.sh lease-acquire|lease-check|lease-release` coordinates separate clones
through a fast-forward-only `drmb-runtime-lease` branch in the state remote. Only one contender can
acquire; both order sides verify the holder/token in preflight. A lease is never expired or stolen:
an unknown broker result or failed state push retains it until human reconciliation. Acquisition must
precede state sync and broker reads, and release follows terminal reconciliation plus a successful push.
Local race/release/outage regressions pass; GitHub and actual cloud contention remain unverified.

The independent auditor publishes `state/heartbeat.json` only after a completed monitor tick, with
`schema/heartbeat.schema.json` enforced by the entry gate. A timer, stale tick or mismatched position
count cannot authorize entries; verified exits do not need heartbeat freshness. The monitor schedule
requests the cadence from `execution.monitor_tick_interval_seconds`, coupled by the config validator.
Whether Forward accepts that interval and completes ticks inside the unchanged heartbeat ceiling is
still a runtime acceptance requirement. Do not claim continuous watchdog protection from a heartbeat.

`max_concurrent_runs: 1` remains per schedule, not a global lock; JSONL union merges do not serialize
orders. Creating an active schedule and pausing afterward leaves a race. The current create tool has
no initial paused field; verify manual-trigger provisioning semantics before using inactive staging.
Activation and `kill_switch` release still require an explicit human decision.

**Operating from Qoder Mobile.** Use Mobile to remote-control this Desktop task for approvals,
follow-ups and reviewing results; keep Desktop awake, powered and online. Mobile's repo-based cloud
tasks are a distinct runner; direct access to existing Forward Templates/Schedules is unverified.
The console setup may still require a visible Desktop browser. Slack is an optional delivery surface,
not a prerequisite; channel delivery, identity binding and mobile approvals need actual acceptance
tests before claiming phone-only operation.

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
bash scripts/validate_config.sh
bash scripts/verify_compliance.sh
bash scripts/selftest_gate.sh
bash scripts/selftest_universe.sh
bash scripts/check_cli_citations.sh
bash scripts/selftest_cloud_state.sh
bash probe/selftest.sh
```

All seven must exit 0. A compliance FAIL is not a warning to talk past — it means one of the claims in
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

Cron times live only in `config/schedule.json → schedules[].trigger_policy`. This table names the schedule
key instead of restating a time, because the times this table carried (an execution block, a 16:15 report, a
21:35 digest) had already drifted from the config they describe, and no validator can catch a prose clock.

| Schedule key | Actor | Produces |
|---|---|---|
| `research_premarket` | research | `state/regime.json`, `state/candidates.jsonl` + decisions incl. rejects |
| `screening_shortlist` | screening | `state/shortlist.jsonl`, `approved_by_auditor: null` |
| `auditor_plan_review` | auditor | approvals/vetoes, `state/rejections.jsonl`, completed-tick heartbeat |
| `orb_open_setup` | research | opening-range levels only — a timing overlay that never opens a position |
| `intraday_entry_cycle` | orchestrator + execution | preflight → order → `state/orders.jsonl`, `fills.jsonl`, `positions.jsonl` |
| `monitor_cycle` | monitor | marks, exits, completed-tick heartbeat, `state/PAUSE`, `state/flatten_instruction.json`, violations |
| `pre_close_review` | auditor | end-of-session rule review; records a required flatten, does not submit it |
| `daily_report` | reporting | `reports/daily/`, `reports/metrics.json` |
| `weekly_return_snapshot` | reporting | weekly digest, timed after the organizer's Friday cut |
| `weekend_recompute` | orchestrator | derived-state rebuild, `params.yaml` revision bump |
| `heartbeat` | orchestrator | liveness only; never writes `state/budget.json` |
| `final_day_flatten` | execution | every open position closed before the G22 deadline |

Nothing marks `state/budget.json` on a clock. Each entry and monitor run re-marks it from the broker, and the
gate refuses a mark older than its own `--max-age-min` window — `scripts/preflight_order.mjs`. A stale
`budget.json` is therefore a *finding* about the last run, not a value to edit by hand.

## The local lane (Qoder Desktop automations)

The cloud schedules above are the spec. They cannot run yet: four setup-only smokes found no repository
mount in the sandbox (step 1c), so a hosted run would have no `params.yaml` to read. Until that is fixed,
each of the twelve keys is mirrored 1:1 by a **Qoder Desktop automation** created with the built-in scheduler:
same cron and timezone, one conversation per run, working directory this repo, and the operator's Full Access
permission mode so a run is not stalled on a prompt nobody is watching.

How those runs are built, and what that means for a judge reading a transcript:

- **The prompt is a pointer, not a copy.** Each automation's own text says to open `config/schedule.json`,
  take the entry with its key, and execute that `initial_events` content. A spec change is one edit; a
  duplicated spec is two places to be wrong.
- **Local plumbing replaces the mount.** `DRMB_SRC` is the repo checkout, `DRMB_STATE` is the local
  `drmb-state-2037813` clone, and the lease is taken through `scripts/cloud_state.sh` exactly as the cloud would.
  Holder and token live in each run's `.run/<run_id>/lease.json`, never a shared env file. A shared file
  lets overlapping runs overwrite each other's identity; all lease tokens remain gitignored.
- **After the first `pull`, `state/` and `reports/` are symlinks into the clone — that is the design.** Do
  not "restore" them to real directories; `pull` re-links them, and an operator session that did this on
  2026-11-18 briefly made the tree look corrupted while the real problem was somewhere else. `pull` seeds a
  file into the clone only if the clone lacks it, so once the clone has a `state/budget.json`, that is the
  live record for every lane: re-mark and release it there, then push the clone.
- **The monitor cadence is the blocker, and the ceiling experiment has already failed.** `monitor_cycle`
  specifies a sub-minute interval; this scheduler's floor is one minute, and completed local ticks land
  113–191 seconds apart while each run takes 49–282 seconds. `execution.heartbeat_max_age_seconds` was raised
  from 60 to 180 in `params@0000005` on the operator's explicit approval, with the statistic, expectation,
  falsifier and residual risk written beside the parameter. The falsifier fired within the hour: completed-tick
  ages of 186s (11:13:14 ET) and 191s (11:24:44 ET) exceeded 180s and the 11:24:44 tick recorded
  `WATCHDOG_SILENT`. Per the recorded rule the ceiling is back at 60 in `params@0000006` and entries stay
  disabled; the number is not raised again. The fix is cadence — a completed tick inside the ceiling, or an
  entry run that takes its own tick immediately before submitting — not a looser gate.
  A pre-entry reconciliation is still not evidence of continued independent monitoring after the fill.
  Timely post-fill monitoring and exits remain an unmet lifecycle acceptance requirement.
- **The cadence was fixed by code on 2026-11-19, not by the ceiling.** The measured morning was 18 completed
  local ticks landing 95.7–183.7 s apart (median 108.5) with each tick taking 34.3–91.6 s (median 63.1).
  The cost was not the broker: each of the four CLI reads is sub-second. The cost was that every tick was a
  fresh scratch script under `.run/` with the broker figures pasted into a literal, so the "reconciliation"
  compared `state/budget.json` against numbers copied out of it, and an agent had to author it.
  `scripts/monitor_tick.mjs` executes a completed fast tick itself: it pins the account, runs the four reads,
  rolls the date, reconciles, asks `monitor_tick_mode.mjs`, and only then publishes the heartbeat and the
  `MONITOR_TICK_OK` decision line with its own duration and gap. Six isolated runs gave
  **1.5–2.4 s per tick and 14.3–15.3 s between completed ticks, `cadence_ok: true`, inside the unchanged
  60 s ceiling.** The entry gate's response moved from `WATCHDOG_SILENT` to
  `EXECUTION_LEASE: run id and remote lease token are required` — the watchdog blocker is gone, and the
  remaining one is the lease a real scheduled run supplies. It exits 2 and writes nothing unless the mode is
  `fast`, and exits 3 on a broker/ledger disagreement: an unfinished or unreconciled tick cannot enable an
  entry. `scripts/verify_compliance.sh` (13b) now asserts the script passes its own selftest and that the
  auditor prompt calls it.
- **`--read-from` closed the gap between that claim and a real scheduled run.** The 19 Nov ledger gave 39
  completed ticks, each taking 41–84 s and landing 104–155 s apart, with 33 entries refused
  `WATCHDOG_SILENT` while the ceiling stayed 60. The arithmetic was never the cost: with the payloads already
  saved, `monitor_tick.mjs` measures its own tick at 0.1 s, and 26.3 s end to end on one real run's saved MCP
  bytes. What is left inside the ceiling is the four connector round trips, the state pull/push around the
  lease, and the model turns spent authoring a wrapper the engine could have run — which is why the engine can
  now read the saved envelopes itself. A scheduled run that creates a `*tick*.mjs` has reintroduced the defect
  rather than worked around it.
- **A heartbeat can be starved by the entry that needs it.** On 19 Nov a tick published at 16:34:30Z, the entry
  run acquired the lease at 16:35:47Z, the next monitor tick answered `EXECUTION_BUSY`, and that same entry's
  preflight at 16:37:21Z saw a 171 s heartbeat and refused it. The refusal is correct fail-closed behaviour;
  the sequencing rule it implies is what was missing. An entry either holds the lease for less than
  `execution.heartbeat_max_age_seconds` or takes its own completed tick immediately before submitting, and a
  refused entry releases the lease at once rather than sitting on it. Raising the ceiling is not the answer:
  `params@0000005` is the only ceiling experiment here and its falsifier fired.
- **The funnel runs end to end, and on 19 Nov it ended with no entry.** At 17:2xZ: L0 520 names (100% of the
  universe considered), L1/L2 18 passers (17 short, 1 long), L3 priced all 18 — 0 PASS. The shorts rejected as
  `SPREAD_TOO_WIDE` 12, `PREMIUM_OUT_OF_BAND` 3, `NO_STRIKE_IN_DELTA_BAND` 1, `EARNINGS_DATE_UNKNOWN` 1; the
  long (VIK 2026-12-18 95 call) is quoted 25.2% wide. The twelve spread rejects measured 6.8%–19% of mid
  against a 5% ceiling on premiums of $0.45–$18.30, so the book is asking for 0.55–0.75-delta single-name puts
  quoted tight and the tape is not offering them. Nothing was submitted. Widening
  `contract.liquidity.max_spread_pct_of_mid` is an experiment with a revision bump and a falsifier at the
  day's close, not a mid-session reaction to an empty histogram.
- **Full coverage exposed two defects that 2.7% coverage had hidden.** `screen_signals.mjs` stamped `side` on
  its short PASS rows only, so `select_contracts.mjs` judged the one long candidate as a put, joined nine call
  quotes against nine put codes, matched nothing, and reported `NO_GREEKS` — a wrong answer wearing the cost
  of a data problem. Both files now carry the label, `--side both` refuses an unlabelled row as
  `SIDE_UNSTATED` rather than inventing one, and each file has a test that fails without the fix. The
  earnings row in `docs/cli_surface.md` was wrong about its own surface: `data.items[]`, not object-keyed;
  `--option-market US_SECURITY`, not `--market`; paging by `--page-flag` until `pagination.completed`. Run
  whole (5548 rows, 28 pages) it answers with **no `earnings_timestamp` at all for 7 of the 10 priced names**,
  so `EARNINGS_DATE_UNKNOWN` is what the fail-closed reading is for, not a parser bug.
- **The tool deny-list is prose here.** On this machine the connector exposes live `trading_*`/`account_*`
  tools and a repository rule cannot remove them; every run prompt names the permitted families
  (`quote_*`, `sim_trade_*`) and forbids the rest. `scripts/verify_compliance.sh` keeps the *skills* out of
  the artifacts, which is the strongest structural claim this repo can honestly make.
- **The CLI stays out of scheduled runs.** It is used only by the probe, CLI-specific preflight checks,
  the operator's read-only universe refresh and the scoped local-test authorization. A mirror of that
  authorization exists in `AGENTS.md`; it does not extend to hosted agents, which have no CLI.
- **`kill_switch` was released by the operator** on 2026-11-18 for the remainder of the challenge window,
  and `state/budget.json` records who did it and when. That historical note ended on 27 Nov; it is not a
  new release. Post-window paper validation on 30 Nov rests on the operator's explicit instruction to
  proceed, with every account, model, monitoring, lease and market gate still enforced. Re-arm by writing
  `true` there, or touch `state/PAUSE` for flatten-only. Neither needs a code change.

An automation that has never completed a run is not a control (step 5). Provisioning the twelve is evidence
that they fire; it is not evidence that they work. Read their conversations in the Automations view before
believing any of them, and treat a `research_run_partial` report as exactly that — partial coverage.

### Local run contract

Before any shared-state write, acquire a unique run lease with `scripts/cloud_state.sh lease-acquire`
using `DRMB_SRC` = this checkout and `DRMB_STATE` = the sibling `drmb-state-2037813` clone. Save its returned
holder/token only in `.run/<run_id>/lease.json`; export `DRMB_RUN_ID`, `DRMB_LEASE_TOKEN` and
`DRMB_RUNTIME_STATE` for the gate. Check ownership before writing, push state before releasing only
this run's lease, and stop on `EXECUTION_BUSY`. Never read another run's token or expire its lease.
Research and reporting also need the lease for writes; perform long read-only research before acquiring
it, then re-read current shared state under the lease before publishing. Never overwrite operator notes
or `kill_switch`. Routine broker observations belong in the decision log, not budget notes.

Every local automation uses MCP, never the CLI or raw MCP HTTP. Use only its declared quote/paper-read
role and the authorized non-competition paper-testing account. A permission denial stops the operation, with no alternate
transport. Research never submits. An auditor's decision is not an order. The execution role alone may
submit the unchanged `mcp.arguments` from `node scripts/preflight_order.mjs`, after the clean-tree,
lease, holding, approval and applicable entry checks. Uncertain submissions must be reconciled, not
repeated. A liveness-only job must not overwrite the completed-monitor heartbeat. A pre-entry tick
cannot prove ongoing monitoring; keep that acceptance gap explicit.

Research uses verified index membership as its reference set, separate from the plate-derived
eligibility/sector artifact. Reuse same-session completed daily bars from the local read-only probe
cache when its symbol, date and source match; do not treat cached intraday quotes as fresh. Resume the
unexamined queue and record developing setups with a recheck condition, never as approved entries.
A local cache is not a cloud dependency; absent cache data must be obtained through the allowed MCP
reads within the configured per-run budget. Missing evidence remains a named gap.

The monitor tick's scope is decided by `node scripts/monitor_tick_mode.mjs`, not by the run's judgement.
For a `fast` tick a local run issues `sim_trade_account_list` with no parameters and the three pinned reads
(`sim_trade_cash_info`, `sim_trade_position_list`, `sim_trade_history_order_list`) with `acc_id` and market
from `config/schedule.json → paper_account`, all in one parallel block. Save each returned envelope verbatim
under `.run/<run_id>/`, then run
`node scripts/monitor_tick.mjs --read-from .run/<run_id> --run-id <run_id> --tick-started <iso>` under the
lease. The engine unwraps the envelope, treats a non-zero `ret_code` as `BROKER_READ_FAILED` rather than an
empty book, re-checks the account pin inside the saved rows, and records the transport it actually read
through. Writing a per-tick script to hold pasted figures is not an alternative to that path.
`fast` is allowed only for a read-verified flat book — no positions, no working orders, no positions-file
disagreement, no outstanding flatten instruction, no active ladder rung, no equity move beyond half of L1 —
and it still performs the broker reads, heartbeat, one decision line, push and release. Anything else is
`full`; unreadable positions, funds or ladder are `halt` (PAUSE + P1). Both the mode and the wall-clock
duration go into the decision line so tick ages can be measured; if fast ticks still exceed
`params.execution.heartbeat_max_age_seconds`, that is a reportable deviation, not a reason to raise it.
`verify_compliance.sh` runs the module's self-test and checks the auditor prompt and the schedule payload
both cite it.

`state/budget.json → date` is moved by `node scripts/budget_rollover.mjs --now <UTC ISO> --apply`, run under
the lease by the first monitor tick of each ET day. The gate refuses every entry while that date is stale, and
nothing else in the tree writes it on a schedule. The rollover resets exactly four fields and refuses a file
dated ahead of the clock.

Two environment facts bite the local lane. `scripts/cloud_state.sh pull` refuses whenever a `moomoo` CLI is
on PATH, which it is in an interactive shell (`.zshrc`), so a run that needs to seed or link state must not
inherit that PATH — the selftest strips it for every case and injects it only to prove the refusal. And the
stock capability test's buy leg is refused outside `challenge_rules.yaml#G16`'s internal entry window
(09:45–15:30 ET) by `probe/stock_mcp_plan.mjs` itself; the sell leg is deliberately exempt, because a
close that the entry window can block is a position the system cannot get out of.

### First reproducible L3 evidence (19 Nov 2026 session, operator-scoped read)

The question "why is the shortlist empty" had no answer until the funnel had an L3. It does now:
`node scripts/select_contracts.mjs --screen screen_short.json --chain-dir l3 --snap-dir l3 --side short`
over the seven short-side L2 passes printed **`considered=7 pass=0`** with
`SPREAD_TOO_WIDE:4` (UNH mid $27.98 spread 5.18% of mid, FCX 9.35%, KGC 7.71%, ITUB 50% at a $0.40 mid),
`OPTION_VOLUME_TOO_LOW:2` (NOW vol 31, CCJ vol 38 against the 200-contract floor) and
`PREMIUM_OUT_OF_BAND:1` (COIN $13.98 above the $8.00 ceiling). Every operand is on the printed line, so a
judge can check the arithmetic instead of the claim.

Three things have to be said about it, because two of them were got wrong here first:

- **It is a live-book measurement.** The snapshots carry `data_date: 2026-11-19` with `update_time`
  11:08 ET and `moomoo market-state` said `AFTERNOON` — mid-session. That is what licenses reading the
  histogram as an answer about the market rather than about the plumbing, and it is the reason the host
  clock is not enough: the machine is on SGT, so 20 Nov locally was still the 19 Nov session. The command
  now prints `book_date=… matches the … session` or `WARNING stale_book: …` (`bookStaleness`, self-tested
  against a 04:00 UTC timestamp, where UTC and ET dates disagree) so a pre-open run cannot be filed as a
  market result.
- It is not the automated lane. The reads were made with the `moomoo` CLI under the operator's scoped
  capability-test authorization; the scheduled local lane is MCP-only and must not cite this run as
  licence to shell out.
- It is not a sizing problem. The gate's own case — a $4.90 mid against the AMBER risk budget
  (`--selftest`: budget $500, per-contract risk $220.50) — sizes **2 contracts** with a 1.18% fee drag, and
  live equity of $99,997.86 rounds to the same answer. That retires the working theory that the premium
  band plus the risk budget left nothing affordable.

What it does establish is the shape of the remaining gap: a 0.55–0.75 delta put at 28+ DTE on a name with a
200-contract/day floor and a 5% spread ceiling is a narrow intersection, and the funnel currently reaches
it through seven names per run. Widening that cohort is task #26, not a parameter change.

### Full-funnel measurement on the 19 Nov close, and the defect that hid half of it

This is the answer to "why is there nothing to trade", and it required a repair before it could be
measured. `screen_signals.mjs --emit-candidates` over `state/universe.json` (520 names, `data_date`
2026-11-19, after the close) crashed on the first short passer:
`TypeError: Cannot read properties of undefined (reading 'toFixed')`. Two causes, one per side of the same
row: `screenShortOne` computed the composite on the long path only, so a short passer had no
`metrics.score`; and the writer read `breakout_level` where a short carries `breakdown_level`. No selftest
had ever called `screenShortOne`, which is why a screener that could not emit candidates passed every
suite for a day. Fixed by computing the composite identically on both sides, by exporting one
`candidateRow()` that picks the level by side, and by adding a mirrored breakdown tail to `mkSeries` so the
short path has a fixture at all — plus an assertion that walks *both* sides and demands every field the
writer reads. Prove it by deleting the fix: the suite crashes rather than failing cleanly.

With the fix in place the same run printed **considered=520 → PASS=19**, and all nineteen were short
setups (XOM, PFE, BA, CNQ, ITUB, DASH, NKE, OXY, SE, SHEL, CAT, ACN, RIO, SU, NWG, SRE, VOD, ADM, CCJ).
Feeding all nineteen to `select_contracts.mjs`, with an earnings map built from
`moomoo earnings-calendar --market US`: **considered=19 pass=0** —
`SPREAD_TOO_WIDE:13`, `OPTION_VOLUME_TOO_LOW:2`, `NO_STRIKE_IN_DELTA_BAND:2`, `PREMIUM_OUT_OF_BAND:1`,
`EARNINGS_DATE_UNKNOWN:1`. The observations, so the arithmetic can be checked rather than trusted: spreads
as a fraction of mid ran CCJ 5.04%, BA 6.13%, SHEL 6.59%, OXY 7.73%, DASH 7.85% up to VOD 87% and ITUB 111%;
today's option volume was CAT 95 and RIO 7 against `contract.liquidity.min_option_volume_today`; the closest
strikes to the delta band were SU at |Δ| 0.5335 and NWG at 0.385; XOM's mid was $8.45. One trap worth
recording: "spread as a percent of mid" is `(ask − bid) / ((ask + bid) / 2)` — dividing by `(ask + bid)`
instead halves every number in the table and made a tight book look like a breach. That nineteen is
superseded by the re-measurement below; it is kept because the L3 run that follows was fed exactly those
names.

**Re-measured on 20 Nov, and the nineteen were never nineteen.** The same 520-name cohort and the same saved
candles, through `screen_signals.mjs --side both` after the two trend gates were repaired (both sides were
reading config keys that exist in no file, so `20 >= null` and `null < 50` let every name through on trend)
and with `signals.long.pullback` / `signals.short.pullback` enabled, printed
**considered=2061 rows of cohort=520 → PASS=11**, all eleven short setups (BA, ITUB, DASH, OXY, SE, CAT,
RIO, NWG, VOD, ADM, CCJ — eight of the nineteen, all of them the ones whose trend was real), and the pullback
pattern emitted **zero** rows. Its own histogram is the finding: `ADV_TOO_LOW:468` (the same 234 names the
breakout path had already rejected for the same reason), `NO_TREND:283`, `PULLBACK_TOO_DEEP:157`,
`PULLBACK_VOLUME_RISES:47`, `NO_REVERSAL_BAR:40`, `PULLBACK_TRIGGER_WEAK:15`, `NO_PULLBACK:13`. Among the
too-deep rejects the median retracement was 5.5% against `max_depth_pct` 3%, so the clause doing the work is
depth, not the touch or the volume test — which is what the pattern was specified to refuse, and one session
is not the experiment. Two things follow and neither is a parameter change: the funnel is stricter than the
published number said it was, so every downstream count in this section is measured against a screener that
was over-inclusive until today; and a pattern that emits nothing on a falling tape tells us the tape, not
the pattern, because there was no rising trend to pull back to. The long side produced no passer at all in
either run.

Two conclusions, and the first one corrects something said earlier in this file with more confidence than
the evidence supported.

- **The caps are not jointly unsatisfiable.** Priced from their own books, the same production gate PASSes
  two legs: BAC 2026-12-18 $50 put (mid $2.41, spread 4.98% of mid, Δ 0.6141, OI 15,453, option volume 344,
  9 contracts, R $976.05, fees 1.77% of R) and NKE 2026-12-18 $37.5 put (mid $4.08, spread 3.68%,
  Δ 0.6838, OI 11,437, option volume 2,687, 5 contracts, R $916.88, fees 1.05% of R). Both were computed at
  the GREEN risk fraction with an earnings date supplied as a placeholder outside the band, so they prove
  the (delta × DTE × spread × premium × sizing) intersection is reachable — not that either name is an entry
  today. Neither is an L2 passer, the snapshots are the 19 Nov close rather than a live book, and BAC clears
  the spread cap by 0.02 points, which a session can move. What is missing is overlap: in this tape the
  tight, liquid books belong to low-momentum large caps (BAC, KO, WFC, ABT, MDT, SCHW) while the 20-day
  breakout/breakdown pattern selects the names whose books are wide (NVDA at RS −24.9%, PLTR, INTC, XOM). A
  screener that finds the momentum and a gate that demands liquidity have almost no overlap right now.
- **The capability-test ceiling was the binding constraint on a first order, and only the operator could
  move it — and did.** Both PASS mids ($2.41 and $4.08) sat above `capability_probe.max_option_premium_usd`
  at $2.00, so the probe refused either leg even though the strategy gate accepted it. On 20 Nov the operator
  authorized $5.00 for one bounded lifecycle, recorded as params@0000010 with its own falsifier. The
  mechanism is unchanged: the ceiling is still not increasable from inside a run, `--max-premium` above the
  parameter is refused by `executionLimit`, and raising it was a separate authorization from releasing
  `state/budget.json.kill_switch`. What $5.00 does *not* buy is a strategy entry — it buys one round trip
  whose fills, holding confirmation and close can be reconciled against the ledger.
- **The one name that cleared everything else died on a fail-closed data gap, and that is the right
  verdict.** NKE passed spread, delta, volume and premium at a $4.08 mid — two contracts affordable even at
  the AMBER risk fraction — and was refused by `EARNINGS_DATE_UNKNOWN` in `select_contracts.mjs`, which
  rejects when no date is available rather than assuming none exists. The date is genuinely unobtainable
  from the broker surface: `moomoo option-earnings-screener --option-market US_SECURITY` returns no
  `earnings_timestamp` for the name, `moomoo financials US.NKE --view earnings-history` returns only *past*
  reports, and NKE appears in none of eleven
  consecutive `moomoo earnings-calendar --market US` windows covering 2026-11-20 through 2027-02-04 (288
  rows; ITUB 2027-02-03 was the only candidate present, which cross-validates the map rather than the
  miss). Buying 28–45 DTE premium through an unscheduled earnings date is not something a parameter
  change can make safe; an operator would have to decide it explicitly, and the default stays closed.

A production run would not have seen nineteen names anyway: `funnel.tier4_chains_max` prices only the top
candidates by ADV per run, so nine of these were priced here for completeness and would have gone
unexamined. Of the decisions this measurement put on the table, one is now applied and the rest are not:
the operator authorised the pullback pattern on 20 Nov as a one-variable experiment at `params@0000009`,
which is `signals.long.pullback` / `signals.short.pullback` screened in the same pass as the breakout, only
where the breakout did not already fire on that name and side. The probe premium ceiling the operator also
raised for one bounded lifecycle moved as its own revision, params@0000010, rather than folded into this
one; `funnel.tier4_chains_max` stays as measured. Neither is a response to a liquidity reject — the
spread and open-interest caps above were not widened, and widening them is not what the experiment tests.

### The G17 order-size guard was not a control (20 Nov, found by the citation checker)

Writing `docs/architecture.md` put every L3 clause against its owning key, and `scripts/validate_config.sh`
rejected one citation because its section was wrong: the order-size fraction is a `contract` key, and the
prose had filed it under `sizing`. That section name is deliberately not repeated here in the backticked
dotted-path form — the checker reads every such token as a citation, and an example of a broken one is not
one. Following it into the code found the worse half: `scripts/select_contracts.mjs` had the same wrong path
in the comparison itself, so G17 evaluated `contracts > undefined * volume`, i.e. `contracts > NaN`, which
is false forever. The guard refused nothing on any book. It was invisible because a gate that
never fires looks exactly like a market that never violates it — the 19 Nov reject histogram above has no
`ORDER_SIZE_UNREALISTIC` row, and at the time that read as "no name was too thin to size", which was not
information G17 had supplied.

Fixed in `params@0000011` with no threshold moved. Two prompts cited the key too: `prompts/execution_agent.md`
put it under `execution.` inside a longer backticked expression, which is the form the citation checker does
not parse — so the doc-level control has a blind spot for expressions, and the durable fix is a scan of the
gate scripts' own parameter reads, not written yet. That is why this fix shipped with a constructed case
instead of a new checker: the L3 selftest raises `sizing.contracts.max` so the comparison becomes reachable,
and asserts the refusal names `ORDER_SIZE_UNREALISTIC`. It fails against the old read and passes against the
new one.

What this does *not* change: at the shipped pair of values the guard still cannot bind, because
`sizing.contracts.max` is far below one tenth of `contract.liquidity.min_option_volume_today`. It is now a
backstop that will fire if a cap moves, rather than a sentence in a rule file. No entry behaviour differs
tonight because of this fix, and no entry should be attributed to it — the revision moves so a judge can tell
the two parameter sets apart, which is the whole purpose of the stamp.

## The stock capability path
The strategy lane is options. The stock lane exists only to prove transport and book mechanics — limit
buy, fill confirmation, confirmed holding, flatten, fee reconciliation — on something whose price needs
no option chain. It is not a strategy entry: it sets no stop and no target, and it never reaches
`scripts/preflight_order.mjs`, which is options-only by design.

- `probe/stock_lifecycle.mjs` is the offline replay: share-based risk, stock fees, net R:R, stop / time /
  monitor-gap / target exits. It returns `executable: false` and must stay that way.
- `probe/moomoo_sim_stock_probe.mjs` is the CLI capability test. On 2026-11-18 its read-only stages
  proved `--market US` reaches the pinned account (same funds and positions as `US_OPTION`) and that a
  two-sided, fresh book and `max-qty` are readable. The mutating stages cannot run with that token:
  `moomoo auth status` reports `trade: false` (quote scope only), so the CLI never places the round trip.
- `probe/stock_mcp_plan.mjs` is the MCP planner, because `sim_trade_input_order` is in scope while the
  CLI token is not. Given a saved `quote_order_book` payload it prints the exact order arguments — limit
  only, RTH only, best bid/ask across venues, freshness from `data_quality.max_quote_age_seconds`, size
  and notional from `capability_probe.stock_lifecycle`, the G21 cash floor from `challenge_rules.yaml` —
  or refuses with the name of the control it enforced. The caller submits the printed object verbatim;
  nothing assembles order arguments by hand.

The 2026-11-19 09:46 ET one-shot runs that planner for a single 1-share US.SPY round trip, after the
09:45 open of `G16`'s internal entry window and before the first entry cycle at 10:00. Caps: `max_shares`
2 and `max_notional_usd` 1000, so one SPY share fits and two do not. A refusal is the test result; it is
never overridden.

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

## Auditor signing key (approvals and flatten instructions)

`preflight_order.mjs` accepts an entry only if the shortlist record carries `auditor_signature`, and (once a key is
configured) a flatten instruction only if it carries `signature`. Both are Ed25519 over the canonical JSON of the
document without that field (`scripts/audit_sign.mjs`). The gate holds only the public key.

1. On the operator's machine, never inside this repo or the agents' sandbox:
   `node scripts/audit_sign.mjs keygen --private-out ~/.drmb/auditor.pem --public-out config/auditor_pubkey.json`
   and commit only `config/auditor_pubkey.json`.
2. The auditor agent has no Bash, so it writes an unsigned approval or flatten file and the operator-run signer adds the
   signature (`sign approval <record>` / `sign flatten <file>`) before the executor reads it. Editing a document after
   signing invalidates it.
3. With no public key configured, **entries are refused** (`AUDIT: no auditor public key`) and flatten instructions fall
   back to the record fields with a stderr warning, so a missing control never stops an exit.
4. Rotating the key is replacing `config/auditor_pubkey.json`; every older unsigned or differently-signed document stops
   verifying, which is the intent.

## Full monitor tick, exits and the drawdown ladder

`scripts/monitor_tick.mjs` completes only a flat book. For a book that holds positions run
`node scripts/monitor_full.mjs --read-from DIR [--regime GREEN|AMBER|RED]`, where DIR holds the saved broker payloads plus
`marks.json` (`{position_id: {premium_bid, premium_ask, underlying_close, marked_at}}`).

It reconciles broker positions to the ledger by contract and quantity, recomputes heat from the ledger, evaluates every exit
rule (`scripts/exits.mjs`) and the drawdown ladder (`scripts/drawdown.mjs`), and publishes the heartbeat only if all of it was
evaluable. Exit 3 means no heartbeat: a mismatch, a missing mark, or an unevaluable rule. Fired exits are printed as
`close_records` for the executor and `flatten_requests` for the auditor; the tick places no order and never touches `kill_switch`.
A ladder L2/L4 writes `state/PAUSE` and an unsigned `flatten_request.json`; the operator signs the resulting instruction
(see the signing section above). The regime has no code producer yet: without `--regime` or `budget.regime`, X7 is skipped.

## The continuous workflow (`full_cycle`)

`config/schedule.json` has a `full_cycle` routine, an **alternative** to the split research / screening / audit / entry / report
routines (apply it with `ONLY=full_cycle`; do not enable both sets). Each run is one pass of the loop in
`prompts/orchestrator.md` "Continuous workflow", driven by `node scripts/full_cycle.mjs`, which reads `state/` and names the
next stage: guard, research, screening, audit, **signature**, monitor, flatten, execution, reporting.

Signing stays manual. When the driver exits 11 it lists the approvals waiting for you:

```bash
node scripts/full_cycle.mjs --emit-pending /tmp/pending
node scripts/audit_sign.mjs sign approval /tmp/pending/<decision_id>.json --key-file <private.pem>
cp /tmp/pending/<decision_id>.json state/approvals/<decision_id>.json
```

and the executor takes the record from `state/approvals/<decision_id>.json`. The next run resumes at the execution stage.
While `kill_switch` is not `false` the driver skips every entry stage, so the routine can run unattended without risk.
Known gaps: nothing produces `marks.json` or the regime in code, and the cloud broker path is unproven (AGENTS.md).
