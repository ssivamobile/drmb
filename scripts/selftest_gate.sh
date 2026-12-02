#!/usr/bin/env bash
# selftest_gate.sh — prove preflight_order.mjs works in BOTH directions on BOTH paths.
#
# Why both directions: a gate that refuses everything passes every negative test and is useless. So
# every refuse below is paired with an authorize of a record differing in exactly one field, and each
# refusal must name the reason we expect. That last part is not decoration: an early version of this
# file showed 17 PASS while every single close was refused by an unrelated schema bug, because a
# refusal that asserts only "it refused" is satisfied by any bug at all.
#
# Why a temp budget: the seeded state/budget.json ships kill_switch:true, regime AMBER and
# account_id REPLACE_AFTER_PROBE — correct for a repo that has not run the Day-1 probe, and it would
# make every case here refuse for the same unrelated reason. The fixtures are what the system looks
# like AFTER the probe has been run.
#
# Nothing here trades. This script never invokes the moomoo CLI; it only prints the argv the gate would
# authorize, and checks that argv's shape.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

PASS=0; FAIL=0; CASES=0
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

# A PINNED clock, not the host's. The entry window is 09:45-15:30 ET (params.execution.entry_window_et)
# and the operator runs this repo from Singapore (UTC+8), where the US session is 22:45-04:30 local. With
# `date -u` here, the POSITIVE CONTROL refused for "18:29 ET after the entry window end 15:30" during
# every ordinary working hour — a deterministic gate test that inherits a wall clock is not a test.
# 2026-11-18 is a Wednesday inside challenge_window; 20:00Z = 15:00 ET at the -5 offset, which is inside
# the entry window AND outside the FOMC_MINUTES blackout (config/macro_calendar.yaml: minutes of the
# 27-28 Oct meeting are released 14:00 ET on the 18th, blackout 13:45-14:45). 19:30Z used to be the pin:
# 14:30 ET was valid while the calendar misdated the minutes to the 19th, and the suite going red when the
# row was corrected is the calendar actually guarding entries. Do NOT slide this to the 19th: the 18th
# 14:00 blackout belongs to the 18th, and the point of pinning the 18th is that the control sits right
# next to the only macro print of the window without being inside it.
# The 26th is MARKET_HOLIDAY all_day and the 27th a 13:00 short close — both also unusable.
NOW='2026-11-18T20:00:00Z'
TODAY='2026-11-18'
# Budget freshness (preflight:204) is measured against Date.now(), which no flag can pin, so the harness
# relaxes it here rather than reintroducing host-clock dependence. One case at the entry path does NOT
# pass this and still exercises the real 20-minute ceiling.
MAXAGE='--max-age-min 999999'
CONTRACT='US.NVDA261218C205000'
PID='P-20261117-094500-01'
DID='D-20261117-094500-01'

# ---------------------------------------------------------------- fixtures
node -e '
  const fs = require("node:fs");
  const b = JSON.parse(fs.readFileSync("config/bootstrap_budget.json", "utf8"));
  Object.assign(b, {
    account_id: JSON.parse(fs.readFileSync("config/schedule.json", "utf8")).paper_account.account_id, account_kind: "SIMULATE",
    as_of: process.argv[1], date: process.argv[1].slice(0, 10),
    kill_switch: false, regime: "GREEN",
    cash: 100000, equity: 100000, heat_pct: 2.0,
    orders_executed_today: 4, orders_reserved_in_flight: 0,
    positions_open: 2, consecutive_losses: 0, drawdown_rung_active: null,
  });
  fs.writeFileSync(process.argv[2], JSON.stringify(b, null, 2));
' "$NOW" "$TMP/budget.json"

# The gate authenticates auditor approvals and flatten instructions against config/auditor_pubkey.json. This repo
# ships none (the operator owns the key), and a selftest must not write into the tree it is checking, so every
# case runs against a throwaway copy of the gate with a throwaway public key. The matching private key signs only
# the fixtures that are meant to be authentic; a case that tampers or omits the signature proves the refusal.
SIGN_KEY="$TMP/auditor.pem"
node scripts/audit_sign.mjs keygen --private-out "$SIGN_KEY" --public-out "$TMP/auditor_pubkey.json" >/dev/null || { echo "cannot generate the test keypair"; exit 1; }
mkroot() { # mkroot <dir> : a runnable copy of the gate + config with the test public key installed
  rm -rf "$1"; mkdir -p "$1/scripts"
  cp -R config schema "$1/"
  cp scripts/preflight_order.mjs scripts/audit_sign.mjs scripts/exits.mjs scripts/yaml_lite.mjs scripts/schema_check.mjs scripts/budget_rollover.mjs scripts/cloud_state.sh "$1/scripts/"
  cp "$TMP/auditor_pubkey.json" "$1/config/auditor_pubkey.json"
  git -c init.defaultBranch=main init "$1" >/dev/null 2>&1  # cloud_state.sh resolves its source tree through git
}
sign() { node scripts/audit_sign.mjs sign "$1" "$2" --key-file "$SIGN_KEY" >/dev/null; } # sign <approval|flatten> <file>
SIGROOT="$TMP/signed-root"; mkroot "$SIGROOT"
export GATE_SCRIPT="$SIGROOT/scripts/preflight_order.mjs"

# One live position, 4 contracts, stop at 4.06, auditor stamp present. qty is 4 so that X3 (50%) is 2
# and X4 (25% of the remainder) is 1 — both partial rules are then exercisable on integer contracts.
node -e '
  const fs = require("node:fs");
  const mk = (pnlR) => ({
    ts: process.argv[6], premium_bid: 9.10, premium_mid: 9.25, underlying_last: 214.4,
    pnl_R: pnlR, mfe_R: 1.1, mae_R: -0.9, sessions_held: 1,
  });
  const base = {
    decision_id: process.argv[2], contract: process.argv[3],
    symbol: "US.NVDA", sector: "TECHNOLOGY", side: "long_call",
    qty: 4, qty_opened: 4, fill_price: 7.39, fill_ts: "2026-11-17T14:30:00Z",
    premium_notional: 2956,
    stop_premium: 4.06, target1: 10.4, target2: 15.0,
    authorized_by_auditor_ts: "2026-11-17T14:20:00Z",
    expiry: "2026-12-18", dte: 31, earnings_date: "2027-02-24",
    risk_R: 40, state: "open",
  };
  // Two positions: one under water (X8-eligible) and one at +1.4R, which a heat reduction must never
  // reach for. The second is what proves the ordering rule is a rule and not a comment.
  const loser = { ...base, position_id: process.argv[1], mark: mk(-0.8) };
  const winner = { ...base, position_id: process.argv[4], contract: process.argv[5], mark: mk(1.4) };
  fs.writeFileSync(process.argv[7], JSON.stringify(loser) + "\n" + JSON.stringify(winner) + "\n");
' "$PID" "$DID" "$CONTRACT" 'P-20261117-094500-02' 'US.NVDA261218C210000' "$NOW" "$TMP/positions.jsonl"

# Keep replayed entries tied to a monitor tick at the same pinned instant.
live_at() { # live_at <now-iso>
  node -e '
    const fs = require("node:fs");
    const now = Date.parse(process.argv[1]);
    const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
    fs.writeFileSync(process.argv[2], JSON.stringify({ ts: iso(now - 30000), run_id: "run-M", source: "monitor_tick", account_id: "2037813", health: "ok", positions_checked: 2 }));
  ' "$1" "$TMP/heartbeat.json"
}
live_at "$NOW"
LIVE="--heartbeat $TMP/heartbeat.json --run-id run-A"
export DRMB_HEARTBEAT="$TMP/heartbeat.json"
export DRMB_RUNTIME_STATE="$TMP/runtime-state"
export DRMB_RUN_ID=run-A
git -c init.defaultBranch=main init --bare "$TMP/runtime-remote.git" >/dev/null 2>&1
git clone "$TMP/runtime-remote.git" "$DRMB_RUNTIME_STATE" >/dev/null 2>&1
LEASE_RESULT=$(DRMB_SRC="$PWD" DRMB_STATE="$DRMB_RUNTIME_STATE" bash scripts/cloud_state.sh lease-acquire "$DRMB_RUN_ID")
export DRMB_LEASE_TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$LEASE_RESULT")

