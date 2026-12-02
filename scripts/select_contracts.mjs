#!/usr/bin/env node
/*
 * scripts/select_contracts.mjs — turn a screened symbol into a sized, quote-backed contract proposal, in code.
 *
 * Why this file exists. `prompts/screening_agent.md` steps 3-11 (liquidity, volatility, term structure,
 * greeks, premium band, expected move, cost) are nine arithmetic gates, and through 19 Nov they had no
 * code owner: every run hand-wrote them, so a candidate record carried numbers that could not be
 * reproduced from its inputs. That is the same defect `screen_signals.mjs` fixed one stage earlier, and
 * it is why the shortlist was empty rather than merely short — the funnel had no L3, so L2 passes had
 * nowhere to go.
 *
 * What is decided here and what is not. Inputs are broker payloads: an option chain (the contract list)
 * and a market snapshot of those contracts (delta, OI, IV, bid/ask, today's volume) — `quote_market_snapshot`
 * is the only surface in `docs/mcp_surface.md` that returns delta at all, so a chain-only run cannot do
 * this stage and must say `NO_GREEKS`. Steps 12-13 (composite score, rank & truncate) are NOT here: the
 * score needs the news and flow legs this file cannot see, and inventing them would be worse than leaving
 * them to the prompt.
 *
 * Three readings are recorded rather than assumed:
 *   - `contract.delta.*` is written unsigned (0.55..0.75) and `schema/shortlist.schema.json` requires a
 *     positive delta, so the band is applied to |delta| and the sign comes from the side.
 *   - `contract.expected_move.min_multiple_of_required_structural_move: 1.5` is read against
 *     `prompts/screening_agent.md` step 8 ("reject when the option already implies MORE than the
 *     structural move we need"), i.e. reject when implied/required > 1.5. The required move is the
 *     underlying move that produces +1R at entry delta: `stop_fraction_of_premium * premium / |delta|`.
 *   - the broker's `option_implied_volatility` is a **percentage** (`52.927` = 52.9%, verified 20 Nov in
 *     `docs/mcp_surface.md`) while `contract.iv.*` is written as a fraction, so it is divided by 100 at
 *     the read boundary. Uncorrected it rejects every contract in the book and looks like a market answer.
 *
 * Usage:
 *   node scripts/select_contracts.mjs --screen <screen_signals.json> --chain-dir <dir> --snap-dir <dir>
 *       [--side short|long|both] [--universe f] [--budget f] [--regime f] [--earnings f]
 *       [--now ISO] [--out f] [--emit-candidates] [--selftest]
 * Payload files are named by the bare symbol (NOW.json, NOW.snap.json) and may be the raw MCP or CLI
 * envelope; both shapes are unwrapped by `chainRows` / `snapRows`.
 *
 * Exit: 0 ran (including "nothing qualified"), 2 required input missing/unreadable, 3 selftest failed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configVersion } from './monitor_tick.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const flag = (f, d) => { const i = argv.indexOf(`--${f}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

function readYaml(file) {
  const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`config unreadable: ${String(r.stderr).split('\n')[0] || file}`);
  return JSON.parse(r.stdout);
}

const num = (v) => { const n = typeof v === 'string' ? Number(v) : v; return Number.isFinite(n) ? n : null; };
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const r4 = (v) => (v == null ? null : Math.round(v * 1e4) / 1e4);

/* ---------------------------------------------------------------- envelopes */

// Verified 19 Nov 2026: the CLI returns `option_chain` as an OBJECT keyed by index, not an array, and it
// carries no greeks. A parser that assumes `option_chain.list[]` silently sees zero rows, which is
// indistinguishable from "no contracts exist" — the exact failure this file must not produce.
export function chainRows(payload) {
  if (!payload) return [];
  const cands = [
    (p) => p.option_chain && p.option_chain.list, (p) => p.data && p.data.option_chain && p.data.option_chain.list,
    (p) => p.option_chain && !Array.isArray(p.option_chain) && Object.values(p.option_chain),
    (p) => Array.isArray(p.option_chain) && p.option_chain,
    (p) => p.data && !Array.isArray(p.data.option_chain) && Object.values(p.data.option_chain),
    (p) => Array.isArray(p.data && p.data.option_chain) && p.data.option_chain,
    (p) => Array.isArray(p) && p,
  ];
  for (const f of cands) {
    const rows = f(payload);
    if (Array.isArray(rows) && rows.length) return rows.filter((r) => r && typeof r === 'object');
  }
  return [];
}

export function snapRows(payload) {
  if (!payload) return [];
  for (const f of [(p) => p.data && p.data.snapshot_list, (p) => p.snapshot_list, (p) => p.data && p.data.list, (p) => Array.isArray(p) && p]) {
    const rows = f(payload);
    if (Array.isArray(rows)) return rows.filter((r) => r && typeof r === 'object');
  }
  return [];
}

// One contract row -> the fields the gates need, from whichever surface supplied it.
function contractOf(row) {
  const code = String(row.code || row.option_symbol || row.symbol || '');
  const type = String(row.option_type || row.put_call || row.type || '').toUpperCase();
  const strike = num(row.strike_price != null ? row.strike_price : row.strike);
  const expiry = String(row.strike_time || row.expiry_date || row.expire_time || '').slice(0, 10);
  const bid = num(row.bid_price != null ? row.bid_price : row.bid);
  const ask = num(row.ask_price != null ? row.ask_price : row.ask);
  const delta = num(row.delta != null ? row.delta : row.option_delta);
  const oi = num(row.option_open_interest != null ? row.option_open_interest : row.open_interest);
  const iv = num(row.option_implied_volatility != null ? row.option_implied_volatility : row.implied_volatility);
  const volume = num(row.volume);
  const expiryDistance = num(row.option_expiry_date_distance);
  const dataDate = row.data_date != null ? String(row.data_date).slice(0, 10) : null;
  return { code, type, strike, standard: row.option_standard_type || null, expiry, bid, ask, delta,
    iv: iv == null ? null : iv / 100, oi, volume, expiryDistance, dataDate };
}

