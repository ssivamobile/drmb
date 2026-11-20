# DRMB — Defined-Risk Momentum Breakout

An agentic options-trading system for the Moomoo × Qoder paper-trading challenge (17–28 Nov 2026).
Single-leg long calls and puts, ~30 DTE, sized to the configured stop-risk budget (not a guaranteed
maximum loss of 1% of equity), with the risk
controls expressed as code that refuses to produce an order rather than as instructions asking an agent
to be careful.

**Status (2026-11-18):** local broker reads and two accepted, subsequently cancelled option orders
are evidenced on competition SIMULATE account 5829941. No filled round trip is yet verified. Local
MCP automations complete, but consecutive completed monitor ticks land 113–191 seconds apart, so the
60-second freshness ceiling refuses every entry. Raising it to 180 was tried under `params@0000005`
and its pre-registered falsifier fired the same day (tick ages 186s and 191s); it is reverted in
`params@0000006` and entries stay disabled until the cadence itself is fixed. The cloud lane
is blocked by missing repository mounts; no cloud schedule is deployed. Offline regression results
are not broker lifecycle evidence. See [docs/runbook.md](docs/runbook.md).

---

## The strategy in one paragraph

Momentum breakout continuation, bought as a 30-day call (or put on a breakdown) at 0.65 delta, entered
after a flagged impulse move with confirming volume and flow, sized at 1% of equity risk, stopped at 45%
of premium paid, with an exit ladder that prefers taking profit at +1R and is structurally incapable of
averaging down. It fits the challenge because the scoring rewards risk-adjusted return and trade count
without requiring either, and a defined-premium long option makes the maximum loss a number we know
before we pay it — which is the only way to keep a 12-day window survivable when one bad trade can cost
20% of the account.

The choice is deliberate in its constraints: single-leg only, so no spreads and no assignment surprises;
21–45 DTE, so theta is a known cost over a 4-session average hold rather than a cliff; long-only, so
"short" here means a long put, not a shortable stock.

## What is in here

| Path | What it is |
|---|---|
| `config/params.yaml` | Every number the system uses. **Thresholds live here and nowhere else.** |
| `config/challenge_rules.yaml` | The rule set (G00–G25) with the guard that enforces each one. |
| `config/macro_calendar.yaml` | Event blackouts. Provisional rows say so and name how to settle them. |
| `config/universe.yaml` | Reference index definitions and broker plate-derived eligibility/sector mapping. |
| `config/schedule.json` | Qoder Forward Mode templates, identities, crons, skill pins. |
| `prompts/` | The five agent prompts. They cite `params.yaml`; they do not restate it. |
| `schema/` | JSON Schemas for every artifact passed between agents, plus examples. |
| `scripts/preflight_order.mjs` | **The gate.** Re-derives every permission check and prints the argv, or refuses. |
| `scripts/selftest_gate.sh` | Proves the gate authorizes good records and refuses bad ones, both paths. |
| `scripts/selftest_universe.sh` | Runs the universe builder against a stub CLI in a temp tree: floors, sector keys, missing fields, empty responses. |
| `scripts/check_cli_citations.sh` | Every `moomoo …` in the repo must be a command the CLI has. Five were not. |
| `scripts/verify_compliance.sh` | Eligibility assertions. A FAIL here means a claim in this file is false. |
| `scripts/validate_config.sh` | Parses everything, resolves `$ref`s, checks thresholds agree, finds dangling cites. |
| `scripts/apply_schedules.sh`, `pin_skills.sh`, `refresh_universe.sh` | Operator actions: schedules, versions, universe. |
| `tools/bs.mjs` | Black–Scholes IV/greeks fallback for when the broker returns none. |
| `probe/` | Bounded option capability probe, resumable read-only index research, separate offline stock lifecycle replay, and regression tests. |
| `docs/cli_surface.md` | Which `moomoo …` commands are verified, which are guessed, which were refuted. `scripts/check_cli_citations.sh` enforces it. |
| `docs/mcp_surface.md` | The moomoo **MCP connector**: its tool inventory, the `sim_trade_*`-only scope, and where it disagrees with the CLI (`market` is an int, `order_type` is 1/3). |
| `docs/architecture.md` | **The gate stack.** Every filter from L0 to L4 with the key that owns its threshold and the reason code it emits, plus the clauses that are load-bearing and the ones that are not yet proven. |
| `state/`, `reports/` | Ignored runtime paths, including symlinks into the authoritative state clone. |
| `config/bootstrap_budget.json` | Immutable, entries-blocked bootstrap; never overwrites existing shared state. |

