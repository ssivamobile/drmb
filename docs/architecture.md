# DRMB architecture — the gate stack

This page is the reference for **how a name becomes an order**. It exists because the funnel is where the
arguments happen, and until now the criteria lived only spread across three scripts and six prompts.

Two rules govern this document, and they are the reason it names keys instead of values:

1. **No threshold is restated here.** Every criterion points at the `params.yaml` key (or the
   `challenge_rules.yaml` guard) that owns it. `scripts/validate_config.sh` fails a citation to a key that
   does not exist, so a rename cannot leave this page quietly wrong. If you need the number, read the key.
2. **A refusal is a fact, not an opinion.** Each check lists the reason code it emits, so a decision line in
   `state/decisions.jsonl` can always be traced back to a clause on this page — and a clause on this page can
   always be traced to the line that enforced it.

## The invariant that shapes every stage

`data_quality.fail_closed` is true and `data_quality.missing_field_policy` is `reject`. Consequence, applied
at every stage below: **a gate that cannot be evaluated rejects.** It does not pass, it does not warn, and it
does not substitute a default. `NO_GREEKS`, `EARNINGS_DATE_UNKNOWN`, `UNKNOWN_MCAP` and `DATA_STALE` are not
opinions about the trade — they are statements that a required input was absent. A stage that "passed anyway"
is a bug, and the same holds for a check that fires on a malformed input rather than on a bad one.

Risk **reduction** is never blocked by an entry gate: exits and closes ignore the entry-side conditions
entirely (see "The close path" below). The asymmetry is deliberate — a refused entry costs a trade, a
blocked exit costs the stop.

## The stages

```
L0  universe        scripts/refresh_universe.sh    -> state/universe.json      (what may be looked at)
L1  eligibility     scripts/screen_signals.mjs      floors, history, staleness  (may it be judged?)
L2  pattern         scripts/screen_signals.mjs      breakout | pullback, x2 sides (is there a setup?)
L3  contract        scripts/select_contracts.mjs    expiry, delta, liquidity, IV, sizing (is there an instrument?)
L4  order gate      scripts/preflight_order.mjs     state, risk, session, price, ledger (may this be submitted?)
```

L0–L3 are **per-name** filters; L4 is a **per-order** gate and is run again for every close with a different
clause set. Between them, `scripts/monitor_tick.mjs` publishes the completed-tick heartbeat that L4 demands,
and the auditor decides exits without ever holding a submit path.

---

## L0 — universe: what may be looked at

Owner: [scripts/refresh_universe.sh](../scripts/refresh_universe.sh). Output: `state/universe.json` with
`fetched_at`, the `walk` coverage block, the `floors` actually applied, and one row per name.

| # | Criterion | Owner key | Effect |
|---|---|---|---|
| 1 | US-listed symbol shape only | `universe.exclude.non_us_listed` + guard **G15** | rejects `HK.` / `SH.` / `SZ.` / `JP.` and warrants before anything else |
| 2 | Membership | `universe.sets` | the S&P 500 and Nasdaq-100 constituents plus `universe.include_etfs` |
| 3 | Walk coverage | every industry plate the broker reports | a narrowed walk is treated as a debug move and recorded as one |
| 4 | Share price floor | `universe.min_price_usd` | |
| 5 | Market cap floor | `universe.min_market_cap_usd` | unknown cap → `UNKNOWN_MCAP`, **excluded**, not admitted with a warning |
| 6 | Liquidity floor | `universe.min_adv20_shares` | 20-day average daily volume |
| 7 | Size bound | `universe.max_names_per_run` | caps the cohort so the rate limits below are survivable |
| 8 | Sector label | broker plate ownership | feeds the sector heat cap; a wrong label makes a correlated book look diversified |

Known defect, recorded rather than hidden: `universe.exclude.leveraged_etfs` and
`universe.exclude.when_earnings_date_unknown` are not applied by the builder, so they currently describe
behaviour that lives at L3/L4 instead. `universe.include_etfs` is honoured by inclusion, not by broker
metrics. Until the builder owns them, treat those keys as documentation.

## L1 — eligibility: may this name be judged at all

Owner: `screenOne` / `screenShortOne` / `screenPullback` in
[scripts/screen_signals.mjs](../scripts/screen_signals.mjs). Same order on every path, and the first failure
returns immediately — so a name is never charged two reasons when one is enough.

