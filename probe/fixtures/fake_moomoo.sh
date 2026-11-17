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
               ipo-list kline market-state option option-data plate quote research search shareholders \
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
    "market-state "*|"quote --help "*|"snapshot --help "*|"kline --help "*|"basicinfo --help "*)
      printf '%s\n' 'Market state / quote snapshot for one or more codes.'
      printf '%s\n' 'Usage:'
      printf '%s\n' '  moomoo market-state [codes...]'
      printf '%s\n' '      --code-list strings   Codes in MARKET.CODE form (required)'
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
      printf '%s\n' '      --plate-code string    Plate code, e.g. US.INDUSTRY.TECH'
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
      out '{"data":{"option_chain":[
{"code":"US.SPY261218C605000","option_type":"CALL","strike_price":605.0,"strike_time":"2026-12-18","sc_name":"SPY 12/18/26 605C"},
{"code":"US.SPY261218C610000","option_type":"CALL","strike_price":610.0,"strike_time":"2026-12-18","sc_name":"SPY 12/18/26 610C"},
{"code":"US.SPY261218P590000","option_type":"PUT","strike_price":590.0,"strike_time":"2026-12-18","sc_name":"SPY 12/18/26 590P"},
{"code":"US.SPY270115C610000","option_type":"CALL","strike_price":610.0,"strike_time":"2027-01-15","sc_name":"SPY 01/15/27 610C"}
]}}' ;;
    *)
      out '{"data":{"option_chain":[
{"code":"US.SPY261204C600000","option_type":"CALL","strike_price":600.0,"strike_time":"2026-12-04","sc_name":"SPY 12/04/26 600C"}
]}}' ;;
  esac
fi

if [ "${1:-}" = "quote" ] || [ "${1:-}" = "snapshot" ] || [ "${1:-}" = "basicinfo" ]; then
  case "$FULL" in
    *US.SPY261218C605000*|*US.SPY*C6*)
      out '{"data":[{"symbol":"US.SPY261218C605000","last":12.00,"bid":11.85,"ask":12.20,"open_interest":3120,"volume":1450,"delta":0.64,"gamma":0.006,"theta":-0.18,"vega":0.29,"implied_volatility":0.212,"expiry_date":"2026-12-18","strike_price":605.0}]}' ;;
    *US.SPY*)
      out '{"data":[{"symbol":"US.SPY","last":600.40,"price":600.40,"volume":21400000,"bid":600.35,"ask":600.45}]}' ;;
    *) out '{"data":[]}' ;;
  esac
fi

if [ "${1:-}" = "option-data" ]; then out '{"data":{"iv":0.212,"historical_volatility":0.198,"exercise_prob":0.41}}'; fi
if [ "${1:-}" = "broker" ]; then out '{"data":{"bid":[{"price":11.85,"volume":40}],"ask":[{"price":12.20,"volume":25}]}}'; fi

# --- plate endpoints. Shapes are what refresh_universe.sh expects AFTER a --probe run against the real
# CLI; until that run happens they are a hypothesis, and the script is written to fail loudly rather than
# silently admit names when a field is missing. Two industry plates so the sector-keyword table gets
# exercised, including a plate name deliberately absent from it ("Aerospace & Defence").
if [ "${1:-}" = "plate" ]; then
  case "$FULL" in
    *"--view list"*)
      out '{"data":{"list":[
{"code":"US.INDUSTRY.TECH","name":"Semiconductors"},
{"code":"US.INDUSTRY.FIN","name":"Financial Services"},
{"code":"US.INDUSTRY.AERO","name":"Aerospace & Defence"}
]}}' ;;
    *"--plate-code US.INDUSTRY.TECH"*)
      out '{"data":{"list":[
{"symbol":"US.NVDA","pl_name":"Semiconductors","plate_id":"US.INDUSTRY.TECH","cur_price":181.20,"market_cap":4400000000000,"vol20":210000000},
{"symbol":"US.AAPL","pl_name":"Semiconductors","plate_id":"US.INDUSTRY.TECH","cur_price":268.40,"market_cap":3900000000000,"vol20":49000000},
{"symbol":"US.TINY","pl_name":"Semiconductors","plate_id":"US.INDUSTRY.TECH","cur_price":0.80,"market_cap":40000000,"vol20":12000},
{"symbol":"US.SMALL","pl_name":"Semiconductors","plate_id":"US.INDUSTRY.TECH","cur_price":31.00,"market_cap":900000000,"vol20":800000}
]}}' ;;
    *"--plate-code US.INDUSTRY.FIN"*)
      out '{"data":{"list":[
{"symbol":"US.JPM","pl_name":"Financial Services","plate_id":"US.INDUSTRY.FIN","cur_price":243.10,"market_cap":690000000000,"vol20":9000000},
{"symbol":"US.GS","pl_name":"Financial Services","plate_id":"US.INDUSTRY.FIN","cur_price":612.00,"market_cap":180000000000,"vol20":2500000}
]}}' ;;
    *"--plate-code US.INDUSTRY.AERO"*)
      out '{"data":{"list":[
{"symbol":"US.LMT","pl_name":"Aerospace & Defence","plate_id":"US.INDUSTRY.AERO","cur_price":488.00,"market_cap":140000000000,"vol20":4100000}
]}}' ;;
    *) out '{"data":null,"unhandled":true}' ;;
  esac
fi

# --- everything else, keyed on the first three tokens
case "$SUB" in
  "version "*|"--version "*|"--help "*)        out '{"version":"0.0.0-fixture"}' ;;
  "auth status"*)                              out '{"logged_in":true,"token_valid":true,"quote_permission":true,"trade_permission":true,"sim_trade_permission":true}' ;;
  "check "*)                                   out '{"ok":true,"api_base":"https://api.moomoo.example"}' ;;
  "market-state "*)                            out '{"market":"US","state":"OPEN","local_time":"2026-11-17T10:15:00-05:00"}' ;;
  "trading-days "*)                            out '{"data":[{"date":"2026-11-17","trading_day":true},{"date":"2026-11-26","trading_day":false}]}' ;;
  "sim account list"*)                         out '{"data":{"accounts":[{"acc_id":"SIM-9001","account_name":"Qoder Moomoo Competition Paper","currency":"USD"},{"acc_id":"SIM-9002","account_name":"Spare Demo","currency":"USD"}]}}' ;;
  "sim account funds"*|"sim funds "*|"sim account funds-status"*) out '{"data":{"total_assets":100000.00,"cash":100000.00,"buying_power":200000.00,"positions_value":0}}' ;;
  "sim position "*|"sim positions "*)          out '{"data":{"positions":[]}}' ;;
  "sim order max-qty"*|"sim max-qty"*)         out '{"data":{"max_cash_buy":41,"max_position_sell":0}}' ;;
  "sim order list"*|"sim orders "*)            out '{"data":{"orders":[{"order_id":"FIXTURE-OPEN-1001","symbol":"US.SPY261218C605000","order_status":"WAITING","filled_quantity":0,"text":"DRMBPROBE-FIXTURE"}]}}' ;;
  "sim order history"*|"sim history "*)        out '{"data":{"orders":[{"order_id":"FIXTURE-OPEN-1001","symbol":"US.SPY261218C605000","order_status":"FILLED_ALL","filled_quantity":1,"avg_price":12.10,"text":"DRMBPROBE-FIXTURE"}]}}' ;;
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
