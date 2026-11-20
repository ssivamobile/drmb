#!/usr/bin/env bash
# check_cli_citations.sh — every `moomoo <command>` in this repo must be a command the CLI has.
#
# Why a checker and not a review: five flat names (plate-list, plate-stocks, capital-flow, news-search,
# financials-statements) plus `moomoo rank gainers` were cited across prompts and config before any of
# them was ever run, and every one of them reads correctly to a reviewer who knows the API. The only
# control that works on plausible text is a table lookup.
#
# Exit 0 = every citation resolves. Exit 1 = a citation is refuted or unclassified.
# Two exemptions, both deliberate: a line carrying `citation-check:ignore` (the probe's negative control
# names wrong commands on purpose), and docs/cli_surface.md plus this script, whose entire job is to
# enumerate the wrong forms. Everything else is held to the table.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

node -e '
  const fs = require("node:fs"), path = require("node:path");
  const AGGREGATES = ["broker","capital","company","corporate-actions","economic-calendar","financials",
    "ipo-list","option-data","plate","research","search","shareholders","short","watchlist","valuation"];
  const FLAT_ROOTS = ["market-state","trading-days","stock-screen","option-screen","warrant-screen",
    "combo-option-quote","future-info","referencefuture-list","order-book",
    // Proven callable 20 Nov 2026: `moomoo option-earnings-screener --option-market US_SECURITY
    // --page-size 200 --format json` returned data.items[] and pagination.total 5548, and 28 pages were
    // walked to pagination.completed=true. It reads like a variant of an aggregate but is its own root.
    "option-earnings-screener",
    // Proven callable 20 Nov 2026: `moomoo earnings-calendar --market US --begin-date 2026-11-20
    // --end-date 2026-11-26 --count 500 --sort-type MARKET_CAP --format json` exit 0 with 84 rows of
    // {code, earnings_date, earnings_timestamp, pub_type, published, …}. It is a root, not a variant of
    // economic-calendar; the two endpoints are different and only this one carries earnings dates.
    "earnings-calendar"];
  // unusual: tree read from `moomoo unusual --help`, v0.5.0, 17 Nov 2026 (docs/cli_surface.md).
  const OTHER_TREES = ["sim","option","auth","account","unusual"];
  // Not in the extracted sources; load-bearing in the prompts. Q0e was to confirm each one, and on 17 Nov
  // 2026 it did, against the real v0.5.0 binary ("all present"). They stay listed because the checker has
  // to run without a CLI installed; the note they attract now says re-run the probe, not go find out.
  const UNVERIFIED  = ["version","check","quote","snapshot","kline","basicinfo","help"];
  const STOP_WORDS  = new Set(["cli","is","not","a","the","does","was","were","never","only","own","source",
    "binary","it","appears","says","lists","call","command","commands","help","tree","surface","endpoint",
    "endpoints","installed","login","status","order","plate","same","one","real","root","roots","name",
    "names","form","cited","citation","strings","mention","mentions","does","print","prints","without",
    "with","had","have","has","would","will","accepts","takes","uses","use","isnt","exists","exist"]);

  // The variant names that ONLY exist behind an aggregate: reachable in specs.go, unreachable as roots.
  // Hand-copied from quote_rest.go:quoteRESTAggregates because the checker has to run without the CLI.
  const SWALLOWED = ["top-ten-brokers","top-ten-brokers-history","capital-flow","capital-flow-history",
    "capital-distribution","company-profile","company-executives","company-executive-background",
    "company-operational-efficiency","corporate-actions-stock-splits","corporate-actions-buybacks",
    "corporate-actions-dividends","corporate-actions-rehab","economic-calendar-hot","economic-calendar-search",
    "financials-statements","financials-revenue-breakdown","financials-earnings-price-history",
    "financials-earnings-price-move","ipo-list-hk","ipo-list-us","ipo-list-sg","ipo-list-my","ipo-list-cn",
    "option-expiration-date","option-strategy","option-strategy-spread","option-exercise-probability",
    "option-volatility","plate-list","plate-stock","owner-plate","research-morningstar-report",
    "research-analyst-consensus","research-rating-summary","news-search","community-search","stock-feed",
    "shareholders-overview","shareholders-institutional","shareholders-holding-changes",
    "shareholders-holder-detail","insider-holder-list","insider-trade-list","daily-short-volume",
    "short-interest","user-security-group","user-security","modify-user-security","valuation-detail",
    "valuation-plate-stock-list","valuation-index-component-stock-list","valuation-index-stock-plate-list"];

  const CALLABLE = new Set([...AGGREGATES, ...FLAT_ROOTS, ...OTHER_TREES, ...UNVERIFIED]);
  const unverified = new Set(UNVERIFIED);

  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      // .qoder is IDE-generated (Repo Wiki + knowledge cards), not authored, and it reappears whenever
      // the wiki regenerates. Its prose asserts CLI names that appear in no table below, and a
      // retrieved knowledge card would hand one to an agent as fact. Skipping it does not weaken this
      // check: nothing human-authored is excluded, and docs/cli_surface.md stays the only place a name
      // may be claimed. Do not extend this list to a directory because a FAILURE is inconvenient.
      if (e.name === "node_modules" || e.name === ".git" || e.name === ".qoder"
          || (e.name === "out" && dir.endsWith("probe"))) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|ya?ml|json|sh|mjs)$/.test(e.name)) files.push(p);
    }
  })(".");

  const SELF_DOCUMENTING = new Set(["docs/cli_surface.md", "scripts/check_cli_citations.sh"]);
  const bad = [], odd = [];
  for (const f of files) {
    if (SELF_DOCUMENTING.has(f.replace(/^\.\//, ""))) continue;
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (/citation-check:ignore/.test(line)) return;
      for (const m of line.matchAll(/\bmoomoo\s+([a-z][a-z0-9-]{2,})/g)) {
        const cmd = m[1];
        if (STOP_WORDS.has(cmd)) continue;
        if (SWALLOWED.includes(cmd)) bad.push(`${f}:${i + 1}  \`moomoo ${cmd}\` is a variant, not a command — reachable only through its aggregate`);
        else if (!CALLABLE.has(cmd)) bad.push(`${f}:${i + 1}  \`moomoo ${cmd}\` is in no table — add it to docs/cli_surface.md with the run that proves it, or delete the citation`);
        else if (unverified.has(cmd)) odd.push(`${f}:${i + 1}  \`moomoo ${cmd}\` (from the prompts, not the extracted sources; Q0e confirmed it on v0.5.0 — re-run the probe after any CLI upgrade)`);
      }
      // A citation that passes the root check can still carry a flag the command rejects. These two were
      // both wrong in this repo at the same time; the names are legal, the combination is not.
      // `--help` is the one exempt flag, and it is exempt because the CLI says so rather than because it is
      // convenient: `moomoo market-state --help` exit 0 prints `moomoo market-state <symbol...> [flags]`
      // with `-h, --help` in its own flag list (real run, v0.5.0, 20 Nov 2026), while the flag this guard
      // exists for still dies — `moomoo market-state --market US` exit 1 "unknown flag: --market". Asking a
      // command for its usage is a read; inventing a query flag is a false claim about the surface.
      if (/\bmoomoo\s+market-state\s+--(?!help\b)/.test(line) && !/no `--market`|not a flag|--market US` is not/.test(line))
        bad.push(`${f}:${i + 1}  \`moomoo market-state --…\`: market-state takes codes positionally and has no --market flag`);
      // Positional GRAMMAR, not just the name. `moomoo market-state US` resolves to a real command and dies
      // at runtime with "symbol must use MARKET.CODE format" — which is how a broken session guard sat in
      // four files past a checker that only compared names and flags (real run, v0.5.0, 17 Nov 2026, probe
      // Q1a). The argument is a SYMBOL, so a bare market label here is always the bug, never the doc.
      if (/\bmoomoo\s+market-state\s+(US|HK|CN|SG|MY|BR|JP)(?![.\w])/.test(line))
        bad.push(`${f}:${i + 1}  \`moomoo market-state <market-label>\`: the positional is a MARKET.CODE symbol (e.g. US.SPY), not a bare market label`);
    });
  }
  if (bad.length)  { console.error("FAIL  " + bad.length + " unresolvable moomoo citation(s):"); for (const b of bad)  console.error("  " + b); }
  if (odd.length)  { console.log("  note " + odd.length + " citation(s) rest on the unverified set:"); for (const o of odd.slice(0, 12)) console.log("  " + o); if (odd.length > 12) console.log(`  … ${odd.length - 12} more (probe/out/*/findings.json Q0e decides)`); }
  if (bad.length) process.exit(1);
  console.log(`ok   every \`moomoo …\` citation in ${files.length} files resolves to a documented command`);
'
