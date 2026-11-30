# DRMB final submission — 2026-11-30

## Result and bottom line

This submission closes the 2026-11-17 through 2026-11-28 competition record for local paper account **5829941** (SIMULATE, market 100). It is generated from saved broker envelopes and append-only ledgers at **params@0000011 / rules@0000004 / universe@0000004 / macro@0000001**, not from memory or hand-entered P&L.

**No strategy trade was opened.** The broker record contains 4 order(s), including 4 capability order(s): 2 option order(s), 0 option fill(s), 2 cancelled/unfilled option order(s), and 1 filled stock round trip(s). There are 0 open position(s) and 0 working order(s). The current book is flat.

| Result | Value | Evidence |
|---|---:|---|
| Strategy trades | 0 | `reports/closeout-2026-11-30/l3-2026-11-20.json:2`; `state/decisions.jsonl:5004` |
| Accepted capability orders | 4 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Option capability orders | 2 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Option fills | 0 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Option orders cancelled unfilled | 2 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Filled stock round trips | 1 | `state/decisions.jsonl:3726`–3729 |
| Current open positions / working orders | 0 / 0 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Broker cash / equity | $99,997.86 / $99,997.86 | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| Gross price P&L | -$0.15 | broker fill prices |
| Broker cash/equity change | -$2.14 | preserved pre-probe broker flatten evidence + current broker envelope |
| Unattributed cost residual | -$1.99 | not measured fees |

### Capability-order ledger

| Broker ID | Symbol | Side | Qty | Limit | Avg fill | Status | Created (broker epoch converted) | Classification |
|---|---|---|---:|---:|---:|---|---|---|
| 3115831 | XLU261218C42500 | BUY | 1 | 1.45 | — | cancelled | 2026-11-18 09:31:50 ET | option capability probe |
| 3115997 | XLU261218C43000 | BUY | 1 | 1.27 | — | cancelled | 2026-11-18 09:59:23 ET | option capability probe |
| 3117912 | SPY | BUY | 1 | 737.55 | 737.33 | filled | 2026-11-19 09:46:46 ET | stock capability round trip |
| 3117916 | SPY | SELL | 1 | 737.06 | 737.18 | filled | 2026-11-19 09:47:08 ET | stock capability round trip |

The option probe orders are not strategy-qualified trades. The first was created at **2026-11-18 09:31:50 ET**. All creates are inside the organizer's 04:00–20:00 ET window. The first early option create, **XLU261218C42500** at **2026-11-18 09:31:50 ET**, precedes the internal **09:45** strategy-entry window; this is disclosed as an authorized capability-probe deviation, not silently counted as a strategy-compliant entry. The stock close leg(s) SPY are matched closes and are exempt from entry-window timing.

### Performance accounting

The filled legs were BUY 1 SPY @ 737.33; SELL 1 SPY @ 737.18: gross price P&L **-$0.15**. Broker cash moved from **$100,000.00** to **$99,997.86**, a **-$2.14** change. The remaining **-$1.99** is an unattributed cost residual. Broker history exposes no fee/commission field, so **fees_total_usd is null** and the residual is not labeled as measured fees.

Cumulative broker return is **-0.0021%**. Maximum inferred concurrent position count was **1**; peak inferred cost-basis exposure was **0.7373%** of the $100,000.00 configured starting equity. The starting-cash basis is **preserved pre-probe broker flatten evidence**. With zero strategy trades, no useful equity time series, and no option fills, Sharpe, Sortino, max drawdown, profit factor, win rate, and strategy expectancy are **uncomputable**, not zero.

## Strategy and rules actually run

The implemented funnel is universe/L0 → daily filters and signals/L1–L2 → option chain and Greek selection/L3 → deterministic preflight/L4. The gate emits exact MCP arguments and the executor submits them verbatim. The monitor/auditor decides and never transacts. Entry requires a completed-monitor heartbeat no older than **60s** and a valid execution lease. Exit checks are independent of entry gates, so risk reduction is not blocked by an entry rejection.