## The load-bearing controls

Four things, and the rest is bookkeeping:

1. **Implemented order paths are paper-only.** The probe permits explicitly guarded simulated orders
   and read-only verbs; live `order`, `crypto` and `grid` are excluded. This is a code-path guarantee,
   not proof that Desktop permissions hide every live tool. G00 pins the competition SIMULATE account.
   The moomoo MCP connector is a second route to the same capability and is installed user-wide, so the
   assertion is made about the artifacts the agents read: only `sim_trade_*` and the read-only `quote_*`
   family may appear in a prompt or config (`docs/mcp_surface.md`).
2. **`Reset Card` cannot be constructed.** The gate rejects any command containing
   `reset|refill|recharge|restore`, and the compliance script fails if such a command string exists
   anywhere in the code (G24 is automatic disqualification, so this is proved by absence of capability).
3. **The auditor's approval is required by the executor's own view of the record** — `executor_view` in
   `schema/shortlist.schema.json` pins `approved_by_auditor` to `const true`, so an unapproved proposal is
   not a record the execution agent can read as valid (handbook §8.2).
4. **The exit path is checked, not trusted.** A close must cite a rule id that exists in `params.yaml`,
   name a position the broker ledger shows as open, take a size the *rule* specifies (`close_fraction`),
   carry marks younger than 60 seconds, and for a portfolio flatten bear an auditor signature the executor
   cannot mint. It is never blocked by an entry gate — reducing risk is always permitted.

## Where the design is honest about being weak

- Cloud templates declare per-tool MCP grants with order verbs denied to the auditor, but cloud runtime
  verification is blocked on mounts. Local roles run in one conversation and are not process-isolated;
  prose role separation is not a platform permission guarantee.
- `Sharpe` over an 8-session window is not statistically meaningful. The report says that in the same
  section as the number, and leads with max drawdown and expectancy in R instead.
- The probe has verified session, quote, depth and sizing reads plus order acceptance/cancellation.
  Filled option and stock broker lifecycles, measured fees and timely post-fill monitoring remain open;
  synthetic stock replay tests do not settle them.
- `config/bootstrap_budget.json` blocks entries and carries no observed funds. The first run must
  reconcile broker state; only a human may release `kill_switch` in the live state clone. Reading
  funds never authorizes an agent to release it, and changing the bootstrap cannot release it.
- The composite score orders a queue; it is not an entry signal. A high score with a failing structural
  condition is a rejection, and the rejection is logged with a reason code — silence is not a valid
  response to a blocked trade.

## Running it

```bash
bash scripts/validate_config.sh
bash scripts/verify_compliance.sh
bash scripts/selftest_gate.sh
bash scripts/selftest_universe.sh
bash scripts/check_cli_citations.sh
bash scripts/selftest_cloud_state.sh
bash probe/selftest.sh
```

All seven must exit 0. Then run the bounded local probe and work through `docs/runbook.md` in order —
the steps are dependencies, not suggestions.

## Credentials

`.env` is gitignored and is never read into a prompt, a report, or client-side code. The Qoder PAT is
server-side only; the Slack token is scoped to the channel and the bot identity. `verify_compliance.sh`
scans tracked files for token-shaped strings, which is a content check — the classic failure is a valid
token pasted into a prompt because it was convenient while debugging, and that filename looks innocuous.

## Not financial advice

Paper trading, simulated funds, a competition with a judge. Nothing here is investment advice, and the
strategy loses money in a choppy tape by construction: a breakout system pays for a small number of large
winners with a majority of small losers.
