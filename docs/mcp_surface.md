# The moomoo MCP connector — inventory and scope rule

## Provenance (read this before trusting anything below)

This page was written on **2026-11-17** from the **Qoder App connector inventory** — `manage_app_mcp`
`list_servers` / `list_tools` against `serverId 3d25d070-ad1a-4e54-ab57-c288913b2a58`
(`connectorId moomoo`, source kind `market`, `scopeKind user`, `transportKind streamableHttp`,
`authorizationKind managed-gateway`, `status ready`, `enabled true`, `total 104` tools).

When it was first written, no MCP tool on this connector had been invoked from this repository, and the
connector's tools were not exposed in that Desktop session. Both have since changed: on **2026-11-18** the
connector's tools were exposed in a later session, and `sim_trade_account_list` was called once (§5,
the only broker call this page rests on). Everything else here is still the tool *names and input schemas*
as the App reports them, which is a different claim from "this worked". The 104 total lists 100 here;
`list_tools` rejected `offset=100`, so the `crypto_account_*` tail may be longer than what is transcribed.
Treat the family names in §3 as the unit of the rule, not the individual rows.

Also on this machine, unrelated to the connector: `/Applications/moomoo.app` and
`/Applications/moomoo_OpenD.app` are running, OpenD is listening on `127.0.0.1:11111`, and
`~/.moomoo/certs/` holds a certificate pair. None of that is the `moomoo` **CLI** this repo's probe and
`scripts/refresh_universe.sh` shell out to — `/Applications/moomoo.app/Contents/MacOS/moomoo` is the GUI
executable, and `command -v moomoo` is still empty. The CLI remains uninstalled; the connector does not
replace it, and runbook step 1b is unchanged.

## 1. Why this page exists

Three transports now reach Moomoo, and they do not share a vocabulary:

| Transport | Reach order? | Named by | Status here |
|---|---|---|---|
| `moomoo` CLI | yes, `sim order buy/sell` | `docs/cli_surface.md` | not installed; probe settles it on Day 1 |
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

- **`market` is an integer `market_id`, not a string.** The CLI takes `--market US`; the connector takes
  `market: 100`. A prompt line copied from one transport to the other is wrong in a way that no validator
  here currently catches, because `config/params.yaml → execution.market` reads `US`. Any executor run
  through the connector needs an explicit mapping, and the mapping is a parameter, so it goes in params.
- **There is no client order id.** `text` is documented as "order notes … stored only, not used in
  logic" — the same conclusion the probe's Q2c was written to test on the CLI. The idempotency design
  (`--text` as a correlation token, never as a dedupe key) survives, but it must not be upgraded to "this
  prevents duplicates".
- **The connector states the duplicate rule itself**: "*Non-idempotent ordering: when a timeout occurs or
  the result is unknown, first check today's orders to avoid duplicate submissions.*" That is the broker's
  own words for the reconcile-before-resubmit path, i.e. `sim_trade_history_order_list` before any retry.
- **`order_type: 3` (market) exists on the paper surface.** `params.execution.order_type: limit` and
  assertion 5 of `verify_compliance.sh` are what keep it from being used; neither is redundant.

Option symbols are the Moomoo dotted form: `US.AAPL261120C275000` — `US.` + underlying + `YYMMDD` +
`C`/`P` + strike in thousandths. The symbol builders in `prompts/` must emit that shape, not an OCC-style
`AAPL261120C00275000`. Unverified against a live chain until the probe or one `quote_option_chain` call
says otherwise.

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
accounts on the login are type 1. That is the only broker call this page rests on.