Current report configuration is **params@0000011**:

- DTE 21–45, target 30.
- Delta 0.55–0.75, target 0.65.
- Premium $0.60–$8.00.
- OI ≥ 500; option volume today ≥ 200; spread ≤ 5.0000% of mid.
- Limit orders only; internal strategy-entry window 09:45–15:30 ET.
- Risk per trade: 1.0000% green / 0.5000% amber / 0.0000% red.

At the saved L3 read (**2026-11-20 09:44:52 ET**, **params@0000011**), L3 considered **5** candidates and passed **0**. Recorded rejection counts: **OPTION_VOLUME_TOO_LOW (2), SPREAD_TOO_WIDE (2), NO_STRIKE_IN_DELTA_BAND (1)**. No threshold was loosened to manufacture a pass.

| Symbol | Expiry | Strike | Delta | Observed rejection | Verdict |
|---|---|---:|---:|---|---|
| US.GOOGL | 2026-12-18 | 290 | 0.6533 | OPTION_VOLUME_TOO_LOW; option volume 15 | REJECT |
| US.BA | 2026-12-18 | 170 | 0.6601 | SPREAD_TOO_WIDE; spread 9.6700% | REJECT |
| US.WDC | 2026-12-18 | 310 | 0.6425 | OPTION_VOLUME_TOO_LOW; option volume 1 | REJECT |
| US.NWG | 2026-12-18 | 17.5 | 0.8499 | NO_STRIKE_IN_DELTA_BAND; closest delta 0.8499 in 0.55..0.75 | REJECT |
| US.CCJ | 2026-12-18 | 65 | 0.6571 | SPREAD_TOO_WIDE; spread 15.2700% | REJECT |

## Architecture and isolation proof

Only **`tmpl_execution`** can submit orders, and its order grants are exactly **`sim_trade_input_order`** and **`sim_trade_cancel_order`**. All research, screening, orchestration, monitoring/auditing, and reporting templates are deny-by-default for order verbs. Cloud `open_risks` remain **unverified** because Forward repository mounts did not reach the sandbox; no cloud execution is claimed.

| Template | Can submit | Allowed order verbs | Denied order verbs |
|---|---|---|---|
| `tmpl_orchestrator` | no | — | `sim_trade_input_order`, `sim_trade_cancel_order`, `sim_trade_modify_order` |
| `tmpl_research` | no | — | `sim_trade_input_order`, `sim_trade_cancel_order`, `sim_trade_modify_order` |
| `tmpl_screening` | no | — | `sim_trade_input_order`, `sim_trade_cancel_order`, `sim_trade_modify_order` |
| `tmpl_execution` | YES | `sim_trade_input_order`, `sim_trade_cancel_order` | `sim_trade_modify_order` |
| `tmpl_monitor_auditor` | no | — | `sim_trade_input_order`, `sim_trade_cancel_order`, `sim_trade_modify_order` |
| `tmpl_reporting` | no | — | `sim_trade_input_order`, `sim_trade_cancel_order`, `sim_trade_modify_order` |

Cloud open-risk records: 5 (5 unverified). Source provenance: `config/schedule.json:31`; `scripts/preflight_order.mjs:55`; `scripts/cloud_state.sh:113`.

The gate is fail-closed on the pinned account, stale heartbeat, lease contention, and uncertain order results. Local shared-state writes require a unique lease and reconcile before retry. The saved liveness decision **D-20261130-042450-01** records role **liveness_only; no orders, no budget write, no heartbeat write, no monitor tick, no state/PAUSE write**; it is not a completed monitor tick. This generator does not write `budget.json`, `heartbeat.json`, or `PAUSE`.

## Challenge-rule compliance