good_close() { # <rule-id> <contracts> [requested_by]
  node -e '
    const fs = require("node:fs");
    const r = {
      position_id: process.argv[1], decision_id: process.argv[2], contract: process.argv[3],
      exit_rule_id: process.argv[4], contracts_to_close: Number(process.argv[5]),
      current_bid: Number(process.env.BID || 9.10), current_ask: Number(process.env.BID || 9.10) + 0.30, marked_at: process.argv[6],
      requested_by: process.argv[7] || "watchdog", auditor_signature: null, reason: "fixture",
    };
    fs.writeFileSync(process.argv[8], JSON.stringify(r));
  ' "$PID" "$DID" "$CONTRACT" "$1" "$2" "$NOW" "${3:-}" "$TMP/close.json"
}

POS="$TMP/positions.jsonl"

expect() { # expect <authorize|refuse> <label> <reason-substring-or-dash> [extra preflight args]
  CASES=$((CASES+1))
  local want="$1" label="$2" why="$3" extra="${4:-}"
  [ "$why" = "-" ] && why=""
  [ "$extra" = "-" ] && extra=""
  # shellcheck disable=SC2086  # extra is deliberately word-split into flags
  node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" \
    --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
    --date "$TODAY" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
    --flatten "${FLAT:-$TMP/no_such_flatten.json}" $MAXAGE $extra > "$TMP/out.json" 2> "$TMP/err.txt"
  local rc=$?
  local full first
  full=$(node -e 'try{const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));const b=j.blockers||[];console.log(b.join(" || "))}catch(e){console.log("(no json on stdout)")}' "$TMP/out.json" 2>/dev/null)
  # Display is clipped, matching is not: the first version clipped before grepping and reported a real
  # refusal as a failure because the reason ran past column 100.
  first=$(printf '%s' "$full" | cut -c1-100)

  if [ "$want" = authorize ] && [ "$rc" = 0 ]; then
    PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "$label"
  elif [ "$want" = refuse ] && [ "$rc" != 0 ] && printf '%s' "$full" | grep -qF -- "$why"; then
    PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "$label"
  else
    FAIL=$((FAIL+1))
    printf '  FAIL  %-62s want=%s exit=%s\n' "$label" "$want" "$rc"
    [ -n "$why" ] && printf '        expected reason : %s\n' "$why"
    printf '        actual reason     : %s\n' "${first:-<none>}"
    [ -s "$TMP/err.txt" ] && sed 's/^/          ERR /' "$TMP/err.txt" | head -3
  fi
}

echo "== the exit path: one field changed at a time =="
good_close X0 4;  expect authorize "X0 full close of the position (positive control)" -

WRONG_ROOT="$TMP/wrong-account-root"
mkdir -p "$WRONG_ROOT/scripts"
cp -R config schema "$WRONG_ROOT/"
cp scripts/preflight_order.mjs scripts/audit_sign.mjs scripts/exits.mjs scripts/yaml_lite.mjs scripts/schema_check.mjs scripts/budget_rollover.mjs scripts/cloud_state.sh "$WRONG_ROOT/scripts/"
git -c init.defaultBranch=main init "$WRONG_ROOT" >/dev/null 2>&1
node -e 'const fs=require("node:fs");const p=process.argv[1];const s=JSON.parse(fs.readFileSync(p,"utf8"));s.paper_account.account_id="5829941";fs.writeFileSync(p,JSON.stringify(s,null,2));' "$WRONG_ROOT/config/schedule.json"
node "$WRONG_ROOT/scripts/preflight_order.mjs" --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
  --date "$TODAY" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/wrong-pin.json" 2> "$TMP/wrong-pin.err"
WRONG_PIN_RC=$?
WRONG_PIN_REASON=$(node -e 'try{const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log((j.blockers||[]).join(" || "))}catch(e){console.log("(no json on stdout)")}' "$TMP/wrong-pin.json")
CASES=$((CASES+1))
if [ "$WRONG_PIN_RC" != 0 ] && printf '%s' "$WRONG_PIN_REASON" | grep -qF 'paper account policy must pin SIMULATE 2037813/type 1/market 100'; then
  PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' 'changing config cannot select another numeric paper account'
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s reason=%s\n' 'changing config cannot select another numeric paper account' "$WRONG_PIN_RC" "$WRONG_PIN_REASON"
fi

cp config/schedule.json "$WRONG_ROOT/config/schedule.json"
node -e 'const fs=require("node:fs");const p=process.argv[1];const s=JSON.parse(fs.readFileSync(p,"utf8"));s.paper_account.account_type=2;fs.writeFileSync(p,JSON.stringify(s,null,2));' "$WRONG_ROOT/config/schedule.json"
node "$WRONG_ROOT/scripts/preflight_order.mjs" --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
  --date "$TODAY" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/wrong-type.json" 2> "$TMP/wrong-type.err"
WRONG_TYPE_RC=$?
WRONG_TYPE_REASON=$(node -e 'try{const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log((j.blockers||[]).join(" || "))}catch(e){console.log("(no json on stdout)")}' "$TMP/wrong-type.json")
CASES=$((CASES+1))
if [ "$WRONG_TYPE_RC" != 0 ] && printf '%s' "$WRONG_TYPE_REASON" | grep -qF 'paper account policy must pin SIMULATE 2037813/type 1/market 100'; then
  PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' 'changing config cannot restore the historical broker type'
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s reason=%s\n' 'changing config cannot restore the historical broker type' "$WRONG_TYPE_RC" "$WRONG_TYPE_REASON"
fi

cp config/schedule.json "$WRONG_ROOT/config/schedule.json"
node -e 'const fs=require("node:fs");const p=process.argv[1];const s=JSON.parse(fs.readFileSync(p,"utf8"));s.paper_account.market_id=11;fs.writeFileSync(p,JSON.stringify(s,null,2));' "$WRONG_ROOT/config/schedule.json"
node "$WRONG_ROOT/scripts/preflight_order.mjs" --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
  --date "$TODAY" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/wrong-market.json" 2> "$TMP/wrong-market.err"
WRONG_MARKET_RC=$?
WRONG_MARKET_REASON=$(node -e 'try{const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log((j.blockers||[]).join(" || "))}catch(e){console.log("(no json on stdout)")}' "$TMP/wrong-market.json")
CASES=$((CASES+1))
if [ "$WRONG_MARKET_RC" != 0 ] && printf '%s' "$WRONG_MARKET_REASON" | grep -qF 'paper account policy must pin SIMULATE 2037813/type 1/market 100'; then
  PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' 'changing config cannot select the futures market'
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s reason=%s\n' 'changing config cannot select the futures market' "$WRONG_MARKET_RC" "$WRONG_MARKET_REASON"
fi

