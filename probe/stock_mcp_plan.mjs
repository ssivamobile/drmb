#!/usr/bin/env node
/**
 * stock_mcp_plan.mjs — bounded stock capability order planner for the MCP transport.
 *
 * WHY THIS EXISTS
 * The CLI probe (probe/moomoo_sim_stock_probe.mjs) cannot place the round trip: its OAuth token carries
 * quote scope only. The MCP connector is the sanctioned trading transport, and `sim_trade_input_order`
 * is in scope. This module turns an observed book plus a request into the exact `sim_trade_input_order`
 * arguments, or refuses with a reason. The caller submits the printed object verbatim — no hand-assembled
 * order arguments, same rule the options gate enforces.
 *
 * WHAT IT DOES NOT DO
 * It does not place orders, read the broker, set stops or targets, or reach scripts/preflight_order.mjs
 * (which is options-only by design). It is a capability test: prove limit buy -> fill -> confirmed
 * holding -> flatten -> flat, on a fixed small size.
 *
 * USAGE
 *   node probe/stock_mcp_plan.mjs --symbol US.SPY --side buy --shares 1 --book book.json
 *   node probe/stock_mcp_plan.mjs --symbol US.SPY --side sell --shares 1 --held 1 --sellable 1 --book book.json
 *
 * The book file is a saved `quote_order_book` payload. Exit 0 prints {"args":{...},"checks":{...}};
 * exit 1 prints the refusal reason on stderr.
 */

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const yaml = (name) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', join(ROOT, 'config', `${name}.yaml`)], { encoding: 'utf8' }));
const PARAMS = yaml('params');
const RULES = yaml('challenge_rules');
const PIN = JSON.parse(readFileSync(join(ROOT, 'config', 'schedule.json'), 'utf8')).paper_account;
if (PIN?.account_id !== '2037813' || PIN.account_kind !== 'SIMULATE'
    || Number(PIN.account_type) !== 1 || PIN.market_id !== 100) {
  throw new Error('paper account policy must pin non-competition SIMULATE 2037813/type 1/market 100');
}
const POLICY = PARAMS.capability_probe.stock_lifecycle;
const FRESH_MS = PARAMS.data_quality.max_quote_age_seconds * 1000;
const CASH_FLOOR_USD = RULES.limits.find((r) => r.id === 'G21')?.internal_cash_floor_usd;
const ENTRY_WINDOW = RULES.limits.find((r) => r.id === 'G16')?.internal_entry_window_et;

const etHHMM = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
const clock = (s) => String(s ?? '').replace(/_ET$/, '');

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const fail = (reason) => { throw new Error(reason); };

/** Same book rule as the CLI probe: best bid/ask across venues, freshness judged by the oldest level. */
export function bestBook(payload) {
  const row = (Array.isArray(payload) ? payload : []).find((r) => Array.isArray(r?.books) && r.books.length);
  if (!row) return null;
  const levels = row.books.filter((l) => Array.isArray(l.bid_list) && l.bid_list.length && Array.isArray(l.ask_list) && l.ask_list.length);
  const price = (x) => Number(String(x?.price ?? '').replace(/[$,]/g, ''));
  const bids = levels.flatMap((l) => l.bid_list.map(price)).filter((n) => finite(n) && n > 0);
  const asks = levels.flatMap((l) => l.ask_list.map(price)).filter((n) => finite(n) && n > 0);
  if (!bids.length || !asks.length) return null;
  const times = levels.map((l) => Number(l.exchange_data_time_ms)).filter((n) => finite(n) && n > 0);
  return { symbol: String(row.code ?? ''), bid: Math.max(...bids), ask: Math.min(...asks),
    book_at_ms: times.length ? Math.min(...times) : null, venues: levels.length };
}

/**
 * The single decision point. Every refusal names the control it enforces so a failing run can be read
 * without guessing which check fired.
 */
