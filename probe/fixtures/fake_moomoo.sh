#!/bin/sh
# Fake `moomoo` CLI used only by probe/selftest.sh. It prints canned JSON for each command so the
# probe's parsing, discovery and SAFETY GATES can be exercised without a broker, an OAuth token, or
# any risk of touching a real account. The shapes mirror what the real CLI is expected to return;
# they are deliberately NOT treated as verified field names, because discovering the real ones is
# the probe's whole purpose. Every branch exits, so a matched command cannot fall through and emit
# a second document that would corrupt the probe's parse.
set -eu

FULL="$*"
# Four tokens, not three: `sim order buy US.SPY261218C605000 ...` would otherwise key as
# "sim order buy" with no trailing space and match none of the patterns below.
SUB="${1:-} ${2:-} ${3:-} ${4:-}"

starts_with() { case "$FULL" in "$1"*) return 0 ;; *) return 1 ;; esac; }

out() { printf '%s\n' "$1"; exit 0; }

# The probe computes DTE from the real clock; fixed fixture expiries eventually mask later safety gates.
eval "$(node <<'JS'
const iso = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const compact = (days) => iso(days).replaceAll('-', '').slice(2);
const label = (days, strike, right) => {
  const [year, month, day] = iso(days).split('-');
  return `SPY ${month}/${day}/${year.slice(2)} ${strike}${right}`;
};
const values = {
  NEAR_DATE: iso(30), FAR_DATE: iso(60), DEFAULT_DATE: iso(7),
  NEAR_CODE: `US.SPY${compact(30)}C605000`, NEAR_CODE_610: `US.SPY${compact(30)}C610000`,
  NEAR_PUT_CODE: `US.SPY${compact(30)}P590000`, FAR_CODE: `US.SPY${compact(60)}C610000`,
  DEFAULT_CODE: `US.SPY${compact(7)}C600000`,
  NEAR_LABEL: label(30, 605, 'C'), NEAR_LABEL_610: label(30, 610, 'C'),
  FAR_LABEL: label(60, 610, 'C'), DEFAULT_LABEL: label(7, 600, 'C'),
};
for (const [key, value] of Object.entries(values)) console.log(`${key}='${value}'`);
JS
)"

