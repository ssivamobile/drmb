#!/usr/bin/env bash
# refresh_universe.sh — rebuild the tradable symbol set and the sector map from the broker, not from memory.
#
# Why this is a script and not a list in a prompt: two reasons, both learned the hard way in the audit.
#   1. G12/G14 eligibility (US-listed, >= $1, >= $500M, >= 3M ADV) is a property of the market today, and
#      a hard-coded constituent file rots silently — a name that drops below $1 or leaves the exchange
#      still reads as "in the universe" to an agent, and the first one of those becomes a violation that
#      only the judge finds.
#   2. Sector exposure is capped at 6% because correlation, not rule compliance, is the concentration
#      risk here. Correlation is computed from a SECTOR, which is data we do not own — Moomoo's plate
#      classification is the only map available at runtime, so we ask for it and cache it.
#
# Output: state/universe.json (the filtered set) and config/members/sector_map.json (symbol -> sector).
# This script is READ-ONLY against the broker. It never submits anything and needs no unlock env var.
#
# Command names here come from the CLI's own source (specs.go + quote_rest.go:init()), cross-checked at
# runtime by the Day-1 probe's Q0e. The plate endpoints are reachable ONLY as the aggregate:
# `plate --view list` / `plate --view stocks` / `plate --view owner`. The flat names plate-list /
# plate-stock / owner-plate exist in the spec table but are consumed by the aggregate, so
# `moomoo plate-stocks ...` (citation-check:ignore) is not a command — it looked obviously right, which is
# exactly the point of scripts/check_cli_citations.sh. See docs/cli_surface.md.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

LIMIT=520            # params.universe.max_names_per_run
# 0 = walk EVERY industry plate the broker reports. There used to be a default of 60 here, and it was not
# a budget, it was an arbitrary prefix of the taxonomy: the first real run on 17 Nov 2026 found 145 US
# industry plates, so the shipped default silently dropped 85 sectors from the file the 6% heat cap is
# computed against — and the partial-walk gate below is what found it, on the first run that bothered to
# compare the walk against the taxonomy the broker actually reported. Coverage is not a knob to turn for
# speed; if this ever has to be narrowed, narrow it deliberately with --plates=N and accept the refusal.
MAX_PLATES=0
# The "is this a universe or a field-mapping bug" threshold. Overridable only so the fixture smoke test
# in selftest_universe.sh can exercise the pipeline with three names; a real run has no business setting
# it, and a run that needs it lowered has a bug, not a small market.
MIN_NAMES=${REFRESH_MIN_NAMES:-50}
REFRESH=0
PROBE=0
for a in "$@"; do
  case "$a" in
    --refresh) REFRESH=1 ;;
    --probe)   PROBE=1 ;;
    --limit=*) LIMIT="${a#--limit=}" ;;
    --plates=*) MAX_PLATES="${a#--plates=}" ;;
    -h|--help)
      sed -n '2,14p' "$0"
      cat <<'USAGE'

usage: refresh_universe.sh [--refresh] [--probe] [--limit=N] [--plates=N]

  --probe     make two READ calls, dump one raw constituent row, print its field names and exit.
              Run this before --refresh: config/universe.yaml#metric_fields is a hypothesis until
              this has printed the real keys.
  --refresh   build state/universe.json and config/members/sector_map.json from the broker.
  --limit=N   cap the universe (params.universe.max_names_per_run, default 520)
  --plates=N  walk only the first N industry plates (default: every plate the broker reports). Narrowing
              it is a DEBUG move and the script treats it as one: a walk that covers fewer plates than the
              broker reports is REFUSED, because the missing sectors would be missing from the 6% heat-cap
              map with nothing in the artifact saying so. REFRESH_ALLOW_PARTIAL=1 overrides, and stamps
              walk.partial=true into both files.

Read-only against the broker: this script never submits and needs no authorization env var.
Tests: bash scripts/selftest_universe.sh   (stub CLI, temp tree, no broker)
USAGE
      exit 0 ;;
    *) echo "unknown argument: $a" >&2; exit 2 ;;
  esac
done