cp "$TMP/budget.json" "$TMP/budget.allowed.json"
node -e 'const fs=require("fs");const b=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));b.account_id="SIM-OTHER";fs.writeFileSync(process.argv[1],JSON.stringify(b));' "$TMP/budget.json"
expect refuse "a close cannot redirect to another paper account" "G00: account restricted to"
cp "$TMP/budget.json" "$TMP/budget.other.json"
cp "$TMP/budget.allowed.json" "$TMP/budget.json"
expect refuse "caller cannot override the account for a close" "G00: account restricted to" "--account SIM-OTHER"
good_close X0 5;  expect refuse    "X0 asks 5 contracts, ledger holds 4" "naked short"
# X3/X4/X6 are profit-taking and time exits: the gate re-checks that the cited rule has actually fired on this record's
# marks, because selling early there is the submitter choosing to sell. fill 7.39, stop fraction 0.45 => 1R = 3.3255,
# so X3 needs a bid >= 10.72 and X4 >= 14.05. Protective rules (X0 X1 X10 X2 X5) only warn; see the gate for why.
BID=11.00 good_close X3 2;  expect authorize "X3 partial at +1.09R: 50% of 4 = 2" -
BID=9.10  good_close X3 2;  expect refuse "X3 cited at +0.5R has not fired" "X3 trigger does not hold"
BID=9.10  good_close X6 4;  expect refuse "X6 cited with 1 session held has not fired" "X6 trigger does not hold"
BID=9.10  good_close X0 4;  expect authorize "X0 whose trigger does not hold only WARNS — a stop is never refused on this arithmetic" -
BID=11.00 good_close X3 4;  expect refuse    "X3 asks the whole position" "sizes this exit at 2"
node -e 'const fs=require("node:fs");
const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(l=>l.trim());
fs.writeFileSync(process.argv[2], lines.map(l=>JSON.stringify({...JSON.parse(l), state:"de_risked_1", exits_taken:[{exit_id:"E-1",ts:"2026-11-18T15:00:00Z",rule_id:"X3",qty:2,price:11.0}]})).join("\n")+"\n");' "$POS" "$TMP/positions.x3done.jsonl"
POS_SAVE="$POS"; POS="$TMP/positions.x3done.jsonl"
BID=15.00 good_close X4 1;  expect authorize "X4 partial after X3 at +2.3R: 25% of 4 = 1" -
POS="$POS_SAVE"
BID=15.00 good_close X4 1;  expect refuse "X4 before X3 was taken has not fired" "X4 trigger does not hold"
# The remainder of a de-risked position must stay closable, stop included. position.schema.json gives the state values
# open -> de_risked_1 -> de_risked_2; the gate used to accept 'open' only, so after X3 filled nothing could close the rest.
POS_SAVE="$POS"; POS="$TMP/positions.x3done.jsonl"
BID=4.00 good_close X0 4;  expect authorize "X0 stop on a de_risked_1 remainder is still reachable" -
POS="$POS_SAVE"
good_close X99 4; expect refuse    "exit_rule_id absent from the config" "not an id in params"
good_close L4 4;  expect refuse    "L4 flatten rung with no instruction file" "no state/flatten_instruction.json"

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
r.marked_at=new Date(Date.parse(process.argv[2])-600000).toISOString().replace(/\.\d+Z$/,"Z");
fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json" "$NOW"
expect refuse    "marks are 10 minutes old (> data_quality.max_quote_age_seconds)" "marks are 600s old"

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
r.limit_price=0.05;fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json"
expect refuse    "a submitter cannot smuggle its own exit price into the record" "limit_price: not permitted by the schema"

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
r.contract="US.AAPL261218C200000";fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json"
expect refuse    "record contract disagrees with the ledger contract" "disagree about what we hold"

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
r.position_id="P-20260101-000000-99";fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json"
expect refuse    "position_id not in the ledger (unattributed sell)" "not in the position ledger"

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
r.requested_by="bogus";fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json"
expect refuse    "requested_by outside the enum" "not in enum"

good_close X0 0
expect refuse    "a close of zero contracts" "contracts_to_close"

echo "== flatten instructions =="
good_close X8 4
FLAT="$TMP/flat.nosig.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:[process.argv[2]],signed_at:process.argv[3]}))' "$FLAT" "$PID" "$NOW"
expect refuse "instruction present, no signature at all" "no auditor signature"
FLAT="$TMP/flat.selfsigned.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:[process.argv[2]],signed_at:process.argv[3],signed_by:"sess_execution_1",session_kind:"executor"}))' "$FLAT" "$PID" "$NOW"
expect refuse "instruction signed by the executor itself (the loop 8.2 exists to break)" 'must be "auditor"'
FLAT="$TMP/flat.stale.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:[process.argv[2]],signed_at:"2026-01-01T20:00:00Z",signed_by:"sess_auditor_1",session_kind:"auditor"}))' "$FLAT" "$PID"
expect refuse "auditor-signed but dated a different day" "not today"
FLAT="$TMP/flat.otherpos.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:["P-20261117-094500-07"],signed_at:process.argv[2],signed_by:"sess_auditor_1",session_kind:"auditor"}))' "$FLAT" "$NOW"
expect refuse "auditor-signed today, but this position is not on the list" "not among the positions"
FLAT="$TMP/flat.good.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:[process.argv[2]],signed_at:process.argv[3],signed_by:"sess_auditor_1",session_kind:"auditor",reason:"heat 13.4% > 12% ceiling (X8)"}))' "$FLAT" "$PID" "$NOW"
expect refuse "an instruction with every record field right but no signature is not authentic" "flatten instruction is not authentic"
cp "$FLAT" "$TMP/flat.unsigned.json"
sign flatten "$FLAT"
expect authorize "X8 flatten with a current auditor signature covering this position" -
node -e 'const fs=require("node:fs");const f=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));f.position_ids.push("P-20261117-094500-09");fs.writeFileSync(process.argv[2],JSON.stringify(f))' "$FLAT" "$TMP/flat.tampered.json"
FLAT="$TMP/flat.tampered.json"
expect refuse "a signed instruction edited afterwards no longer verifies" "does not verify"
FLAT="$TMP/flat.good.json"
good_close X8 4 "auditor"
expect authorize "same, requested_by=auditor" -

# The winner must not be reachable by a heat reduction while a loser is still open.
node -e 'const fs=require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  position_id: "P-20261117-094500-02", decision_id: "D-20261117-094500-02",
  contract: "US.NVDA261218C210000", exit_rule_id: "X8", contracts_to_close: 4,
  current_bid: 9.10, current_ask: 9.40, marked_at: process.argv[2],
  requested_by: "auditor", auditor_signature: "sess_auditor_1@" + process.argv[2], reason: "fixture" }));' "$TMP/close.json" "$NOW"
FLAT="$TMP/flat.both.json"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({position_ids:["P-20261117-094500-01","P-20261117-094500-02"],signed_at:process.argv[2],signed_by:"sess_auditor_1",session_kind:"auditor",reason:"heat 13.4% > 12% (X8)"}))' "$FLAT" "$NOW"
sign flatten "$FLAT"
expect refuse "X8 reaches for a position at +1.4R while a loser is open" "never the easiest"
good_close X9 4 "auditor"
expect authorize "X9 final-day flatten needs no such ordering — it is everything" -

echo "== the ledger itself =="
FLAT="$TMP/flat.good.json"
good_close X0 4
mv "$POS" "$POS.hidden"
expect refuse "position ledger missing entirely (fail closed, never guess)" "no position ledger"
mv "$POS.hidden" "$POS"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],"{\"position_id\":\"x\" broken\n")' "$TMP/positions.corrupt.jsonl"
POS="$TMP/positions.corrupt.jsonl"
expect refuse "ledger has an unparseable line" "unparseable line"
POS="$TMP/positions.jsonl"
node -e 'const fs=require("node:fs");
const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(l=>l.trim());
fs.writeFileSync(process.argv[2], lines.map(l=>JSON.stringify({...JSON.parse(l), state:"closed"})).join("\n")+"\n");' "$POS" "$TMP/positions.closed.jsonl"
POS="$TMP/positions.closed.jsonl"
expect refuse "ledger says the position is already closed" "not open"
POS="$TMP/positions.jsonl"
node -e 'const fs=require("node:fs");
const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(l=>l.trim());
fs.writeFileSync(process.argv[2], lines.map(l=>{const p=JSON.parse(l); delete p.mark; return JSON.stringify(p)}).join("\n")+"\n");' "$POS" "$TMP/positions.unmarked.jsonl"
POS="$TMP/positions.unmarked.jsonl"
good_close X8 4 "auditor"
expect refuse "X8 with no mark.pnl_R on the position (missing_field_policy: reject)" "cannot order positions without mark.pnl_R"
POS="$TMP/positions.jsonl"

