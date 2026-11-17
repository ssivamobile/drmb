#!/usr/bin/env node
/**
 * tools/bs.mjs — Black-Scholes implied volatility, delta and theta for a single-leg option.
 *
 * WHY THIS EXISTS
 * prompts/screening_agent.md enforces `params.yaml#contract.delta` and the IV gate. Moomoo usually
 * returns delta and implied_volatility on an option quote, but the probe (Q4a/Q4b) has to assume it
 * sometimes will not, and a candidate whose greeks we cannot see must not be traded on a guess. This
 * file is the documented fallback: derive them from the observable mid, the underlying price and the
 * time to expiry. If THIS also fails — no mid, no underlying price — the candidate is rejected with
 * NO_GREEKS rather than waved through. Fail-closed beats approximate.
 *
 * WHAT IT IS NOT
 * European closed-form on a flat risk-free rate with no dividend handling beyond a continuous yield
 * argument. Equity options are American and Moomoo's own IV already embeds the exchange's own
 * assumptions, so whenever the broker supplies an IV, USE THE BROKER'S. This number is a substitute
 * for a missing field, never an override of a present one. Expect a few volatility points of error
 * near expiry and on deep-ITM contracts, where the early-exercise premium shows up as inflated IV.
 *
 * USAGE
 *   node tools/bs.mjs --type call --underlying 600.40 --strike 605 --price 12.02 --dte 32
 *   node tools/bs.mjs --type put --underlying 600.40 --strike 590 --price 11.10 --dte 32 --rate 0.04
 *   echo '{"type":"call","underlying":600.4,"strike":605,"price":12.02,"dte":32}' | node tools/bs.mjs
 *
 * EXIT 0 = solved. 1 = inputs unusable or IV not bracketed (caller must reject the candidate).
 */

import { readFileSync } from 'node:fs';

/* Standard normal CDF, Abramowitz & Stegun 7.1.26. ~5e-8 absolute error, which is four orders of
   magnitude tighter than the IV tolerance we care about. */
function normCdf(x) {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.2316419 * ax);
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const pdf = Math.exp(-ax * ax / 2) / Math.sqrt(2 * Math.PI);
  return sign === 1 ? 1 - pdf * poly : pdf * poly;
}

function normPdf(x) { return Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI); }

/** Prices, then returns the greeks at the supplied sigma. */
function bs(type, S, K, T, r, sigma, q) {
  const sqT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + (sigma * sigma) / 2) * T) / (sigma * sqT);
  const d2 = d1 - sigma * sqT;
  const disc = Math.exp(-r * T);
  const adj = Math.exp(-q * T);
  if (type === 'call') {
    const price = S * adj * normCdf(d1) - K * disc * normCdf(d2);
    return {
      price,
      delta: adj * normCdf(d1),
      gamma: adj * normPdf(d1) / (S * sigma * sqT),
      vega: S * adj * sqT * normPdf(d1) / 100,
      theta: (-(S * adj * normPdf(d1) * sigma) / (2 * sqT) - r * K * disc * normCdf(d2)
              + q * S * adj * normCdf(d1)) / 365,
    };
  }
  const price = K * disc * normCdf(-d2) - S * adj * normCdf(-d1);
  return {
    price,
    delta: -adj * normCdf(-d1),
    gamma: adj * normPdf(d1) / (S * sigma * sqT),
    vega: S * adj * sqT * normPdf(d1) / 100,
    theta: (-(S * adj * normPdf(d1) * sigma) / (2 * sqT) + r * K * disc * normCdf(-d2)
            - q * S * adj * normCdf(-d1)) / 365,
  };
}

/**
 * Implied vol by bisection. Chosen over Newton-Raphson on purpose: near expiry or deep ITM the vega
 * collapses and Newton's derivative step explodes or divides by zero. Bisection is slower, cannot
 * diverge, and 80 iterations is microseconds. A trading system should prefer the method that cannot
 * hand back a wild number.
 */
