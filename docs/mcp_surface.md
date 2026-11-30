# The moomoo MCP connector — inventory and scope rule

## Provenance (read this before trusting anything below)

This page was written on **2026-11-17** from the **Qoder App connector inventory** — `manage_app_mcp`
`list_servers` / `list_tools` against `serverId 3d25d070-ad1a-4e54-ab57-c288913b2a58`
(`connectorId moomoo`, source kind `market`, `scopeKind user`, `transportKind streamableHttp`,
`authorizationKind managed-gateway`, `status ready`, `enabled true`, `total 104` tools).

When it was first written, no MCP tool on this connector had been invoked from this repository, and the
connector's tools were not exposed in that Desktop session. Both have since changed: on **2026-11-18** the
connector's tools were exposed in a later session. Account discovery, positions, index identification
and paginated constituent reads have since run successfully; the dated sections identify their evidence.
Other entries remain tool names and input schemas, not proof of successful execution. The 104 total lists 100 here;
`list_tools` rejected `offset=100`, so the `crypto_account_*` tail may be longer than what is transcribed.
Treat the family names in §3 as the unit of the rule, not the individual rows.

The local CLI is installed and has completed read-only research plus two accepted/cancelled paper
option-order tests. It belongs to the explicitly authorized local probe lane, not scheduled Desktop or
cloud runs. Those agents use MCP. Neither OpenD nor the GUI application is a substitute CLI or a cloud
prerequisite; this project does not install OpenD.

## 1. Why this page exists

Three transports now reach Moomoo, and they do not share a vocabulary:

| Transport | Reach order? | Named by | Status here |
|---|---|---|---|
| `moomoo` CLI | yes, `sim order buy/sell` | `docs/cli_surface.md` | installed; authorized local capability/research probes only |
| `moomoo-sim-trading` skill (Cloud Agents) | yes | `config/schedule.json → templates.*.skills` | unwired: every template has `skills: []` (§5) |
| moomoo MCP connector (this page) | yes — **and it also reaches live** | tool names, snake_case | installed, user-scoped; the cloud transport, granted per template in `templates.*.mcp_allow` |

The prompts were written against the first two. The connector is the third, and it is the one that will be
in front of a human working in Qoder IDE. It is also the only one of the three whose tool list contains an
unconditional live-order verb. That is the whole reason for this file.

## 2. The sim path — in scope

`sim_trade_*` is the paper-trading surface, and it is the **only** family here that may be cited by a
prompt, config, schema or script for the purpose of transacting.