echo "== the authorized argv is the safe argv =="
BID=4.00 good_close X0 4
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
  --date "$TODAY" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/cmd.json" 2>&1
# Precondition, asserted rather than assumed. The two cases below read $TMP/cmd.json; if the gate had
# refused the fixture, or its stdout were not the JSON we expect, every needle check would print
# nothing, BAD would stay empty, and both would "pass" while inspecting nothing at all. That is the same
# vacuity this file exists to prevent, just on the authorize side.
CASES=$((CASES+1))
if node -e '
  const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (j.authorized !== true || !Array.isArray(j.command) || j.command.length === 0) process.exit(1);
' "$TMP/cmd.json" 2>/dev/null; then
  PASS=$((PASS+1)); printf '  PASS  %-62s an authorized argv exists to be shaped\n' "precondition: the gate authorized the fixture close"
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s nothing to inspect — the gate did not authorize\n' "precondition: the gate authorized the fixture close"
  sed 's/^/        /' "$TMP/cmd.json" | head -6
fi

CASES=$((CASES+1))
BAD=""
while IFS= read -r needle; do
  node -e '
    const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (!j.command) process.exit(0);
    const argv = j.command.join(" ");
    if (!argv.includes(process.argv[2])) console.log(process.argv[2]);
  ' "$TMP/cmd.json" "$needle" | grep -q . && BAD="$BAD $needle"
done <<NEEDLES
sim order sell
--market US_OPTION
--type limit
--account $(node -e 'console.log(JSON.parse(require("fs").readFileSync("config/schedule.json","utf8")).paper_account.account_id)')
--text DRMB:D-20261117-094500-01-C
NEEDLES
if [ -z "$BAD" ]; then PASS=$((PASS+1)); printf '  PASS  %-62s sell side, US_OPTION, limit, pinned account, entry-id correlation\n' "argv shape of an authorized close"
else FAIL=$((FAIL+1)); printf '  FAIL  authorized close argv is missing:%s\n' "$BAD"; sed 's/^/        /' "$TMP/cmd.json" | head -8; fi

CASES=$((CASES+1))
if node -e '
  const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const a = j.command.join(" ");
  // A close must never carry a live verb, a market type, or a reset word. Checked on the OUTPUT of the
  // gate, which is the only place a bug could still be introduced after all the arithmetic passed.
  if (/\b(crypto|grid|reset|refill|recharge|restore)\b/i.test(a)) { console.log("forbidden token"); process.exit(1); }
  if (/\btype market\b/.test(a)) { console.log("market order"); process.exit(1); }
  if (/\bbuy\b/.test(a)) { console.log("a close is not a buy"); process.exit(1); }
' "$TMP/cmd.json"; then PASS=$((PASS+1)); printf '  PASS  %-62s no live verb, no market type, no buy side\n' "the authorized close is still only a sim limit sell"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s the argv itself is unsafe\n' "the authorized close is still only a sim limit sell"; fi

# The cloud executor submits through MCP, not the CLI. It must pass the gate's argument object verbatim,
# so that object gets the same scrutiny as the argv: pinned account and market_id, sell, limit, intraday,
# string qty/price, the entry-id correlation, and nothing beyond the tool's documented fields.
mcp_shape() { # mcp_shape <cmd.json> <side-code> <qty> <text>  -> prints what is wrong, nothing if right
  node -e '
    const fs = require("node:fs");
    const [file, side, qty, text] = process.argv.slice(1);
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const pin = JSON.parse(fs.readFileSync("config/schedule.json", "utf8")).paper_account;
    const m = j.mcp, a = m && m.arguments;
    if (!a) { console.log("no mcp.arguments on an authorized result"); process.exit(0); }
    const want = { acc_id: pin.account_id, market: pin.market_id, order_side: Number(side), order_type: 1,
                   order_trade_time_type: 1, qty, text };
    const bad = [];
    if (m.tool !== "sim_trade_input_order") bad.push(`tool ${m.tool}`);
    for (const [k, v] of Object.entries(want)) if (a[k] !== v) bad.push(`${k}=${JSON.stringify(a[k])} want ${JSON.stringify(v)}`);
    if (typeof a.price !== "string" || !(Number(a.price) > 0)) bad.push(`price ${JSON.stringify(a.price)}`);
    if (a.symbol !== j.command[4]) bad.push(`symbol ${a.symbol} != argv contract ${j.command[4]}`);
    const allowed = ["acc_id","market","symbol","order_type","order_side","order_trade_time_type","price","qty","text"];
    for (const k of Object.keys(a)) if (!allowed.includes(k)) bad.push(`unexpected field ${k}`);
    if (bad.length) console.log(bad.join("; "));
  ' "$@"
}
CASES=$((CASES+1))
BAD=$(mcp_shape "$TMP/cmd.json" 2 4 'DRMB:D-20261117-094500-01-C01')
if [ -z "$BAD" ]; then PASS=$((PASS+1)); printf '  PASS  %-62s pinned acc/market, sell, limit, intraday, -C01 correlation\n' "MCP arguments of an authorized close"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s %s\n' "MCP arguments of an authorized close" "$BAD"; fi

# A partial close earlier on the same position makes the next remark -C02, so the two sells are distinguishable
# at the broker and the ticket audit can pair each with its own authorization.
node -e 'const fs=require("node:fs");
const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(l=>l.trim());
fs.writeFileSync(process.argv[2], lines.map(l=>JSON.stringify({...JSON.parse(l), exits_taken:[{exit_id:"E-1",ts:"2026-11-18T15:00:00Z",rule_id:"X3",qty:1,price:9.0}]})).join("\n")+"\n");' "$POS" "$TMP/positions.partial.jsonl"
BID=4.00 good_close X0 4
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.json" --mode close \
  --date "$TODAY" --now "$NOW" --positions "$TMP/positions.partial.jsonl" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/cmd.partial.json" 2>&1
CASES=$((CASES+1))
BAD=$(mcp_shape "$TMP/cmd.partial.json" 2 4 'DRMB:D-20261117-094500-01-C02')
if [ -z "$BAD" ]; then PASS=$((PASS+1)); printf '  PASS  %-62s second exit of the same position is -C02\n' "close remark carries the exit sequence"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s %s\n' "close remark carries the exit sequence" "$BAD"; fi

echo "== the entry path, still both directions =="
node -e 'const fs=require("node:fs");
const r=JSON.parse(fs.readFileSync("schema/examples/shortlist.approved.json","utf8"));
r.ts=new Date(Date.parse(process.argv[2])-10*60000).toISOString(); // the record is 10 minutes old at NOW
fs.writeFileSync(process.argv[1], JSON.stringify(r));' "$TMP/open.good.json" "$NOW"
sign approval "$TMP/open.good.json"
run_open() { # run_open <record> [budget] [maxage|"-" for the real default] ; echoes exit code
  local ma="${3:-$MAXAGE}"
  [ "$ma" = "-" ] && ma=""
  node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$1" --budget "${2:-$TMP/budget.json}" --mode open \
    --date "$TODAY" --now "$NOW" --pause "$TMP/PAUSE" --positions "${OPEN_POS-$POS}" $ma ${OPEN_LIVE-$LIVE} > "$TMP/out.json" 2> "$TMP/err.txt"; echo $?
}