command -v moomoo >/dev/null || {
  echo "FAIL  the moomoo CLI is not installed."
  echo "      Universe data cannot be substituted by a remembered list — that is the whole failure mode"
  echo "      this script exists to prevent. See docs/runbook.md step 1 for the installer."
  exit 1
}
moomoo auth status --format json >/dev/null 2>&1 || { echo "FAIL  moomoo auth status is not logged in. Run: moomoo auth login"; exit 1; }

mkdir -p state config/members
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ "$PROBE" = "1" ]; then
  # One raw response per endpoint, kept on disk. This exists so the field names in config/universe.yaml
  # #metric_fields are copied from reality rather than proposed by someone who has seen the API before.
  echo "== probe: what do the plate endpoints actually return? =="
  moomoo plate --view list --market US --plate-class INDUSTRY --format json > /tmp/drmb_probe_plates.json
  CODE=$(node -e '
    const j = JSON.parse(require("fs").readFileSync("/tmp/drmb_probe_plates.json", "utf8"));
    console.log(String((j.plate_list ?? [])[0]?.code ?? ""));')
  [ -n "$CODE" ] || { echo "FAIL  no plate code in the list response; read /tmp/drmb_probe_plates.json"; exit 1; }
  echo "  first industry plate: $CODE"
  moomoo plate --view stocks --plate-code "$CODE" --sort-field MARKET_VAL --format json > /tmp/drmb_probe_stocks.json
  echo "  keys on the first constituent row:"
  node -e '
    const j = JSON.parse(require("fs").readFileSync("/tmp/drmb_probe_stocks.json", "utf8"));
    const rows = j.data?.stock_list ?? [];
    console.log("   ", rows.length ? Object.keys(rows[0]).join(", ") : "(empty response)");
    console.log("  sample row:", JSON.stringify(rows[0] ?? null).slice(0, 400));
    console.log("  pagination:", JSON.stringify(j.pagination ?? null));
    // Printed separately because it is the answer the whole probe exists for: this endpoint returns
    // identity only, so the floors cannot be computed from it and --refresh has to ask snapshot.
    const have = rows.length ? Object.keys(rows[0]) : [];
    console.log("  metric fields on this row:", have.filter((k) => /price|mv|market_val|vol|turnover/i.test(k)).join(", ") || "NONE");'
  echo "  -> the constituent row carries no metrics (verified 17 Nov, v0.5.0), so config/universe.yaml"
  echo "     #metric_fields points at snapshot keys and --refresh enriches in a second pass. If a future"
  echo "     CLI changes that, re-read the raw files above and correct docs/cli_surface.md first."
  echo "  -> copy any price / market-cap / volume keys you see into config/universe.yaml#metric_fields,"
  echo "     then re-run with --refresh. Do not lower the floors instead."
  exit 0
fi

command -v ruby >/dev/null 2>&1 || { echo "FAIL  ruby is required to parse config/*.yaml (it ships with macOS)."; exit 1; }
# The floors and the keyword table are READ from config, via a real YAML parser. Parsing YAML with a regex
# is how the first version of this script ended up defaulting to a $20B market-cap floor when the file was
# edited into a shape it could not see: a silently-ignored threshold is a threshold that does not exist.
ruby -rjson -ryaml -e 'File.write("/tmp/drmb_params.json",   JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0]))))' config/params.yaml
ruby -rjson -ryaml -e 'File.write("/tmp/drmb_universe.json", JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0]))))' config/universe.yaml

echo "== plates (sector taxonomy) =="
# Plate ids and names are discovered, never hard-coded: this is the same mistake the audit found in the
# sector map, where six GICS ids were pasted in. Ask, read, cache.
moomoo plate --view list --market US --plate-class INDUSTRY --format json > /tmp/drmb_plates_raw.json
node -e '
  const fs = require("node:fs");
  const j = JSON.parse(fs.readFileSync("/tmp/drmb_plates_raw.json", "utf8"));
  // Key names here are copied out of the real response (docs/cli_surface.md -> "Response shapes"), not
  // proposed. The previous version read `data.list`/`name`, keys that exist in no Moomoo payload, so a
  // correct command and a live 145-plate answer were parsed as an empty list. It failed closed, which is
  // the only reason this was a build failure rather than a silently thin universe.
  const rows = Array.isArray(j.plate_list) ? j.plate_list : [];
  const sectors = rows.map((p) => ({ name: String(p.plate_name ?? ""), code: String(p.code ?? "") }))
                      .filter((p) => p.name && p.code);
  fs.writeFileSync("/tmp/drmb_plates.json", JSON.stringify({ fetched_at: process.argv[1], count: rows.length, sectors }, null, 2));
  console.log(`  ${rows.length} industry plates, ${sectors.length} with a usable name+code`);
  if (!rows.length) { console.error("  FAIL: the plate list came back empty — refusing to write an empty map"); process.exit(1); }
  if (sectors.length < rows.length * 0.9) {
    console.error(`  FAIL: ${rows.length - sectors.length} of ${rows.length} plate rows had no plate_name+code —`);
    console.error("  the row shape changed. Re-read /tmp/drmb_plates_raw.json and fix the parser; do not");
    console.error("  ship a map that covers nine plates in ten.");
    process.exit(1);
  }
' "$STAMP"

echo "== pass 1: constituents per plate (identity only) =="
node -e '
  const { execFileSync } = require("node:child_process");
  const fs = require("node:fs");
  const limit     = Number(process.argv[2]);
  const maxPlates = Number(process.argv[3]);
  const plates = JSON.parse(fs.readFileSync("/tmp/drmb_plates.json", "utf8")).sectors;
  // Throttle in wall-clock fractions, not string tricks: the first version built "0." + "1100", which
  // slept 0.11s while claiming to honour a 1000ms floor. A rate-limit guard that sleeps a tenth of what
  // it says is worse than no guard, because it reads like one. The 60s ceiling is deliberately above any
  // wait this script asks for: capping at 10s would silently truncate a "retry after 17s" instruction,
  // which is the same bug wearing a different hat.
  const sleepMs = (ms) => execFileSync("sleep", [(Math.min(60000, Math.max(50, ms)) / 1000).toFixed(3)]);
  // The broker answers a too-fast request with `Error: quote.plate_stock: [RATE_LIMIT] too many requests,
  // retry after 17s` followed by the whole help text. Measured on the first full walk, 17 Nov 2026: asking
  // at exactly the interval params.funnel.request_min_interval_ms allows lost 26 of ~35 calls. So when it
  // says how long to wait, that number is taken from ITS message — a figure it invented, read back to it,
  // rather than one guessed here. Anything that is left to guess is a guess waiting to be wrong.
  const errMsg = (e) => `${e.message ?? ""}\n${e.stderr ?? ""}`;
  const isRateLimit = (m) => /RATE_LIMIT|too many requests/i.test(m);
  const retryAfterMs = (m) => { const hit = /retry after (\d+)s/i.exec(m); return hit ? Number(hit[1]) * 1000 + 500 : null; };

  // TWO PASSES because the plate endpoint answers with identity and nothing else: code, stock_id, names,
  // lot size. There is no price, no market value, no volume on a constituent row (verified against the
  // real CLI, 17 Nov 2026 — see docs/cli_surface.md "Response shapes"). The first version of this script
  // read floors off the constituent row, found nothing, and was one field-name guess away from shipping
  // an unfiltered universe with a WARN nobody had ever seen. Membership comes from the plates, which is
  // the part only the broker knows; the floors come from `snapshot`, in batches, after the walk.
  const pool = new Map();
  const PAGE_LIMIT = 500;   // the default in the CLI help is 200 rows per plate; the largest US industry plate
                            // walked on 17 Nov 2026 was 232, so 500 covers a plate with room and is a
                            // transport parameter, not a rule threshold
  let calls = 0, truncated = 0, failed = 0, throttled = 0, paceMs = 1100;
  const walk_of = maxPlates > 0 ? plates.slice(0, maxPlates) : plates;   // 0 means "every plate"
  // One plate page, with the retry policy in one place because both the first page and every `--next-key`
  // page need it. Returns the parsed body or throws the last error.
  const fetchStocks = (code, nextKey) => {
    const args = ["plate", "--view", "stocks", "--plate-code", code,
      "--sort-field", "MARKET_VAL", "--ascend=false", "--limit", String(PAGE_LIMIT), "--format", "json"];
    if (nextKey) args.push("--next-key", String(nextKey));
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        return JSON.parse(execFileSync("moomoo", args, { maxBuffer: 64 * 1024 * 1024 }).toString());
      } catch (e) {
        lastErr = e;
        const m = errMsg(e);
        if (isRateLimit(m)) {
          // Do not count a rate limit as an unreadable plate: it is our pace being wrong, and the fix is
          // to slow the whole walk down, not to skip the sector.
          throttled += 1;
          const wait = retryAfterMs(m) ?? Math.max(paceMs, 4000);
          paceMs = Math.min(8000, Math.max(paceMs, Math.round(wait / 2)));
          sleepMs(wait);
          continue;
        }
        // One retry for anything else, because a real run on 17 Nov 2026 lost US.LIST2234 (Airports & Air
        // Services) to a transient failure and the same call succeeded seconds later. A sector that
        // silently vanishes from the universe is not a violation the auditor will find — it is a name
        // nobody can trade, and the book will look diversified for the wrong reason.
        if (attempt === 1) { sleepMs(2200); continue; }
        break;
      }
    }
    throw lastErr ?? new Error("unreachable: 5 failed attempts with no error object");
  };
  for (const p of walk_of) {
    let rows = [], j = null, err = null;
    try { j = fetchStocks(p.code); } catch (e) { err = e; }
    calls += 1; sleepMs(paceMs);                   // >= params.funnel.request_min_interval_ms, self-tuned up
    if (err) {
      failed += 1;
      console.log(`  WARN plate ${p.code} (${p.name}) did not resolve after 5 attempts: ${err.message.split("\n")[0]}`);
      continue;
    }
    rows = Array.isArray(j.data?.stock_list) ? j.data.stock_list : [];
    // Page through the tail when the broker says there is more. `--limit` is a server-side cap, and the
    // largest US industry plate walked on 17 Nov 2026 ("Biotechnology", US.LIST2069) held 601 names, past
    // the 500 asked for. Paging on this CLI is verified (docs/cli_surface.md: `--next-key 200` returns the
    // remainder), so a truncation here would be a choice, not a limit. It is also a benign choice in
    // practice — descending order means the tail is the smallest names and the floors would reject them —
    // and that is exactly the kind of "it happens to be harmless" reasoning that stops being true when a
    // plate triples. Read the whole plate.
    let pages = 1;
    while (j.pagination?.has_more === true && pages < 10) {
      const nextKey = String(j.pagination.next_key ?? "");
      if (!nextKey || nextKey === "-1") break;      // has_more with no cursor is a shape we do not understand
      let more = null;
      try { more = fetchStocks(p.code, nextKey); }
      catch (e) {
        console.log(`  WARN plate ${p.code} (${p.name}) page ${pages + 1} did not resolve: ${e.message.split("\n")[0]}`);
        break;
      }
      pages += 1; sleepMs(paceMs);
      const chunk = Array.isArray(more.data?.stock_list) ? more.data.stock_list : [];
      rows = rows.concat(chunk);
      j = more;
      if (!chunk.length) break;
    }
    // --sort-field MARKET_VAL sorts ASCENDING unless --ascend=false is passed, and --limit defaults to
    // 200 (both read out of the CLI help, and the ascending default was proven by a real run: the first
    // page of "Software - Application" is US.GRABW…US.VS and US.CRM/US.SAP/US.ADBE are not in it). The
    // combination is the worst kind of truncation — not random, but adversarially ordered: every big
    // plate contributes its microcaps and none of its leaders. Real cost measured on 17 Nov 2026: eight
    // of the largest software names were absent from a universe that looked healthy at 213 names.
    if (j.pagination?.has_more === true) {
      truncated += 1;
      console.log(`  WARN plate ${p.code} (${p.name}) still has_more after ${pages} page(s) — ${rows.length} of ${j.pagination.total ?? "?"} rows read`);
    }
    for (const s of rows) {
      const sym = String(s.code ?? s.symbol ?? "").toUpperCase();
      if (!/^US\.[A-Z]{1,6}([.-][A-Z])?$/.test(sym)) continue;   // US-listed only, excludes SPAC/.A suffixes
      if (!pool.has(sym)) pool.set(sym, { symbol: sym, sector: String(p.name), plate_id: String(p.code) });
    }
    // No early stop on the pool. `MAX_PLATES` is the walk budget and `LIMIT` is the name budget, and the
    // first version of this loop conflated them: it broke out of the walk once 520 candidates had
    // collected, which after a real run on 17 Nov 2026 meant 20 of 145 industry plates — a universe whose
    // composition was decided by the order the broker happens to return plates in, and which did not
    // contain US.AAPL. The name cap is applied after the floors, deterministically, in pass 2.
  }
  if (!pool.size) {
    console.error(`  FAIL: ${calls} plate lookups returned no usable US constituent at all.`);
    console.error("  Either the response shape changed (re-read docs/cli_surface.md) or the account has no");
    console.error("  quote permission. Writing an empty universe here would be worse than writing nothing.");
    process.exit(1);
  }

  if (failed > Math.max(1, Math.floor(calls * 0.1))) {
    console.error(`  FAIL: ${failed} of ${calls} plate lookups never resolved, even after the retry.`);
    console.error("  A universe missing a tenth of the sectors is not a smaller universe, it is a wrong");
    console.error("  one: the 6% heat cap is computed against what is in this file, so an absent sector is");
    console.error("  an exposure nobody is counting. Re-run; do not ship this.");
    process.exit(1);
  }

  // A walk that did not cover every plate is not a smaller universe, it is a universe with blind spots:
  // MAX_PLATES decides which SECTORS exist in the output at all, and the 6% heat cap is computed against
  // exactly those sectors. Measured here on 17 Nov 2026: a debug run with --plates=12 overwrote a healthy
  // 60-plate artifact that was byte-for-byte indistinguishable from a full build, and the pool file it left
  // behind (545 candidates, 54 mapped names) was the only clue that anything had happened.
  // Measured against what the walk actually covered, never against the flag: --plates is optional and the
  // default (0) means all, so `maxPlates < plates.length` would refuse every honest run.
  const partial = walk_of.length < plates.length;
  const walk = { plates_available: plates.length, plates_walked: walk_of.length, partial,
                 unreadable: failed, throttled_retries: throttled, final_pace_ms: paceMs, page_limit: PAGE_LIMIT };
  fs.writeFileSync("/tmp/drmb_pool.json", JSON.stringify({ count: pool.size, truncated, failed, walk, names: [...pool.values()] }));
  console.log(`  ${pool.size} unique US names across ${calls} plates`
    + (truncated ? ` (${truncated} plate(s) still reported has_more at --limit=${PAGE_LIMIT})` : "")
    + (throttled ? ` (${throttled} rate-limit backoff(s), pace settled at ${paceMs}ms)` : "")
    + (failed ? ` (${failed} plate(s) unreadable)` : ""));
  if (partial && process.env.REFRESH_ALLOW_PARTIAL !== "1") {
    console.error(`  FAIL: --plates=${maxPlates} walks ${maxPlates} of ${plates.length} industry plates, so`);
    console.error(`  ${plates.length - maxPlates} sectors would be missing from the file that defines what is`);
    console.error("  tradable and what the heat cap measures. Refusing to write it. Drop --plates for a real");
    console.error("  build, or set REFRESH_ALLOW_PARTIAL=1 to write an artifact that says walk.partial=true.");
    process.exit(1);
  }