| Tool | Shape of the call |
|---|---|
| `sim_trade_account_list` | no parameters; returns the simulated business accounts (`acc_id`, `market_id`, account type). Its own description says: for US common shares/ETFs/**options** use the US margin + short-selling account with `market_id=100`. |
| `sim_trade_cash_info` | `acc_id`. Cash, frozen funds, max buying power, NAV, holdings value, unrealised P&L. |
| `sim_trade_position_list` | `acc_id` (+ market) |
| `sim_trade_history_order_list` | `acc_id`, `market` (required); `time_begin`/`time_end` as **microsecond** integers, `page_size` (default 50), `next_key` cursor |
| `sim_trade_max_buy_sell` | `acc_id`, `market`, `symbol`, `order_type` required; `price` required for limit; `order_id` when modifying |
| `sim_trade_input_order` | required `acc_id`, `market`, `symbol`, `order_type`, `order_side`, `qty`. `order_type`: **1 = limit, 3 = market**. `order_side`: 1 = buy, 2 = sell. `order_trade_time_type`: 0 unset / 1 intraday only / 2 incl. pre- and after-hours. `price` and `qty` are **strings**. `text` ≤ 100 bytes. |
| `sim_trade_modify_order`, `sim_trade_cancel_order` | order-id keyed |

Four things on this page change or confirm design decisions, and they belong in `state/` provenance rather
than in a prompt's prose:

- **`market` is an integer `market_id`, not a string.** The competition CLI path uses `--market US_OPTION`;
  MCP uses the pinned `paper_account.market_id`. The gate emits both transport forms and tests their
  account, market and order-side mapping. Do not copy CLI market labels into MCP arguments.
- **There is no client order id.** `text` is documented as "order notes … stored only, not used in
  logic" — the same conclusion the probe's Q2c was written to test on the CLI. The idempotency design
  (`--text` as a correlation token, never as a dedupe key) survives, but it must not be upgraded to "this
  prevents duplicates".
- **The connector states the duplicate rule itself**: "*Non-idempotent ordering: when a timeout occurs or
  the result is unknown, first check today's orders to avoid duplicate submissions.*" That is the broker's
  own words for the reconcile-before-resubmit path, i.e. `sim_trade_history_order_list` before any retry.
- **`order_type: 3` (market) exists on the paper surface.** `params.execution.order_type: limit` and
  assertion 5 of `verify_compliance.sh` are what keep it from being used; neither is redundant.

Use the option symbol returned by the broker's chain verbatim; never build one from an expiry or strike.
CLI order and position rows may omit the `US.` prefix when referring to the same contract. Normalize only
that observed prefix for reconciliation, not the contract's expiry, right or strike.

## 3. The out-of-scope families — the rule, not a suggestion

Challenge rules G00/G24 and `AGENTS.md` §1 say paper trading only. The connector's inventory includes:

- `trading_order_place`, `trading_order_replace`, `trading_order_cancel`, `trading_order_confirm` — live
  securities orders, including algo types (TWAP/VWAP/POV/slicer/peg/iceberg). `trading_order_place`'s own
  description says that when a user intends to place an order it "must be considered together with
  `sim_trade_input_order` … and the final account selection should be confirmed by the user". That
  "confirm with the user" is a prompt-injection-shaped nudge toward the live account, and it is exactly the
  sentence an autonomous run must not be able to act on.
- `crypto_*` — live crypto account and order tools. `moomoo-crypto` is uninstalled by design; this family
  is the same capability arriving by another route.
- `account_*` (`account_funds`, `account_positions`, `account_orders_*`, `account_fills_*`,
  `account_authorized_trd_accs`, `account_trading_info`) — reads of **real** brokerage accounts. A read is
  not a disqualification, but our reports, prompts and logs have no business containing a live account's
  positions or ids, and `account_authorized_trd_accs` is how an agent discovers the live `acc_id` in the
  first place. Out of scope by the same rule that keeps `state/budget.json → account_id` pointed only at
  the competition SIMULATE account.

**In scope for data**: the `quote_*` family, `news_search`, `quote_community_search`,
`quote_economic_calendar_*` — read-only market and reference data. Nothing there can move money.

`scripts/verify_compliance.sh` asserts §3 structurally: no file under `prompts/ config/ schema/ tools/`
or any `scripts/*.mjs` may name a `trading_order_`, `crypto_` or live `account_` tool. That check is
deliberately a check on the *artifacts the agents read*, because the connector being present in a session
is not something this repo controls — only what our prompts point at is.

## Index membership and paper market (verified 18 Nov 2026)

`quote_stock_basicinfo` confirms `US..SPX` (S&P 500 Index) and `US..NDX` (Nasdaq 100 Index).
`quote_valuation_index_component_stock_list` reads constituent securities, with `symbol`, `limit`
(maximum 50), and `next_key`; follow `pagination.has_more` and validate unique count against `total`.
Observed totals: 503 and 101 securities respectively. Index membership is reference coverage, not
proof that every name passes the strategy's liquidity or entry conditions.

`sim_trade_account_list` confirms competition account 5829941 has `market_id=100`. The schema
identifies this as the US margin-paper market for common stocks, ETFs and options. This is not an
options-only market; the repository's strategy gate remains options-only. Stock lifecycle tests must
use a separate bounded test policy and the same account, never another paper account.

## 3b. The greeks read the L3 gates on (verified 20 Nov 2026)

`quote_market_snapshot` is the **only** connector surface that returns a contract's greeks and its book in
the same row, so it is what `scripts/select_contracts.mjs` is fed. One call, `code_list` ≤ 400, dated
contract symbols (`US.NOW261218P95000`, not `US.NOWP95000` — the abbreviated form is refused and, in a
batch, takes the valid codes' rows down with it). Per option row it returns `delta` (**signed**: `-0.585` on
a put, so a delta-band test must compare `abs(delta)` or the short leg can never pass), `gamma`, `theta`,
`vega`, `rho`, `bid_price`/`ask_price` with sizes, `volume`, `option_open_interest`,
`option_implied_volatility`, `option_expiry_date_distance`, `option_strike_price`, `option_type`,
`option_contract_multiplier`, `premium` and `data_date`/`update_time`.

Two units this page exists to record, because both silently invert a gate:

- **`option_implied_volatility` is a percentage, not a fraction** — NOW's December 95 put reads `52.927`
  for 52.9%. `params.yaml#contract.iv.absolute_fallback_iv_reject` is `0.90`, so a run that compares raw
  broker IV rejects every contract in the book; `select_contracts.mjs` divides by 100 and says so in its
  header.
- **A row outside the session is still returned, still filled in, and still dated.** `data_date` plus
  `update_time` are the only signal that a bid/ask is a memory rather than a market: on 20 Nov 00:15 SGT the
  reads looked dead but were live (`data_date: 2026-11-19`, `update_time` 11:08 **ET**, `market_state`
  `AFTERNOON`) because this host runs on SGT and New York was mid-session. Any gate on
  `contract.liquidity.max_spread_pct_of_mid` therefore has to check the date against the **New York**
  calendar day, not the local clock — `select_contracts.mjs`'s `bookStaleness` does, and prints
  `WARNING stale_book` rather than reporting a closed market as illiquid.

The MCP `quote_option_chain` surface was **not** used and its greek fields remain unverified on this
transport; the CLI's chain carries static metadata only (see `docs/cli_surface.md`), and the two routes
agree on every field this repo has compared between them.

## 4. Cross-check against `docs/cli_surface.md`

The flat tool names are evidence for the refuted-as-a-command table there, and they corroborate rather than
contradict it:

- `news_search`, `quote_capital_flow`, `quote_financials_statements`, `quote_option_strategy_spread` exist
  as **spec names** — consistent with the aggregate-plus-`--view` shape the CLI actually imposes
  (`quote_rest.go` registers a REST spec as a root command only if no aggregate claims it). The exact
  spec → view spelling inside each aggregate is not established by this page; `docs/cli_surface.md` is
  still the authority for what `--view` values exist. Either way the two wrong forms this repo already
  records as refuted (citation-check:ignore) — `moomoo capital-flow` and `moomoo news-search` (citation-check:ignore)
  — stay wrong: the spec name exists, the root command does not.
- `quote_plate_list` / `quote_plate_stock` likewise sit under `plate`, whose two views this repo already
  uses as `plate --view list` and `plate --view stocks`.
- `quote_market_state`, `quote_trading_days`, `quote_option_chain`, `quote_option_expiration_date`,
  `quote_option_volatility`, `quote_option_exercise_probability`, `quote_stock_screen`,
  `quote_option_screen` all exist — so every question the probe asks of the CLI has an equivalent read that
  does not need the binary installed. That is useful for Day 1 if the CLI install is blocked: the data
  questions (Q1, Q3, Q4, Q5) can be answered through the connector, while the **CLI-specific** questions
  (Q0d–Q0f surface, Q2c `--text` round-trip, exit codes, `--format`) cannot, and the report must say which
  transport produced each answer.

What none of this settles: the competition `acc_id`, whether the gateway session is already scoped to the
paper account, quote entitlement tiers, fill realism, fees, and whether the platform enforces
`can_submit_orders` (still runbook step 1a).

## 5. The decision (taken 2026-11-18 by the operator)

The build order assumed the scheduled agents transact through the `moomoo-sim-trading` **skill**, and that
a human verifying by hand would use the **CLI**. The connector adds a third way, and the three are not
interchangeable at the flag level. Answered:

1. **`tmpl_execution` transacts through this connector**, attached to each Forward Template as an
   `mcp_toolset` with a Vault-held Moomoo OAuth credential. Recorded in
   `config/schedule.json → templates.tmpl_execution.transport`. Reason: an `mcp_toolset` can be
   default-deny with a per-tool allowlist, which is the only per-verb control on offer. A skill or a Bash
   grant cannot be narrowed below "everything the CLI can do".
2. `scripts/preflight_order.mjs` stays in front of it. It now emits `mcp.arguments` for
   `sim_trade_input_order` beside the CLI argv, built from `params.yaml#execution.mcp` and
   `config/schedule.json → paper_account.market_id`. The executor passes that object verbatim.
   `selftest_gate.sh` asserts its shape on both paths.
3. The CLI stays the local/probe transport (runbook step 1b, `probe/`). The skill route is unwired in the
   cloud. Each template's Moomoo allowlist is in `config/schedule.json → templates.*.mcp_allow`, and only
   `tmpl_execution` lists an order verb.

Observed through this connector on 2026-11-18 (`sim_trade_account_list`): `5829941` is titled
"Moomoo x Qoder AI Paper Trading Agent Challenge", `account_type 2`, `market_id 100`. The other paper
accounts on the login are type 1. That was the broker call the original transport decision rested on.

## 6. Account-enumeration addendum (2026-11-30)

The current `sim_trade_account_list` returns seven accounts, all `account_type: 1`, and omits the
competition account `5829941`. The local `moomoo` CLI independently enumerates the same seven accounts.
Direct account-scoped MCP reads for cash, positions, and order history on `5829941` / market `100`
still return `ret_code: 0`; they show cash/equity `99997.86`, no positions, and four terminal capability
orders. The read-only evidence cannot determine why the account disappeared from enumeration.

`scripts/monitor_tick.mjs` requires the pin to be present in a genuine account-list payload and therefore
refused with `ACCOUNT_PIN_ABSENT:5829941`. That was the correct fail-closed behavior under the competition
policy. The explicit operator authorization below superseded that policy for the new isolated testing lane;
it did not rewrite this historical finding. The full account, order, market, and closeout evidence is
preserved in [closeout/2026-11-30/broker_snapshot.json](../closeout/2026-11-30/broker_snapshot.json)
and [closeout/2026-11-30/submission.md](../closeout/2026-11-30/submission.md).

## 7. Authorized non-competition lane (2026-11-30)

The operator explicitly authorized non-competition paper implementation testing on `2037813` only.
`sim_trade_account_list` identifies it as `account_type: 1`, `market_id: 100`; the historical competition
account was `account_type: 2`. The current pin therefore checks all three fields, not just the numeric id.
Broker type `2`, market `11` (US futures), and historical account `5829941` are rejected by config,
readiness, monitor, lease and preflight regressions.

This lane uses isolated state repository `drmb-state-2037813`. It starts with `kill_switch: true`, no
completed-monitor heartbeat and no inherited competition records. No strategy, capability or probe order
may be submitted until the operator explicitly approves release. Local automations remain MCP-only:
`sim_trade_*` plus read-only `quote_*`; the CLI remains operator-only for probes and CLI-specific discovery.