# These three cases used to assert only the verdict. That is the bug AGENTS.md names: "it refused" is
# satisfied by any bug at all — and while the clock was inherited from the host, all three were being
# decided by the entry-window check rather than by the thing each one is here to test.
entry_why() { node -e 'try{const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log((j.blockers||[]).join(" || "))}catch(e){console.log("(no json on stdout)")}' "$TMP/out.json"; }
expect_open() { # expect_open <authorize|refuse> <label> <record> <reason-or-dash> [budget] [maxage-or-dash]
  CASES=$((CASES+1))
  local want="$1" label="$2" rec="$3" why="$4" budget="${5:-$TMP/budget.json}" ma="${6:-$MAXAGE}"
  [ "$why" = "-" ] && why=""
  if [ "$want" = refuse ] && [ -z "$why" ]; then
    FAIL=$((FAIL+1)); printf '  FAIL  %-62s the SELFTEST is wrong: a refuse must name its reason\n' "$label"; return
  fi
  local rc full first
  rc=$(run_open "$rec" "$budget" "$ma")
  full=$(entry_why)
  first=$(printf '%s' "$full" | cut -c1-100)
  if [ "$want" = authorize ] && [ "$rc" = 0 ]; then
    PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "$label"
  elif [ "$want" = refuse ] && [ "$rc" != 0 ] && printf '%s' "$full" | grep -qF -- "$why"; then
    PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "$label"
  else
    FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=%s exit=%s\n' "$label" "$want" "$rc"
    [ -n "$why" ] && printf '        expected reason : %s\n' "$why"
    printf '        actual reason     : %s\n' "${first:-<none>}"
  fi
}

expect_open authorize "approved shortlist record (positive control)" "$TMP/open.good.json" -
for AGE in 2701:stale-by-one-second -61:future; do
  SEC=${AGE%%:*}
  node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.ts=new Date(Date.parse(process.argv[3])-Number(process.argv[4])*1000).toISOString();fs.writeFileSync(process.argv[2],JSON.stringify(r));' "$TMP/open.good.json" "$TMP/open.age.json" "$NOW" "$SEC"
  sign approval "$TMP/open.age.json"
  expect_open refuse "shortlist record ${AGE#*:} (age ${SEC}s) is DATA_STALE" "$TMP/open.age.json" "DATA_STALE: shortlist record"
done
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.ts=new Date(Date.parse(process.argv[3])-2700*1000).toISOString();fs.writeFileSync(process.argv[2],JSON.stringify(r));' "$TMP/open.good.json" "$TMP/open.age.json" "$NOW"
sign approval "$TMP/open.age.json"
expect_open authorize "a record exactly at the age limit is still accepted" "$TMP/open.age.json" -
CASES=$((CASES+1))
BAD=$(mcp_shape "$TMP/out.json" 1 3 'DRMB:D-20261117-094512-01')
if [ -z "$BAD" ]; then PASS=$((PASS+1)); printf '  PASS  %-62s pinned acc/market, buy, limit, intraday, decision correlation\n' "MCP arguments of an authorized entry"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s %s\n' "MCP arguments of an authorized entry" "$BAD"; fi
echo "== an approval must be authentic, not just true =="
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));delete r.auditor_signature;fs.writeFileSync(process.argv[2],JSON.stringify(r))' "$TMP/open.good.json" "$TMP/open.unsigned.json"
expect_open refuse "approved_by_auditor:true with no signature is refused" "$TMP/open.unsigned.json" "AUDIT: approval is not authentic"
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.contracts=r.contracts+1;fs.writeFileSync(process.argv[2],JSON.stringify(r))' "$TMP/open.good.json" "$TMP/open.tampered.json"
expect_open refuse "a signed record whose size was raised afterwards is refused" "$TMP/open.tampered.json" "does not verify"
NOKEY_ROOT="$TMP/nokey-root"; mkroot "$NOKEY_ROOT"; rm "$NOKEY_ROOT/config/auditor_pubkey.json"
GATE_SCRIPT="$NOKEY_ROOT/scripts/preflight_order.mjs" expect_open refuse "with no auditor public key configured entries fail closed" "$TMP/open.good.json" "no auditor public key"
GATE_SCRIPT="$NOKEY_ROOT/scripts/preflight_order.mjs" expect authorize "...but an EXIT is not blocked by the missing key" -
echo "== concentration is measured in dollars, not taken from the record =="
# The gate used to read `record.notional_pct_of_equity` and `record.sector_heat_pct` — fields the shortlist
# schema rejects (additionalProperties:false) — so `?? 0` left both caps unreachable for every proposal that
# could validate. Each case below changes exactly one dollar figure, in the record or in the ledger, and
# expects the named cap to fire: a refusal asserted only by verdict would be satisfied by any bug at all.
mkrec() { # mkrec <out> <js statement mutating r>
  node -e 'const fs=require("node:fs");
    const r=JSON.parse(fs.readFileSync("schema/examples/shortlist.approved.json","utf8"));
    r.ts=new Date(Date.parse(process.argv[3])-10*60000).toISOString(); // fresh at NOW unless the mutation says otherwise
    (new Function("r", process.argv[2]))(r);
    fs.writeFileSync(process.argv[1], JSON.stringify(r));' "$1" "$2" "$NOW"
  sign approval "$1"
}
mkpos() { # mkpos <out> <premium-per-row> <rows>
  node -e 'const fs=require("node:fs");
    const prem=Number(process.argv[2]), n=Number(process.argv[3]), rows=[];
    for (let i=1;i<=n;i++) rows.push({position_id:`P-20261118-100000-0${i}`,
      decision_id:"D-20261117-094500-01",contract:`US.NVDA261218C21${i}000`,symbol:"US.NVDA",
      sector:"TECHNOLOGY",side:"long_call",qty:4,qty_opened:4,fill_price:7.39,
      fill_ts:"2026-11-17T14:30:00Z",premium_notional:prem,stop_premium:4.06,target1:10.4,target2:15.0,
      authorized_by_auditor_ts:"2026-11-17T14:20:00Z",expiry:"2026-12-18",dte:31,
      earnings_date:"2027-02-24",risk_R:40,state:"open",
      mark:{ts:"2026-11-18T19:59:00Z",pnl_R:-0.8}});
    fs.writeFileSync(process.argv[1], rows.map((r)=>JSON.stringify(r)).join("\n")+"\n");' "$1" "$2" "$3"
}

mkrec "$TMP/open.9pct.json" 'r.premium_notional=9000'
expect_open refuse "one position at 9% of equity is refused by the 4% notional cap" "$TMP/open.9pct.json" "notional 9.00% of equity"

mkpos "$TMP/pos.19000.json" 9500 2
OPEN_POS="$TMP/pos.19000.json"; expect_open refuse "a book already at 19% premium is refused by the 20% budget" "$TMP/open.good.json" "premium at risk 21.22% of equity"; unset OPEN_POS

mkpos "$TMP/pos.26000.json" 13000 2
OPEN_POS="$TMP/pos.26000.json"; expect_open refuse "a second NVDA entry over 25% exposure is refused (G12)" "$TMP/open.good.json" "G12: US.NVDA exposure 28.22% of equity"; unset OPEN_POS

mkpos "$TMP/pos.sector.json" 6000 2
OPEN_POS="$TMP/pos.sector.json"; expect_open refuse "sector heat above its own cap is refused" "$TMP/open.good.json" "sector Technology heat"; unset OPEN_POS

# One lot is a size, not a violation: the point of params@0000008 is that the budget decides, not a lot
# floor. 1 x 7.39 x 100 = $739 premium, $332.55 at the 45% stop, which is inside AMBER's $500 budget.
mkrec "$TMP/open.1lot.json" 'r.contracts=1; r.premium_notional=739; r.max_loss_premium_paid=739; r.risk_pct_equity=0.003325; r.est_fees_round_trip=4.60; r.fee_pct_of_R=1.38'
expect_open authorize "a one-contract entry that fits the budget is authorized" "$TMP/open.1lot.json" -

