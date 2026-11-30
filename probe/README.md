# Day-1 capability probe

`moomoo_sim_option_probe.mjs` answers one question before four agent prompts, a risk engine and eleven
schedules are built on top of it: **can the authorized paper account actually buy and sell single-leg US
options through this CLI, and what does the data look like when it does?** The current authorization is
non-competition SIMULATE account `2037813`, broker type `1`, market `100`; the probe rejects config or
broker-enumeration drift from that tuple, and no probe order is allowed while its `kill_switch` is true.

Two option limit orders were accepted and cancelled on the historical competition account on 18 November
2026; neither produced a verified fill. That frozen evidence is not permission to submit on the new lane.

## Run it

```bash
sh probe/selftest.sh                              # offline, against fixtures/fake_moomoo.sh
node probe/moomoo_sim_option_probe.mjs            # read-only discovery, no order placed
node probe/moomoo_sim_option_probe.mjs --underlying=US.QQQ
DRMB_PROBE_AUTHORIZE=PAPER_OK node probe/moomoo_sim_option_probe.mjs --account <verified-paper-id> --execute   # authorised round-trip attempt
```

The approved account is pinned by `config/schedule.json → paper_account`; another account id is rejected
before any account-scoped call. Local capability tests have standing user authorization in `AGENTS.md`;
this does not enable unattended strategy trading or change Desktop tool permissions.

`--execute` needs **both** the flag and the environment variable, and then still asks for a typed
confirmation code unless `--yes` is passed (the unattended path, for an agent-driven run). It submits at
most one contract at a time at a fresh quoted ask, subject to spread, slippage and non-increasable
premium limits. The broker's last trade must be inside the spread and strictly below that buy limit.
A close uses a fresh bid, never a percentage subtracted from the entry. Every mutation also checks the
remote lease identified by `DRMB_RUN_ID`, `DRMB_LEASE_TOKEN` and `DRMB_RUNTIME_STATE`; acquire and
release that lease using the local run contract in `docs/runbook.md`. No lease means no submission.

Exit codes: `0` the run completed; read the individual verdicts, `1` a safety abort or incomplete round
trip — an order may already have been submitted, `2` Q7a reports a rejected submission — inspect the broker
response before inferring a capability limit, `3` an environment problem (CLI missing, auth failed).

A rejection is diagnostic evidence, not proof that options are unsupported. An uncertain submission or
incomplete close requires account reconciliation before repeating the probe; it is never retried here.

## Separate stock lifecycle replay

`node probe/stock_lifecycle.mjs --replay <observations.json>` validates a supplied stock plan, context
and event sequence without making any broker call or producing executable order arguments. It uses
shares, stock fees, structural stop/target prices, fee-inclusive reward:risk, actual-fill recalculation,
monitor-gap detection and time/session exits. Unknown fills, unmatched holdings and partial exits do
not produce a flat verdict. `probe/selftest.sh` exercises these paths with synthetic observations.
This is offline lifecycle validation, **not** evidence of a stock order, broker fill or timely real exit.
The production options gate remains options-only; a broker stock execution lane is still required.

## Research coverage

`node probe/research_coverage.mjs /absolute/path/to/moomoo` is a read-only local collector. It verifies
all broker index-membership pages, fetches snapshots and resumes completed daily histories within the
per-run budget. Its same-session cache and coverage summary live under ignored `probe/out/research/`.
A cached quote is not a fresh entry quote; a developing watchlist is not an approved shortlist. Scheduled
agents remain MCP-only and must report their own coverage rather than inherit a claim of completion.

## What each stage asserts

| Stage | Questions | What it settles |
|---|---|---|
| 0 environment | Q0a–Q0c | CLI installed, token valid, API reachable |
| 0b command surface | Q0d–Q0f | `--format json` is real; every command this repo cites is callable with the flags we pass; the flat names that aggregates swallow (`plate-list`, `capital-flow`, `news-search`…) are *not* roots. Reconciles against [docs/cli_surface.md](../docs/cli_surface.md). Costs no API calls. |
| 1 session | Q1a–Q1b | market state readable; `trading-days` usable as the holiday guard |
| 2 accounts | Q2a–Q2e | which accounts exist, that the pinned one is `SIMULATE`, funds readable, `US_OPTION` position query accepted |
| 3 chain | Q3a–Q3e | rows exist in the 21–45 DTE band, whether `--start/--end` is mandatory, the real field names, the contract grammar |
| 4 fields | Q4a–Q4f | delta / IV / bid-ask / OI / volume / book depth — the screening gates are only as real as this row |
| 5 sizing | Q5a | `sim order max-qty` accepts an option symbol |
| 6 remark | Q6a–Q6b | after a completed round trip, read back `--text` if available; broker deduplication remains UNKNOWN because no duplicate orders are submitted |
| 7 round trip | Q7a–Q7g | one open → confirmed fill and sellable holding → one close → confirmed flat book; fees are measured only when both order rows expose them |

`findings.json` and `FINDINGS.md` land in `probe/out/option-probe-<stamp>/`, which is gitignored — the
directory can contain account ids.

## What this probe cannot tell you

Stated because a green report invites over-trust:

* **Whether fills are realistic.** One order at one moment measures plumbing, not slippage. The sim
  backend may fill a limit at mid regardless of the book; the strategy's fee/slippage assumptions get
  their evidence from `fills.jsonl` over sessions, not from here.
* **Quote entitlement tiers for OPRA.** If Q4c/Q4d come back thin, that may be a permissioning tier
  rather than an API shape, and the fix is account-side.
* **Whether `--text` survives the day.** Q6b checks it now; a delayed-cancel path could still lose it.
  The Execution prompt re-reads it before every close for that reason.
* **Fee schedule at scale.** Q7g reports observed fees separately from the model, and remains UNKNOWN
  when either leg has no fee field. One round trip cannot validate all fee tiers.
* **Whether the auditor cannot submit.** `can_submit_orders` and `order_scope` are local declarations,
  not Forward runtime permission fields. Runtime tool grants require independent verification (runbook step 1a).

## Safety properties, and how they are tested rather than claimed

* `moomoo()` refuses any argv whose first token is not in the allowlist; `order`, `crypto`, `grid` are
  absent by construction, as is live-account inventory. Unknown roots and any token matching
  `reset|refill|recharge|restore|revive` throw — G24 makes a reset
  a disqualification, so it is not reachable from here even by accident.
* Buy/sell calls must carry unique `--account`, `--market US_OPTION`, `--type limit` and `--text`
  values. Cancellation requires the account and market, not unsupported limit/text flags. An order
  mutation without the internal mutating authorization throws before spawning the CLI.
* `sh probe/selftest.sh` is wired into `scripts/verify_compliance.sh` and runs the probe against a stub
  CLI. It asserts both directions: the gates refuse an unauthorized submit, **and** an authorized run does
  reach the submit — a gate that only ever refuses would pass a one-sided test. Section G additionally
  sabotages the stub's help text to prove Q0e/Q0f can go red.

The stub is a shell script in `fixtures/`. Selftests never contact a broker; real probe artifacts in
`probe/out/` are separate evidence and must not be confused with fixture findings.
