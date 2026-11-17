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
| `broker` | `--view` | `current`, `history` |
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
| `sim position` | `--account`, `--market` | book of record; `--market US_OPTION` for option legs |
| `sim order buy\|sell <symbol> <qty>` | `--account`, `--market`, `--type`, `--price`, `--text`, `--session` | **submits immediately**; no dry-run gate on this path |
| `sim order place <qty>` | as buy/sell plus required `--symbol`, `--side` | the generic form; we do not use it |
| `sim order list` | `--account`, `--market` | open orders — this is the poll endpoint, there is no `sim order status <id>` |
| `sim order history` | `--account`, `--market`, `--start`, `--end`, `--page-size`, `--next-key` | `--start`/`--end` are **microsecond timestamps**, not dates |
| `sim order modify <order-id>` | `--account`, `--market`, required `--qty`, `--price` | |
| `sim order cancel <order-id>` | `--account`, `--market` | |
| `sim order max-qty <symbol>` | `--account`, `--market`, `--price`, `--type`, `--order-id` | |
| `option chain <symbol>` | `--start`, `--end` (yyyy-MM-dd), `--index-option-type`, `--filter-standard` | defaults to the next 30 days — an explicit window is mandatory for a 21–45 DTE band |

Defaults worth repeating, because both are silent: `--account` omitted ⇒ **the first simulated account**;
`--market` omitted ⇒ **HK**.

## Verified flat roots (not claimed by any aggregate)

`market-state` (positional codes / `--code-list`, required — there is **no `--market` flag**),
`trading-days` (`--market`, `--start`, `--end` all required; defaults HK / TODAY / TODAY+30),
`stock-screen`, `option-screen`, `warrant-screen`, `combo-option-quote`, `future-info`,
`referencefuture-list`.

## Unverified — the probe settles these on Day 1

`version`, `check`, `auth`, `account`, `quote`, `snapshot`, `kline`, `basicinfo`. These are load-bearing
in the prompts and none of them appears in the extracted files, which is a statement about the extraction,
not about the CLI. Q0e prints `ROOT ABSENT` for each one the real binary does not have; if it prints any,
fix the prompt in the same commit that fixes this table.

## Refuted as commands

| Cited | Status | Correct form |
|---|---|---|
| `moomoo rank gainers` / `rank losers` | was in `config/universe.yaml` as the degraded universe path | no `rank` in the spec table or the aggregates; the fallback is now the plate walk, and a thin universe is a halt |
| `moomoo plate-list`, `plate-stocks` | aggregate-swallowed | `plate --view list` / `--view stocks` |
| `moomoo capital-flow` | aggregate-swallowed | `capital <SYM> --view intraday` |
| `moomoo news-search` | aggregate-swallowed | `search <kw> --type news` |
| `moomoo financials-statements` | aggregate-swallowed | `financials <SYM> --view statements` |
| `moomoo market-state --market US` | flag does not exist on that command | `market-state US` (positional) |
| `moomoo sim account list --format json` beyond `--format` | no other flags accepted | keep `--format` only if Q0d confirms it is a real global flag |

## Rule for anything added later

A new `moomoo …` citation needs one of three things attached: a row in this table, a `--probe` run that
printed the real response, or a comment saying it is unverified. What it may not have is the sound of
something that works.