echo "== a required cap that is missing refuses the entry instead of switching its check off =="
# params@0000011's sibling failure: the gate read each sizing cap as `Number(key ?? 0)` and skipped the check when
# the cap was 0, so a deleted or misspelled key made the entry MORE permissive while every other case stayed green.
# Each case below removes exactly one key from a throwaway copy of the config and expects CONFIG naming that key.
# Positive control above (same record, intact config) authorizes, so only the missing key can explain the refusal.
MISSING_ROOT="$TMP/missing-key-root"
for KEY in sizing.max_portfolio_premium_pct_of_equity sizing.max_sector_heat_pct_of_equity \
           sizing.max_single_underlying_notional_pct sizing.max_position_notional_pct_of_equity \
           sizing.max_portfolio_heat_pct_of_equity sizing.stop_fraction_of_premium \
           composite_score.shortlist_keep_min execution.max_slippage_pct_of_recorded_mid \
           execution.shortlist_record_max_age_seconds; do
  mkroot "$MISSING_ROOT"
  node --input-type=module -e '
    import { loadYaml } from "./scripts/yaml_lite.mjs"; import { writeFileSync } from "node:fs";
    const [f, key] = process.argv.slice(1); const d = loadYaml(f); const path = key.split("."); const last = path.pop();
    const h = path.reduce((o, k) => o?.[k], d);
    if (!h || !Object.hasOwn(h, last)) { console.error("key not present: " + key); process.exit(1); }
    delete h[last];
    writeFileSync(f, Object.entries(d).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n") + "\n");' \
    "$MISSING_ROOT/config/params.yaml" "$KEY" || { FAIL=$((FAIL+1)); printf '  FAIL  could not remove %s from the throwaway config\n' "$KEY"; continue; }
  GATE_SCRIPT="$MISSING_ROOT/scripts/preflight_order.mjs" expect_open refuse "missing params.$KEY refuses (it does not disable the cap)" "$TMP/open.good.json" "CONFIG: params.$KEY is"
done
export GATE_SCRIPT="$SIGROOT/scripts/preflight_order.mjs"

echo "== the drawdown ladder reaches the gate =="
# scripts/drawdown.mjs computes the rung; this is where it bites. One budget field changes per case.
mkbud() { node -e 'const fs=require("node:fs");const b=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));b.drawdown_rung_active=JSON.parse(process.argv[2]);fs.writeFileSync(process.argv[3],JSON.stringify(b,null,2));' "$TMP/budget.json" "$1" "$2"; }
mkbud 1 "$TMP/budget.rung1.json"; mkbud 2 "$TMP/budget.rung2.json"; mkbud 3 "$TMP/budget.rung3.json"; mkbud 4 "$TMP/budget.rung4.json"
mkbud 5 "$TMP/budget.rung5.json"; mkbud 6 "$TMP/budget.rung6.json"; mkbud 9 "$TMP/budget.rung9.json"
expect_open refuse "L1 (pause new entries for the session) refuses an entry" "$TMP/open.good.json" "rung L1 (pause_new_entries_until_next_session) is active" "$TMP/budget.rung1.json"
expect_open refuse "L2 (pause and flatten) refuses an entry" "$TMP/open.good.json" "rung L2 (pause_and_flatten_all) is active" "$TMP/budget.rung2.json"
expect_open refuse "L4 (full halt) refuses an entry" "$TMP/open.good.json" "rung L4 (full_halt_and_flatten) is active" "$TMP/budget.rung4.json"
expect_open refuse "L6 (strategy suspect) refuses an entry" "$TMP/open.good.json" "rung L6 (set_strategy_suspect_and_disable_entries) is active" "$TMP/budget.rung6.json"
expect_open refuse "L3 halves risk: a full-size GREEN entry is refused" "$TMP/open.good.json" "halves risk per trade" "$TMP/budget.rung3.json"
expect_open refuse "L5 derates 50% in the same way" "$TMP/open.good.json" "rung L5 (derate_size_50pct_for_next_3_trades) halves risk" "$TMP/budget.rung5.json"
expect_open authorize "L3 still admits an entry that already risks under half the ceiling" "$TMP/open.1lot.json" - "$TMP/budget.rung3.json"
expect_open refuse "a rung that is not in params fails closed" "$TMP/open.good.json" "is not a rung in params.drawdown_ladder" "$TMP/budget.rung9.json"
echo "== entry liveness cannot be assumed =="
OPEN_LIVE="--heartbeat $TMP/missing-heartbeat.json --run-id run-A"
expect_open refuse "entry with no monitor heartbeat" "$TMP/open.good.json" "WATCHDOG_SILENT: heartbeat missing"
OPEN_LIVE="$LIVE"
# Derived from the parameter: a hardcoded age turns this into a passing test of nothing the moment the
# ceiling moves, which is exactly what happened when it went from 60s to 180s in params@0000005.
HEARTBEAT_STALE_MS=$(node -e 'console.log((Number(JSON.parse(require("node:child_process").execFileSync("node", ["scripts/yaml_lite.mjs", "config/params.yaml", "execution.heartbeat_max_age_seconds"], { encoding: "utf8" })) + 1) * 1000))')
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.ts=new Date(Date.parse(process.argv[2])-Number(process.argv[3])).toISOString(); fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json" "$NOW" "$HEARTBEAT_STALE_MS"
expect_open refuse "entry with a stale completed monitor tick" "$TMP/open.good.json" "WATCHDOG_SILENT: heartbeat age"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.ts="invalid"; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "entry with malformed heartbeat timestamp" "$TMP/open.good.json" "\$.ts: not a valid date-time"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.ts=new Date(Date.parse(process.argv[2])+1000).toISOString(); fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json" "$NOW"
expect_open refuse "a future heartbeat cannot authorize entry" "$TMP/open.good.json" "WATCHDOG_SILENT: heartbeat timestamp"
live_at "$NOW"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.source="timer"; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "timer-only heartbeat is not monitoring evidence" "$TMP/open.good.json" "WATCHDOG_SILENT: not a completed monitor tick"
live_at "$NOW"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.positions_checked=1; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "heartbeat must cover the current position count" "$TMP/open.good.json" "WATCHDOG_SILENT: position count"
live_at "$NOW"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.account_id="546005"; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "heartbeat from another paper account" "$TMP/open.good.json" "WATCHDOG_SILENT: heartbeat belongs to another account"
live_at "$NOW"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.extra=true; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "unknown heartbeat fields are rejected" "$TMP/open.good.json" "not permitted by the schema"
live_at "$NOW"
node -e 'const fs=require("node:fs"); const p=process.argv[1]; const h=JSON.parse(fs.readFileSync(p)); h.health="failed"; fs.writeFileSync(p,JSON.stringify(h));' "$TMP/heartbeat.json"
expect_open refuse "failed monitoring cannot authorize entries" "$TMP/open.good.json" "must be exactly"
node -e 'require("node:fs").writeFileSync(process.argv[1],"{")' "$TMP/heartbeat.json"
expect_open refuse "unparseable heartbeat JSON fails closed" "$TMP/open.good.json" "WATCHDOG_SILENT: unreadable heartbeat JSON"
live_at "$NOW"
good_close X0 4
expect authorize "missing heartbeat never blocks a verified exit" - "--heartbeat $TMP/missing-heartbeat.json"
expect_open authorize "fresh completed monitor tick permits entry" "$TMP/open.good.json" -
unset OPEN_LIVE
echo "== remote execution lease applies to both order sides =="
TOKEN=$DRMB_LEASE_TOKEN
unset DRMB_LEASE_TOKEN
expect_open refuse "entry without an execution lease token" "$TMP/open.good.json" "EXECUTION_LEASE"
good_close X0 4
expect refuse "close without a lease could double-sell holdings" "EXECUTION_LEASE"
export DRMB_LEASE_TOKEN="$TOKEN"
export DRMB_LEASE_TOKEN=$(printf '%040d' 0)
expect_open refuse "entry using a stale or fabricated token" "$TMP/open.good.json" "EXECUTION_LEASE"
expect refuse "exit using a stale or fabricated token" "EXECUTION_LEASE"
export DRMB_LEASE_TOKEN="$TOKEN"
expect refuse "other execution session cannot close on this lease" "EXECUTION_LEASE" "--run-id run-B"
expect_open authorize "remote lease holder can open with a fresh monitor tick" "$TMP/open.good.json" -
expect authorize "remote lease holder can close" -
expect_open refuse "an entry cannot redirect to another paper account" "$TMP/open.good.json" "G00: account restricted to" "$TMP/budget.other.json"
expect_open refuse "rejected shortlist record" schema/examples/shortlist.rejected.json 'SCHEMA (open): $record.delta'
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.thesis="x".repeat(401);fs.writeFileSync(process.argv[2],JSON.stringify(r));' "$TMP/open.good.json" "$TMP/open.longthesis.json"
expect_open refuse "a 401-character thesis breaks the schema's maxLength (a keyword the gate used to ignore)" "$TMP/open.longthesis.json" 'SCHEMA (open): $record.thesis: length 401 > maxLength 400'

# Freshness is the one check preflight measures against the host clock (preflight:204 uses Date.now(),
# and no --now can pin it), so every case above relaxes it with $MAXAGE — EXCEPT this one, which passes
# the default ceiling and an as_of 45 minutes before real now. Without this case the 20-minute rule
# would be asserted nowhere at all.
node -e '
  const fs = require("node:fs");
  const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  b.as_of = new Date(Date.now() - 45 * 60000).toISOString().replace(/\.\d+Z$/, "Z");
  b.date = process.argv[2];
  fs.writeFileSync(process.argv[3], JSON.stringify(b, null, 2));
' "$TMP/budget.json" "$TODAY" "$TMP/budget.stale.json"
expect_open refuse "budget marked 45 minutes ago (> the 20-min ceiling)" "$TMP/open.good.json" "min old (> 20" "$TMP/budget.stale.json" -

# G21 and G10 are published in challenge_rules.yaml as entries of a `limits` ARRAY. The gate indexed it as an
# object, so the cash floor was a literal 5000 and the G10 cross-check compared two fallbacks to each other, and no
# case here ever noticed because none of them touched either. Each case moves exactly one budget figure.
node -e '
  const fs = require("node:fs");
  const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  b.cash = 5500; fs.writeFileSync(process.argv[2], JSON.stringify(b, null, 2));
  b.cash = 100000; b.orders_today_internal_cap = 41; fs.writeFileSync(process.argv[3], JSON.stringify(b, null, 2));
' "$TMP/budget.json" "$TMP/budget.lowcash.json" "$TMP/budget.cap41.json"
expect_open refuse "an entry that would leave cash under the G21 floor is refused" "$TMP/open.good.json" "G21: paying" "$TMP/budget.lowcash.json"
expect_open refuse "a budget cap that disagrees with G10.internal_limit is refused" "$TMP/open.good.json" "G10 internal_limit 40 != budget.orders_today_internal_cap 41" "$TMP/budget.cap41.json"

echo "== flatten-only semantics (the state/PAUSE contract) =="
touch "$TMP/PAUSE"
expect_open refuse "entry under state/PAUSE" "$TMP/open.good.json" "flatten-only mode"
good_close X0 4
FLAT="$TMP/flat.good.json"
expect authorize "close under state/PAUSE — risk reduction is never blocked" -
rm -f "$TMP/PAUSE"

echo "== the trading date is an ET date, not the host's UTC date =="
# The production caller passes NO --date (prompts/execution_agent.md:17 asks for the bare command), so
# the gate fell back to the UTC calendar while the blackout calendar in the same file uses the ET date of
# the same instant. The two disagree between 00:00Z and 04:59Z — 08:00-12:59 in the operator's Singapore
# morning. An entry can never be affected (inside 09:45-15:30 ET the UTC and ET dates are always equal),
# so what got refused instead was a CLOSE, or an auditor's flatten signature, in the ET evening.
# 2026-11-25T04:30:00Z is 23:30 ET on the 24th (a Tuesday inside the challenge window): UTC says 25, the
# trading session says 24. Deliberately NOT the same day as the suite's other clock — pre-fix, `today`
# came from the host's real UTC date, so a fixture dated near the host's date would have "passed" the
# authorize expectation without the gate ever having been fixed. Post-fix the gate reads no host date at
# all when --now is pinned, which is the property these three cases hold it to.
ET_EVE='2026-11-25T04:30:00Z'
ET_EVE_DATE='2026-11-24'
mk_budget() { # mk_budget <out> <date> <as_of>
  node -e '
    const fs = require("node:fs");
    const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    b.date = process.argv[3]; b.as_of = process.argv[4];
    fs.writeFileSync(process.argv[2], JSON.stringify(b, null, 2));
  ' "$TMP/budget.json" "$1" "$2" "$3"
  live_at "$3"
}

mk_budget "$TMP/budget.et.json" "$ET_EVE_DATE" "$ET_EVE"
good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.marked_at=process.argv[2];fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json" "$ET_EVE"
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.et.json" --mode close \
  --now "$ET_EVE" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
if [ "$rc" = 0 ]; then PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "close at 23:30 ET with no --date, session dated the 24th"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s\n' "close at 23:30 ET with no --date, session dated the 24th" "$rc"
     printf '        actual reason     : %s\n' "$(entry_why | cut -c1-100)"; fi

# The mirror case: an --date that disagrees with the ET date of --now must be CAUGHT on the entry path.
# Before the fix this record authorized — budget.date and --date agreed with each other, and nothing
# compared either of them against the session --now actually falls in.
mk_budget "$TMP/budget.d17.json" "$ET_EVE_DATE" "$NOW"
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/open.good.json" --budget "$TMP/budget.d17.json" --mode open \
  --date "$ET_EVE_DATE" --now "$NOW" --pause "$TMP/PAUSE" --positions "$POS" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
why="is not the ET trading date"
if [ "$rc" != 0 ] && entry_why | grep -qF -- "$why"; then PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "--date from another session used on an entry (entry)"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s\n' "--date from another session used on an entry (entry)" "$rc"
     printf '        expected reason : %s\n        actual reason     : %s\n' "$why" "$(entry_why | cut -c1-100)"; fi

# And on the exit path the same mismatch must WARN without blocking: risk reduction is never held up by
# a date argument, and a replay of an old session passes --date on purpose.
good_close X0 4
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.et.json" --mode close \
  --date "$ET_EVE_DATE" --now "$NOW" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
if [ "$rc" = 0 ] && grep -qF -- "$why" "$TMP/err.txt"; then PASS=$((PASS+1)); printf '  PASS  %-62s authorized with a warning\n' "same mismatch on the close path never blocks an exit"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s (warning on stderr: %s)\n' "same mismatch on the close path never blocks an exit" "$rc" "$(grep -c "$why" "$TMP/err.txt")"
     printf '        actual reason     : %s\n' "$(entry_why | cut -c1-100)"; fi

echo
echo "== the ET offset is looked up from the zone, not assumed to be -5 =="
# The trading date is an ET date (section above), but it was being computed with a LITERAL -5 — EST — which
# is only right from the first Sunday in November to the second Sunday in March. For the other eight months
# the gate read the clock an hour early, and that is two separate failures:
#   * the session date flips for any instant between 04:00Z and 04:59Z (00:00-00:59 the next day in summer),
#     so a summer close after midnight ET was matched against yesterday's budget;
#   * the blackout and entry-window comparisons in the calendar block are TIME-OF-DAY comparisons, so every
#     summer instant was judged an hour off its real wall clock — including one that is past the entry
#     window end and was authorized anyway.
# 2026-07-06 is a Monday under EDT (UTC-4). At -5 it is the previous day at 23:30; at -4 it is 00:30 on the
# day the budget says it is. Neither instant is in the challenge window, which the gate does not police —
# it polices the clock, and the clock is what is wrong here.
SUMMER_AM='2026-07-06T04:30:00Z'   # 00:30 on the 6th real / 23:30 on the 5th at -5
mk_budget "$TMP/budget.summer.json" "2026-07-06" "$SUMMER_AM"
good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.marked_at=process.argv[2];fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json" "$SUMMER_AM"
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.summer.json" --mode close \
  --now "$SUMMER_AM" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
if [ "$rc" = 0 ]; then PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "close at 00:30 EDT, session dated the 6th"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s\n' "close at 00:30 EDT, session dated the 6th" "$rc"
     printf '        actual reason     : %s\n' "$(entry_why | cut -c1-100)"; fi

# The mirror: a budget dated by the -5 arithmetic must now be CAUGHT, naming the date the real zone says.
# Pre-fix this authorized silently, which is the direction that matters — the gate approving a close against
# a stale session's headroom is the failure, not the refusal.
mk_budget "$TMP/budget.summer5.json" "2026-07-05" "$SUMMER_AM"
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.summer5.json" --mode close \
  --now "$SUMMER_AM" --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
why="is not today (2026-07-06)"
if [ "$rc" != 0 ] && entry_why | grep -qF -- "$why"; then PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "same EDT instant against a budget dated the 5th"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s\n' "same EDT instant against a budget dated the 5th" "$rc"
     printf '        expected reason : %s\n        actual reason     : %s\n' "$why" "$(entry_why | cut -c1-100)"; fi

# Time of day, entry path. 14:00Z is 10:00 EDT, inside the 09:45-15:30 window; at -5 the gate saw 09:00 and
# refused a legal entry.
SUMMER_OPEN='2026-07-06T14:00:00Z'
mk_budget "$TMP/budget.summer.open.json" "2026-07-06" "$SUMMER_OPEN"
mkrec "$TMP/open.summer.json" 'r.ts="2026-07-06T13:50:00Z"'
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/open.summer.json" --budget "$TMP/budget.summer.open.json" --mode open \
  --now "$SUMMER_OPEN" --pause "$TMP/PAUSE" --positions "$POS" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
if [ "$rc" = 0 ]; then PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "entry at 10:00 EDT (inside the window at the real offset)"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s\n' "entry at 10:00 EDT (inside the window at the real offset)" "$rc"
     printf '        actual reason     : %s\n' "$(entry_why | cut -c1-100)"; fi

# And the one that was letting a trade through rather than stopping it: 19:45Z is 15:45 EDT, past the window
# end. At -5 the gate computed 14:45 and authorized. An exit-window bug refuses a trade; this one opened one.
SUMMER_LATE='2026-07-06T19:45:00Z'
mk_budget "$TMP/budget.summer.late.json" "2026-07-06" "$SUMMER_LATE"
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/open.good.json" --budget "$TMP/budget.summer.late.json" --mode open \
  --now "$SUMMER_LATE" --pause "$TMP/PAUSE" --positions "$POS" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
why="entry window"
if [ "$rc" != 0 ] && entry_why | grep -qiF -- "$why"; then PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "entry at 15:45 EDT (past the window end, -5 said 14:45)"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s\n' "entry at 15:45 EDT (past the window end, -5 said 14:45)" "$rc"
     printf '        expected reason : %s\n        actual reason     : %s\n' "$why" "$(entry_why | cut -c1-100)"; fi

echo
echo "== the settled calendar binds entries, and only entries =="
# The FOMC_MINUTES row moved to its real slot — 18 Nov 14:00 ET, blackout 13:45-14:45 — and is now
# confirmed:true, so the gate must actually enforce it. 19:30Z is 14:30 ET: inside the entry window and
# inside the blackout, so an entry refuses naming the blackout. A close at the same instant must still
# authorize, because the calendar's own policy says a blackout never blocks risk reduction.
mk_budget "$TMP/budget.fomc.json" "2026-11-18" '2026-11-18T19:30:00Z'
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/open.good.json" --budget "$TMP/budget.fomc.json" --mode open \
  --now '2026-11-18T19:30:00Z' --pause "$TMP/PAUSE" --positions "$POS" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
why="blackout FOMC_MINUTES 14:00 ET"
if [ "$rc" != 0 ] && entry_why | grep -qF -- "$why"; then PASS=$((PASS+1)); printf '  PASS  %-62s refused for the stated reason\n' "entry at 14:30 ET on minutes day hits the FOMC blackout"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s want=refuse exit=%s\n' "entry at 14:30 ET on minutes day hits the FOMC blackout" "$rc"
     printf '        expected reason : %s\n        actual reason     : %s\n' "$why" "$(entry_why | cut -c1-120)"; fi

good_close X0 4
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));r.marked_at=process.argv[2];fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/close.json" '2026-11-18T19:30:00Z'
CASES=$((CASES+1))
node "${GATE_SCRIPT:-scripts/preflight_order.mjs}" --record "$TMP/close.json" --budget "$TMP/budget.fomc.json" --mode close \
  --now '2026-11-18T19:30:00Z' --positions "$POS" --pause "$TMP/PAUSE" \
  --flatten "$TMP/no_such_flatten.json" $MAXAGE > "$TMP/out.json" 2> "$TMP/err.txt"
