#!/usr/bin/env bash
# selftest_universe.sh — run refresh_universe.sh against a stub CLI in a throwaway copy of the repo.
#
# Why this exists: the refresh script decides what we are allowed to trade and what sector each name is
# counted against, and both of those decisions drive a challenge rule (G13/G14 eligibility, the 6% heat
# cap). Its first real version was written against command names that do not exist, which is the class of
# bug that only shows up on Day 1 at 09:45 ET. And it must never run against the fixture in the real tree:
# a committed sector_map.json full of fixture tickers would read as broker-derived data.
#
# Asserts the behaviours that matter, in both directions:
#   1. floors filter — and they filter from the SNAPSHOT pass, because a constituent row carries no metrics;
#   2. the sector key comes from config/universe.yaml#plate_name_to_etf_key, and an unmatched plate
#      becomes its own UNCLASSIFIED group rather than being merged into the nearest sector;
#   3. a field the response does not carry is REPORTED as not-applied, never assumed to have passed;
#   4. an empty plate list writes nothing at all;
#   5. `pagination.has_more` is announced, not treated as the whole plate;
#   6. BOTH snapshot envelopes parse — the real CLI switches container when a symbol fails to resolve;
#   7. params.universe.max_names_per_run trims the smallest names, not whichever plates came first.
#   8. a walk that covers fewer plates than the broker reports writes nothing at all, and an explicitly
#      allowed partial walk says so inside both artifacts;
#   9. a candidate the broker cannot be made to measure is EXCLUDED — the universe file is the only place
#      the eligibility floors exist, so an unverified name is not a name that passed;
#  10. a rate limit is slept through at the interval the broker states, and is not counted as a plate that
#      does not exist.
# The fixture's response shapes are transcripts of v0.5.0 (docs/cli_surface.md), not this parser's
# preferences. When they were the parser's preferences, a live 145-plate answer parsed as an empty one.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
ROOT="$PWD"
TMP=$(mktemp -d /tmp/drmb-universe-selftest.XXXXXX)
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'SELFTEST FAIL: %s\n' "$1" >&2; rm -rf "$TMP"; exit 1; }
ok()   { printf 'ok: %s\n' "$1"; }

# The fingerprint of the real tree BEFORE any fixture run, taken from the two files a run is allowed to
# write. Section 9 compares it afterwards. Existence is not the right check and used to be it: once a real
# `--refresh` has run, state/universe.json and config/members/sector_map.json legitimately exist in the repo,
# so "the file is there" stopped meaning "the test wrote into the tree" and started meaning "the test always
# fails". Content is the claim. Same reasoning applies when they are absent — hashing an absent file is
# recorded as the literal string absent, which still compares.
sha() { [ -f "$1" ] && shasum -a 256 "$1" | cut -c1-16 || printf 'absent'; }
ROOT_UNI_SHA=$(sha "$ROOT/state/universe.json")
ROOT_MAP_SHA=$(sha "$ROOT/config/members/sector_map.json")

setup() {  # $1 = destination dir
  mkdir -p "$1/bin"
  cp -R "$ROOT/config" "$ROOT/scripts" "$ROOT/schema" "$ROOT/tools" "$1/" 2>/dev/null || fail "copy"
  mkdir -p "$1/state" "$1/config/members"
  # A copy that arrives already holding the repo's REAL generated universe would let a broken builder look
  # like it wrote nothing: the "did not write" assertions would be satisfied by data that was never touched.
  rm -f "$1/state/universe.json" "$1/config/members/sector_map.json"
  cp "$ROOT/probe/fixtures/fake_moomoo.sh" "$1/bin/moomoo" || fail "fixture copy"
  chmod +x "$1/bin/moomoo" "$1/scripts/"*.sh
}

run() { # $1 = repo dir, rest = env assignments
  local dir="$1"; shift
  ( cd "$dir" && env PATH="$dir/bin:$PATH" REFRESH_MIN_NAMES=3 "$@" bash scripts/refresh_universe.sh --refresh --plates=6 )
}