| # | Check | Owner key | Reason code on refusal |
|---|---|---|---|
| 1 | Enough completed bars for the slowest indicator in the pattern | `signals.long.trend.slow_sma`, the pattern's own lookback | `INSUFFICIENT_HISTORY` |
| 2 | Share price floor | `universe.min_price_usd` | `MCAP_FLOOR` |
| 3 | Market cap floor | `universe.min_market_cap_usd` | `MCAP_FLOOR` |
| 4 | ADV floor | `universe.min_adv20_shares` | `ADV_TOO_LOW` |
| 5 | The last bar is the last *completed* session, and it is not a partial | session calendar from the broker | `DATA_STALE` |

Criterion 5 is the one that gets argued with, so the reason it is stated here: a signal computed across a
half-formed bar is a different strategy than the one documented. The partial bar is dropped, not annualised.

## L2 — pattern: is there a setup

Two patterns, each evaluated on both sides. A name gets **at most one row per side**: the pullback is only
screened where the breakout did not already PASS or DEVELOP on that name and side, so an event is never
counted twice. The `:pattern` suffix appears in the reason histogram only when more than one pattern is
actually in play.

### L2a — breakout (the original sleeve)

| # | Check | Owner key | Reason code |
|---|---|---|---|
| 1 | Fast SMA above slow SMA, and the slow leg rising | `signals.long.trend.fast_sma`, `signals.long.trend.slow_sma` | `NO_TREND` |
| 2 | Trend strength floor | `signals.long.strength.adx_min` | `ADX_TOO_LOW` |
| 3 | RSI inside the extended-but-not-exhausted band | `signals.long.strength.rsi_min`, `signals.long.strength.rsi_max` | `RSI_OUT_OF_RANGE` |
| 4 | A new lookback-period extreme within the impulse window | `signals.long.breakout.lookback_days`, `signals.long.breakout.impulse_max_days` | `NO_BREAKOUT` |
| 5 | Impulse magnitude | `signals.long.breakout.impulse_min_pct` | `NO_BREAKOUT` |
| 6 | Volume confirmation on the breakout bar | `signals.long.volume.breakout_multiple` | `NO_VOLUME_CONFIRMATION` |
| 7 | Relative strength vs the benchmark | `signals.long.strength.rs_vs_spy_20d_min` | `RELATIVE_STRENGTH_FAIL` |
| 8 | Flag: consolidation length and retrace depth | `signals.long.breakout.flag_min_days`, `signals.long.breakout.flag_max_days`, `signals.long.breakout.max_retrace` | `DEVELOPING` (watch) or `NO_BREAKOUT` |
| 9 | Composite score over the shortlist cut | `composite_score.shortlist_keep_min` | `SCORE_BELOW_CUT` |

The short side mirrors this on a breakdown: `signals.short.breakout.lookback_days`,
`signals.short.strength.rs_vs_spy_20d_max`, `signals.short.strength.rsi_min`, `signals.short.strength.rsi_max`, `signals.short.strength.adx_min`, and
`signals.short.flow_confirm.put_volume_ratio_min`. Long calls require `signals.long.flow_confirm.*` to agree;
`composite_score.hard_veto_on_negative_catalyst_for` vetoes a long call against a negative catalyst.

### L2b — pullback / mean retest (`params@0000009`, one experiment, one variable)

The trend legs are the **same keys** as the breakout path; what changes is which moment in the trend is
entered. `signals.long.pullback.enabled` is the operator switch — absent or false means the pattern is never
screened, and that switch is exercised end-to-end in `main()`, not just in arithmetic tests.

| # | Check | Owner key | Reason code |
|---|---|---|---|
| 1 | Trend still intact | `signals.long.trend.fast_sma`, `signals.long.trend.slow_sma` | `NO_TREND` |
| 2 | Price traded back to the fast SMA within the retest window | `signals.long.pullback.retest_lookback_days`, `signals.long.pullback.touch_within_pct` | `NO_PULLBACK` |
| 3 | Retrace stayed shallow — resting, not breaking | `signals.long.pullback.max_depth_pct` | `PULLBACK_TOO_DEEP` |
| 4 | Volume contracted *into* the mean | `signals.long.pullback.volume.pullback_max_multiple_of_trend_leg` | `PULLBACK_VOLUME_RISES` |
| 5 | A reversal bar printed | (bar geometry from the pattern) | `NO_REVERSAL_BAR` |
| 6 | Trigger bar expanded volume out of the mean | `signals.long.pullback.volume.trigger_min_multiple` | `PULLBACK_TRIGGER_WEAK` |
| 7 | Trend strength, with its own floor | `signals.long.pullback.strength.adx_min` | `ADX_TOO_LOW` |
| 8 | RSI band — deliberately mid-range, not extended | `signals.long.pullback.strength.rsi_min`, `signals.long.pullback.strength.rsi_max` | `RSI_OUT_OF_RANGE` |
| 9 | Composite score | `composite_score.shortlist_keep_min` | `SCORE_BELOW_CUT` |

