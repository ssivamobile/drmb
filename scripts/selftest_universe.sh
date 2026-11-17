#!/usr/bin/env bash
# selftest_universe.sh — run refresh_universe.sh against a stub CLI in a throwaway copy of the repo.
#
# Why this exists: the refresh script decides what we are allowed to trade and what sector each name is
# counted against, and both of those decisions drive a challenge rule (G13/G14 eligibility, the 6% heat
# cap). Its first real version was written against command names that do not exist, which is the class of
# bug that only shows up on Day 1 at 09:45 ET. And it must never run against the fixture in the real tree:
# a committed sector_map.json full of fixture tickers would read as broker-derived data.
#
# Asserts the four behaviours that matter, in both directions:
#   1. floors filter (a $0.80 name and a $0.9B name are excluded, a $20B+ name is kept);
#   2. the sector key comes from config/universe.yaml#plate_name_to_etf_key, and an unmatched plate
#      becomes its own UNCLASSIFIED group rather than being merged into the nearest sector;
#   3. a field the response does not carry is REPORTED as not-applied, never assumed to have passed;
#   4. an empty plate list writes nothing at all.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
ROOT="$PWD"
TMP=$(mktemp -d /tmp/drmb-universe-selftest.XXXXXX)
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'SELFTEST FAIL: %s\n' "$1" >&2; rm -rf "$TMP"; exit 1; }
ok()   { printf 'ok: %s\n' "$1"; }

setup() {  # $1 = destination dir
  mkdir -p "$1/bin"
  cp -R "$ROOT/config" "$ROOT/scripts" "$ROOT/schema" "$ROOT/tools" "$1/" 2>/dev/null || fail "copy"
  mkdir -p "$1/state" "$1/config/members"
  cp "$ROOT/probe/fixtures/fake_moomoo.sh" "$1/bin/moomoo" || fail "fixture copy"
  chmod +x "$1/bin/moomoo" "$1/scripts/"*.sh
}

run() { # $1 = repo dir, rest = env assignments
  local dir="$1"; shift
  ( cd "$dir" && env PATH="$dir/bin:$PATH" REFRESH_MIN_NAMES=3 "$@" bash scripts/refresh_universe.sh --refresh --plates=6 )
}

printf '=== 1+2. floors and sector keys against the fixture CLI ===\n'
setup "$TMP/a"
out=$(run "$TMP/a" 2>&1) || fail "run 1 exited non-zero:
$out"
printf '%s\n' "$out" | sed 's/^/  | /'
node -e '
  const u = require(process.argv[1] + "/state/universe.json");
  const m = require(process.argv[1] + "/config/members/sector_map.json").map;
  const syms = u.names.map((n) => n.symbol);
  const want = ["US.NVDA", "US.AAPL", "US.JPM", "US.LMT"];
  for (const w of want) if (!syms.includes(w)) { console.error("missing " + w); process.exit(1); }
  for (const bad of ["US.TINY", "US.SMALL"]) if (syms.includes(bad)) { console.error("floor leaked " + bad); process.exit(1); }
  if (m["US.NVDA"] !== "XLK" || m["US.JPM"] !== "XLF") { console.error("wrong sector keys: " + JSON.stringify(m)); process.exit(1); }
  if (m["US.LMT"] !== "UNCLASSIFIED:Aerospace & Defence") { console.error("unmatched plate was merged instead of isolated: " + m["US.LMT"]); process.exit(1); }
  if (u.floors.min_market_cap_usd !== 20000000000) { console.error("floors did not come from params.yaml: " + u.floors.min_market_cap_usd); process.exit(1); }
  console.log("  4 names, penny + small-cap rejected, XLK/XLF keys, one UNCLASSIFIED group, floors read from params");
' "$TMP/a" || fail "assertion 1+2"
ok "floors applied, sector map generated from the keyword table"
grep -q 'UNCLASSIFIED:Aerospace' <<<"$out" || fail "the unmatched warning was never printed"
ok "an unmatched plate is reported, not silently absorbed"