printf '=== 1+2. floors and sector keys against the fixture CLI ===\n'
setup "$TMP/a"
out=$(run "$TMP/a" FIXTURE_ARGV_LOG="$TMP/a/argv.log" 2>&1) || fail "run 1 exited non-zero:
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
  const nvda = u.names.find((n) => n.symbol === "US.NVDA") ?? {};
  if (nvda.price !== 181.20 || nvda.market_cap !== 4400000000000) {
    console.error("the floors were not read from the snapshot pass: " + JSON.stringify({ price: nvda.price, market_cap: nvda.market_cap })); process.exit(1);
  }
  if (nvda.sector !== "Semiconductors") { console.error("sector did not come from plate_name: " + nvda.sector); process.exit(1); }
  // Both directions of the floor report. adv20 MUST be listed, because no endpoint we have read returns a
  // 20-day average and the builder must not pretend otherwise; price and market_cap MUST NOT be listed,
  // because snapshot does return them and a parser that misses them would admit this universe unvetted.
  const fa = u.floors_not_applied ?? [];
  if (!fa.includes("adv20")) { console.error("adv20 was not reported as unenforceable: " + JSON.stringify(fa)); process.exit(1); }
  if (fa.includes("price") || fa.includes("market_cap")) { console.error("a floor snapshot does answer was reported unenforceable: " + JSON.stringify(fa)); process.exit(1); }
  console.log("  5 names (one from page 2), penny + small-cap rejected, floors from snapshot, XLK/XLF keys, one UNCLASSIFIED group, adv20 declared unenforceable");
' "$TMP/a" || fail "assertion 1+2"
ok "floors applied from the snapshot pass, sector map generated from the keyword table"
grep -q 'UNCLASSIFIED:Aerospace' <<<"$out" || fail "the unmatched warning was never printed"
ok "an unmatched plate is reported, not silently absorbed"
grep -q -- '--next-key 200' "$TMP/a/argv.log" || fail "the builder never asked for page 2 of a plate the broker truncated"
# US.PGTWO exists only on page 2 (probe/fixtures/fake_moomoo.sh, US.LIST2263). Its presence in the universe is
# the difference between "read the whole plate" and "warned about the part that was read": before paging,
# the builder printed a WARN and moved on, which is a notice, not coverage.
node -e '
  const u = require(process.argv[1] + "/state/universe.json");
  if (!u.names.map((n) => n.symbol).includes("US.PGTWO")) { console.error("a name that lives on page 2 of a plate never reached the universe"); process.exit(1); }
' "$TMP/a" || fail "assertion (paging)"
grep -q 'still has_more after 2 page(s)' <<<"$out" || fail "a plate that still claims has_more with no cursor was not reported"
ok "a truncated plate is paged to the end, and a has_more that cannot be followed is announced"
# The two flags that decide WHICH rows arrive. Nothing in the response reveals them, and the default order
# is ascending by market value — so a builder that forgets --ascend=false reads the smallest names in every
# large plate and calls that the sector. Measured cost, 17 Nov 2026: US.CRM, US.SAP, US.ADBE, US.INTU,
# US.NOW, US.SHOP, US.UBER and US.MSTR were all absent from a 213-name universe that passed every check.
grep -q -- '--ascend=false' "$TMP/a/argv.log" || fail "the plate lookup did not ask for descending order"
grep -q -- '--limit 500' "$TMP/a/argv.log" || fail "the plate lookup left --limit at the CLI default of 200"
ok "the plate lookup asks for the largest names first and for a page big enough to hold a sector"

printf '\n=== 3. a floor whose field does not exist fails the build, it does not admit everything ===\n'
setup "$TMP/b"
# The edit happens INSIDE the temp copy, in a subshell that has already cd'd there. The first version of
# this line ran the rewrite from the repo root and replaced config/universe.yaml with a re-serialised dump: valid
# YAML, every comment destroyed, metric_fields pointing at fixture keys. A test that mutates the tree it
# is supposed to be checking is not a test.
(cd "$TMP/b" && node --input-type=module -e '
  import { loadYaml } from "./scripts/yaml_lite.mjs"; import { writeFileSync } from "node:fs";
  const d = loadYaml("config/universe.yaml");
  d.metric_fields = { price: ["no_such_price"], market_cap: ["no_such_cap"], adv20: ["no_such_adv"], on_missing: "report_and_delegate_to_audit" };
  writeFileSync("config/universe.yaml", Object.entries(d).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n") + "\n");') || fail "could not rewrite the temp copy's metric_fields"
if run "$TMP/b" >/tmp/drmb_b.log 2>&1; then fail "a run where no floor could be computed exited 0 — it must refuse"; fi
grep -q 'EXCLUDED as unmeasurable' /tmp/drmb_b.log || fail "it failed without naming the unmeasurable count:
$(cat /tmp/drmb_b.log)"
[ -f "$TMP/b/state/universe.json" ] && fail "it wrote a universe in which no eligibility floor was ever checked"
grep -q 'metric_fields' /tmp/drmb_b.log || fail "the failure did not point at the field mapping, which is the thing that was wrong"
ok "unmeasurable floors fail the build — this file is the only place G13/G14 exist, so a WARN is not a control"

printf '\n=== 4. an empty plate list writes nothing ===\n'
setup "$TMP/c"
cat > "$TMP/c/bin/moomoo" <<'EOF'
#!/bin/sh
case "$*" in *"--view list"*) printf '%s\n' '{"plate_list":[]}' ;; *) printf '%s\n' '{"data":null}' ;; esac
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