// The broker returns a row outside the session with the previous session's bid/ask still filled in, so a
// spread gate run at 04:00 UTC answers a question about a dead book. Compare the modal `data_date` against
// the New York calendar date (EST, UTC-5, for the whole challenge window) and let the caller print it.
export function bookStaleness(dates, nowIso) {
  const seen = dates.filter((d) => d);
  const etDate = new Date(Date.parse(nowIso) - 5 * 3600000).toISOString().slice(0, 10);
  if (!seen.length) return { book_date: null, et_date: etDate, stale: false, known: false };
  const counts = {};
  for (const d of seen) counts[d] = (counts[d] || 0) + 1;
  const book = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0][0];
  return { book_date: book, et_date: etDate, stale: book < etDate, known: true };
}

function dteOf(c, nowIso) {
  if (c.expiryDistance != null && c.expiryDistance > 0) return Math.round(c.expiryDistance);
  if (!c.expiry) return null;
  const exp = Date.parse(`${c.expiry}T00:00:00-05:00`);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(exp) || !Number.isFinite(now)) return null;
  return Math.round((exp - now) / 86400000);
}

/* ---------------------------------------------------------------- the gates */

// challenge_rules.yaml#fees, same model the probe uses; read from the file so a fee change is one edit.
export function roundTripFees(contracts, premiumMid, fees) {
  const o = fees.options;
  const rate = premiumMid <= 0.10 ? o.commission_per_contract_premium_at_or_below_010
    : o.commission_per_contract_premium_above_010;
  const perSide = (n) => Math.max(o.min_commission_per_order, rate * n) + o.platform_per_contract * n;
  const sellExtras = (o.taf_per_contract + o.regulatory_fee_per_contract) * contracts;
  return r4(perSide(contracts) + perSide(contracts) + sellExtras);
}

// A long candidate must be judged on calls and a short one on puts, so the side has to survive the trip
// from the screener to here. `--side both` cannot invent one: on 19 Nov a long row with no label was
// silently judged as a put, every call quote went unmatched, and the book was told NO_GREEKS.
export function resolveSide(row, want) {
  return row.side || (want === 'both' ? null : want);
}