rc=$?
if [ "$rc" = 0 ]; then PASS=$((PASS+1)); printf '  PASS  %-62s authorized\n' "the same instant on the close path ignores the blackout"
else FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s\n' "the same instant on the close path ignores the blackout" "$rc"
     printf '        actual reason     : %s\n' "$(entry_why | cut -c1-120)"; fi

echo "== L2 keeps screening what the funnel claims it screens =="
# The gate only refuses a candidate file; it cannot see that the file is empty because nobody fired.
# Until 20 Nov the trend gates read config keys that exist in no file, so both sides passed every name on
# trend and all seven suites stayed green, because nothing outside scripts/screen_signals.mjs --selftest ran
# its pattern tests. This section is that wiring: an L2 regression now reddens the published run instead of
# quietly reducing the shortlist to zero.
CASES=$((CASES+1))
node scripts/screen_signals.mjs --selftest > "$TMP/l2.txt" 2>&1
rc=$?
if [ "$rc" = 0 ] && grep -q '^selftest: all cases pass$' "$TMP/l2.txt"; then
  PASS=$((PASS+1)); printf '  PASS  %-62s all cases pass\n' "screen_signals selftest (both patterns, both sides)"
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s exit=%s\n' "screen_signals selftest (both patterns, both sides)" "$rc"
  tail -6 "$TMP/l2.txt" | sed 's/^/        /'
fi
# The second case is a canary for the end-to-end block inside that selftest: it spawns this file the way the
# funnel does and asserts one candidate row per name and that `enabled: false` removes the pullback rows.
# A unit case cannot show either, and a suite that quietly stopped running it would still print "all cases pass".
CASES=$((CASES+1))
if [ "$rc" = 0 ] && grep -q 'the real run emits exactly one candidate row per name' "$TMP/l2.txt"; then
  PASS=$((PASS+1)); printf '  PASS  %-62s exercised through main()\n' "both patterns emit, one row per name"
else
  FAIL=$((FAIL+1)); printf '  FAIL  %-62s\n' "both patterns emit, one row per name"
  printf '        matching lines: %s\n' "$(grep -c 'the real run emits exactly one candidate row' "$TMP/l2.txt")"
fi

echo
[ "$FAIL" = 0 ] || echo "A FAIL here means the deterministic gate is wrong, which means nothing downstream in this repo is."
exit $([ "$FAIL" = 0 ] && echo 0 || echo 1)