Deliberately absent: **there is no relative-strength gate in this pattern.** `signals.long.strength.rs_vs_spy_20d_min`
measures the impulse a retest does not have; keeping it would reject the pattern it describes. What is *not*
relaxed is anything downstream — every `contract`, `sizing` and liquidity cap below is exactly as it was
before the pattern existed.

`signals.long.pullback.invalidation` names the exit reference (`retest_window_extreme`), which the candidate
row carries as `trigger.level`. A close beyond it is exit X5; a retest that never resumes is the X6 time
stop. `signals.orb` is timing-only and can never open a position by itself.

Handoff: L2 writes `state/candidates.jsonl`, one row per name+side with the pattern that fired, the score,
the invalidation level and the four-part provenance stamp. `data_quality.stale_candidate_max_age_seconds`
bounds how old a row may be when L3 reads it. L2 does **not** fetch chains: that is L3's cost, not L2's.

## L3 — contract: is there an instrument

Owner: `selectOne` in [scripts/select_contracts.mjs](../scripts/select_contracts.mjs). Inputs are the chain
payload per underlying plus one snapshot payload per contract code. Order matters and is the argument: term
structure is resolved first because it bounds everything after it.

| # | Check | Owner key | Reason code |
|---|---|---|---|
| 1 | The right type exists, standard contracts only | `side` → CALL for a long leg, PUT for a short leg | `NO_CHAIN` |
| 2 | An expiry inside the DTE band | `contract.dte.min_at_entry`, `contract.dte.max_at_entry` | `NO_EXPIRY_IN_BAND` |
| 3 | Choose the expiry nearest the target at-or-above the preference | `contract.dte.target`, `contract.dte.prefer_nearest_at_or_above` | — (collapses ties to one expiry) |
| 4 | Strike grid is round or half-dollar | `contract.strike_rounding` | `NO_STRIKE_IN_DELTA_BAND` |
| 5 | Strikes within a sane distance of spot | (±25% of spot, in code) | — |
| 6 | Every candidate strike has a snapshot carrying delta and a live mid | greeks from `quote_market_snapshot` | `NO_GREEKS` |
| 7 | Delta band, tested on `abs(delta)` | `contract.delta.min`, `contract.delta.max` | `NO_STRIKE_IN_DELTA_BAND` |
| 8 | Sign must agree with the side — a put row with positive delta is a broker contradiction | (refuses rather than sizes) | `NUMBERS_DONT_RECONCILE` |
| 9 | Pick the leg closest to target; on a tie | `contract.delta.target`, `contract.delta.on_tie_choose` | — |
| 10 | Spread as a share of mid | `contract.liquidity.max_spread_pct_of_mid` | `SPREAD_TOO_WIDE` |
| 11 | Open interest | `contract.liquidity.min_open_interest` | `OI_TOO_LOW` |
| 12 | Contract volume today | `contract.liquidity.min_option_volume_today` | `OPTION_VOLUME_TOO_LOW` |
| 13 | Premium band | `contract.premium_usd.min`, `contract.premium_usd.max` | `PREMIUM_OUT_OF_BAND` |
| 14 | IV rank, or the absolute fallback when there is no history | `contract.iv.rank_reject_above`, `contract.iv.absolute_fallback_iv_reject`, `contract.iv.fallback_min_history_observations` | `IV_RANK_TOO_HIGH` / `IV_ABSOLUTE_REJECT` |
| 15 | The expected move must not already be paying for the move | `contract.expected_move.min_multiple_of_required_structural_move` | `EXPECTED_MOVE_ALREADY_PRICED` |
| 16 | The denominator for #15 comes from the pattern's own pole | `structural_move_pct` from the L2 row | `NO_GREEKS` if absent |
| 17 | Earnings distance | `screening.earnings_min_calendar_days`, `screening.earnings_min_sessions` | `EARNINGS_TOO_CLOSE` / `EARNINGS_DATE_UNKNOWN` |
| 18 | Size from the risk budget, not the lot | `sizing.risk_per_trade_pct_of_equity`, `sizing.contracts.min` | `CONTRACTS_BELOW_MINIMUM` |
| 19 | Per-position notional cap | `sizing.max_position_notional_pct_of_equity` | `EXPOSURE_CAP` |
| 20 | Order size vs the strike's own volume | `contract.max_order_qty_fraction_of_strike_volume` | `ORDER_SIZE_UNREALISTIC` |
| 21 | Round-trip fee drag against R | `sizing.max_fee_drag_pct_of_R` | `FEE_DRAG_TOO_HIGH` |