printf '\n=== 3. a field the broker does not return is reported, not passed ===\n'
setup "$TMP/b"
# The edit happens INSIDE the temp copy, in a subshell that has already cd'd there. The first version of
# this line ran ruby from the repo root and rewrote config/universe.yaml with YAML.dump output: valid
# YAML, every comment destroyed, metric_fields pointing at fixture keys. A test that mutates the tree it
# is supposed to be checking is not a test.
(cd "$TMP/b" && ruby -ryaml -e '
  d = YAML.load_file("config/universe.yaml")
  d["metric_fields"] = { "price" => ["no_such_price"], "market_cap" => ["no_such_cap"], "adv20" => ["no_such_adv"],
                         "on_missing" => "report_and_delegate_to_audit" }
  File.write("config/universe.yaml", d.to_yaml)') || fail "could not rewrite the temp copy's metric_fields"
out=$(run "$TMP/b" 2>&1) || fail "run 3 exited non-zero:
$out"
node -e '
  const u = require(process.argv[1] + "/state/universe.json");
  const missing = u.floors_not_applied ?? [];
  for (const k of ["price", "market_cap", "adv20"]) if (!missing.includes(k)) { console.error("no report that " + k + " was unenforceable"); process.exit(1); }
  if (u.count <= 4) { console.error("expected every fixture name admitted when no floor could be computed, got " + u.count); process.exit(1); }
' "$TMP/b" || fail "assertion 3"
grep -q 'floors not applied' <<<"$out" || fail "no WARN printed for the unenforceable floors"
ok "an unenforceable floor is announced and delegated to audit time, not treated as satisfied"

printf '\n=== 4. an empty plate list writes nothing ===\n'
setup "$TMP/c"
cat > "$TMP/c/bin/moomoo" <<'EOF'
#!/bin/sh
case "$*" in *"--view list"*) printf '%s\n' '{"data":{"list":[]}}' ;; *) printf '%s\n' '{"data":null}' ;; esac
EOF
chmod +x "$TMP/c/bin/moomoo"
if run "$TMP/c" >/tmp/drmb_c.log 2>&1; then fail "the empty-plate run exited 0 — it must refuse to write"; fi
grep -q 'came back empty' /tmp/drmb_c.log || fail "it failed for some reason other than an empty plate list:
$(cat /tmp/drmb_c.log)"
[ -f "$TMP/c/state/universe.json" ] && fail "it wrote state/universe.json from an empty response"
[ -f "$TMP/c/config/members/sector_map.json" ] && fail "it wrote config/members/sector_map.json from an empty response"
ok "an empty plate list writes no universe and no sector map"

printf '\n=== 5. a broker without the plate command is not worked around ===\n'
setup "$TMP/d"
cat > "$TMP/d/bin/moomoo" <<'EOF'
#!/bin/sh
case "$*" in
  "auth status"*) printf '%s\n' '{"logged_in":true}' ;;
  *) printf '%s\n' 'Error: unknown command "plate" for "moomoo"' >&2; exit 1 ;;
esac
EOF
chmod +x "$TMP/d/bin/moomoo"
if run "$TMP/d" >/tmp/drmb_d.log 2>&1; then fail "run 5 exited 0 with no plate endpoint available"; fi
[ -f "$TMP/d/state/universe.json" ] && fail "it wrote a universe out of nothing"
ok "no plate endpoint, no universe — the script cannot invent one"

printf '\n=== 6. unknown argument is refused ===\n'
setup "$TMP/e"
if ( cd "$TMP/e" && env PATH="$TMP/e/bin:$PATH" bash scripts/refresh_universe.sh --frobnicate >/tmp/drmb_e.log 2>&1 ); then
  fail "--frobnicate was accepted"
fi
grep -q 'unknown argument' /tmp/drmb_e.log || fail "--frobnicate failed for another reason"
ok "unknown flags rejected before any broker call"

printf '\n=== 7. the repository itself was not touched ===\n'
grep -q 'report_and_delegate_to_audit     # never: assume it passed' "$ROOT/config/universe.yaml" \
  || fail "config/universe.yaml lost its comment text — this selftest wrote into the repo"
grep -q 'no_such_price' "$ROOT/config/universe.yaml" && fail "the fixture field names leaked into the real config"
[ -f "$ROOT/state/universe.json" ] && fail "the fixture run wrote state/universe.json into the repo"
ok "every write landed in $TMP"

printf '\nSELFTEST PASSED — refresh_universe.sh behaves as documented against a stub CLI.\n'
printf 'This proves the SCRIPT is correct, not that the field names are. Run --probe against the real\n'
printf 'CLI on Day 1 and reconcile config/universe.yaml#metric_fields with what it actually returns.\n'