export function planStockOrder(request, book, now = Date.now()) {
  const r = request ?? {};
  if (r.account_id !== PIN.account_id) fail('NOT_SIMULATE_ACCOUNT');
  if (r.market !== PIN.market_id) fail('WRONG_MARKET_ID');
  if (PIN.account_kind !== 'SIMULATE') fail('NOT_SIMULATE_ACCOUNT');
  if (!/^US\.[A-Z]{1,6}(\.[A-Z])?$/.test(r.symbol ?? '')) fail('NOT_STOCK');
  if (r.side !== 'buy' && r.side !== 'sell') fail('INVALID_SIDE');
  if (!Number.isInteger(r.shares) || r.shares < 1) fail('INVALID_SHARES');
  if (r.shares > POLICY.max_shares) fail(`CAP_SHARES: ${r.shares} > ${POLICY.max_shares}`);
  // Session before book, and entry-side only: the window is a property of the request, so a test refused
  // here needs no live quote to explain itself, and a stale book can never mask an out-of-session order.
  // The SELL leg is exempt on purpose — it is the leg that closes the test position, and a capability
  // check that can open at 15:44 but is refused at 15:46 has manufactured the exact risk it measures.
  if (r.side === 'buy') {
    if (!finite(now)) fail('INVALID_CLOCK');
    if (!ENTRY_WINDOW?.start || !ENTRY_WINDOW?.end) fail('SESSION_WINDOW_UNCONFIGURED');
    const hhmm = etHHMM(now);
    if (hhmm < clock(ENTRY_WINDOW.start) || hhmm > clock(ENTRY_WINDOW.end)) {
      fail(`OUT_OF_SESSION: ${hhmm} ET is outside the G16 internal entry window ${ENTRY_WINDOW.start}-${ENTRY_WINDOW.end}`);
    }
  }
  if (!finite(now)) fail('INVALID_CLOCK');
  if (!book) fail('NO_TWO_SIDED_BOOK');
  if (book.symbol && book.symbol !== r.symbol) fail('QUOTE_SYMBOL_MISMATCH');
  if (![book.bid, book.ask].every(finite) || book.bid <= 0 || book.ask <= book.bid) fail('INVALID_BOOK');
  if (!finite(book.book_at_ms) || now - book.book_at_ms > FRESH_MS || book.book_at_ms > now) fail('STALE_BOOK');

  const price = r.side === 'buy' ? book.ask : book.bid;
  const notional = r.shares * price;
  if (notional > POLICY.max_notional_usd) fail(`CAP_NOTIONAL: ${notional.toFixed(2)} > ${POLICY.max_notional_usd}`);
  if (r.side === 'sell') {
    if (!Number.isInteger(r.held) || r.held !== r.shares) fail('HOLDING_MISMATCH');
    if (!Number.isInteger(r.sellable) || r.sellable < r.shares) fail('NOT_SELLABLE');
  } else {
    if (!finite(CASH_FLOOR_USD)) fail('CASH_FLOOR_UNCONFIGURED');
    if (finite(r.cash) && r.cash - notional < CASH_FLOOR_USD) fail('CASH_FLOOR');
  }
  const text = String(r.text ?? '');
  if (!text || Buffer.byteLength(text, 'utf8') > 100) fail('TEXT_REQUIRED_OR_TOO_LONG');
  if (/reset|refill|recharge|restore|revive/i.test(`${r.symbol} ${text}`)) fail('G24_RESET_WORDING');

  return {
    args: {
      acc_id: PIN.account_id,
      market: PIN.market_id,
      symbol: r.symbol,
      order_type: 1,                    // limit only: a market order has no price to bound
      order_side: r.side === 'buy' ? 1 : 2,
      qty: String(r.shares),
      price: price.toFixed(2),
      order_trade_time_type: 1,         // RTH only
      text,
    },
    checks: { side: r.side, price, notional, book_at_ms: book.book_at_ms, age_ms: now - book.book_at_ms,
      venues: book.venues, max_shares: POLICY.max_shares, max_notional_usd: POLICY.max_notional_usd,
      cash_floor_usd: CASH_FLOOR_USD },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
    const bookPayload = JSON.parse(readFileSync(flag('book') ?? '', 'utf8'));
    const request = { account_id: PIN.account_id, market: PIN.market_id, symbol: String(flag('symbol') ?? '').toUpperCase(),
      side: flag('side'), shares: Number(flag('shares')), held: Number(flag('held') ?? NaN), sellable: Number(flag('sellable') ?? NaN),
      cash: flag('cash') === undefined ? undefined : Number(flag('cash')), text: flag('text') };
    console.log(JSON.stringify(planStockOrder(request, bestBook(bookPayload)), null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