# --- help text. The probe's Q0d-Q0f read the CLI's own words rather than this repo's claims about it,
# so the fixture has to carry a realistic command list, or those stages prove nothing offline. Shapes here
# follow cobra's own renderer (two-space indent, columns of two spaces), which is what the parser expects.
if printf '%s' "$FULL" | grep -q -- '--help'; then
  case "$SUB" in
    "--help "*|"help "*|"moomoo --help "*)
      printf '%s\n' 'moomoo is a command line client for the broker API.'
      printf '%s\n' ''
      printf '%s\n' 'Usage:'
      printf '%s\n' '  moomoo [command]'
      printf '%s\n' ''
      printf '%s\n' 'Available Commands:'
      EXTRA=""
      # FIXTURE_HELP_BROKEN makes the root help advertise the flat variant names as commands, and
      # FIXTURE_HELP_WITHOUT drops a real one. Section G of the selftest uses both to prove Q0e/Q0f can
      # go RED: a check that has only ever printed PASS is not evidence, it is decoration — the same
      # mistake the gate selftest was written to catch after 17 green lines were green for the wrong
      # reason. Both vars also strip the flag lines so Q0e loses a dependency, not just a name.
      [ "${FIXTURE_HELP_BROKEN:-0}" = "1" ] && EXTRA="plate-list news-search"
      WITHOUT="${FIXTURE_HELP_WITHOUT:-}"
      for c in account auth broker capital check company corporate-actions economic-calendar financials \
               ipo-list kline market-state option option-data order-book plate quote research search shareholders \
               short sim snapshot stock-screen trading-days valuation version watchlist $EXTRA; do
        case " $WITHOUT " in *" $c "*) continue ;; esac
        printf '  %-22s %s\n' "$c" "see moomoo $c --help"
      done
      printf '%s\n' ''
      printf '%s\n' 'Flags:'
      printf '%s\n' '      --format string   Output format: json, table, csv, yaml (default "table")'
      printf '%s\n' '  -h, --help            help for moomoo'
      exit 0 ;;
    "sim order buy "*|"sim order sell "*)
      [ "${FIXTURE_HELP_WITHOUT:-}" = "sim" ] && { printf '%s\n' 'unknown command "sim" for "moomoo"'; exit 1; }
      printf '%s\n' 'Place a simulated order. Submits immediately; there is no dry-run gate on this path.'
      printf '%s\n' '      --account string   Simulated account ID (default: first simulated account)'
      printf '%s\n' '  -m, --market string    Simulated trading market: HK, US, US_OPTION, HKCC (default "HK")'
      printf '%s\n' '  -t, --type string      Order type: market, limit (default "market")'
      printf '%s\n' '      --price string     Order price'
      printf '%s\n' '      --session string   Trading session: RTH, EXTENDED'
      printf '%s\n' '      --text string      Order remark text'
      exit 0 ;;
    "sim order list "*|"sim order cancel "*)
      printf '%s\n' '      --account string   Simulated account ID'
      printf '%s\n' '  -m, --market string    Market filter'
      exit 0 ;;
    "sim position "*|"sim accounts "*|"sim account funds"*)
      printf '%s\n' '      --account string   Simulated account ID'
      printf '%s\n' '  -m, --market string    Market filter'
      exit 0 ;;
    "option chain "*|"chain --help "*|"option --help "*)
      printf '%s\n' 'Show option chain.'
      printf '%s\n' '      --start string            Start expiration date yyyy-MM-dd, inclusive'
      printf '%s\n' '      --end string              End expiration date yyyy-MM-dd, inclusive'
      printf '%s\n' '      --filter-standard string  ALL / STANDARD / NON_STANDARD (default "ALL")'
      exit 0 ;;
    "order-book "*)
      printf '%s\n' 'Usage: moomoo order-book <symbol> [flags]'
      printf '%s\n' '      --num int   Maximum depth permitted by market-data permissions'
      exit 0 ;;
    "market-state "*|"quote --help "*|"snapshot --help "*|"kline --help "*|"basicinfo --help "*)
      # This block used to advertise `--code-list`, and the real CLI (v0.5.0, 17 Nov) has no such flag: the
      # codes are positional and the flags are the --is-contain-* trio. A fixture that keeps a fiction here
      # makes Q0e prove the fiction instead of testing the probe.
      printf '%s\n' 'POST /api/v1.0/quote/market-state'
      printf '%s\n' 'Usage:'
      printf '%s\n' '  moomoo market-state <symbol...> [flags]'
      printf '%s\n' ''
      printf '%s\n' 'Examples:'
      printf '%s\n' '  moomoo market-state HK.00700'
      printf '%s\n' '      --is-contain-ba                 is_contain_ba (default: false)'
      printf '%s\n' '      --is-contain-overnight          is_contain_overnight (default: false)'
      exit 0 ;;
    "trading-days "*|"trading-days --he"*)
      printf '%s\n' '      --market string   Market: HK, US, ... (default "HK")'
      printf '%s\n' '      --start string    Start date yyyy-MM-dd (default "TODAY")'
      printf '%s\n' '      --end string      End date (default "TODAY+30")'
      exit 0 ;;
    "plate "*|"search "*|"capital "*|"option-data "*)
      printf '%s\n' 'Aggregated command. Use --view (or --type for search) to select a variant.'
      printf '%s\n' '      --view string          Variant selector'
      printf '%s\n' '      --type string          Variant selector for search'
      printf '%s\n' '      --market string        Market: HK, US, ...'
      printf '%s\n' '      --plate-class string   ALL/INDUSTRY/REGION/CONCEPT/OTHER'
      # The example value and the default below are the real CLI's words (v0.5.0, 17 Nov 2026). They are
      # not decoration: `--plate-code` defaults to an HK plate and `--limit` defaults to 200, so a US
      # universe walk that omits either gets a silently truncated or silently HK answer.
      printf '%s\n' '      --plate-code string    plate_code (default: HK.LIST1045)'
      printf '%s\n' '      --limit int            limit (default: 200)'
      exit 0 ;;
  esac
  printf '%s\n' 'Usage:'
  printf '%s\n' '  moomoo [command] --help'
  exit 0
fi

