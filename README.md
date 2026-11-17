# DRMB — Defined-Risk Momentum Breakout

An agentic options-trading system for the Moomoo × Qoder paper-trading challenge (17–28 Nov 2026).
Single-leg long calls and puts, ~30 DTE, sized so that a full loss costs 1% of equity, with the risk
controls expressed as code that refuses to produce an order rather than as instructions asking an agent
to be careful.

**Status of this working copy:** the repo is built and verified offline. The `moomoo` CLI is **not
installed here**, so no broker call has ever been made and no order has ever been submitted. Everything
below marked *verified* was verified against fixtures and a stub CLI, not against Moomoo. Read
[docs/runbook.md](docs/runbook.md) before assuming any of it is live.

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
| `config/universe.yaml` | Index-membership strategy and rank-based fallback. |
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
| `probe/` | The Day-1 sim-option probe against the broker CLI, its stub CLI, and its offline selftest. |
| `docs/cli_surface.md` | Which `moomoo …` commands are verified, which are guessed, which were refuted. `scripts/check_cli_citations.sh` enforces it. |
| `docs/mcp_surface.md` | The moomoo **MCP connector**: its tool inventory, the `sim_trade_*`-only scope, and where it disagrees with the CLI (`market` is an int, `order_type` is 1/3). |
| `state/`, `reports/` | Runtime artifacts. Ignored by git except the seed `state/budget.json`. |

## The load-bearing controls

Four things, and the rest is bookkeeping:

1. **A live order is unreachable.** The probe's allowlist is a set of read-only verbs; `order`, `crypto`
   and `grid` are not in it, and `verify_compliance.sh` asserts the absence structurally rather than
   grepping for the word. G00 also requires `account_kind == "SIMULATE"` from the broker, not from us.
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

- Skill grants are per-skill, not per-verb. The auditor must read live positions and therefore holds the
  skill that also contains order submission. `docs/runbook.md` step 1a is the Day-1 console check that
  settles whether the flag is enforced; until then `open_risk.status` says so in the config.
- `Sharpe` over an 8-session window is not statistically meaningful. The report says that in the same
  section as the number, and leads with max drawdown and expectancy in R instead.
- Three of the probe's seven questions (Q1, Q5, Q7) cannot be answered by any CLI call; they need the
  Moomoo UI or the support channel. The probe reports them as `NEEDS_UI` rather than guessing.
- `state/budget.json` ships with `kill_switch: true` and `regime: "AMBER"`. That is not a bug and not a
  placeholder to be cleared for convenience: the first run has to demonstrate it can turn those off by
  reading real broker state.
- The composite score orders a queue; it is not an entry signal. A high score with a failing structural
  condition is a rejection, and the rejection is logged with a reason code — silence is not a valid
  response to a blocked trade.

## Running it

```bash
bash scripts/validate_config.sh && bash scripts/verify_compliance.sh
bash probe/selftest.sh                    # offline, no broker
```

All four must exit 0. Then install the CLI, run the probe, and work through `docs/runbook.md` in order —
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