Three clauses are load-bearing and easy to "fix" in a way that costs money:

- **#7 is unsigned.** `schema/shortlist.schema.json` declares delta as a positive range, because the
  direction of the position is `side`, not the sign of a greek. `docs/mcp_surface.md` §3b records that
  `quote_market_snapshot` returns a *signed* delta — so a band test that compares the raw value can never
  pass a short leg. That is a silent zero, not a rejection.
- **#17 is fail-closed.** `EARNINGS_DATE_UNKNOWN` refuses. The operator decided on 20 Nov to keep it that
  way rather than reinterpret it, which is why names with no confirmed earnings date do not appear.
- **#15/#16 are one check with two halves.** Implied move is `spot · iv · √(dte/365)`; the required move is
  the pattern's invalidation distance. Without the second, the first is unfalsifiable, so the row is refused
  with `NO_GREEKS` naming what was missing.
- **#20 is a backstop, and it was dead until 20 Nov.** `contract.max_order_qty_fraction_of_strike_volume`
  was read from the wrong section, which made the comparison `contracts > NaN` — false forever, and not one
  neighbouring case could tell the difference because every other gate passed anyway. It is also unreachable
  at the shipped pair of values: `sizing.contracts.max` is smaller than one tenth of
  `contract.liquidity.min_option_volume_today`, so the guard can only bind once a cap moves. The selftest
  constructs that condition by raising the cap, so the gate is now live in the sense that matters — a future
  widening meets a check that fires rather than a clause in a document.
- **The general form of that bug is not caught by the citation checker.** A dotted read written inside a
  longer backticked expression (`qty <= some.key * volume`) is not treated as a citation, so a key can be
  cited under the wrong section in prose and stay green. The control that would catch it is a scan of the
  gate scripts' own parameter reads; it is not written yet, which is why #20's fix came with a constructed
  case instead of a checker.

Rate limits that make this affordable: `funnel.tier4_chains_max`, `funnel.request_min_interval_ms`,
`funnel.retries.max`.

## L4 — order gate: may this be submitted

Owner: [scripts/preflight_order.mjs](../scripts/preflight_order.mjs). One flag on the command line makes an
order an **entry** (`open`) or a **close**; the entry set is a superset in the risk clauses and a subset in
the ledger clauses. The gate also *emits* the MCP argument object for `sim_trade_input_order` — the executor
passes it verbatim rather than assembling one.

### Account and state (both paths)

| Check | Owner | Refusal |
|---|---|---|
| Pinned competition account only | `config/schedule.json → paper_account`, guard **G00** | budget, caller and pin must all agree |
| Kind is SIMULATE | `budget.account_kind` | hard block; a live account is not a configuration option |
| Kill switch | `state/budget.json → kill_switch` | operator-only; no scheduled run may set or clear it |
| Pause file | `state/PAUSE` | flatten-only: blocks opens, never blocks closes |
| Budget freshness | `budget.as_of`, `budget.date` | re-marked from broker before any order |
| ET date rollover | `scripts/budget_rollover.mjs` | a stale `date` refuses entries |
| Order counters | guard **G10**, `budget.orders_today_*` | local reserve vs organizer limit |
| Position count | `sizing.max_concurrent_positions` | |
| Remote execution lease | `scripts/cloud_state.sh` lease | run id + token verified against the remote holder |
| Fund revival | argv scan | any `reset`/`refill`/`recharge`/`restore` is refused outright (guard **G24**) |

### Entry only