// Returns {verdict, reason_code, ...numbers}. Every reject carries the number that caused it, which is
// the whole point of the file: a reason without a value is not auditable.
export function selectOne(c, snaps, cfg, o = {}) {
  const P = cfg.params, ct = P.contract, sz = P.sizing, side = o.side || 'short';
  const want = side === 'short' ? 'PUT' : 'CALL';
  // budget.heat_pct is PERCENT POINTS (2.0 = 2% of equity — the unit preflight_order.mjs and the fixtures use);
  // the sizing caps are fractions of equity. `heat` is the fraction, so the headroom subtraction below compares
  // like with like. Before this, 4.0 - 0.12 went negative, Math.max(0, ...) made the budget 0, and any book
  // carrying heat sized every candidate to CONTRACTS_BELOW_MINIMUM while the selftest (heat 0) stayed green.
  const eq = o.equity, heat = (o.heat_pct || 0) / 100;
  // RED never reaches here (regime.red.new_entries is false and the gate refuses first), so the two
  // values this file can be asked about are the two that params publishes for a book that may open risk.
  const riskPct = o.regime === 'GREEN' ? sz.risk_per_trade_pct_of_equity.green : sz.risk_per_trade_pct_of_equity.amber;
  const fail = (code, extra) => ({ verdict: 'REJECT', reason_code: code, symbol: c.symbol, ...extra });

  const rows = chainRows(c.chain).map(contractOf)
    .filter((x) => x.type === want && (x.standard == null || x.standard === 'STANDARD'));
  if (!rows.length) return fail('NO_CHAIN', { contracts_seen: chainRows(c.chain).length });

  // Step 5: term structure first, because it bounds everything after it.
  const dated = rows.map((x) => ({ ...x, dte: dteOf(x, o.now) })).filter((x) => x.dte != null);
  const inBand = dated.filter((x) => x.dte >= ct.dte.min_at_entry && x.dte <= ct.dte.max_at_entry);
  if (!inBand.length) {
    return fail('NO_EXPIRY_IN_BAND', { dte_range: dated.map((x) => x.dte).sort((a, b) => a - b)
      .filter((v, i, arr) => arr.indexOf(v) === i).join(',') });
  }
  const pref = ct.dte.prefer_nearest_at_or_above;
  const near = inBand.filter((x) => x.dte >= pref);
  const expiry = (near.length ? near : inBand)
    .sort((a, b) => Math.abs(a.dte - ct.dte.target) - Math.abs(b.dte - ct.dte.target) || a.dte - b.dte)[0].expiry;
  const strikes = inBand.filter((x) => x.expiry === expiry);
  // Two expiries equally near the target are collapsed to one, per the prompt's fail-closed table.
  const collapsedExpiries = new Set(inBand.map((x) => x.expiry)).size;

  // Step 3 (underlying side) and the strike grid.
  const spot = num(o.spot);
  const priced = strikes.filter((x) => !(ct.strike_rounding === 'round_or_half_dollar_only' && (x.strike * 2) % 1 !== 0));
  const nearSpot = spot ? priced.filter((x) => Math.abs(x.strike - spot) / spot <= 0.25) : priced;
  const universe = nearSpot.length ? nearSpot : priced;
  if (!universe.length) return fail('NO_STRIKE_IN_DELTA_BAND', { expiry, strikes_in_expiry: strikes.length });

  const byCode = new Map();
  for (const row of snaps) { const k = contractOf(row); if (k.code) byCode.set(k.code, row); }
  const missing = universe.filter((x) => !byCode.has(x.code));
  const judged = universe.map((x) => {
    const s = contractOf(byCode.get(x.code) || {});
    const merged = { ...x, bid: s.bid ?? x.bid, ask: s.ask ?? x.ask, delta: s.delta ?? x.delta,
      iv: s.iv ?? x.iv, oi: s.oi ?? x.oi, volume: s.volume ?? x.volume };
    const mid = merged.bid != null && merged.ask != null ? (merged.bid + merged.ask) / 2 : null;
    const spread = mid && mid > 0 ? Math.abs(merged.ask - merged.bid) / mid : null;
    const d = merged.delta == null ? null : Math.abs(merged.delta);
    const ivAbs = merged.iv;
    const requiredMove = spot && o.structuralMovePct != null ? spot * o.structuralMovePct : null;
    const impliedMove = spot && ivAbs != null && merged.dte ? spot * ivAbs * Math.sqrt(merged.dte / 365) : null;
    return { ...merged, mid, spread, deltaAbs: d, requiredMove, impliedMove };
  });
  const greeked = judged.filter((x) => x.delta != null && x.mid != null && x.mid > 0);
  if (!greeked.length) {
    const first = judged[0] || {};
    return fail('NO_GREEKS', { expiry, candidates: universe.length, snap_rows: byCode.size,
      unmatched: missing.length, sample: { bid: first.bid, ask: first.ask, delta: first.delta } });
  }

  // Step 6: the delta band, then the cheaper leg of the two that straddle the target. The band is applied
  // to |delta| and the record keeps it unsigned, because `schema/shortlist.schema.json` declares delta as
  // 0.55..0.75 with no negative range -- the direction of the position is `side`, not the sign of a greek.
  const banded = greeked.filter((x) => x.deltaAbs >= ct.delta.min && x.deltaAbs <= ct.delta.max);
  if (!banded.length) {
    const sorted = greeked.slice().sort((a, b) => Math.abs(a.deltaAbs - ct.delta.target) - Math.abs(b.deltaAbs - ct.delta.target));
    const n = sorted[0];
    return fail('NO_STRIKE_IN_DELTA_BAND', { expiry, closest: { strike: n.strike, delta: r4(n.deltaAbs),
      mid: r2(n.mid), band: `${ct.delta.min}..${ct.delta.max}` }, considered: greeked.length });
  }
  // The band is unsigned, so a put row carrying a positive delta would still clear it. That is a broker
  // contradiction, not a signal: refuse rather than size a leg whose direction the data disagrees about.
  const signed = banded.filter((x) => (side === 'short' ? x.delta < 0 : x.delta > 0));
  if (!signed.length) {
    return fail('NUMBERS_DONT_RECONCILE', { expiry, reason: `${want} contract rows carry a ${banded[0].delta > 0 ? 'positive' : 'negative'} delta`,
      strikes: banded.map((x) => x.strike).join(',') });
  }
  const tie = (a, b) => (ct.delta.on_tie_choose === 'higher_strike' ? b.strike - a.strike : a.strike - b.strike);
  const chosen = signed.sort((a, b) => Math.abs(a.deltaAbs - ct.delta.target) - Math.abs(b.deltaAbs - ct.delta.target)
    || tie(a, b))[0];

  // Steps 3, 4, 7, 8, 9, 11 on the chosen contract, in the prompt's order.
  const reject = (code, extra) => fail(code, { expiry, strike: chosen.strike, delta: r4(chosen.deltaAbs),
    mid: r2(chosen.mid), bid: chosen.bid, ask: chosen.ask, ...extra });
  if (chosen.spread == null) return reject('SPREAD_TOO_WIDE', { spread_pct: null });
  if (chosen.spread > ct.liquidity.max_spread_pct_of_mid) return reject('SPREAD_TOO_WIDE', { spread_pct: r4(chosen.spread) });
  if (chosen.oi == null) return reject('OI_TOO_LOW', { open_interest: null });
  if (chosen.oi < ct.liquidity.min_open_interest) return reject('OI_TOO_LOW', { open_interest: chosen.oi });
  if (chosen.volume == null) return reject('OPTION_VOLUME_TOO_LOW', { option_volume: null });
  if (chosen.volume < ct.liquidity.min_option_volume_today) return reject('OPTION_VOLUME_TOO_LOW', { option_volume: chosen.volume });
  if (chosen.mid < ct.premium_usd.min || chosen.mid > ct.premium_usd.max) {
    return reject('PREMIUM_OUT_OF_BAND', { premium_min: ct.premium_usd.min, premium_max: ct.premium_usd.max });
  }
  const ivRank = o.iv_rank == null ? null : o.iv_rank;
  if (ivRank != null) {
    if (ivRank > ct.iv.rank_reject_above) return reject('IV_RANK_TOO_HIGH', { iv_rank: r2(ivRank) });
  } else if (chosen.iv != null && chosen.iv > ct.iv.absolute_fallback_iv_reject) {
    return reject('IV_ABSOLUTE_REJECT', { iv: r4(chosen.iv), iv_basis: 'no_history_abs_fallback' });
  }
  if (chosen.impliedMove != null && chosen.requiredMove != null) {
    const mult = chosen.impliedMove / chosen.requiredMove;
    if (mult > ct.expected_move.min_multiple_of_required_structural_move) {
      return reject('EXPECTED_MOVE_ALREADY_PRICED', { implied_move: r2(chosen.impliedMove), required_structural_move: r2(chosen.requiredMove), multiple: r2(mult) });
    }
  } else {
    // data_quality.fail_closed: an unevaluated gate is a rejected gate. This is not a refusal to trade, it
    // is a statement that the screen metrics did not carry the pattern's pole, so the gate had no
    // denominator -- and the reason code says which input was missing rather than hiding the gap.
    return reject('NO_GREEKS', { needed: 'structural_move_pct from the screen metrics', implied_move: r2(chosen.impliedMove) });
  }
  if (o.earnings_date && o.earnings_days != null && o.earnings_days < P.screening.earnings_min_calendar_days) {
    return reject('EARNINGS_TOO_CLOSE', { earnings_date: o.earnings_date, days: o.earnings_days });
  }
  if (!o.earnings_date) return reject('EARNINGS_DATE_UNKNOWN', {});

  // Step 11: sizing. Every operand is a params key; the arithmetic is printed so it can be checked.
  const riskBudget = Math.min(eq * riskPct, eq * Math.max(0, sz.max_portfolio_heat_pct_of_equity - heat));
  const perContractRisk = chosen.mid * 100 * sz.stop_fraction_of_premium;
  let contracts = Math.floor(riskBudget / perContractRisk);
  if (contracts < sz.contracts.min) {
    return reject('CONTRACTS_BELOW_MINIMUM', { risk_budget_usd: r2(riskBudget), per_contract_risk_usd: r2(perContractRisk),
      affordable_contracts: contracts, contracts_min: sz.contracts.min });
  }
  contracts = Math.min(contracts, sz.contracts.max);
  const notional = chosen.mid * 100 * contracts;
  if (notional > sz.max_position_notional_pct_of_equity * eq) {
    return reject('EXPOSURE_CAP', { notional_usd: r2(notional), cap_usd: r2(sz.max_position_notional_pct_of_equity * eq) });
  }
  // G17's partial-fill guard, read from the section that publishes it. This operand stood as `sz.*` while the
  // key lives under `contract`, so it evaluated `contracts > undefined * volume` — `contracts > NaN`, which is
  // false forever. A gate that cannot fire is invisible: every case around it still passed. It is a backstop
  // rather than a routine reject, because with `sizing.contracts.max` at 10 and the volume floor at 200 the
  // comparison can only bind once the cap rises past one tenth of that floor — which is exactly the case the
  // selftest constructs, so a future widening of the cap meets a live gate instead of a dead one.
  if (chosen.volume != null && contracts > ct.max_order_qty_fraction_of_strike_volume * chosen.volume) {
    return reject('ORDER_SIZE_UNREALISTIC', { contracts, strike_volume: chosen.volume });
  }
  const riskR = perContractRisk * contracts;
  const fees = roundTripFees(contracts, chosen.mid, cfg.fees);
  const feePct = (fees / riskR) * 100;
  if (feePct > sz.max_fee_drag_pct_of_R) return reject('FEE_DRAG_TOO_HIGH', { est_fees_round_trip: fees, risk_R: r2(riskR), fee_pct_of_R: r4(feePct) });

  return {
    verdict: 'PASS', reason_code: 'CANDIDATE_PASS', symbol: c.symbol, side,
    contract: chosen.code, strike: chosen.strike, expiry, dte: chosen.dte,
    delta: r4(chosen.deltaAbs),
    bid: chosen.bid, ask: chosen.ask, premium_mid: r2(chosen.mid), spread_pct: r4(chosen.spread),
    open_interest: chosen.oi, option_volume: chosen.volume, iv: r4(chosen.iv),
    iv_basis: ivRank != null ? 'moomoo' : 'no_history_abs_fallback', iv_rank: ivRank,
    implied_move_to_expiry: r2(chosen.impliedMove), required_structural_move: r2(chosen.requiredMove),
    expected_move_multiple: r2(chosen.impliedMove / chosen.requiredMove),
    underlying_last: spot, earnings_date: o.earnings_date,
    contracts, premium_notional: r2(notional), risk_R: r2(riskR), risk_pct_equity: r4(riskR / eq),
    stop_premium: r2(chosen.mid * (1 - sz.stop_fraction_of_premium)),
    target1: r2(chosen.mid + perContractRisk), target2: r2(chosen.mid + 2 * perContractRisk),
    est_fees_round_trip: fees, fee_pct_of_R: r4(feePct),
    equity_at_approval: eq, regime: o.regime, risk_budget_usd: r2(riskBudget),
    per_contract_risk_usd: r2(perContractRisk), expiries_in_band_collapsed_to_one: collapsedExpiries,
    strikes_considered: greeked.length, metrics: c.metrics,
  };
}