# --- chain: the response depends on whether an explicit date window was passed, because the real
# CLI defaults to a 30-day window. That difference is exactly what Q3b measures.
if [ "${1:-}" = "option" ] && [ "${2:-}" = "chain" ]; then
  case "$FULL" in
    *"--start"*)
      out "{\"data\":{\"option_chain\":[
{\"code\":\"$NEAR_CODE\",\"option_type\":\"CALL\",\"option_standard_type\":\"STANDARD\",\"strike_price\":605.0,\"strike_time\":\"$NEAR_DATE\",\"sc_name\":\"$NEAR_LABEL\"},
{\"code\":\"$NEAR_CODE_610\",\"option_type\":\"CALL\",\"option_standard_type\":\"STANDARD\",\"strike_price\":610.0,\"strike_time\":\"$NEAR_DATE\",\"sc_name\":\"$NEAR_LABEL_610\"},
{\"code\":\"$NEAR_PUT_CODE\",\"option_type\":\"PUT\",\"option_standard_type\":\"STANDARD\",\"strike_price\":590.0,\"strike_time\":\"$NEAR_DATE\",\"sc_name\":\"$NEAR_LABEL\"},
{\"code\":\"$FAR_CODE\",\"option_type\":\"CALL\",\"option_standard_type\":\"STANDARD\",\"strike_price\":610.0,\"strike_time\":\"$FAR_DATE\",\"sc_name\":\"$FAR_LABEL\"}
]}}" ;;
    *)
      out "{\"data\":{\"option_chain\":[
{\"code\":\"$DEFAULT_CODE\",\"option_type\":\"CALL\",\"strike_price\":600.0,\"strike_time\":\"$DEFAULT_DATE\",\"sc_name\":\"$DEFAULT_LABEL\"}
]}}" ;;
  esac
fi

if [ "${FIXTURE_CHEAP_QUOTE:-0}" = "1" ]; then
  now_ms=$(node -e 'process.stdout.write(String(Date.now()))')
  case "$1" in
    snapshot) out "{\"snapshot_list\":[{\"code\":\"$NEAR_CODE\",\"bid_price\":1.49,\"ask_price\":1.51,\"last_price\":1.50,\"delta\":0.64,\"volume\":1450,\"option_open_interest\":3120,\"update_time\":$now_ms}]}" ;;
    order-book) out "[{\"code\":\"${2:-}\",\"books\":[{\"exchange_data_time_ms\":$now_ms,\"ask_list\":[{\"price\":1.51,\"volume\":49}],\"bid_list\":[{\"price\":1.49,\"volume\":40}]}]}]" ;;
  esac
fi

