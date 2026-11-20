# CLI command surface — what is verified, what is guessed

Every `moomoo …` string in this repository is a claim about a binary we do not own. This file records how
each claim was checked, so a wrong one is a documented gap rather than a live-fire defect. `bash
scripts/check_cli_citations.sh` fails if a prompt, config, or script cites a command that is not listed
here as callable.

Sources: `specs.go` (the REST spec table), `quote_rest.go` (aggregate commands + registration),
`sim.go`, `option.go`, extracted from the CLI source. **The extraction is partial** — it covers the quote
group, `sim`, and `option`. A command absent from it is `UNVERIFIED`, not `ABSENT`; the Day-1 probe
answers that with the CLI's own help text (Q0d–Q0f) and this file gets corrected from the finding, not the
other way round.

## Why the flat names are the dangerous ones

`quote_rest.go:init()` registers a REST spec as a root command **only if no aggregate claims it**:

```go
registered := registerQuoteRESTAggregateCommands(specs)
for i := range specs {
    if registered[specs[i].Cmd] || specs[i].Group != quoteGroupID { continue }
    rootCmd.AddCommand(newQuoteRESTCommand(&specs[i]))
}
```

So `plate-list`, `plate-stock`, `capital-flow`, `news-search`, `financials-statements`, `short-interest`
and the other 40-odd entries in the spec table are **reachable only through their aggregate**. They exist
in the source, they look exactly like commands, and `moomoo plate-list` is not one. Five of those forms
were cited in this repo before the audit that produced this file.

## Aggregate commands — use these

| Command | Selector | Views |
|---|---|---|
| `broker` | `--view` | `current`, `history` — **HK only**; a US request returns `[UNSUPPORTED]` (Q4e, v0.5.0) |
| `capital` | `--view` | `intraday`, `history`, `distribution` |
| `company` | `--view` | `profile`, `executives`, `background`, `efficiency` |
| `corporate-actions` | `--view` | `splits`, `buybacks`, `dividends`, `rehab` |
| `economic-calendar` | `--view` | `hot`, `search` |
| `financials` | `--view` | `statements`, `revenue`, `earnings-history`, `earnings-move` |
| `ipo-list` | `--view` | `HK`, `US`, `SG`, `MY`, `CN` |
| `option-data` | `--view` | `expiration`, `strategy`, `spread`, `probability`, `volatility` |
| `plate` | `--view` | `list`, `stocks`, `owner` |
| `research` | `--view` | `morningstar`, `consensus`, `rating` |
| `search` | `--type` | `news`, `community`, `feed` |
| `shareholders` | `--view` | `overview`, `institutional`, `changes`, `holder-detail`, `insider-holders`, `insider-trades` |
| `short` | `--view` | `volume`, `interest` |
| `watchlist` | `--view` | `groups`, `list`, `add`, `delete`, `move-out` |
| `valuation` | `--view` | `detail`, `plate-stocks`, `index-stocks`, `index-plates` |

Note `search` selects with `--type`, not `--view`. Anyone who has used three of the others will not notice.

## Command trees from the other extracted files

| Command | Shape | Notes |
|---|---|---|
| `sim account list` | no flags | `--account`/`--market` here is an unknown-flag error |
| `sim account funds` | `--account` | no `--market` |
| `sim position` | `--account`, `--market` | book of record. **`--market US_OPTION` does not filter the list**: on 19 Nov it returned `pstn_id 719735 symbol SPY qty "0" mv "0"`, the residue of the stock round trip, identically to `--market US`. Count exposure (`qty` or `mv` non-zero), never rows |
| `sim order buy\|sell <symbol> <qty>` | `--account`, `--market`, `--type`, `--price`, `--text`, `--session` | **submits immediately**; no dry-run gate on this path |
| `sim order place <qty>` | as buy/sell plus required `--symbol`, `--side` | the generic form; we do not use it |
| `sim order list` | `--account`, `--market` | **not only open orders** — the 19 Nov read returned `3117912`/`3117916` at `status 4, qty 1, cum_qty 1` (filled) and `3115997` at `status 5, cum_qty 0` (cancelled). It is the poll endpoint for *today's* orders; there is no `sim order status <id>`. Deriving "nothing in flight" from this list requires the `cum_qty === qty` / cancelled-with-no-fill tests, not an empty list |
| `sim order history` | `--account`, `--market`, `--start`, `--end`, `--page-size`, `--next-key` | `--start`/`--end` are **microsecond timestamps**, not dates |
| `sim order modify <order-id>` | `--account`, `--market`, required `--qty`, `--price` | |
| `sim order cancel <order-id>` | `--account`, `--market` | |
| `sim order max-qty <symbol>` | `--account`, `--market`, `--price`, `--type`, `--order-id` | |
| `option chain <symbol>` | `--start`, `--end` (yyyy-MM-dd), `--index-option-type`, `--filter-standard` | defaults to the next 30 days — an explicit window is mandatory for a 21–45 DTE band |