| Check | Owner | Refusal |
|---|---|---|
| Completed monitor tick is current | `execution.heartbeat_max_age_seconds` | `WATCHDOG_SILENT` |
| Heartbeat belongs to this account and this position count | `schema/heartbeat.schema.json` | `WATCHDOG_SILENT` |
| Auditor approval | `execution.audit_timeout_seconds` | no entry without it (`execution.never`) |
| Regime can carry risk | `regime.red.new_entries`, `sizing.risk_per_trade_pct_of_equity` | a RED book has no size |
| Score over the cut | `composite_score.shortlist_keep_min` | |
| Portfolio heat | `sizing.max_portfolio_heat_pct_of_equity` | |
| Premium-at-risk budget | `sizing.max_portfolio_premium_pct_of_equity` | the backstop that bounds the tail the heat cap understates |
| Sector heat | `sizing.max_sector_heat_pct_of_equity` | |
| Single-underlying exposure | `sizing.max_single_underlying_notional_pct` | guard **G12** |
| Cash floor | guard **G21** | |
| Entry window | `execution.entry_window_et` | guard **G16** |
| Blackout / market closed / holiday | calendar from broker trading days | guard **G22**, macro events |
| Limit only | `execution.order_type` | market orders are not authorized |
| Slippage vs recorded mid | `execution.max_slippage_pct_of_recorded_mid` | we cross the spread once, not twice |
| Quote age | `data_quality.max_quote_age_seconds` | |
| Contract provenance | `record.contract_source` | codes must be copied from the chain read, never typed |

### The close path

Exits are judged against the **ledger and the rule**, never the entry conditions. A close must cite an
`exit_rule_id` that exists in `params.exits` or `params.drawdown_ladder`; the contract count comes from the
rule's `close_fraction` applied to the held quantity, not from the executor; the position must be in
`state/positions.jsonl` with matching contract and enough held; X8 must shed the worst risk-adjusted
positions, not the easiest; and a flatten-class rule requires `state/flatten_instruction.json` with an
auditor `signed_by`, today's `signed_at`, session kind `auditor`, and an explicit `position_ids` array.
Stale marks on a close are refused with the reason that an exit priced from an old book is a market order in
disguise.

## Exits and the drawdown ladder

`params.exits` is **first match wins in priority order**: X0 hard stop, X1 expiry guard, X10 exercise guard,
X2 earnings guard, X9 final-day flatten, X5 structural stop, X7 regime stop, X8 heat stop, then the two
take-profit tranches and X6 time stop. Each carries its own `close_fraction` and `actor`;
`flatten_class` rules are auditor decisions delivered through the instruction file. X9 reads its date and
deadline from `challenge_rules.yaml#G22.final_day` and
`challenge_rules.yaml#G22.final_day_flatten_deadline_et` — restating either here is how a flatten cron and a
rule once fired on different days.

`params.drawdown_ladder` is citable by id (L1–L6) so "we flattened because the drawdown said so" is
checkable against a number. A rung whose action flattens is flatten-class and needs the same signature.

## Cross-cutting

- **Provenance.** Every row carries `params@ rules@ universe@ macro@` from `configVersion()` in
  [scripts/monitor_tick.mjs](../scripts/monitor_tick.mjs), which reads the four files. Bump
  `meta.revision` in the same commit as the change it describes, or the attribution claim in `README.md`
  becomes false.
- **Sleeves.** `sleeves.base` and `sleeves.15dte` share every cap above. The 15dte sleeve exists to test
  one thing — whether the DTE floor helps or hurts expectancy — and its P&L is not evidence about the base
  strategy.
- **Coverage ≠ shortlist.** A stage that looked at a name and refused it is recorded with its reason; a stage
  that could not look (missing klines, unreadable snapshot) is recorded as a gap, never as a rejection.
- **Verification before publish or commit** is the seven suites in `AGENTS.md`, and `selftest_gate.sh` now
  runs the L2 selftest plus a `main()` end-to-end so a screener regression cannot ship green.

## What is not proven by this page

L3 has never passed a contract end-to-end on live data: the 19 Nov rehearsal refused everything with
`NO_CHAIN` / `NO_GREEKS` because chain and snapshot payloads were never fetched for the shortlisted names.
The cadence ceiling (`execution.heartbeat_max_age_seconds`) is not met by the local scheduler — measured
median completed-tick gap far exceeds it — so an entry run must take its own completed tick immediately
before submission, which is a contract in `prompts/orchestrator.md` that has never been exercised for a
strategy entry. Both are open work, not settled design.