# --- snapshot, batch form. The real CLI switches envelope depending on whether every symbol resolved
# (docs/cli_surface.md -> "Response shapes", settled against v0.5.0 on 17 Nov 2026): flat
# `{"snapshot_list":[…]}` when all are known, `{"data":{"snapshot_list":[…]},"skipped":[…]}` the moment one
# is not. Both branches are reproduced here on purpose. The single-symbol case below stays the probe's
# canned option-quote shape, which is a hypothesis about the broker and is labelled as one; this branch is
# a transcript, because a fixture written to match the parser rather than the payload is how
# refresh_universe.sh parsed a live 145-plate answer as an empty one.
if [ "${1:-}" = "snapshot" ]; then
  rows=""; skipped=""; nsym=0
  for a in "$@"; do
    case "$a" in snapshot|--*|json|table|csv|yaml) continue ;; esac
    nsym=$((nsym + 1))
    v=""
    case "$a" in
      US.NVDA)  v='{"code":"US.NVDA","name":"Nvidia","last_price":181.20,"total_market_val":4400000000000,"circular_market_val":4300000000000,"volume":210000000}' ;;
      US.AAPL)  v='{"code":"US.AAPL","name":"Apple","last_price":268.40,"total_market_val":3900000000000,"circular_market_val":3850000000000,"volume":49000000}' ;;
      US.TINY)  v='{"code":"US.TINY","name":"Tiny","last_price":0.80,"total_market_val":40000000,"circular_market_val":38000000,"volume":12000}' ;;
      US.SMALL) v='{"code":"US.SMALL","name":"Small","last_price":31.00,"total_market_val":900000000,"circular_market_val":880000000,"volume":800000}' ;;
      US.JPM)   v='{"code":"US.JPM","name":"JPMorgan","last_price":243.10,"total_market_val":690000000000,"circular_market_val":680000000000,"volume":9000000}' ;;
      US.GS)    v='{"code":"US.GS","name":"Goldman","last_price":612.00,"total_market_val":180000000000,"circular_market_val":175000000000,"volume":2500000}' ;;
      US.LMT)   v='{"code":"US.LMT","name":"Lockheed","last_price":488.00,"total_market_val":140000000000,"circular_market_val":138000000000,"volume":4100000}' ;;
      # Only reachable if the builder asked for page 2 of US.LIST2263. Its cap sits below NVDA/AAPL/JPM so
      # the --limit=3 case in the selftest keeps the same three names it kept before paging existed.
      US.PGTWO)   v='{"code":"US.PGTWO","name":"Page Two","last_price":90.00,"total_market_val":60000000000,"circular_market_val":59000000000,"volume":1200000}' ;;
      # Probe candidate quotes: one in band, one below the delta floor, one in band with a wider spread.
      "$NEAR_CODE") v='{"code":"'"$NEAR_CODE"'","bid_price":11.85,"ask_price":12.20,"delta":0.64,"volume":1450}' ;;
      "$NEAR_CODE_610") v='{"code":"'"$NEAR_CODE_610"'","bid_price":9.10,"ask_price":9.40,"delta":0.52,"volume":900}' ;;
      "$FAR_CODE") v='{"code":"'"$FAR_CODE"'","bid_price":14.00,"ask_price":14.60,"delta":0.58,"volume":300}' ;;
    esac
    if [ -n "$v" ]; then
      rows="$rows${rows:+,}$v"
    else
      skipped="$skipped${skipped:+,}{\"code\":\"$a\",\"reason\":\"invalid_symbol\"}"
    fi
  done
  if [ "$nsym" -gt 1 ]; then
    if [ -n "$skipped" ]; then out "{\"data\":{\"snapshot_list\":[$rows]},\"skipped\":[$skipped]}"; fi
    out "{\"snapshot_list\":[$rows]}"
  fi
fi

if [ "${1:-}" = "quote" ] || [ "${1:-}" = "snapshot" ] || [ "${1:-}" = "basicinfo" ]; then
  case "$FULL" in
    *US.SPY*C6*)
      out "{\"data\":[{\"symbol\":\"$NEAR_CODE\",\"last\":12.00,\"bid\":11.85,\"ask\":12.20,\"open_interest\":3120,\"volume\":1450,\"delta\":0.64,\"gamma\":0.006,\"theta\":-0.18,\"vega\":0.29,\"implied_volatility\":0.212,\"expiry_date\":\"$NEAR_DATE\",\"strike_price\":605.0}]}" ;;
    *US.SPY*)
      out '{"data":[{"symbol":"US.SPY","last":600.40,"price":600.40,"volume":21400000,"bid":600.35,"ask":600.45}]}' ;;
    *) out '{"data":[]}' ;;
  esac
fi

if [ "${1:-}" = "option-data" ]; then out '{"data":{"iv":0.212,"historical_volatility":0.198,"exercise_prob":0.41}}'; fi
if [ "${1:-}" = "order-book" ]; then
  out "[{\"code\":\"${2:-}\",\"books\":[{\"exchange\":\"US\",\"ask_flag\":1,\"ask_list\":[{\"price\":12.20,\"volume\":49}],\"bid_flag\":1,\"bid_list\":[{\"price\":11.85,\"volume\":4}]}]}]"
fi
if [ "${1:-}" = "broker" ]; then
  printf '%s\n' '[UNSUPPORTED] broker holdings only supports HK market, got market=US' >&2
  exit 1
fi