function impliedVol(type, S, K, T, r, marketPrice, q) {
  let lo = 0.0001;
  let hi = 5;
  const at = (s) => bs(type, S, K, T, r, s, q).price;
  const pLo = at(lo);
  const pHi = at(hi);
  // Intrinsic floor: a price below intrinsic means a stale or bad quote, not a low volatility.
  const intrinsic = type === 'call'
    ? Math.max(0, S * Math.exp(-q * T) - K * Math.exp(-r * T))
    : Math.max(0, K * Math.exp(-r * T) - S * Math.exp(-q * T));
  if (marketPrice <= 0 || marketPrice < intrinsic * 0.98) {
    return { ok: false, why: `price ${marketPrice} at or below intrinsic ${intrinsic.toFixed(4)} — stale or bad quote` };
  }
  if (pLo > marketPrice) return { ok: false, why: `price below the zero-vol floor (${pLo.toFixed(4)}) — check T, r and strike` };
  if (pHi < marketPrice) return { ok: false, why: `price above the sigma=5.0 cap (${pHi.toFixed(4)}) — not solvable here` };
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (at(mid) < marketPrice) lo = mid; else hi = mid;
    if (hi - lo < 1e-7) break;
  }
  const sigma = (lo + hi) / 2;
  return { ok: true, sigma, residual: at(sigma) - marketPrice };
}

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`--${key} needs a value`);
    out[key] = next;
    i += 1;
  }
  return out;
}

function num(v, name) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got ${JSON.stringify(v)}`);
  return n;
}

function main() {
  const raw = process.argv.slice(2);
  let flags = raw.length ? parseFlags(raw) : {};
  if (!raw.length) {
    // Piped JSON is accepted because agents call this from inside a shell pipeline far more often
    // than a human types it by hand.
    flags = JSON.parse(readFileSync(0, 'utf8'));
  }
  const type = String(flags.type ?? 'call').toLowerCase();
  if (type !== 'call' && type !== 'put') throw new Error(`--type must be call or put, got ${type}`);

  const dte = num(flags.dte ?? flags.DTE, 'dte');
  if (dte <= 0) throw new Error(`--dte must be > 0 (got ${dte}); an expired contract has no volatility to solve for`);
  const S = num(flags.underlying, 'underlying');
  const K = num(flags.strike, 'strike');
  const marketPrice = num(flags.price ?? flags.mid, 'price');
  const r = flags.rate === undefined ? 0.04 : num(flags.rate, 'rate');
  const q = flags.divYield === undefined ? 0 : num(flags.divYield, 'divYield');
  const T = dte / 365;

  const solved = impliedVol(type, S, K, T, r, marketPrice, q);
  if (!solved.ok) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      // The caller's contract: an unsolvable greek is a REJECTION, never a zero.
      reason_code: 'NO_GREEKS',
      why: solved.why,
      inputs: { type, S, K, dte, marketPrice, r, q },
    }, null, 2)}\n`);
    return 1;
  }
  const g = bs(type, S, K, T, r, solved.sigma, q);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    type, underlying: S, strike: K, dte,
    market_price: round(marketPrice, 4),
    model_price: round(g.price, 4),
    implied_volatility: round(solved.sigma, 6),
    iv_percentile_note: 'single-name IV only; params.yaml#contract.iv.rank_reject_above needs the '
      + '52-week history from state/iv_cache.jsonl. If that file holds fewer than '
      + 'contract.iv.fallback_min_history_observations rows for this symbol, use the absolute IV '
      + 'fallback (contract.iv.absolute_fallback_iv_reject) and record iv_basis here. No number is '
      + 'restated in this string on purpose: this script once said 60 where params said 120.',
    iv_basis: 'black_scholes_fallback',
    delta: round(g.delta, 4),
    gamma: round(g.gamma, 6),
    vega: round(g.vega, 4),
    theta_per_day: round(g.theta, 4),
    // Breakeven move expressed the way the screening gate consumes it.
    required_move_pct: round((type === 'call'
      ? (K + marketPrice - S) / S
      : (S + marketPrice - K) / S) * 100, 3),
    residual: round(solved.residual, 6),
    caveat: 'European approximation. Prefer the broker\'s own delta/IV whenever the quote supplies them.',
  }, null, 2)}\n`);
  return 0;
}

function round(x, dp) { const f = 10 ** dp; return Math.round(x * f) / f; }

try {
  process.exitCode = main();
} catch (e) {
  process.stdout.write(`${JSON.stringify({ ok: false, reason_code: 'NO_GREEKS', error: e.message }, null, 2)}\n`);
  process.exitCode = 1;
}