/* ---------------------------------------------------------------- runner */

function loadJson(p, required) {
  if (!p) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
    if (required) { console.error(`unreadable input ${p}: ${e.message}`); process.exit(2); }
    return null;
  }
}

function main() {
  const params = readYaml(flag('params', path.join(ROOT, 'config/params.yaml')));
  const fees = readYaml(flag('rules', path.join(ROOT, 'config/challenge_rules.yaml'))).fees;
  const cfg = { params, fees };
  if (has('selftest')) return selftest(cfg);

  const screenPath = flag('screen');
  const chainDir = flag('chain-dir');
  const snapDir = flag('snap-dir', chainDir);
  if (!screenPath || !chainDir) {
    console.log('usage: --screen <screen_signals.json> --chain-dir <dir> [--snap-dir <dir>] [--side short|long|both] [--budget f] [--regime f] [--universe f] [--earnings f] [--out f] [--emit-candidates] [--selftest]');
    process.exit(2);
  }
  const screen = loadJson(screenPath, true);
  const rows = (screen.results || []).filter((x) => x.verdict === 'PASS');
  const want = flag('side', 'short');
  const pool = rows.filter((x) => want === 'both' || x.side === want);
  if (!pool.length) { console.error('SCREEN: no PASS rows for that side'); process.exit(2); }

  const budget = loadJson(flag('budget', path.join(ROOT, 'state/budget.json')), false) || {};
  const regimeDoc = loadJson(flag('regime', path.join(ROOT, 'state/regime.json')), false) || {};
  const universe = loadJson(flag('universe', path.join(ROOT, 'state/universe.json')), false);
  const earnings = loadJson(flag('earnings'), false);
  const spotMap = loadJson(flag('spot'), false) || {};
  const now = flag('now', new Date().toISOString());
  const regime = String(budget.regime || regimeDoc.regime || 'AMBER').toUpperCase();
  const advFloor = params.contract.liquidity.min_option_volume_today;

  const out = [];
  const bookDates = [];
  for (const r of pool) {
    const bare = r.symbol.replace(/^US\./, '');
    const chain = loadJson(path.join(chainDir, `${bare}.json`), false);
    const snap = loadJson(path.join(snapDir, `${bare}.snap.json`), false);
    const snapList = snapRows(snap);
    // snapRows returns the broker's own rows, not contractOf's shape — the date key is the raw one.
    for (const c of snapList) if (c.data_date) bookDates.push(String(c.data_date).slice(0, 10));
    if (!chain) { out.push({ verdict: 'REJECT', reason_code: 'NO_CHAIN', symbol: r.symbol, note: 'chain payload file absent' }); continue; }
    const uniRow = universe && (Array.isArray(universe.universe) ? universe.universe : universe.rows || []).find
      ? (Array.isArray(universe.universe) ? universe.universe : universe.rows || []).find((u) => String(u.symbol || u.code).endsWith(bare)) : null;
    const earn = earnings && (earnings[bare] || earnings[bare.toUpperCase()] || null);
    const rowSide = resolveSide(r, want);
    if (!rowSide) {
      out.push({ verdict: 'REJECT', reason_code: 'SIDE_UNSTATED', symbol: r.symbol,
        note: 'the screen row carries no side and --side both cannot invent one' });
      continue;
    }
    const days = earn && earn.date ? Math.round((Date.parse(`${earn.date}T00:00:00-05:00`) - Date.parse(now)) / 86400000) : null;
    out.push(selectOne({ symbol: r.symbol, chain, metrics: r.metrics }, snapList, cfg, {
      side: rowSide, now, regime, equity: num(budget.equity), heat_pct: num(budget.heat_pct) || 0,
      spot: num(spotMap[bare] != null ? spotMap[bare] : r.metrics && r.metrics.close),
      structuralMovePct: r.metrics && r.metrics.structural_move_pct,
      earnings_date: earn && earn.date ? earn.date : null, earnings_days: days,
    }));
  }

  const counts = {};
  for (const x of out) counts[x.reason_code] = (counts[x.reason_code] || 0) + 1;
  const passes = out.filter((x) => x.verdict === 'PASS');
  console.log(`L3 considered=${out.length} pass=${passes.length} adv_option_volume_floor=${advFloor} equity=${num(budget.equity)} regime=${regime} ${params.meta.revision}`);
  console.log(Object.entries(counts).map(([k, v]) => `${k}:${v}`).join('  '));
  const book = bookStaleness(bookDates, now);
  if (!book.known) console.log('NOTE no `data_date` on any snapshot row — the book this run measured is undated');
  else if (book.stale) console.log(`WARNING stale_book: snapshots are dated ${book.book_date}, the New York session is ${book.et_date}. The spread and option-volume gates measured the CLOSED book — this is an infrastructure result, not a market one.`);
  else console.log(`book_date=${book.book_date} matches the ${book.et_date} session`);
  for (const x of out) {
    if (x.verdict === 'PASS') {
      console.log(`PASS ${x.symbol} ${x.contract} k=${x.strike} dte=${x.dte} d=${x.delta} mid=$${x.premium_mid} sprd=${(x.spread_pct * 100).toFixed(1)}% oi=${x.open_interest} vol=${x.option_volume} n=${x.contracts} R=$${x.risk_R} fees=${x.est_fees_round_trip} (${x.fee_pct_of_R}% of R)`);
    } else {
      const bits = ['strike', 'closest', 'mid', 'open_interest', 'option_volume', 'spread_pct', 'iv', 'implied_move', 'risk_budget_usd', 'per_contract_risk_usd', 'affordable_contracts', 'notional_usd', 'earnings_date', 'days', 'expiry', 'snap_rows', 'candidates', 'strikes_considered', 'note', 'needed', 'dte_range']
        .filter((k) => x[k] != null && !(typeof x[k] === 'object'))
        .map((k) => `${k}=${x[k]}`);
      const close = x.closest ? ` closest{k=${x.closest.strike} d=${x.closest.delta} mid=${x.closest.mid}}` : '';
      console.log(`REJECT ${String(x.symbol).padEnd(9)} ${x.reason_code.padEnd(28)} ${bits.join(' ')}${close}`);
    }
  }
  const doc = { ts: now, params_revision: params.meta.revision, side: want, considered: out.length,
    passed: passes.length, histogram: counts, results: out };
  const op = flag('out');
  if (op) fs.writeFileSync(op, JSON.stringify(doc, null, 1));
  if (has('emit-candidates') && passes.length) {
    const cp = path.join(ROOT, 'state/candidates.jsonl');
    // Same defect as the L2 writer: meta.revision already carries the `params@` prefix, so interpolating it
    // under that literal emitted `params@params@0000008`, and the other three revisions were literals.
    const stamp = configVersion(ROOT);
    fs.appendFileSync(cp, passes.map((x) => JSON.stringify({
      ts: now, symbol: x.symbol, side: `${x.side === 'short' ? 'long_put' : 'long_call'}`, sleeve: 'base',
      contract: x.contract, strike: x.strike, expiry: x.expiry, dte: x.dte, delta: x.delta, iv: x.iv,
      premium_mid: x.premium_mid, open_interest: x.open_interest, option_volume: x.option_volume,
      underlying_last: x.underlying_last, adv20_bars_shares: x.metrics && x.metrics.adv20_bars_shares,
      breakdown_level: x.metrics && x.metrics.breakdown_level, trigger: x.metrics && x.metrics.trigger,
      contracts: x.contracts, risk_R: x.risk_R, est_fees_round_trip: x.est_fees_round_trip,
      entry_eligible: false, reason_code: 'CANDIDATE_PASS', thresholds_used: stamp,
    })).join('\n') + '\n');
    console.log(`emitted ${passes.length} candidate row(s) to state/candidates.jsonl (entry_eligible:false until audited)`);
  }
  process.exit(0);
}