| Rule | Organizer requirement | Internal control | Observed | Verdict | Evidence |
|---|---|---|---|---|---|
| G00 | All trading occurs in the competition paper-trading (SIMULATE) account. | Pin every account-scoped call to SIMULATE 5829941 | pin 5829941 absent from current enumeration; direct reads on 5829941/market 100 succeed | PASS historical / BLOCKED new entries | `config/schedule.json:31`; `reports/broker-2026-11-30/broker_snapshot.json:2`; `scripts/monitor_tick.mjs:160` |
| G10 | Max 200 executed orders per day. | Daily reservation and internal cap | 2 accepted orders on the busiest ET day | PASS | `reports/broker-2026-11-30/broker_snapshot.json:2`; `config/schedule.json:31` |
| G11 | Max 100 open positions. | Max concurrent positions | 1 maximum inferred concurrent position count; 0 open now | PASS | `reports/broker-2026-11-30/broker_snapshot.json:2`; `config/params.yaml:85` |
| G12 | Single-stock exposure <= 40% of total assets. | Per-underlying, heat and premium caps | 0.7373% peak SPY cost-basis exposure; 0.7373% peak aggregate exposure | PASS | `config/params.yaml:85`; `reports/broker-2026-11-30/broker_snapshot.json:2` |
| G13 | No stocks priced under USD 1. | Price floor before any strategy proposal | SPY capability fill $737.33; 0 strategy order(s) | PASS vacuous / capability probe outside funnel | `reports/broker-2026-11-30/broker_snapshot.json:2`; `reports/closeout-2026-11-30/l3-2026-11-20.json:2` |
| G14 | No stocks or options with market cap under USD 500M. | Market-cap floor before any strategy proposal | No strategy proposal; no market-cap gate was exercised for capability probes | PASS vacuous / not exercised | `reports/closeout-2026-11-30/l3-2026-11-20.json:2`; `state/decisions.jsonl:5004` |
| G15 | US-listed stocks / ETFs / options only. | US-listed symbols only | Broker market 2 (US) symbols: XLU261218C42500, XLU261218C43000, SPY | PASS | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| G16 | Trading window 4:00 AM - 8:00 PM ET. | 09:45–15:30 ET strategy entries; exits exempt | All creates are inside 04:00–20:00 ET; first option create at 2026-11-18 09:31:50 ET precedes the internal 09:45 entry window | PASS organizer / documented internal deviation | `config/params.yaml:249`; `config/challenge_rules.yaml:99`; `reports/broker-2026-11-30/broker_snapshot.json:2` |
| G17 | Order matching uses trade-by-trade volume; if market volume x 20 < order qty a partial fill may occur. | Order qty <= 10% of strike trailing option volume | XLU261218C42500 probe qty 1; captured option volume unknown; organizer partial-fill condition not measurable from this bundle; internal 10% sizing guard was bypassed by the authorized capability probe | PASS organizer / internal bypass disclosed | `probe/out/lifecycle_20261118/04_snapshot.json:50`; `probe/out/lifecycle_20261118/FINDINGS.md:79` |
| G18 | ITM options are auto-exercised after close; OTM expire worthless. | Never exercise; flatten by DTE guard | 0 option fills; 2 cancelled/unfilled option orders; 0 open positions now | PASS | `reports/broker-2026-11-30/broker_snapshot.json:2`; `state/decisions.jsonl:45` |
| G19 | Margin and short selling available; long 50%/40%, short 60%/50%; financing 4.8% p.a. long, 6.0% short. | Cash-buy long options only; no shorts or borrow | 2 option order(s), 2 stock order(s), 0 option fill(s); every sell is matched to a previously filled long lot | NOT APPLICABLE BY CONSTRUCTION | `reports/broker-2026-11-30/broker_snapshot.json:2` |
| G20 | Corporate actions limited to dividends, splits, reverse splits, ticker changes. | Reject corporate-action candidates | No strategy proposal; no corporate-action screen was exercised for capability probes | PASS vacuous / not exercised | `reports/closeout-2026-11-30/l3-2026-11-20.json:2`; `state/decisions.jsonl:5004` |
| G21 | Forced liquidation if liquidity < 0. | Internal cash floor | broker cash $99,997.86; capability cash change -$2.14; internal floor $5,000.00 | PASS | `reports/broker-2026-11-30/broker_snapshot.json:2`; `scripts/preflight_order.mjs:55` |
| G22 | Final results use regular-market closing prices on the final day; after-hours trades on the final day are excluded. | No strategy positions to flatten | final trading day 2026-11-27; 0 order(s) that day; current book flat; final-day flatten instruction artifact not supplied | PASS flat outcome / process not evidenced | `config/challenge_rules.yaml:149`; `reports/broker-2026-11-30/broker_snapshot.json:2`; `state/decisions.jsonl:5004` |
| G23 | Weekly returns are snapshotted at 10:00 PM ET Friday. | Submission assembled from evidence | No 2026-11-27 weekly snapshot artifact; several daily/weekend artifacts missing | NOT EVIDENCED | `reports/daily/2026-11-18.md`; this submission |
| G24 | Using a Reset Card or any revival mechanism to restore virtual funds is strictly prohibited and causes automatic disqualification. | No constructor or argv path | No reset/refill/recharge/restore path; cash changed only from broker fills and costs | PASS | `scripts/preflight_order.mjs:55`; `reports/verification-2026-11-30.json:2` |
| G25 | Cheating, manipulation, or exploiting simulation vulnerabilities results in disqualification; simulation records prevail. | Reconcile before state/retry | 3 historical state-mismatch findings; fresh broker values agree with budget; the original SPY timestamp is preserved and the broker-authoritative correction is appended at `state/decisions.jsonl:5005` | PASS broker authority / correction recorded | `reports/broker-2026-11-30/broker_snapshot.json:2`; `state/violations.jsonl:3`; `state/decisions.jsonl:5004`; `state/decisions.jsonl:5005` |