Defaults worth repeating, because both are silent: `--account` omitted ⇒ **the first simulated account**;
`--market` omitted ⇒ **HK**.

## Verified payload fields for the order poll (real run, 18 Nov 2026, CLI v0.5.0)

Observed on order `3115831` in account `5829941`, `--market US_OPTION`, `--format json`:

- `sim order list` returns a **top-level** `{ "orders": [ … ] }`. `sim order history` wraps the same rows in
  `{ "data": { "orders": [ … ] }, "pagination": { "has_more": false, "next_key": "0" } }`. A parser that only
  looks under `data` reads the live poll as empty.
- Each row carries `order_id`, `qty`, **`cum_qty`**, `avg_fill_price`, `price`, `side`, `status`,
  `order_type`, `order_trade_time_type`, `symbol` (the bare option code, `XLU261218C42500`, with no `US.`
  prefix), `stock_name`, `text`, and `create_time`/`update_time` in **microseconds**.
- There is no `filled_quantity`, `filled_qty`, `traded_qty` or `order_status` string on this payload. The
  filled quantity is `cum_qty`. The probe aborted a healthy, unfilled order on 18 Nov because it looked only
  for the first four names; `probe/selftest.sh` now has a case for the real shape.
- `status` is an integer, and only two values are evidenced here: `2` on a submitted limit order with
  `cum_qty: "0"` and an empty `sim position`, and `5` on the same order after `sim order cancel`. Do not treat
  the enum as known — reconcile against `sim position` and `cum_qty`, not against a status code.

## Verified index membership and paper matching (18 Nov 2026)

`moomoo valuation US..SPX --view index-stocks --limit 50 --sort-type 1 --format json`
returns `data.stock_list` and `pagination.{total,has_more,next_key}`. Continue with `--next-key`;
verify unique symbols equal the reported total. The broker currently returns 503 S&P 500 securities
and 101 Nasdaq-100 securities (`US..NDX`). The previous claim that no constituent endpoint exists was
wrong. MCP `quote_stock_basicinfo` confirms these index symbols; the equivalent read endpoint is
`quote_valuation_index_component_stock_list`.