/* ---------------------------------------------------------------- selftest */

function chain(list) { return { option_chain: Object.fromEntries(list.map((r, i) => [String(i), r])) }; }
function snaps(list) { return { data: { snapshot_list: list.map((r) => ({ ...r })) } }; }
function put(code, strike, expiry) {
  return { code, option_type: 'PUT', strike_price: strike, strike_time: expiry, option_standard_type: 'STANDARD' };
}
function quote(code, { bid, ask, delta, oi, volume, iv, expiryDistance }) {
  return { code, bid_price: bid, ask_price: ask, delta, option_open_interest: oi, option_implied_volatility: iv,
    volume, option_expiry_date_distance: expiryDistance, option_type: 'PUT' };
}

function selftest(cfg) {
  const P = cfg.params, ct = P.contract;
  const now = '2026-11-19T14:00:00-05:00';
  const base = { side: 'short', now, regime: 'AMBER', equity: 100000, heat_pct: 0, spot: 100,
    structuralMovePct: 0.10, earnings_date: '2027-02-03', earnings_days: 76 };
  const EXPIRY = '2026-12-18';
  const runWith = (c, rows, snapRowsIn, over = {}) => selectOne({ symbol: 'US.X', chain: chain(rows),
    metrics: { structural_move_pct: over.structuralMovePct === undefined ? base.structuralMovePct : over.structuralMovePct } },
    snapRows(snapRowsIn), c, { ...base, ...over });
  const run = (rows, snapRowsIn, over = {}) => runWith(cfg, rows, snapRowsIn, over);
  const ok = (name, cond, detail) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`); if (!cond) process.exitCode = 1; };

  // A clean, fully-quoted 0.65-delta put with 1200 OI: must pass and size from params, not from a guess.
  const good = put('US.X261218P100000', 100, EXPIRY);
  const gq = quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 });
  const r = run([good], [gq]);
  ok('clean contract passes', r.verdict === 'PASS', `${r.reason_code} mid=${r.premium_mid} n=${r.contracts} R=${r.risk_R}`);
  const perContract = 4.9 * 100 * P.sizing.stop_fraction_of_premium;
  const budget = Math.min(100000 * P.sizing.risk_per_trade_pct_of_equity.amber,
    100000 * (P.sizing.max_portfolio_heat_pct_of_equity - 0));
  ok('contracts = floor(budget / (mid*100*stop_fraction))', r.contracts === Math.max(P.sizing.contracts.min, Math.min(Math.floor(budget / perContract), P.sizing.contracts.max)),
    `budget=${budget} per_contract=${perContract.toFixed(2)} n=${r.contracts}`);
  // heat_pct is PERCENT POINTS (the budget's unit); the sizing caps are fractions. With the old subtraction a book
  // carrying 4% heat computed 0.12 - 4 < 0, clamped to 0, and every candidate died CONTRACTS_BELOW_MINIMUM — and
  // this file's only sizing case ran at heat 0, so nothing noticed. Same candidate, 4% heat: it must size exactly as at 0%.
  const warm = run([good], [gq], { heat_pct: 4 });
  ok('a book carrying 4% heat (percent points) sizes like a flat one while headroom remains', warm.verdict === 'PASS' && warm.contracts === r.contracts,
    `${warm.reason_code} n=${warm.contracts} flat n=${r.contracts}`);
  const full = run([good], [gq], { heat_pct: P.sizing.max_portfolio_heat_pct_of_equity * 100 });
  ok('a book at the heat ceiling has no headroom and is refused for it', full.verdict === 'REJECT' && full.reason_code === 'CONTRACTS_BELOW_MINIMUM',
    `${full.verdict} ${full.reason_code}`);
  ok('risk_R = contracts * mid * 100 * stop_fraction', Math.abs(r.risk_R - r.contracts * perContract) < 0.02, `risk_R=${r.risk_R}`);
  ok('stop_premium = mid * (1 - stop_fraction)', Math.abs(r.stop_premium - 4.9 * (1 - P.sizing.stop_fraction_of_premium)) < 0.011, `stop=${r.stop_premium}`);
  ok('max loss is the premium paid', Math.abs(r.premium_notional - r.contracts * 4.9 * 100) < 0.02);
  ok('delta is the unsigned band value and side carries the direction', r.side === 'short' && r.delta >= ct.delta.min && r.delta <= ct.delta.max, `delta=${r.delta} side=${r.side}`);
  ok('dte is inside the entry band', r.dte >= ct.dte.min_at_entry && r.dte <= ct.dte.max_at_entry, `dte=${r.dte}`);
  ok('fee drag is computed from challenge_rules, not a constant', r.est_fees_round_trip > 0 && r.fee_pct_of_R > 0 && r.fee_pct_of_R <= P.sizing.max_fee_drag_pct_of_R,
    `fees=${r.est_fees_round_trip} pct=${r.fee_pct_of_R}`);

  // The expected-move gate. It has to be able to fire, and its denominator must be the pattern's pole --
  // if the needed move were derived from the premium, every ATM leg would reject and the multiple would
  // move with the option price instead of staying fixed.
  const tightPattern = run([good], [gq], { structuralMovePct: 0.02 });
  ok('implied move over 1.5x the pole -> EXPECTED_MOVE_ALREADY_PRICED', tightPattern.reason_code === 'EXPECTED_MOVE_ALREADY_PRICED',
    `implied=${tightPattern.implied_move} required=${tightPattern.required_structural_move} mult=${tightPattern.multiple}`);
  const cheapMid = run([good], [quote('US.X261218P100000', { bid: 1.95, ask: 2.05, delta: -0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 })], { structuralMovePct: 0.02 });
  ok('the move gate does not move with the premium', cheapMid.reason_code === 'EXPECTED_MOVE_ALREADY_PRICED'
    && cheapMid.multiple === tightPattern.multiple && cheapMid.required_structural_move === tightPattern.required_structural_move,
    `mid $4.90 -> ${tightPattern.multiple}x, mid $2.00 -> ${cheapMid.multiple}x (required $${tightPattern.required_structural_move} both)`);
  const noPole = run([good], [gq], { structuralMovePct: null });
  ok('a screen that did not publish its pole fails closed', noPole.reason_code === 'NO_GREEKS' && /structural_move_pct/.test(String(noPole.needed)), noPole.reason_code);

  // Adversarial: each remaining control must refuse for its own reason, not by accident.
  const noGreeks = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok('missing delta -> NO_GREEKS', noGreeks.reason_code === 'NO_GREEKS', noGreeks.reason_code);
  const flatBook = run([good], [quote('US.X261218P100000', { bid: 0, ask: 0, delta: -0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok('zero bid/ask -> NO_GREEKS (no fabricated mid)', flatBook.reason_code === 'NO_GREEKS', flatBook.reason_code);
  const wide = run([good], [quote('US.X261218P100000', { bid: 4.0, ask: 6.0, delta: -0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok('spread over max -> SPREAD_TOO_WIDE', wide.reason_code === 'SPREAD_TOO_WIDE', `spread=${wide.spread_pct}`);
  const thinOi = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: ct.liquidity.min_open_interest - 1, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok('OI one under floor -> OI_TOO_LOW', thinOi.reason_code === 'OI_TOO_LOW', `oi=${thinOi.open_interest}`);
  const noVol = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: 1200, volume: ct.liquidity.min_option_volume_today - 1, iv: 40, expiryDistance: 29 })]);
  ok('today volume under floor -> OPTION_VOLUME_TOO_LOW', noVol.reason_code === 'OPTION_VOLUME_TOO_LOW', `volume=${noVol.option_volume}`);
  const hotIv = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: 1200, volume: 900, iv: ct.iv.absolute_fallback_iv_reject * 100 + 1, expiryDistance: 29 })]);
  ok('no IV history -> absolute fallback gate fires', hotIv.reason_code === 'IV_ABSOLUTE_REJECT' && hotIv.iv_rank == null, hotIv.reason_code);
  const priced = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: 1200, volume: 900, iv: 300, expiryDistance: 29 })]);
  ok('iv 300% would trip the absolute fallback before the move gate', priced.reason_code === 'IV_ABSOLUTE_REJECT', priced.reason_code);
  const cheap = run([good], [quote('US.X261218P100000', { bid: 0.299, ask: 0.301, delta: -0.65, oi: 5000, volume: 5000, iv: 40, expiryDistance: 29 })]);
  ok('mid under premium_usd.min -> PREMIUM_OUT_OF_BAND', cheap.reason_code === 'PREMIUM_OUT_OF_BAND', `mid=${cheap.mid ?? cheap.premium_mid}`);
  const rich = run([good], [quote('US.X261218P100000', { bid: 9.85, ask: 9.95, delta: -0.65, oi: 5000, volume: 5000, iv: 30, expiryDistance: 29 })]);
  ok('mid over premium_usd.max -> PREMIUM_OUT_OF_BAND', rich.reason_code === 'PREMIUM_OUT_OF_BAND');
  const otd = run([good], [quote('US.X261218P100000', { bid: 1.85, ask: 1.95, delta: -0.30, oi: 5000, volume: 5000, iv: 30, expiryDistance: 29 })]);
  ok('delta below band -> NO_STRIKE_IN_DELTA_BAND with the closest strike quoted', otd.reason_code === 'NO_STRIKE_IN_DELTA_BAND' && otd.closest && otd.closest.strike === 100, otd.reason_code);
  const wrongExpiry = run([put('US.X270116P100000', 100, '2027-01-16')], [quote('US.X270116P100000', { bid: 4.85, ask: 4.95, delta: -0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 58 })]);
  ok('expiry outside dte band -> NO_EXPIRY_IN_BAND', wrongExpiry.reason_code === 'NO_EXPIRY_IN_BAND', `range=${wrongExpiry.dte_range}`);
  const wrongSign = run([good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: 0.65, oi: 1200, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok('a PUT row whose delta is positive is a data contradiction, not a leg', wrongSign.reason_code === 'NUMBERS_DONT_RECONCILE', wrongSign.reason_code);
  const callOnly = run([{ ...put('US.X261218C100000', 100, EXPIRY), option_type: 'CALL' }], [gq]);
  ok('a call-only chain cannot screen a short side', callOnly.reason_code === 'NO_CHAIN', callOnly.reason_code);
  // The 19 Nov defect: an unlabelled screen row left `side` undefined, selectOne defaulted to 'short', and
  // a book of calls was judged against put quotes. The reject must name the missing input, not NO_GREEKS.
  const goodCall = { ...put('US.X261218C100000', 100, EXPIRY), option_type: 'CALL' };
  const cq = { ...gq, code: 'US.X261218C100000', option_type: 'CALL', delta: 0.65 };
  const longOk = run([goodCall], [cq], { side: 'long' });
  ok('a long side is judged on calls and passes', longOk.verdict === 'PASS' && longOk.contract === 'US.X261218C100000',
    longOk.reason_code);
  const crossedSide = run([goodCall], [gq], { side: 'long' });
  ok('calls quoted against put rows -> NO_GREEKS naming the unmatched count',
    crossedSide.reason_code === 'NO_GREEKS' && crossedSide.unmatched === 1, `unmatched=${crossedSide.unmatched}`);
  ok('an unlabelled row with --side both is SIDE_UNSTATED, never a silent put', resolveSide({}, 'both') === null);
  ok('--side long labels an unlabelled row', resolveSide({}, 'long') === 'long');
  ok("the row's own side beats the flag", resolveSide({ side: 'short' }, 'long') === 'short');
  const noChain = run([], []);
  ok('empty chain -> NO_CHAIN, never a silent zero', noChain.reason_code === 'NO_CHAIN', noChain.reason_code);
  const unknown = run([good], [gq], { earnings_date: null, earnings_days: null });
  ok('no earnings date -> EARNINGS_DATE_UNKNOWN (fail closed)', unknown.reason_code === 'EARNINGS_DATE_UNKNOWN', unknown.reason_code);
  const soon = run([good], [gq], { earnings_date: '2026-11-25', earnings_days: 6 });
  ok('earnings inside the floor -> EARNINGS_TOO_CLOSE', soon.reason_code === 'EARNINGS_TOO_CLOSE', `days=${soon.days}`);
  // Budget: one contract must NOT be affordable by fiat; the arithmetic decides.
  const tiny = run([good], [gq], { equity: 1000 });
  ok('risk budget too small for contracts.min -> CONTRACTS_BELOW_MINIMUM', tiny.reason_code === 'CONTRACTS_BELOW_MINIMUM',
    `budget=${tiny.risk_budget_usd} per=${tiny.per_contract_risk_usd}`);
  // G17, exercised at the only place it is reachable. At the shipped values the volume floor and the contract
  // cap make this comparison unable to bind (10 is never over a tenth of 200), so the cap is raised here --
  // that is the condition the backstop exists for, and the only way to learn whether its operand resolves.
  // Every case above passes whether this gate is live or a NaN, which is how the wrong section went unseen.
  const wideCap = { ...cfg, params: { ...P, sizing: { ...P.sizing, contracts: { ...P.sizing.contracts, max: 30 } } } };
  const crowd = runWith(wideCap, [good], [quote('US.X261218P100000', { bid: 4.85, ask: 4.95, delta: -0.65,
    oi: 1200, volume: ct.liquidity.min_option_volume_today, iv: 40, expiryDistance: 29 })], { equity: 2000000 });
  ok('order size over a tenth of the strike volume -> ORDER_SIZE_UNREALISTIC',
    crowd.reason_code === 'ORDER_SIZE_UNREALISTIC',
    `n=${crowd.contracts} strike_volume=${crowd.strike_volume} fraction=${ct.max_order_qty_fraction_of_strike_volume}`);
  // Half-dollar strike grid keeps a $0.01 strike contract out of the book.
  const odd = run([put('US.X261218P100001', 100.01, EXPIRY), good], [quote('US.X261218P100001', { bid: 4.85, ask: 4.95, delta: -0.66, oi: 900, volume: 900, iv: 40, expiryDistance: 29 }), gq]);
  ok('strike_rounding rejects a 0.01 strike grid', odd.contract === 'US.X261218P100000', `chose=${odd.contract}`);
  // Tie-break: two strikes straddling the target must resolve by on_tie_choose, not by array order.
  const tieCase = run([put('US.A', 99, EXPIRY), put('US.B', 101, EXPIRY)],
    [quote('US.A', { bid: 4.85, ask: 4.95, delta: -0.60, oi: 900, volume: 900, iv: 40, expiryDistance: 29 }),
     quote('US.B', { bid: 4.85, ask: 4.95, delta: -0.70, oi: 900, volume: 900, iv: 40, expiryDistance: 29 })]);
  ok(`delta tie -> ${ct.delta.on_tie_choose}`, tieCase.verdict === 'PASS' && tieCase.strike === (ct.delta.on_tie_choose === 'higher_strike' ? 101 : 99), `k=${tieCase.strike}`);

  // Book staleness. Every off-session snapshot row still carries a filled bid/ask, so without this the
  // spread gate reads as a market finding on 19 Nov's close (docs/runbook.md, 20 Nov L3 evidence).
  ok('stale book: a snapshot dated before the NY session is flagged',
    JSON.stringify(bookStaleness(['2026-11-19', '2026-11-19'], '2026-11-20T14:00:00.000Z'))
      === JSON.stringify({ book_date: '2026-11-19', et_date: '2026-11-20', stale: true, known: true }));
  ok('fresh book: same-date snapshots are not flagged',
    bookStaleness(['2026-11-20'], '2026-11-20T14:00:00.000Z').stale === false);
  // 04:00 UTC is 23:00 the previous ET evening: 19 Nov data is still the 19 Nov session, so no warning.
  ok('the comparison is the New York date, not the UTC date',
    bookStaleness(['2026-11-19'], '2026-11-20T04:00:00.000Z').stale === false,
    JSON.stringify(bookStaleness(['2026-11-19'], '2026-11-20T04:00:00.000Z')));
  ok('undated snapshots are reported as undated, never as fresh',
    bookStaleness([], '2026-11-20T14:00:00.000Z').known === false);
  ok('contractOf reads data_date', contractOf({ code: 'US.X', strike_price: 1, data_date: '2026-11-19' }).dataDate === '2026-11-19');

  if (process.exitCode) { console.log('SELFTEST FAIL'); process.exit(3); }
  console.log('SELFTEST OK');
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