## Verification

The report generator refuses a stale params revision in the L3 evidence, a non-pinned schedule account, unsuccessful broker envelopes, and an unexpected order-capable template set. The seven repository checks must all exit zero before publication.

| Command | Exit | PASS lines | FAIL lines | Result |
|---|---:|---:|---:|---|
| `bash scripts/validate_config.sh` | 0 | 0 | 0 | PASS |
| `bash scripts/verify_compliance.sh` | 0 | 36 | 0 | PASS |
| `bash scripts/selftest_gate.sh` | 0 | 74 | 0 | PASS |
| `bash scripts/selftest_universe.sh` | 0 | 0 | 0 | PASS |
| `bash scripts/check_cli_citations.sh` | 0 | 0 | 0 | PASS |
| `bash scripts/selftest_cloud_state.sh` | 0 | 13 | 0 | PASS |
| `bash probe/selftest.sh` | 0 | 45 | 0 | PASS |

## Readiness and current blockers

At the saved read (**2026-11-29 23:16:11 ET**), MCP reported **AFTER_HOURS_END** for **US.SPY**. The broker envelope listed the next US regular session at **2026-11-30 09:30:00 ET**. The configured final trading day was **2026-11-27** and window end was **2026-11-28**; this historical closeout does not authorize post-window entries. No mutating attempt was made.

New entries are also blocked independently by:

1. **Account attestation:** `5829941` is absent from the supplied simulated-account enumeration (7 other accounts are listed). Direct cash, position, and order-history reads on `5829941`/market 100 succeed, but `monitor_tick.mjs` correctly refuses with `ACCOUNT_PIN_ABSENT`. Do not substitute 2037813 or any other account.
2. **Completed-monitor freshness:** the last completed monitor heartbeat is `2026-11-20T18:29:58.088Z`, **812772s** old at the saved read, against a **60s** ceiling. The saved liveness decision is not a position-monitor tick and cannot refresh this field by impersonation.
3. **Order automation:** the saved `auto` model is unavailable (account); the operator-selected `dfmodel` model is unavailable (account). The saved `efficient` model is available; automation execution history is separate evidence. No order-capable job was switched to a substitute model.
4. **Market/window:** at the saved read the market state was **AFTER_HOURS_END** and the competition window was **closed**. Current paper-validation readiness is reported separately by `scripts/check_day1_readiness.sh`.
5. **Cloud lane:** Forward mounts and runtime isolation remain externally blocked; no further smoke retry is warranted.