printf '\n=== 7. the nested snapshot envelope parses too ===\n'
setup "$TMP/h"
cat > "$TMP/h/bin/moomoo" <<'EOF'
#!/bin/sh
# The same payload as the fixture, forced through the OTHER documented container. `moomoo snapshot` answers
# flat while every symbol resolves and nests under `data`, alongside a `skipped` array, the moment one does
# not (v0.5.0, verified 17 Nov 2026, docs/cli_surface.md). Nothing about the command changes, so a parser
# written against the flat shape returns an empty universe mid-run and still exits 0 — which is this repo's
# named failure mode, not a hypothetical one.
case "$*" in
  "auth status"*) printf '%s\n' '{"logged_in":true}' ;;
  *"--view list"*) printf '%s\n' '{"plate_list":[{"code":"US.LIST2257","plate_id":"LIST2257","plate_name":"Semiconductors"}]}' ;;
  *"--view stocks"*) printf '%s\n' '{"data":{"stock_list":[{"code":"US.NVDA","stock_id":1,"stock_name":"Nvidia","stock_type":"STOCK"}]},"pagination":{"has_more":false,"next_key":"-1","total":1}}' ;;
  snapshot*) printf '%s\n' '{"data":{"snapshot_list":[{"code":"US.NVDA","last_price":181.20,"total_market_val":4400000000000,"volume":210000000}]},"skipped":[{"code":"US.DEAD","reason":"invalid_symbol"}]}' ;;
  *) printf '%s\n' '{"data":null}' ;;
esac
EOF
chmod +x "$TMP/h/bin/moomoo"
out=$( ( cd "$TMP/h" && env PATH="$TMP/h/bin:$PATH" REFRESH_MIN_NAMES=1 bash scripts/refresh_universe.sh --refresh --plates=6 ) 2>&1) \
  || fail "run 7 exited non-zero against the nested envelope:
$out"
node -e '
  const u = require(process.argv[1] + "/state/universe.json");
  const syms = u.names.map((n) => n.symbol);
  if (!syms.includes("US.NVDA")) { console.error("the nested envelope yielded no universe: " + JSON.stringify(u)); process.exit(1); }
  if (u.names.find((n) => n.symbol === "US.NVDA").price !== 181.20) { console.error("nested rows parsed but metrics lost"); process.exit(1); }
  if (syms.includes("US.DEAD")) { console.error("a name the broker skipped was admitted anyway"); process.exit(1); }
' "$TMP/h" || fail "assertion 7"
grep -q 'will not snapshot' <<<"$out" || fail "the skipped symbol was never announced"
ok "both documented snapshot envelopes build the same universe, and a skipped name is announced"

printf '\n=== 8. the name cap trims by size, not by whoever came first ===\n'
setup "$TMP/i"
out=$( ( cd "$TMP/i" && env PATH="$TMP/i/bin:$PATH" REFRESH_MIN_NAMES=3 bash scripts/refresh_universe.sh --refresh --plates=6 --limit=3 ) 2>&1 ) \
  || fail "run 8 exited non-zero:
$out"
node -e '
  const u = require(process.argv[1] + "/state/universe.json");
  const syms = u.names.map((n) => n.symbol).sort();
  const want = ["US.AAPL", "US.JPM", "US.NVDA"];        // the three largest caps of the five that clear
  if (u.count !== 3) { console.error("max_names_per_run=3 produced " + u.count); process.exit(1); }
  if (syms.join(",") !== want.join(",")) { console.error("the cap kept " + syms.join(",") + ", expected the three largest: " + want.join(",")); process.exit(1); }