' "$STAMP" "$LIMIT" "$MAX_PLATES"

echo "== pass 2: floors, from snapshot in batches =="
node -e '
  const { execFileSync } = require("node:child_process");
  const fs = require("node:fs");
  const yaml = require("/tmp/drmb_params.json");
  const uni  = require("/tmp/drmb_universe.json");
  const u = yaml.universe ?? {};
  // No fallback values. `?? 5.0` here used to restate a number that lives in params.yaml, which is the
  // exact pattern AGENTS.md forbids: a config key that gets renamed or dropped silently keeps working with
  // the invented threshold and nothing downstream looks wrong. A missing floor is a build failure.
  const need = (k) => { const v = Number(u[k]); if (!Number.isFinite(v)) { console.error(`  FAIL: params.universe.${k} is missing or not a number (scripts/refresh_universe.sh takes no default).`); process.exit(1); } return v; };
  const minPrice = need("min_price_usd");
  const minCap   = need("min_market_cap_usd");
  const minAdv   = need("min_adv20_shares");
  const limit     = Number(process.argv[2]);
  const minNames  = Number(process.argv[3]);
  const fields   = uni.metric_fields ?? {};
  const pick = (row, keys) => { for (const k of keys ?? []) if (row[k] !== undefined && row[k] !== null && row[k] !== "") return Number(row[k]); return NaN; };
  const sleepMs = (ms) => execFileSync("sleep", [(Math.min(60000, Math.max(50, ms)) / 1000).toFixed(3)]);
  const errMsg = (e) => `${e.message ?? ""}\n${e.stderr ?? ""}`;
  const isRateLimit = (m) => /RATE_LIMIT|too many requests/i.test(m);
  const retryAfterMs = (m) => { const hit = /retry after (\d+)s/i.exec(m); return hit ? Number(hit[1]) * 1000 + 500 : null; };
  const poolDoc = JSON.parse(fs.readFileSync("/tmp/drmb_pool.json", "utf8"));
  const pool = poolDoc.names;
  // Carried into both artifacts so a reader can tell what the walk covered without re-running it. `walk`
  // can be undefined only if someone hand-edits the temp file; a missing value then reads as no stamp,
  // which is why the readiness check demands the field rather than trusting its absence to be benign.
  const walk = poolDoc.walk ?? null;

  // 200 per request; the CLI says 400 is the ceiling and half of it leaves room for a plate walk that
  // over-collected. This is a transport chunk size, not a challenge threshold, so it lives here and not
  // in params.yaml.
  const BATCH = 200;
  const metrics = new Map();
  const skipped = [];
  const unverified = [];           // names whose snapshot batch never resolved — see the FAIL branch below
  let snapCalls = 0, throttled = 0, paceMs = 1100;
  for (let i = 0; i < pool.length; i += BATCH) {
    const chunk = pool.slice(i, i + BATCH).map((c) => c.symbol);
    let j = null, err = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        j = JSON.parse(execFileSync("moomoo", ["snapshot", ...chunk, "--format", "json"],
          { maxBuffer: 64 * 1024 * 1024 }).toString());
        err = null; break;
      } catch (e) {
        err = e;
        const m = errMsg(e);
        if (isRateLimit(m)) {
          throttled += 1;
          const wait = retryAfterMs(m) ?? Math.max(paceMs, 4000);
          paceMs = Math.min(8000, Math.max(paceMs, Math.round(wait / 2)));
          sleepMs(wait);
          continue;
        }
        if (attempt <= 2) { sleepMs(2200); continue; }
        break;
      }
    }
    snapCalls += 1; sleepMs(paceMs);
    if (err) {
      // A batch that never resolved is NOT a batch whose names failed the floors, and the first version of
      // this branch treated them the same way: WARN, continue, and the names sailed through with no price
      // and no market cap because `Number.isFinite(NaN)` is false and every `if (...) continue` was
      // skipped. That is a fail-open on G13/G14 built out of a transport error. So: back off at the pace
      // the broker itself states, and anything still unmeasured is EXCLUDED. A name we could not verify is
      // not eligible — dropping it costs a trade, admitting it costs the rule.
      for (const s of chunk) unverified.push(s);
      console.log(`  WARN snapshot batch ${Math.floor(i / BATCH) + 1} (${chunk.length} names) never resolved after 5 attempts: ${err.message.split("\n")[0]}`);
      continue;
    }
    // Two envelopes, one command: `snapshot` answers flat when every symbol resolved and nests under
    // `data` the moment one does not (docs/cli_surface.md). A parser written for the first reads an
    // all-valid batch and an empty batch identically, and an empty batch is what a delisted name looks
    // like. Neither branch may be silently empty.
    const list = Array.isArray(j.snapshot_list) ? j.snapshot_list
               : Array.isArray(j.data?.snapshot_list) ? j.data.snapshot_list
               : null;
    if (list === null) {
      console.error("  FAIL: the snapshot response matched neither documented envelope. Re-read");
      console.error("  docs/cli_surface.md before touching this parser; do not add a third guess.");
      process.exit(1);
    }
    for (const r of list) metrics.set(String(r.code ?? "").toUpperCase(), r);
    for (const s of j.skipped ?? []) skipped.push(`${s.code} (${s.reason ?? "unknown"})`);
  }
  if (skipped.length) {
    console.log(`  ${skipped.length} name(s) the broker will not snapshot: ${skipped.slice(0, 8).join(", ")}${skipped.length > 8 ? ", …" : ""}`);
  }
  if (throttled) console.log(`  ${throttled} rate-limit backoff(s) during the snapshot pass, pace settled at ${paceMs}ms`);

  let universe = new Map();
  const unmeasured = [];
  // A floor is enforceable only where config/universe.yaml#metric_fields names a field for it. `adv20`
  // lists no key at all, deliberately: no endpoint returns a 20-day average, so it is reported in
  // floors_not_applied rather than being silently passed. Everything else is different. If a field IS
  // configured and this name has no value for it, the name cannot be shown to clear the floor, and this
  // file is the ONLY place G13/G14 exist — scripts/preflight_order.mjs checks no price and no market cap
  // at all, so "delegate to audit time" would mean "nobody enforces it". Unmeasured therefore means
  // excluded, not admitted-with-a-WARN. Dropping a candidate costs one trade; admitting one costs a rule.
  const enforceable = Object.entries({ price: fields.price, market_cap: fields.market_cap, adv20: fields.adv20 })
                            .filter(([, keys]) => Array.isArray(keys) && keys.length).map(([k]) => k);
  const unverifiedSet = new Set(unverified);
  for (const c of pool) {
    if (unverifiedSet.has(c.symbol)) { unmeasured.push(`${c.symbol} (no snapshot batch)`); continue; }
    const m = metrics.get(c.symbol);
    if (!m) { unmeasured.push(`${c.symbol} (no snapshot row)`); continue; }
    const row = m;
    const val = { price: pick(row, fields.price), market_cap: pick(row, fields.market_cap), adv20: pick(row, fields.adv20) };
    const gap = enforceable.find((k) => !Number.isFinite(val[k]));
    if (gap) { unmeasured.push(`${c.symbol} (no ${gap})`); continue; }
    if (val.price < minPrice) continue;
    if (val.market_cap < minCap) continue;
    if (Number.isFinite(val.adv20) && val.adv20 < minAdv) continue;
    universe.set(c.symbol, { ...c, price: val.price, market_cap: val.market_cap, adv20: val.adv20 });
  }
  // params.universe.max_names_per_run is a name budget, not a lottery. It is applied AFTER the floors and
  // the survivors are ranked by market value (symbol as the tie-break), so which names we are allowed to
  // trade does not depend on the order the broker happened to return plates in, and a re-run two hours
  // later picks the same set. Every survivor has a measurable cap by construction here (a name without one
  // was excluded above), so the ranking is never deciding against a hole in the data.
  if (universe.size > limit) {
    const rank = (n) => Number.isFinite(n.market_cap) ? n.market_cap : -1;
    const kept = [...universe.values()]
      .sort((a, b) => (rank(b) - rank(a)) || String(a.symbol).localeCompare(String(b.symbol)))
      .slice(0, limit);
    console.log(`  ${universe.size} names cleared the floors; params.universe.max_names_per_run=${limit} trims ${universe.size - limit} of them (largest-cap first)`);
    universe = new Map(kept.map((k) => [k.symbol, k]));
  }
  if (universe.size < minNames) {
    console.error(`  FAIL: only ${universe.size} names passed across ${snapCalls} snapshot calls (floor: ${minNames}),`);
    console.error(`  and ${unmeasured.length} of ${pool.length} candidates were EXCLUDED as unmeasurable.`);
    // Both numbers, because they point at different bugs: a large unmeasured count is the broker or the
    // transport (rate limit, a changed envelope, no quote permission), a small one is the floors.
    console.error("  That is not a universe, it is a field-mapping bug or a throttled session. Run --probe,");
    console.error("  read the raw response, and correct config/universe.yaml#metric_fields rather than");
    console.error("  lowering the floors to admit more names.");
    process.exit(1);
  }
  // Which floors this file does NOT enforce, decided from the CONFIG rather than from counts: a floor with
  // no field name in config/universe.yaml#metric_fields cannot be applied to anything. `adv20` is in that
  // set because no plate or snapshot field carries a 20-day average, so the liquidity floor is an
  // audit-time rule and this file says so. A count-based version of this line could report `price` as
  // not-applied on a run where every price that existed WAS checked and a handful of names were dropped
  // for having none — which is the opposite of what happened.
  const notApplied = ["price", "market_cap", "adv20"].filter((k) => !enforceable.includes(k));
  fs.writeFileSync("state/universe.json", JSON.stringify({
    fetched_at: process.argv[1], source: "moomoo plate --view list + --view stocks + snapshot (READ)",
    walk,                              // { plates_available, plates_walked, partial, unreadable, throttled_retries }
    floors: { min_price_usd: minPrice, min_market_cap_usd: minCap, min_adv20_shares: minAdv },
    floors_not_applied: notApplied,          // floors with NO broker field: nothing here enforces them at all
    // Names the broker could not be made to measure. They are absent from `names` on purpose — an
    // unverified candidate is not an eligible one — and they are listed here so a drop is a fact a human
    // can read rather than a hole in a file nobody notices.
    unverified_dropped: { count: unmeasured.length, symbols: unmeasured.slice(0, 500) },
    count: universe.size, names: [...universe.values()],
  }, null, 2));
  const map = {};
  const unmatched = new Set();
  // Grouping key is the XL* ETF, not the broker plate name: the heat cap and the sector-RS benchmark are
  // both expressed against those eleven funds, so a name like "Semiconductors" has to be reconciled to
  // XLK somewhere. That somewhere is config/universe.yaml#plate_name_to_etf_key — a documented keyword
  // heuristic, applied here and visible in the output, not a mapping invented in this script.
  const rules = (uni.etfs?.plate_name_to_etf_key ?? []).map((r) => ({ re: new RegExp(r.match, "i"), key: r.key }));
  const etfKeyFor = (name) => {
    const hit = rules.find((r) => r.re.test(String(name ?? "")));
    return hit ? hit.key : `UNCLASSIFIED:${name}`;
  };
  for (const v of universe.values()) {
    const key = etfKeyFor(v.sector);
    map[v.symbol] = key;
    if (/^UNCLASSIFIED/.test(key)) unmatched.add(key);
  }
  fs.writeFileSync("config/members/sector_map.json", JSON.stringify({
    generated_at: process.argv[1],
    generated_by: "scripts/refresh_universe.sh --refresh",
    walk,                              // same stamp as state/universe.json: this file is the heat-cap input
    source: "moomoo plate --view list + --view stocks, reconciled through config/universe.yaml#plate_name_to_etf_key",
    note: "GENERATED. Do not edit by hand and do not commit a hand-written version: the sector label drives the 6% heat cap, and a remembered mapping passes every schema check while being wrong. Re-run with --refresh. See config/members/README.md.",
    unmapped_plates: [...unmatched],
    map,
  }, null, 2));
  console.log(`  ${universe.size} names (of ${pool.length} candidates) -> state/universe.json, config/members/sector_map.json`);
  if (walk === null) console.log("  WARN no walk stamp reached the artifacts, so nothing here says how much of the taxonomy was read.");
  if (walk && walk.partial) console.log(`  WARN PARTIAL WALK: ${walk.plates_walked} of ${walk.plates_available} industry plates. ${walk.plates_available - walk.plates_walked} sectors are absent from the heat-cap map and this is NOT a book of record.`);
  if (unmeasured.length) console.log(`  ${unmeasured.length} candidate(s) could not be measured and were EXCLUDED, not admitted: ${unmeasured.slice(0, 6).join(", ")}${unmeasured.length > 6 ? ", …" : ""}`);
  if (notApplied.length) console.log(`  WARN floors not applied (no such field exists on any endpoint read so far): ${notApplied.join(", ")} — nothing in this file enforces them, so the auditor must`);
  if (unmatched.size) {
    console.log(`  WARN ${unmatched.size} plate name(s) matched no sector keyword and are their own group:`);
    for (const u2 of [...unmatched].slice(0, 12)) console.log(`        ${u2}`);
    console.log("  Add rows to config/universe.yaml#plate_name_to_etf_key if any of them belong with a real sector.");
  }
' "$STAMP" "$LIMIT" "$MIN_NAMES"

echo
echo "Done. The ETFs in params.universe.include_etfs are added by the Research agent against this file;"
echo "they are not filtered by the market-cap floor here, which is a large-cap equity floor and would"
echo "wrongly reject XLU/XLB."
echo "Check the count:  node -e 'console.log(require(\"./state/universe.json\").count)'"