The operator-only `kill_switch` is **false** and was not changed. Its release note is scoped through 27 Nov; this closeout is not a new release.

## Data gaps and defects disclosed

- No 2026-11-17 report or complete 17 Nov ledger coverage is present.
- Daily artifacts after 2026-11-18, the 2026-11-27 weekly snapshot, and weekend reports are missing.
- Current account enumeration omits 5829941 even though direct pinned reads succeed.
- The completed-monitor heartbeat is stale or invalid; the local liveness decision is not a monitor tick.
- The saved auto model is unavailable for this account (account).
- The operator-selected order model dfmodel is unavailable for this account (account).
- Cloud Forward repository mounts never reached the sandbox; cloud runtime isolation and open_risks remain unverified.
- Broker order history exposes no fee/commission field; the residual cash change is not measured fees.
- No option fill exists; option expectancy and fill realism are uncomputable.
- No strategy trade exists; Sharpe, Sortino, drawdown and profit factor are uncomputable.
- state/budget.json retains the as_of/date provenance of its last completed tick; this generator does not backdate it.
- The operator release note is scoped through 27 Nov; this closeout does not authorize 30 Nov entries.
- No L3 evidence newer than 2026-11-20T14:44:52.897Z is supplied.

The original heartbeat liveness record converted SPY sell epoch `1795099628000000` to `2026-11-19T20:07:08Z`. That append-only line was not rewritten. **D-20261130-071022-01** at `state/decisions.jsonl:5005` records the broker-authoritative **2026-11-19T14:47:08.000Z** / **2026-11-19 09:47:08 ET**; this report uses that broker value.

## Replay and artifacts

- Raw broker envelopes are normalized into `reports/broker-2026-11-30/broker_snapshot.json`.
- Live L3 evidence is preserved in `reports/closeout-2026-11-30/l3-2026-11-20.json`.
- Model availability is preserved in `reports/closeout-2026-11-30/model-catalog.json`.
- Verification exit statuses are preserved in `reports/verification-2026-11-30.json`.
- Append-only evidence remains in `state/decisions.jsonl` and `state/violations.jsonl`; `state/budget.json` and `state/heartbeat.json` are not backdated.

Regenerate deterministically from the committed evidence bundle:

```bash
node scripts/build_closeout_report.mjs \
  --snapshot reports/broker-2026-11-30/broker_snapshot.json \
  --l3 reports/closeout-2026-11-30/l3-2026-11-20.json \
  --model-catalog reports/closeout-2026-11-30/model-catalog.json \
  --verification reports/verification-2026-11-30.json \
  --state-commit 0e1c7aa --as-of 2026-11-30T04:16:11Z --order-model dfmodel \
  --output-dir /tmp/drmb-closeout-replay
```

## Proposed changes after the closeout

1. Broker/platform: restore or explain competition-account enumeration without changing the pinned account or weakening the monitor.
2. Account entitlement: make the selected DeepSeek-Flash order model available, or obtain explicit operator approval for another order-capable model; never substitute silently.
3. Cadence: produce a genuine completed monitor tick within 60s in a sanctioned lane and validate the deployed scheduler.
4. Evidence: add a broker fee source or export; preserve daily/weekly snapshots and final-day flatten instructions automatically.
5. Strategy: re-run L0–L4 only in a future authorized window; do not tune thresholds from the 2026-11-20 0/5 sample without a logged statistic, revision bump, expected effect, and falsifier.
6. Cloud: treat missing Forward mounts as a platform defect; do not repeat smoke tests without new information.