' "$TMP/i" || fail "assertion 8"
grep -q 'trims 3 of them' <<<"$out" || fail "the cap was applied silently — a trimmed universe must say so"
ok "max_names_per_run trims the smallest names and announces the trim"

printf '\n=== 9. a partial plate walk cannot become the book of record ===\n'
# The fixture advertises 3 industry plates, so --plates=2 is a walk that drops a whole sector. On 17 Nov
# 2026 exactly this happened for real and by accident: a debug run with --plates=12 overwrote the healthy
# 60-plate universe and sector map with artifacts that were indistinguishable from a full build, and the
# 6% heat cap was then computed against 12 of 145 sectors while every check still printed PASS.
setup "$TMP/j"
( cd "$TMP/j" && env PATH="$TMP/j/bin:$PATH" REFRESH_MIN_NAMES=1 REFRESH_ALLOW_PARTIAL= \
    bash scripts/refresh_universe.sh --refresh --plates=2 ) >/tmp/drmb_j.log 2>&1 \
  && fail "the narrowed walk exited 0 with no override set"
grep -q 'walks 2 of 3 industry plates' /tmp/drmb_j.log || fail "it refused for some reason other than a partial walk:
$(cat /tmp/drmb_j.log)"
[ -f "$TMP/j/state/universe.json" ] && fail "it wrote state/universe.json from a partial walk"
[ -f "$TMP/j/config/members/sector_map.json" ] && fail "it wrote the heat-cap map from a partial walk"
ok "a walk that covers 2 of 3 plates refuses, says why, and writes nothing"
( cd "$TMP/j" && env PATH="$TMP/j/bin:$PATH" REFRESH_MIN_NAMES=1 REFRESH_ALLOW_PARTIAL=1 \
    bash scripts/refresh_universe.sh --refresh --plates=2 ) >/tmp/drmb_j2.log 2>&1 \
  || fail "the explicit override was ignored:
$(cat /tmp/drmb_j2.log)"
grep -q 'PARTIAL WALK' /tmp/drmb_j2.log || fail "the override wrote partial artifacts without announcing it"
node -e '
  const fs = require("node:fs");
  const u = JSON.parse(fs.readFileSync(process.argv[1] + "/state/universe.json", "utf8"));
  const m = JSON.parse(fs.readFileSync(process.argv[1] + "/config/members/sector_map.json", "utf8"));
  for (const [f, d] of [["universe", u], ["sector_map", m]]) {
    const w = d.walk;
    if (!w || w.partial !== true || w.plates_walked !== 2 || w.plates_available !== 3) {
      console.error(f + " does not say it came from a partial walk: " + JSON.stringify(w)); process.exit(1);
    }
  }
' "$TMP/j" || fail "assertion 9 (stamp)"
ok "the override is honoured, announces itself, and both artifacts carry walk.partial=true"
( cd "$TMP/j" && env PATH="$TMP/j/bin:$PATH" REFRESH_MIN_NAMES=1 \
    bash scripts/refresh_universe.sh --refresh --plates=6 ) >/tmp/drmb_j3.log 2>&1 \
  || fail "a full walk against the same fixture was refused:
$(cat /tmp/drmb_j3.log)"
node -e '
  const u = JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/state/universe.json", "utf8"));
  if (u.walk.partial !== false || u.walk.plates_walked !== 3) { console.error("a full walk did not stamp itself as full: " + JSON.stringify(u.walk)); process.exit(1); }
' "$TMP/j" || fail "assertion 9 (full walk)"
ok "a walk that covers every plate is stamped partial=false (the gate does not cry wolf)"
# The DEFAULT run takes this path: no --plates at all, MAX_PLATES=0 meaning "every plate the broker
# reports". A gate that compared the flag instead of the coverage would refuse the only invocation the
# runbook uses, which is how a safety check gets switched off rather than fixed.
( cd "$TMP/j" && env PATH="$TMP/j/bin:$PATH" REFRESH_MIN_NAMES=1 \
    bash scripts/refresh_universe.sh --refresh ) >/tmp/drmb_j4.log 2>&1 \
  || fail "the default run (no --plates) was refused:
$(cat /tmp/drmb_j4.log)"
node -e '
  const u = JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/state/universe.json", "utf8"));
  if (u.walk.partial !== false || u.walk.plates_walked !== 3 || u.walk.plates_available !== 3) { console.error("the default walk did not stamp full coverage: " + JSON.stringify(u.walk)); process.exit(1); }
' "$TMP/j" || fail "assertion 9 (default walk)"
ok "no --plates means every plate, and the stamp says so"

printf '\n=== 10. a candidate the broker will not measure is excluded, never admitted ===\n'
setup "$TMP/k"
cat > "$TMP/k/bin/moomoo" <<'EOF'
#!/bin/sh
# US.GHOST is on the plate and the broker answers nothing about it: no snapshot row, no `skipped` entry —
# which is what a halted or delisted name looks like on the wire. The version of pass 2 that treated a
# missing row as "nothing to compare" admitted it, because Number(undefined) -> NaN -> every floor test
# skipped. G13/G14 are enforced nowhere else in this repo: scripts/preflight_order.mjs checks no price and
# no market cap, so an admitted ghost is a violation that only the judge finds.
case "$*" in
  "auth status"*) printf '%s\n' '{"logged_in":true}' ;;
  *"--view list"*) printf '%s\n' '{"plate_list":[{"code":"US.LIST2257","plate_id":"LIST2257","plate_name":"Semiconductors"}]}' ;;
  *"--view stocks"*) printf '%s\n' '{"data":{"stock_list":[{"code":"US.NVDA","stock_id":1,"stock_name":"Nvidia"},{"code":"US.GHOST","stock_id":2,"stock_name":"Ghost"}]},"pagination":{"has_more":false,"next_key":"-1","total":2}}' ;;
  snapshot*) printf '%s\n' '{"snapshot_list":[{"code":"US.NVDA","last_price":181.20,"total_market_val":4400000000000,"volume":210000000}]}' ;;
  *) printf '%s\n' '{"data":null}' ;;
esac
EOF
chmod +x "$TMP/k/bin/moomoo"
out=$( ( cd "$TMP/k" && env PATH="$TMP/k/bin:$PATH" REFRESH_MIN_NAMES=1 bash scripts/refresh_universe.sh --refresh ) 2>&1 ) \
  || fail "run 10 exited non-zero:
$out"
printf '%s\n' "$out" | grep -q 'US.GHOST' || fail "the unmeasurable name was dropped in silence:
$out"
node -e '
  const u = JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/state/universe.json", "utf8"));
  const syms = u.names.map((n) => n.symbol);
  if (syms.includes("US.GHOST")) { console.error("an unmeasured candidate was admitted to the universe"); process.exit(1); }
  if (!syms.includes("US.NVDA")) { console.error("a measured candidate was dropped too: " + syms.join(",")); process.exit(1); }
  const d = u.unverified_dropped ?? {};
  if (d.count !== 1 || !(d.symbols ?? []).join(",").includes("US.GHOST")) { console.error("the drop is not recorded in the artifact: " + JSON.stringify(d)); process.exit(1); }
  // The REASON, not just the fact. Asserting only "US.GHOST is not in names" is satisfied by any bug that
  // removes it — with the missing-row guard disabled, the field-gap guard also drops the name (no row means
  // no price), and the test still passes while the behaviour it is named for has gone. The reason string is
  // the only thing that distinguishes "the broker never answered about this name" from "this name has no
  // price field", and only the first one is what this section is about.
  const why = (d.symbols ?? []).find((s) => s.startsWith("US.GHOST")) ?? "";
  if (!/\(no snapshot row\)/.test(why)) { console.error("dropped for the wrong reason: " + why); process.exit(1); }
' "$TMP/k" || fail "assertion 10"
ok "a name with no metrics is excluded and named in unverified_dropped, not waved through with a WARN"