# --- plate endpoints. SHAPES are transcripts of the real CLI (v0.5.0, 17 Nov 2026, recorded in
# docs/cli_surface.md "Response shapes"): the list answer is `plate_list` with `plate_name`, and the
# constituent answer is `data.stock_list` with identity fields and NO metrics — which is the reason
# refresh_universe.sh is two passes. The plate NAMES and the members below are chosen to exercise
# config/universe.yaml#plate_name_to_etf_key, including one deliberately absent ("Aerospace & Defence"), so
# the keys are real and the contents are a fixture.
if [ "${1:-}" = "plate" ]; then
  # What the builder actually asked for, when a test wants to check it. `--ascend=false` and `--limit` are
  # the two flags that decide whether a big plate arrives whole or arrives as its 200 smallest names, and
  # that is a property of the CALL, not of anything visible in the response — so the only way to pin it is
  # to record the call. Unset, this writes to /dev/null and costs nothing.
  printf '%s\n' "$FULL" >> "${FIXTURE_ARGV_LOG:-/dev/null}"
  case "$FULL" in
    *"--view list"*)
      out '{"plate_list":[
{"code":"US.LIST2257","plate_id":"LIST2257","plate_name":"Semiconductors","sc_name":"半导体","tc_name":"半導體"},
{"code":"US.LIST2457","plate_id":"LIST2457","plate_name":"Financial Services","sc_name":"金融服务","tc_name":"金融服務"},
{"code":"US.LIST2263","plate_id":"LIST2263","plate_name":"Aerospace & Defence","sc_name":"航天防务","tc_name":"航天防務"}
]}' ;;
    *"--plate-code US.LIST2257"*)
      out '{"data":{"stock_list":[
{"code":"US.NVDA","stock_id":206035,"stock_name":"Nvidia","stock_type":"STOCK","lot_size":1,"list_time":1248926400000},
{"code":"US.AAPL","stock_id":10027,"stock_name":"Apple","stock_type":"STOCK","lot_size":1,"list_time":1248926400000},
{"code":"US.TINY","stock_id":90001,"stock_name":"Tiny","stock_type":"STOCK","lot_size":1,"list_time":1248926400000},
{"code":"US.SMALL","stock_id":90002,"stock_name":"Small","stock_type":"STOCK","lot_size":1,"list_time":1248926400000}
]},"pagination":{"has_more":false,"next_key":"-1","total":4}}' ;;
    *"--plate-code US.LIST2457"*)
      out '{"data":{"stock_list":[
{"code":"US.JPM","stock_id":10055,"stock_name":"JPMorgan","stock_type":"STOCK","lot_size":1,"list_time":1248926400000},
{"code":"US.GS","stock_id":10066,"stock_name":"Goldman","stock_type":"STOCK","lot_size":1,"list_time":1248926400000}
]},"pagination":{"has_more":false,"next_key":"-1","total":2}}' ;;
    *"--plate-code US.LIST2263"*)
      # Two behaviours in one plate, both deliberate. Page 1 says has_more with a cursor, so the builder
      # must ask for page 2 — and US.PGTWO exists ONLY on page 2, which is how the selftest proves the tail
      # was read rather than warned about. Page 2 then claims more rows but hands back next_key "-1", the
      # shape where there is nothing left to fetch: the builder has to stop and say so instead of looping,
      # because "has_more with no cursor" is exactly the contradiction a paginating loop can hang on.
      case "$FULL" in
        *"--next-key"*) out '{"data":{"stock_list":[
{"code":"US.PGTWO","stock_id":10078,"stock_name":"Page Two","stock_type":"STOCK","lot_size":1,"list_time":1248926400000}
]},"pagination":{"has_more":true,"next_key":"-1","total":249}}' ;;
        *) out '{"data":{"stock_list":[
{"code":"US.LMT","stock_id":10077,"stock_name":"Lockheed","stock_type":"STOCK","lot_size":1,"list_time":1248926400000}
]},"pagination":{"has_more":true,"next_key":"200","total":249}}' ;;
      esac ;;
    *) out '{"data":null,"unhandled":true}' ;;
  esac
fi