The applicable market is the US margin-paper account (`market_id=100`), including stocks and options.
Official [margin-paper rules](https://www.moomoo.com/us/support/topic3_966), rule 17, require the last
trade to be within the bid/ask and a buy limit above the last (sell below it) for queue eligibility.
A queued order is not a guaranteed fill. The separate stock-paper article describes different matching;
do not mix the two account models.

The recorded XLU test had bid 1.20, ask 1.34 and last/limit 1.27. Its unchanged midpoint was not above
the last. The quote timestamp was older than the configured freshness ceiling and spread exceeded
the strategy limit; this does not establish the broker's sole reason for nonfill. The probe now uses
fresh quoted ask/bid values without inventing a tick increment, enforces entry spread/slippage and the
non-increasable capability premium ceiling, and does not price an exit as entry minus a percentage.

## Verified flat roots (not claimed by any aggregate)

`market-state` (positional **symbols in `MARKET.CODE` form** — `moomoo market-state US.SPY`. A bare market
label is rejected: `Error: parsing symbol: symbol must use MARKET.CODE format`. There is no `--market`
flag, and there is no `--code-list` flag either; the only own flags are `--is-contain-ba`,
`--is-contain-overnight` and `--is-need-crypto-multi-broker`. Settled by real run, v0.5.0, 17 Nov 2026 —
this row previously said "positional codes / `--code-list`", and the `US` form this repo cited everywhere
was one of the shapes that sentence allowed). Reading the signature is itself a command:
`moomoo market-state --help` exits 0 with `Usage: moomoo market-state <symbol...> [flags]` and lists
`-h, --help` among the flags (real run, v0.5.0, 20 Nov 2026, alongside the negative control
`moomoo market-state --market US`, which exits 1 with `Error: unknown flag: --market`). That pair is why
`check_cli_citations.sh` exempts `--help` and nothing else in the positional slot — asking a command for
its own usage is a read, inventing a query flag is a false claim about the surface,
`trading-days` (`--market`, `--start`, `--end` all required; defaults HK / TODAY / TODAY+30),
`earnings-calendar` — settled by real run, v0.5.0, 20 Nov 2026, after `moomoo earnings-calendar --help`
exit 0 and a live window returned 84 rows. Flags are `--market` (HK/US/SH/SZ/CN/SG/JP/AU/CA/MY),
`--begin-date`, `--end-date`, `--count` (default 100) and `--sort-type`
(HOT/MARKET_CAP/OPTION_VOLUME/IV/IV_RANK/IV_PERCENTILE/RT_MARKET_CAP). **The window may span at most
seven days**: `--begin-date 2026-11-20 --end-date 2027-01-04` exits 1 with
`Error: quote.earnings_calendar: [BAD_REQUEST] begin_date and end_date must span at most 7 days`, which is
why an earnings map for a 21–45 DTE band is built by walking consecutive windows rather than in one call.
The payload is `{items: […]}` with `code`, `earnings_date` (`YYYY-MM-DD`), `earnings_timestamp`
(microseconds), `name`, `period_text`, `pub_type` (`BEFORE`/`AFTER`), `published` and the
`eps_predict`/`revenue_predict`/`ebit_predict` estimates. The claim that it carries a timestamp *unlike*
`option-earnings-screener` was wrong and is corrected here: the screener carries `earnings_timestamp` too
(microseconds on both surfaces), so the two are alternatives rather than a source and a fallback, and
`state/earnings.json` is now the union of both. 20 Nov 2026, real runs: 15 consecutive 7-day calendar
windows 2026-11-20..2027-02-28 returned 304 US rows and dated 99 of the 520 cohort names; the screener's 28
pages returned 5596 rows and dated 96; the two agree on 95 shared names and differ by one day on AVGO, MU
and TAK, which is why the published map takes the **earlier** date (a one-day error must shorten
`screening.earnings_min_calendar_days`, never lengthen it). Two calendar windows — 2026-12-25..2026-12-31
and 2027-01-01..2027-01-07 — printed `{}`: a valid empty answer, not a failure, so a walker that treats
empty stdout-or-`{}` as an error will report a fetch failure for a holiday week. A
name's absence from every window is not evidence it has no earnings date; it means this endpoint did not
return it, and `select_contracts.mjs` refuses with `EARNINGS_DATE_UNKNOWN` rather than inferring safety.
`stock-screen`, `option-screen`, `warrant-screen`, `combo-option-quote`, `future-info`,
`referencefuture-list`.

`order-book <symbol>` is verified by installed v0.5.0 help and a read-only run on 18 Nov 2026:
`moomoo order-book US.F261218C11000 --format json` returned a top-level array of symbol rows,
with `code` and `books[]`; each book has `exchange`, `ask_list` and `bid_list`, whose levels carry
`price` and `volume`. The observed option had ask 0.70 × 49 and bid 0.67 × 4. `--num` caps depth
allowed by market-data permissions; its default returns the permitted maximum. These are overnight
observations, not authorization or fresh prices for an entry. Empty or one-sided books do not prove
usable two-sided depth.

## Settled on Day 1 by real run — was Unverified

`version`, `check`, `auth`, `account`, `quote`, `snapshot`, `kline`, `basicinfo`. Q0d/Q0e/Q0f ran against
`moomoo` v0.5.0 on 17 Nov 2026: `--format json` is a real global flag, all ten commands the system depends
on are callable with the flags we pass, and the aggregate-swallowed flat names are confirmed *not* to be
roots (Q0f is the negative control, and it held). The earlier text called these load-bearing-but-unlisted,
which was a statement about the partial source extraction; the binary has now answered.

Two things this does **not** settle, recorded so nobody reads more into a green Q0e than it holds:
The original `Q4e` used `broker`, which is HK broker holdings, not order-book depth. Its US rejection
proved only that the wrong endpoint was called. On 18 Nov 2026, `order-book` returned populated option
depth (see above); the probe now requires matching-symbol, two-sided populated levels before PASS.
`Q6` — remark round trip and fee reconciliation still need the authorised mutating pass in a regular
paper session; broker deduplication is never assumed or tested by duplicate orders. A CLI upgrade
re-opens every row here: re-run the probe, do not assume.

`unusual` (alias `anomaly`) is a root command group, not a skill-only capability. `prompts/research_agent.md`
said "there is no `moomoo unusual`" behind a `citation-check:ignore` marker, and the marker is why nothing
caught it; the probe's captured root help lists `unusual  Stock unusual-move summaries`. From
`moomoo unusual <sub> --help`, v0.5.0, 17 Nov 2026:

| Subcommand (alias) | Own flags | Endpoint |
|---|---|---|
| `unusual technical-signals` (`technical`) | `--indicator-filters`, `--time-range` (natural days, default 7), `--language-id` | `POST /quote/{symbol}/unusual/technical` |
| `unusual capital-flows` (`capital`) | `--analysis-dimensions`, `--time-range`, `--language-id` | `POST /quote/{symbol}/unusual/capital` |
| `unusual derivatives-activity` (`derivatives`) | `--analysis-dimensions`, `--time-range`, `--language-id` | `POST /quote/{symbol}/unusual/derivatives` |

The help's usage line shows no positional, yet the endpoint is per-symbol: how the symbol is passed and the
response shape are **unverified**. The prompts use the three `moomoo-unusual-*` skills; nothing parses this
command's output yet.

## Response shapes — verified by real run, v0.5.0, 17 Nov 2026

A command name that resolves and a response a parser can read are two different claims, and only the first
one was ever checked here. `scripts/refresh_universe.sh` cited three correct commands and still produced an
empty universe, because every key its parser looked for (`data.list`, `list`, `name`, `pl_name`, `symbol`)
was invented and none of them exists. Recorded so a parser is written against this and not against a guess:

| Call | Rows live at | Row identity | Metrics |
|---|---|---|---|
| `plate --view list --market US --plate-class INDUSTRY` | `plate_list` (top level) | `code`, `plate_id` | name is **`plate_name`** (+ `sc_name`/`tc_name`); 145 US industry plates |
| `plate --view stocks --plate-code US.LIST2257` | `data.stock_list` | `code`, `stock_id`, `stock_name` | **none.** `list_time`, `lot_size`, `stock_type`, names only. `--sort-field MARKET_VAL` sorts server-side and does not return the field |
| `snapshot <SYM...>` | **see the switch below** | `code` | `last_price`, `total_market_val`, `circular_market_val`, `volume`, `turnover`, ~90 fields |

**`snapshot` changes envelope depending on whether an argument resolved.** All symbols valid →
`{"snapshot_list":[…]}`. Any symbol invalid → `{"data":{"snapshot_list":[…]},"skipped":[{"code":…,"reason":"invalid_symbol"}]}`.
Same command, same flags, two containers — and a parser that handles one silently reads zero rows from the
other. `skipped` is the only place an unresolvable name is reported, so it must be read, not dropped.

Paper-account reads on 17 Nov 2026 returned `total_asset` and `balance` as strings for equity and cash.
An empty `sim position` or `sim order list` returned `{}`. Empty `sim order history` returned only
`{"pagination":{"has_more":false,"next_key":"0"}}`; a missing row array with `has_more:true` is not an empty
history. Other unknown envelopes must be rejected, not treated as a flat account.

Pagination is a sibling of `data`, not inside it: `plate --view stocks` returns
`{"data":{…},"pagination":{"has_more":…,"next_key":…,"total":232}}`. `--limit` defaults to **200**.

**Sort direction is ascending by default.** `--sort-field MARKET_VAL` sorts ASCENDING unless
`--ascend=false` is passed. The CLI's help says
`--ascend  ascend (default: true)`, which reads like a note about a boolean and is in fact the difference
between a universe and a truncated one: page one of "Software - Application" (US.LIST2470) is
`US.GRABW, US.NTCL, US.AIXI, US.FRGT, US.LGCL …` and ends at `US.VS`, while `US.CRM`, `US.SAP`, `US.ADBE`,
`US.INTU`, `US.NOW`, `US.SHOP`, `US.UBER` and `US.MSTR` sit past the 200-row default limit. Proven by real
run, v0.5.0, 17 Nov 2026, on a builder that had already passed every offline gate. Sort **descending** and
raise `--limit` (500 covered the largest US industry plate walked, at 232 rows) or the truncation is not
random noise — it is adversarially ordered, and every large plate contributes its microcaps and none of its
leaders. `--next-key 200` on the same plate returns the remaining 32 rows, so paging is available if the
ceiling is ever exceeded; `has_more` must be read either way.

No endpoint here returns a 20-day average volume. `snapshot.volume` is *today's* traded volume, which is not
the `params.universe.min_adv20_shares` floor and must not be used as a substitute for it.

### Option surfaces — verified by real run, v0.5.0, 19-20 Nov 2026

This is the layer `scripts/select_contracts.mjs` gates on, so the field names are load-bearing rather than
incidental.

| Call | Rows live at | What it actually carries |
|---|---|---|
| `option chain <SYM> --start --end` | `option_chain` — **an array from the CLI, an object keyed by index from the REST passthrough**; parse both | strike, expiry, contract code, `option_expiry_date_distance`. **Static metadata only: no greeks, no bid/ask, no OI.** A parser that assumes one container reads a zero-strike chain, which the L3 then reports as `CONTRACT_NOT_IN_CHAIN` instead of "I could not read you" |
| `snapshot <OPTION_CODE...>` | `snapshot_list` (top level) or `data.snapshot_list` | **the batch greeks-and-book surface**: `delta`, `bid_price`, `ask_price`, `option_open_interest`, `option_implied_volatility`, `volume`, `option_expiry_date_distance`. Off-session, `bid`/`ask` arrive as strings and `delta` as a number; both need coercion before arithmetic |
| `quote <OPTION_CODE>` | `option_ex_data` | `delta`, `open_interest`, `implied_volatility`, `premium` — **no bid/ask**, so it cannot price the spread gate |
| `option-chain-statistic <SYM>` | per-expiry rows | `expected_move`, `iv`, `call_volume`, `put_volume`. Expiry-level: fine for a term-structure sanity check, too coarse for a per-contract gate |
| `option-iv-smile <SYM>` | per-strike rows | IV only. No delta, no book |
| `option-earnings-screener` | `data.items[]` | optionable US names with next `earnings_timestamp`, `iv_rank`, `expected_move_ratio`. This is the earnings-date source for the L3, not the calendar below. Required flag `--option-market US_SECURITY` (verified 20 Nov: without it the API answers `[BAD_REQUEST] missing required parameter: option_market`, and `--market` is not a flag of this command — it is `earnings-calendar`'s); page with `--page-size`/`--page-flag`, and `pagination.completed` is the only end-of-list signal. 20 Nov 2026: 5548 rows over 28 pages, and **7 of the 10 L2-priced names carry no `earnings_timestamp` at all** — the field is absent, not null-zero, so `EARNINGS_DATE_UNKNOWN` is an expected outcome and not a parser bug |

**`snapshot` is all-or-nothing on a code it cannot resolve.** A 59-code batch containing the abbreviated
contract forms (`US.COINP300000`) returned `[INVALID_SYMBOL] none of the provided codes resolve to a known
security` and **zero rows for the valid codes as well** — the failure is not per-symbol, so the whole
chain's greeks disappear. The form that resolves is the dated one the chain prints:
`US.COIN261211P100000` → one row, `delta: -0.248240504` (signed: negative on puts, so a delta-band check
must take the absolute value or the short leg never passes), `bid_price`/`ask_price`, `gamma`, `lot_size`,
`option_open_interest`, `option_implied_volatility`, `data_date`. Two rules follow: use the dated form, and
chunk per expiry (12 calls + 12 puts) so one dead strike cannot erase a whole chain.

**`moomoo option chain … --include-greeks` does not exist.** `unknown flag` on v0.5.0; it is an MCP-tool
concept that the citation checker saw past. Greeks come from `snapshot` or `quote`, never from the chain.

**Two transports, and `moomoo check` only proves one of them.** OpenD is running here
(`moomoo_OpenD` listening on `127.0.0.1:11111`, verified 20 Nov 2026) and serves the **MCP connector**; the
**CLI** talks to `https://webapi.moomoo.com` (`moomoo config get api_base`) and `moomoo check` reports that
route only — it has no gateway field, so its output says nothing about OpenD. Both transports return the
same option greeks, which is why they were cross-checked against each other on 20 Nov:
`US.NOW261218P95000` → `delta -0.585193316`, `open_interest 3362`, `implied_volatility 52.927` from the CLI
and identical figures from MCP. A `connection refused` or `[INVALID_SYMBOL]` on the CLI is therefore not
"start OpenD" — check the symbol form first, then the endpoint.

**`earnings-calendar` cannot answer "does this name report soon".** The flags are
`--market US --begin-date --end-date` (verified 20 Nov: `--market` is required, and `--start/--end` are not
accepted — they answer `unknown flag`), the span is enforced at
≤ 7 days (`BAD_REQUEST begin_date and end_date must span at most 7 days`), and a weekly scan of eight
weeks returned 341 US rows — a hot subset, not the listing (20 Nov, fifteen windows: 304 rows, 99 of 520
cohort names dated; the screener's full walk dated 96, so neither surface alone covers even a quarter of the
eligibility list). **Absence from either endpoint is not evidence of
no earnings**; the fail-closed reading (`EARNINGS_DATE_UNKNOWN`, drop) belongs to
`prompts/research_agent.md` and is why `state/earnings.json` is the union of the two surfaces rather than a
choice between them.

**The plate endpoints rate-limit well below `params.funnel.request_min_interval_ms`.** The first full
145-plate walk at exactly that spacing (17 Nov 2026, v0.5.0) answered

```
Error: quote.plate_stock: [RATE_LIMIT] too many requests, retry after 17s
```

followed by the whole help text, on 26 of roughly 35 calls, and the countdown was a **sliding window** — it
fell 17s → 1s and then climbed again to 14s while the walk kept asking. A builder that treats that as "the
plate is unreadable" reports a book missing whole sectors; a builder that retries after a fixed 2 s keeps
losing. The message states the wait, so read the wait: `refresh_universe.sh` sleeps `retry after Ns` and
self-tunes its pace from it, and does not count a throttled call against the plate. Measured after the
change (same corpus): one backoff in ten minutes. This is a broker policy, not a documented CLI flag, so it
is recorded here as observed behaviour and the script still works if the wording disappears.

## Refuted as commands

| Cited | Status | Correct form |
|---|---|---|
| `moomoo rank gainers` / `rank losers` | was in `config/universe.yaml` as the degraded universe path | no `rank` in the spec table or the aggregates; the fallback is now the plate walk, and a thin universe is a halt |
| `moomoo plate-list`, `plate-stocks` | aggregate-swallowed | `plate --view list` / `--view stocks` |
| `moomoo capital-flow` | aggregate-swallowed | `capital <SYM> --view intraday` |
| `moomoo news-search` | aggregate-swallowed | `search <kw> --type news` |
| `moomoo financials-statements` | aggregate-swallowed | `financials <SYM> --view statements` |
| `moomoo market-state --market US` | flag does not exist on that command | `market-state US.SPY` — and note that the *previous* correct form recorded here, `market-state US`, was also wrong: the argument is a symbol, not a market. Four files cited it and all four failed at runtime, not at the citation checker, which tests names and flags rather than positional grammar |
| `moomoo sim account list --format json` beyond `--format` | no other flags accepted | `--format` is kept: Q0d confirmed it is a real global flag on v0.5.0 |

## Rule for anything added later

A new `moomoo …` citation needs one of three things attached: a row in this table, a `--probe` run that
printed the real response, or a comment saying it is unverified. What it may not have is the sound of
something that works.