printf '\n=== 11. a rate-limited call waits the number of seconds the broker states ===\n'
setup "$TMP/l"
# Measured on the first full 145-plate walk, 17 Nov 2026: asking at the interval
# params.funnel.request_min_interval_ms allows produced `[RATE_LIMIT] too many requests, retry after 17s`
# on 26 of ~35 calls, and every one of those plates was then counted as unreadable. The builder now reads
# the wait out of the message and honours it. This stub fails twice and answers the third time, so the
# assertion is about the retry, not about luck.
cat > "$TMP/l/bin/moomoo" <<'EOF'
#!/bin/sh
N="${DRMB_STUB_COUNT_FILE:-/tmp/drmb_stub_count}"
case "$*" in
  "auth status"*) printf '%s\n' '{"logged_in":true}' ;;
  *"--view list"*) printf '%s\n' '{"plate_list":[{"code":"US.LIST2257","plate_id":"LIST2257","plate_name":"Semiconductors"}]}' ;;
  *"--view stocks"*)
    n=0; [ -f "$N" ] && n=$(cat "$N")
    printf '%s' "$((n + 1))" > "$N"
    if [ "$n" -lt 2 ]; then
      printf '%s\n' 'Error: quote.plate_stock: [RATE_LIMIT] too many requests, retry after 1s' >&2
      exit 1
    fi
    printf '%s\n' '{"data":{"stock_list":[{"code":"US.NVDA","stock_id":1,"stock_name":"Nvidia"}]},"pagination":{"has_more":false,"next_key":"-1","total":1}}' ;;
  snapshot*) printf '%s\n' '{"snapshot_list":[{"code":"US.NVDA","last_price":181.20,"total_market_val":4400000000000,"volume":210000000}]}' ;;
  *) printf '%s\n' '{"data":null}' ;;
esac
EOF
chmod +x "$TMP/l/bin/moomoo"
rm -f /tmp/drmb_stub_count
out=$( ( cd "$TMP/l" && env PATH="$TMP/l/bin:$PATH" REFRESH_MIN_NAMES=1 DRMB_STUB_COUNT_FILE=/tmp/drmb_stub_count \
    bash scripts/refresh_universe.sh --refresh ) 2>&1 )
rc=$?
printf '%s\n' "$out" | sed 's/^/  | /'
[ "$rc" -eq 0 ] || fail "a call that succeeded on the third attempt did not finish the build (exit $rc)"
printf '%s\n' "$out" | grep -q 'rate-limit backoff' || fail "it never noticed it had been throttled"
printf '%s\n' "$out" | grep -q 'unreadable' && fail "a rate limit was counted as an unreadable plate"
node -e '
  const u = JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/state/universe.json", "utf8"));
  if (!(u.walk.throttled_retries >= 2)) { console.error("the walk did not count the backoffs it slept through: " + JSON.stringify(u.walk)); process.exit(1); }
  if (u.walk.unreadable !== 0) { console.error("a throttled plate was recorded as unreadable: " + JSON.stringify(u.walk)); process.exit(1); }
  if (!u.names.map((n) => n.symbol).includes("US.NVDA")) { console.error("the retried plate contributed nothing"); process.exit(1); }
' "$TMP/l" || fail "assertion 11"
ok "the stated retry-after is honoured and a throttled plate is not an unreadable one"

printf '\n=== 12. the repository itself was not touched ===\n'
grep -q '# never: assume it passed' "$ROOT/config/universe.yaml" \
  || fail "config/universe.yaml lost its comment text — this selftest wrote into the repo"
grep -q 'no_such_price' "$ROOT/config/universe.yaml" && fail "the fixture field names leaked into the real config"
[ "$(sha "$ROOT/state/universe.json")" = "$ROOT_UNI_SHA" ] \
  || fail "state/universe.json changed in the real tree — a fixture run wrote into the repo"
[ "$(sha "$ROOT/config/members/sector_map.json")" = "$ROOT_MAP_SHA" ] \
  || fail "config/members/sector_map.json changed in the real tree — a fixture run wrote into the repo"
grep -q 'US.TINY' "$ROOT/config/members/sector_map.json" 2>/dev/null \
  && fail "the real sector_map.json contains a fixture ticker — it was written by a stub CLI, not the broker"
printf 'ok: every write landed in %s (real universe + sector map byte-identical to before)\n' "$TMP"

printf '\nSELFTEST PASSED — refresh_universe.sh behaves as documented against a stub CLI.\n'
printf 'The stub shapes were transcribed from a real v0.5.0 run on 17 Nov 2026 and are recorded in\n'
printf 'docs/cli_surface.md. That makes this a check of the parser against the payload, not against\n'
printf 'itself. A CLI upgrade re-opens both: re-run --probe, and re-transcribe probe/fixtures/\n'
printf 'fake_moomoo.sh from what it prints — do not "fix" a red run here by editing the stub back.\n'