# --- everything else, keyed on the first three tokens
case "$SUB" in
  "version "*|"--version "*|"--help "*)        out '{"version":"0.0.0-fixture"}' ;;
  "auth status"*)                              out '{"logged_in":true,"token_valid":true,"quote_permission":true,"trade_permission":true,"sim_trade_permission":true}' ;;
  "check "*)                                   out '{"ok":true,"api_base":"https://api.moomoo.example"}' ;;
  "market-state "*)
    # Response SHAPE from the real CLI (v0.5.0, 17 Nov). The market_state VALUE here is a fixture: exactly one
    # state string has been observed live (PRE_MARKET_BEGIN), and writing an invented vocabulary into this
    # file would make the probe's open/closed branch look tested when it is only matching a string the
    # fixture wrote. The argument check below is real behaviour, and it is the one this fixture used to
    # fake: a bare market label is a parse error, not a query.
    skip_value=0
    for a in "$@"; do
      [ "$a" = "market-state" ] && continue
      if [ "$skip_value" = "1" ]; then skip_value=0; continue; fi
      case "$a" in
        --format|-f) skip_value=1; continue ;;
        -*)  continue ;;
        *.*) continue ;;
        *)   printf '%s\n' 'Error: parsing symbol: symbol must use MARKET.CODE format, for example HK.00700 or US.AAPL' >&2; exit 1 ;;
      esac
    done
    out '{"market_state_list":[{"code":"US.SPY","market_state":"OPEN","trade_section":[{"begin_timestamp":1794839400,"end_timestamp":1794862800,"trade_section_type":12}]}]}' ;;
  "trading-days "*)                            out '{"data":[{"date":"2026-11-17","trading_day":true},{"date":"2026-11-26","trading_day":false}]}' ;;
  "sim account list"*)                         out "{\"data\":{\"accounts\":[{\"acc_id\":\"${FIXTURE_ACCOUNT_ID:-SIM-9001}\",\"account_name\":\"US Margin Account [Paper Testing]\",\"account_type\":1,\"market_id\":100,\"currency\":\"USD\"},{\"acc_id\":\"SIM-9002\",\"account_name\":\"Spare Demo\",\"currency\":\"USD\"}]}}" ;;
  "sim account funds"*|"sim funds "*|"sim account funds-status"*) out '{"data":{"total_assets":100000.00,"cash":100000.00,"buying_power":200000.00,"positions_value":0}}' ;;
  "sim position "*|"sim positions "*)          out '{"data":{"positions":[]}}' ;;
  "sim order max-qty"*|"sim max-qty"*)         out '{"data":{"max_cash_buy":41,"max_position_sell":0}}' ;;
  "sim order list"*|"sim orders "*)
    case "${FIXTURE_SENTINEL:-}" in
      "") out '{}' ;;
      *) if [ -s "$FIXTURE_SENTINEL" ]; then
           out "{\"data\":{\"orders\":[{\"order_id\":\"FIXTURE-ORDER-1001\",\"symbol\":\"$NEAR_CODE\",\"order_status\":\"CANCELLED\",\"filled_quantity\":0,\"text\":\"DRMBPROBE-FIXTURE\"}]}}"
         fi
         out '{}' ;;
    esac ;;
  "sim order history"*|"sim history "*)        out "{\"data\":{\"orders\":[{\"order_id\":\"FIXTURE-OPEN-1001\",\"symbol\":\"$NEAR_CODE\",\"order_status\":\"FILLED_ALL\",\"filled_quantity\":1,\"avg_price\":12.10,\"text\":\"DRMBPROBE-FIXTURE\"}]}}" ;;
  "sim order cancel"*|"sim cancel "*)          out '{"data":{"order_id":"FIXTURE-OPEN-1001","status":"CANCELLED"}}' ;;
  "account list"*)                             out '{"data":{"accounts":[{"acc_id":"LIVE-777","account_name":"REAL - DO NOT USE","market":"US"}]}}' ;;
  # --- order SUBMISSIONS. A fixture is the only place in this repo where faking a submit is safe.
  # The marker goes to a sentinel FILE rather than stderr, because the probe captures the child's
  # stderr into its own result object and never forwards it - a stderr assertion would silently
  # always pass. The full argv lands in the file so the selftest can inspect the real command line.
  "sim order buy "*|"sim order sell "*)
    if [ -n "${FIXTURE_SENTINEL:-}" ]; then printf '%s\n' "$FULL" >> "$FIXTURE_SENTINEL"; fi
    out '{"data":{"order_id":"FIXTURE-ORDER-1001","status":"SUBMITTED"}}' ;;
esac

printf 'fixture: unhandled command: %s\n' "$FULL" >&2
out '{"data":null,"unhandled":true}'
