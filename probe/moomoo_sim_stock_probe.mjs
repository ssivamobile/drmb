#!/usr/bin/env node
/**
 * moomoo_sim_stock_probe.mjs — bounded capability test for US SHARES on the authorized paper-testing account.
 *
 * WHY THIS EXISTS
 * The strategy lane is options, and its gate is options-only by design. The stock lane exists for one
 * purpose the options lane cannot serve: proving the transport and book mechanics — limit buy, fill
 * confirmation, confirmed holding, flatten, fee reconciliation — on something whose price is readable
 * without a chain. It is NOT a strategy entry: it sets no stop and no target, it does not call
 * stockRisk/evaluateStockEntry, and it can never route an order through scripts/preflight_order.mjs.
 *
 * TWO FACTS THIS PROBE TESTS INSTEAD OF ASSUMING
 *   1. `--market US` on `sim` commands reaches the same paper account the pin names for options
 *      (`config/schedule.json -> paper_account`, market_id 100). docs/mcp_surface.md says market_id 100
 *      covers US shares and options; the CLI spelling for that market is a separate question, settled
 *      here by comparing funds and positions with the pinned account before any order exists.
 *   2. `sim order buy|sell` on a stock symbol is accepted and returns an order id. The option probe has
 *      already established this for US_OPTION; it says nothing about shares.
 *
 * SAFETY (mirrors moomoo_sim_option_probe.mjs, with stock-specific caps)
 *   - Read stages run by default. A mutation needs --execute AND DRMB_PROBE_AUTHORIZE=PAPER_OK AND a
 *     typed confirmation code AND a live execution lease (DRMB_RUN_ID / DRMB_LEASE_TOKEN /
 *     DRMB_RUNTIME_STATE checked through scripts/cloud_state.sh lease-check).
 *   - Shares are capped by params.capability_probe.stock_lifecycle.max_shares and
 *     max_notional_usd; the price is a fresh quoted ask/bid, never a computed tick.
 *   - `--market` is pinned to US and `--account` to the non-competition paper account; omitting either is refused
 *     rather than defaulted (the CLI would otherwise use HK and the first sim account).
 *   - It is structurally incapable of reset/refill: any argv token matching reset|refill|recharge|restore
 *     is refused before the process is spawned (challenge rule G24).
 *
 * USAGE
 *   node probe/moomoo_sim_stock_probe.mjs --symbol US.SPY                  # read-only
 *   node probe/moomoo_sim_stock_probe.mjs --symbol US.SPY --execute --yes  # after DRMB_PROBE_AUTHORIZE=PAPER_OK
 *
 * EXIT CODES
 *   0  every asked question answered (a clean "no" is an answer)
 *   1  safety abort or incomplete round trip; read probe/out/<run>/call_log.json
 *   2  submission rejected by the broker
 *   3  environment problem (CLI missing, auth failed, market closed, market hypothesis wrong)
 */

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PARAMS = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', join(ROOT, 'config', 'params.yaml')], { encoding: 'utf8' }));
const RULES = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', join(ROOT, 'config', 'challenge_rules.yaml')], { encoding: 'utf8' }));
const CASH_FLOOR_USD = RULES.limits?.find((r) => r.id === 'G21')?.internal_cash_floor_usd;
if (!Number.isFinite(CASH_FLOOR_USD)) throw new Error('challenge_rules G21 internal_cash_floor_usd missing');
const PIN = JSON.parse(readFileSync(join(ROOT, 'config', 'schedule.json'), 'utf8')).paper_account;
const POLICY = PARAMS.capability_probe.stock_lifecycle;
if (PIN?.account_id !== '2037813' || PIN.account_kind !== 'SIMULATE'
    || Number(PIN.account_type) !== 1 || PIN.market_id !== 100) {
  throw new Error('paper account policy must pin non-competition SIMULATE 2037813/type 1/market 100');
}
if (!Number.isInteger(POLICY?.max_shares) || !Number.isFinite(POLICY?.max_notional_usd)) throw new Error('capability_probe.stock_lifecycle caps missing from params');

// The CLI's market label for US shares. Verified in stage 2, never assumed: if `sim position --market US`
// does not resolve to an account that looks like the pinned one, the probe stops before quoting a price.
export const STOCK_MARKET = 'US';

const DEFAULTS = { symbol: null, shares: 1, account: PIN.account_id, holdSeconds: 0, execute: false, yes: false,
  keep: false, outDir: null, timeoutMs: 30_000 };
const FLAGS_WITH_VALUES = new Set(['symbol', 'shares', 'account', 'hold-seconds', 'out', 'timeout']);
const FLAGS_BOOLEAN = new Set(['execute', 'yes', 'keep', 'help']);

export function parseArgs(argv) {
  const cfg = { ...DEFAULTS };
  const unknown = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) { unknown.push(raw); continue; }
    const body = raw.slice(2);
    let k = body;
    let v;
    const eq = body.indexOf('=');
    if (eq >= 0) { k = body.slice(0, eq); v = body.slice(eq + 1); }
    else if (FLAGS_WITH_VALUES.has(k)) {
      v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${k} requires a value`);
      i += 1;
    }
    if (!FLAGS_WITH_VALUES.has(k) && !FLAGS_BOOLEAN.has(k)) { unknown.push(raw); continue; }
    switch (k) {
      case 'symbol': cfg.symbol = String(v || '').toUpperCase(); break;
      case 'shares': cfg.shares = Number(v); break;
      case 'account': cfg.account = v; break;
      case 'hold-seconds': cfg.holdSeconds = Number(v); break;
      case 'out': cfg.outDir = v; break;
      case 'timeout': cfg.timeoutMs = Number(v); break;
      case 'execute': cfg.execute = true; break;
      case 'yes': cfg.yes = true; break;
      case 'keep': cfg.keep = true; break;
      case 'help': cfg.help = true; break;
      default: unknown.push(raw);
    }
  }
  if (unknown.length) throw new Error(`unknown argument(s): ${unknown.join(' ')}`);
  if (cfg.account !== PIN.account_id) throw new Error(`account restricted to ${PIN.account_id}`);
  if (!/^US\.[A-Z][A-Z0-9.\-=]{0,9}$/.test(cfg.symbol ?? '')) throw new Error('--symbol must look like US.AAPL / US.SPY');
  if (!Number.isInteger(cfg.shares) || cfg.shares < 1) throw new Error('--shares must be a positive integer');
  if (!Number.isFinite(cfg.holdSeconds) || cfg.holdSeconds < 0 || cfg.holdSeconds > POLICY.max_hold_seconds) {
    throw new Error(`--hold-seconds must be between 0 and ${POLICY.max_hold_seconds}`);
  }
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs < 5000) throw new Error('--timeout must be >= 5000ms');
  if (cfg.execute && cfg.keep) throw new Error('--keep cannot accompany --execute: a capability test that leaves a position open is not bounded');
  return cfg;
}

/** Price and size checks that need the book. Exported so probe/selftest.sh can prove them without a broker. */
export function stockLimit(fields, side) {
  const { bid, ask } = fields ?? {};
  if (![bid, ask].every((n) => typeof n === 'number' && Number.isFinite(n)) || bid <= 0 || ask <= bid) throw new Error('INVALID_BOOK');
  return side === 'buy' ? ask : bid;
}

export function assertCapable(shares, price) {
  if (!Number.isInteger(shares) || shares < 1) throw new Error('INVALID_SHARES');
  if (!(price > 0)) throw new Error('INVALID_PRICE');
  if (shares > POLICY.max_shares) throw new Error(`CAP_SHARES: ${shares} > ${POLICY.max_shares}`);
  const notional = shares * price;
  if (notional > POLICY.max_notional_usd) throw new Error(`CAP_NOTIONAL: ${notional.toFixed(2)} > ${POLICY.max_notional_usd}`);
  return { shares, price, notional };
}

const READ_ONLY = new Set(['version', 'check', 'market-state', 'trading-days', 'quote', 'snapshot', 'order-book']);
const ALLOWED_ROOTS = new Set([...READ_ONLY, 'sim', 'auth', '--help']);
class ProhibitedCommand extends Error {}
class SafetyAbort extends Error {}

export function assertSafeArgv(args, { mutating }) {
  const flagValue = (name) => {
    const values = args.flatMap((arg, i) => arg === name ? [args[i + 1]] : arg.startsWith(`${name}=`) ? [arg.slice(name.length + 1)] : []);
    return values.length === 1 && typeof values[0] === 'string' && values[0] && !values[0].startsWith('--') ? values[0] : null;
  };
  if (args.some((t) => /reset|refill|recharge|restore|revive/i.test(String(t)))) throw new ProhibitedCommand('rule G24: reset/refill is disqualification');
  const root = args[0];
  if (!ALLOWED_ROOTS.has(root)) throw new ProhibitedCommand(`${root} is outside the permitted command set`);
  if (root === 'auth' && args[1] !== 'status') throw new ProhibitedCommand('only auth status is permitted');
  if (root === 'sim') {
    const op = args[1];
    const mutation = op === 'order' && ['buy', 'sell', 'cancel'].includes(args[2]);
    if (!mutation) {
      const read = op === 'position'
        || (op === 'account' && ['list', 'funds'].includes(args[2]))
        || (op === 'order' && ['list', 'history', 'max-qty'].includes(args[2]));
      if (!read && !args.includes('--help')) throw new ProhibitedCommand('unsupported paper command');
    }
    if (mutation && !mutating) throw new ProhibitedCommand('paper order mutation requires mutating authorization');
    const discovery = args.length === 3 && op === 'account' && args[2] === 'list';
    if (!discovery && !args.includes('--help') && flagValue('--account') !== PIN.account_id) {
      throw new ProhibitedCommand(`account restricted to ${PIN.account_id}; missing --account or foreign account`);
    }
    // The only permitted US_OPTION call is the read-only position cross-check that proves both market
    // labels reach the same account. Mutations are never exempted, so no order can leave market US.
    const optionCrossCheck = !mutating && op === 'position' && flagValue('--market') === 'US_OPTION';
    if (op !== 'account' && !args.includes('--help') && !optionCrossCheck && flagValue('--market') !== STOCK_MARKET) {
      throw new ProhibitedCommand(`market restricted to ${STOCK_MARKET}; missing --market or another market`);
    }
  }
  if (mutating) {
    if (root !== 'sim' || args[1] !== 'order' || !['buy', 'sell', 'cancel'].includes(args[2])) throw new ProhibitedCommand('mutating calls must be sim order buy|sell|cancel');
    if (args[2] !== 'cancel') {
      if (flagValue('--type') !== 'limit') throw new ProhibitedCommand('mutating call must be a limit order');
      if (!flagValue('--text')) throw new ProhibitedCommand('mutating call must carry the correlation key in --text');
    }
  }
  return { unknown: false };
}

const num = (v) => { if (typeof v === 'number') return v; const n = Number(String(v ?? '').replace(/[$,%]/g, '')); return Number.isFinite(n) ? n : null; };
const pick = (obj, names) => { for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null) return { key: n, value: obj[n] }; return { key: null, value: undefined }; };
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeJson(text) {
  if (!text) return null;
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const start = t.search(/[[{]/);
  if (start < 0) return null;
  for (let end = t.length; end > start; end--) {
    const slice = t.slice(start, end);
    if (!/[\]}]$/.test(slice)) continue;
    try { return JSON.parse(slice); } catch { /* keep shrinking */ }
  }
  return null;
}

/** First array found under the envelopes this CLI uses, at a bounded depth. */
export function rows(payload, depth = 0) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object' || depth > 4) return [];
  for (const key of ['orders', 'positions', 'snapshot_list', 'data', 'result', 'list', 'items']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  for (const v of Object.values(payload)) {
    const found = rows(v, depth + 1);
    if (found.length) return found;
  }
  return [];
}

/**
 * Best bid/ask across every venue level the CLI returns. `order-book --num 1` answers one level per
 * exchange (observed: NASDAQ and ARCA for US.AAPL), so requiring a single book refused a live quote.
 * The timestamp is the oldest venue level: freshness is judged by the stalest part of the merged book.
 */
export function bestBook(payload) {
  const row = rows(payload).find((r) => Array.isArray(r?.books) && r.books.length);
  if (!row) return null;
  const levels = row.books.filter((l) => Array.isArray(l.bid_list) && l.bid_list.length && Array.isArray(l.ask_list) && l.ask_list.length);
  if (!levels.length) return null;
  const bids = levels.flatMap((l) => l.bid_list.map((x) => num(x.price))).filter((n) => Number.isFinite(n) && n > 0);
  const asks = levels.flatMap((l) => l.ask_list.map((x) => num(x.price))).filter((n) => Number.isFinite(n) && n > 0);
  if (!bids.length || !asks.length) return null;
  const times = levels.map((l) => num(l.exchange_data_time_ms)).filter((n) => Number.isFinite(n) && n > 0);
  return { symbol: String(pick(row, ['code', 'symbol']).value ?? ''), bid: Math.max(...bids), ask: Math.min(...asks),
    bookAt: times.length ? Math.min(...times) : null, venues: levels.length };
}

async function moomoo(args, { mutating = false, timeoutMs = 30_000 } = {}) {
  assertSafeArgv(args, { mutating });
  const full = [...args, '--format', 'json'];
  const t0 = Date.now();
  return await new Promise((done) => {
    const child = spawn('moomoo', full, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); done({ spawnError: e.message, stdout: '', stderr: '', code: -1, ms: Date.now() - t0, killed: false, argv: full }); });
    child.on('close', (code) => { clearTimeout(timer); done({ spawnError: null, stdout: out, stderr: err, code, ms: Date.now() - t0, killed, argv: full }); });
  }).then((r) => ({ ...r, json: safeJson(r.stdout) }));
}

class Probe {
  constructor(cfg) {
    this.cfg = cfg;
    this.findings = [];
    this.calls = [];
    this.dir = cfg.outDir ?? join(ROOT, 'probe', 'out', `stock-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    mkdirSync(this.dir, { recursive: true });
  }

  note(id, question, verdict, evidence, next) {
    this.findings.push({ id, question, verdict, evidence, next_action: next });
    log(`  ${{ PASS: '✓', FAIL: '✗', UNKNOWN: '?', INFO: '·' }[verdict] ?? '·'} ${id} ${question} -> ${verdict}${next ? `\n      ↳ ${next}` : ''}`);
  }

  async call(label, args, opts = {}) {
    if (opts.mutating) {
      const { DRMB_RUN_ID: holder, DRMB_LEASE_TOKEN: token, DRMB_RUNTIME_STATE: state } = process.env;
      if (!holder || !token || !state?.startsWith('/')) throw new SafetyAbort('EXECUTION_LEASE: probe requires its own active lease');
      try {
        execFileSync('bash', [join(ROOT, 'scripts', 'cloud_state.sh'), 'lease-check', holder, token], {
          env: { ...process.env, DRMB_SRC: ROOT, DRMB_STATE: state }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
      } catch { throw new SafetyAbort('EXECUTION_LEASE: ownership unverified; no mutation submitted'); }
    }
    const r = await moomoo(args, opts);
    this.calls.push({ label, argv: r.argv, code: r.code, ms: r.ms, killed: r.killed, spawnError: r.spawnError,
      stdoutHead: (r.stdout || '').slice(0, 4000), stderrHead: (r.stderr || '').slice(0, 2000) });
    if (r.spawnError || r.code !== 0 || r.killed) {
      console.error(`[probe] ${label}: exit=${r.code}${r.spawnError ? ` spawn=${r.spawnError}` : ''}${r.killed ? ' (timeout)' : ''} ${(r.stderr || '').split('\n')[0] || ''}`);
    }
    return { ok: !r.spawnError && r.code === 0 && !r.killed, ...r };
  }

  async stageEnvironment() {
    log('\n[0] ENVIRONMENT');
    const v = await this.call('version', ['version']);
    if (!v.ok && v.spawnError?.includes('ENOENT')) {
      this.note('S0a', 'moomoo CLI installed?', 'FAIL', v.spawnError, 'install the CLI per docs/runbook.md step 1b');
      return false;
    }
    this.note('S0a', 'moomoo CLI installed?', v.ok ? 'PASS' : 'FAIL', (v.stdout || v.stderr || '').trim().split('\n')[0]);
    const au = await this.call('auth status', ['auth', 'status']);
    this.note('S0b', 'OAuth token valid', au.ok ? 'PASS' : 'FAIL', au.json ?? (au.stderr || '').slice(0, 200), au.ok ? undefined : 'run `moomoo auth login`');
    return v.ok && au.ok;
  }

  /** The market hypothesis: `sim position --market US` must behave like the pinned account. */
  async stageMarket(pin, existingPositions) {
    log('\n[1] MARKET HYPOTHESIS (`sim position --market US`)');
    const funds = await this.call('funds', ['sim', 'account', 'funds', '--account', PIN.account_id]);
    const pos = await this.call('positions US', ['sim', 'position', '--account', PIN.account_id, '--market', STOCK_MARKET]);
    const ok = funds.ok && pos.ok;
    this.note('S1a', '`sim` accepts --market US for the pinned account', ok ? 'PASS' : 'FAIL',
      { funds: funds.json ?? (funds.stderr || '').slice(0, 200), positions: pos.json ?? (pos.stderr || '').slice(0, 200) },
      ok ? undefined : 'STOP: the stock market label differs from the option one; do not submit anything until it is settled');
    if (!ok) return { ok: false };
    const stockRows = rows(pos.json);
    this.note('S1b', 'Stock book agrees with the option book for the same account', stockRows.length === existingPositions ? 'PASS' : 'UNKNOWN',
      { stock_market_positions: stockRows.length, pinned_account_positions: existingPositions });
    return { ok: true, funds: funds.json };
  }

  async stageQuote() {
    log('\n[2] QUOTE AND DEPTH');
    const snap = await this.call('snapshot', ['snapshot', this.cfg.symbol]);
    const bookRes = await this.call('order-book', ['order-book', this.cfg.symbol, '--num', '1']);
    const ms = await this.call('market-state', ['market-state', this.cfg.symbol]);
    const row = rows(snap.json).find((r) => String(pick(r, ['code', 'symbol']).value ?? '') === this.cfg.symbol);
    const book = bestBook(bookRes.json);
    if (!row || !book) {
      this.note('S2a', 'Two-sided depth readable', 'FAIL', { snapshot: !!row, book: !!book }, 'STOP: no price is quoted from an incomplete book');
      return null;
    }
    const bid = book.bid, ask = book.ask;
    const fields = { symbol: this.cfg.symbol, bid, ask, last: num(pick(row, ['last_price', 'last']).value),
      bookAt: book.bookAt, quoteAt: num(pick(row, ['update_time']).value), venues: book.venues };
    const fresh = (ts) => typeof ts === 'number' && Date.now() - ts <= PARAMS.data_quality.max_quote_age_seconds * 1000;
    const usable = bid > 0 && ask > bid && fields.last >= bid && fields.last < ask && fresh(fields.bookAt);
    this.note('S2a', 'Two-sided depth readable and inside the freshness ceiling', usable ? 'PASS' : 'FAIL',
      { ...fields, max_quote_age_seconds: PARAMS.data_quality.max_quote_age_seconds }, usable ? undefined : 'STOP: stale, crossed or last-outside-book quote');
    this.note('S2b', 'Session state', ms.ok ? 'PASS' : 'UNKNOWN', ms.json ?? (ms.stderr || '').slice(0, 200));
    return usable ? fields : null;
  }

  async stageMaxQty(price) {
    const r = await this.call('max-qty', ['sim', 'order', 'max-qty', this.cfg.symbol, '--account', PIN.account_id,
      '--market', STOCK_MARKET, '--type', 'limit', '--price', String(price)]);
    const maxBuy = r.ok ? num(pick(r.json ?? {}, ['max_buy_qty', 'max_qty', 'max_buy_qty_round_lot']).value) : null;
    this.note('S3a', 'Broker reports a buyable size', maxBuy !== null ? 'PASS' : 'UNKNOWN', { max_buy_qty: maxBuy, json: r.ok ? undefined : (r.stderr || '').slice(0, 200) });
    return maxBuy;
  }

  async positions() {
    const r = await this.call('positions', ['sim', 'position', '--account', PIN.account_id, '--market', STOCK_MARKET]);
    if (!r.ok) throw new SafetyAbort('positions unreadable; no further mutation');
    return rows(r.json);
  }

  async poll(orderId, qty) {
    const deadline = Date.now() + 90_000;
    let status = '', filled = 0;
    while (Date.now() < deadline) {
      const list = await this.call('poll', ['sim', 'order', 'list', '--account', PIN.account_id, '--market', STOCK_MARKET]);
      if (!list.ok) throw new SafetyAbort(`order ${orderId} state unreadable; reconcile before any further mutation`);
      const order = rows(list.json).find((r) => String(pick(r, ['order_id', 'orderId']).value) === orderId);
      if (order) {
        status = String(pick(order, ['order_status', 'status', 'state']).value ?? '');
        filled = num(pick(order, ['filled_quantity', 'filled_qty', 'traded_qty', 'cum_qty', 'cum_quantity']).value) ?? 0;
        if (filled === qty || status === '5' || /cancel|reject|fail|fill|completed/i.test(status)) break;
      }
      await sleep(3000);
    }
    return { status, filled };
  }

  async stageRoundTrip(fields, accountFunds) {
    log('\n[4] BUY → CONFIRM HOLDING → FLATTEN → FLAT');
    if (process.env.DRMB_PROBE_AUTHORIZE !== 'PAPER_OK') throw new SafetyAbort('env DRMB_PROBE_AUTHORIZE!=PAPER_OK (a flag and an env var must both agree)');
    const price = stockLimit(fields, 'buy');
    const { shares: qty, notional } = assertCapable(this.cfg.shares, price);
    const maxBuy = await this.stageMaxQty(price);
    if (maxBuy !== null && maxBuy < qty) throw new SafetyAbort(`broker allows ${maxBuy} < ${qty} shares at this price`);
    if (accountFunds) {
      const cash = num(pick(accountFunds, ['cash', 'available_cash', 'cash_balance', 'balance', 'funds']).value);
      if (cash !== null && cash - notional < CASH_FLOOR_USD) throw new SafetyAbort(`CASH_FLOOR: ${cash} - ${notional} < ${CASH_FLOOR_USD}`);
    }
    const code = `STOCK-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    log(`\n  submit: BUY ${qty} ${this.cfg.symbol} @ limit ${price} (notional ${notional.toFixed(2)}), flatten at the bid after ${this.cfg.holdSeconds}s`);
    if (!this.cfg.yes) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((r) => rl.question(`\nType ${code} to submit (anything else aborts): `, r));
      rl.close();
      if (answer.trim() !== code) throw new SafetyAbort('confirmation code mismatch');
    }
    const open = await this.call('buy', ['sim', 'order', 'buy', this.cfg.symbol, String(qty), '--account', PIN.account_id,
      '--market', STOCK_MARKET, '--type', 'limit', '--price', String(price), '--session', 'RTH', '--text', `${code}-O`], { mutating: true });
    const orderId = String(pick(open.json ?? {}, ['order_id', 'orderId']).value ?? '');
    if (!open.ok || !orderId || orderId === '0') {
      this.note('S4a', 'BUY accepted', 'FAIL', { exit: open.code, stderr: (open.stderr || '').slice(0, 300), json: open.json },
        'do not retry: reconcile the account before diagnosing');
      return { ok: false, exitCode: 2 };
    }
    this.note('S4a', 'BUY accepted', 'PASS', { order_id: orderId });

    let entry = await this.poll(orderId, qty);
    if (entry.filled !== qty && entry.status !== '5') {
      const cancel = await this.call('cancel unfilled entry', ['sim', 'order', 'cancel', orderId, '--account', PIN.account_id, '--market', STOCK_MARKET], { mutating: true });
      entry = await this.poll(orderId, qty);
      this.note('S4cleanup', 'Entry reconciled after cancellation', cancel.ok && entry.status === '5' ? 'INFO' : 'UNKNOWN', { cancel_requested: cancel.ok, entry });
    }
    this.note('S4b', 'Entry filled', entry.filled === qty ? 'PASS' : 'FAIL', entry);
    if (entry.filled !== qty) return { ok: false, orderId, exitCode: 1 };

    const held = await this.positions();
    const mine = held.filter((r) => String(pick(r, ['symbol', 'code']).value ?? '').replace(/^US\./, '') === this.cfg.symbol.replace(/^US\./, ''));
    const holding = mine.length === 1 ? num(pick(mine[0], ['qty', 'quantity', 'position_qty']).value) : null;
    const sellable = mine.length === 1 ? num(pick(mine[0], ['can_sell_qty', 'available_qty']).value) : null;
    const confirmed = holding === qty && (sellable === null || sellable >= qty);
    this.note('S4c', 'Holding confirmed in the book of record', confirmed ? 'PASS' : 'FAIL', { holding, sellable });
    if (!confirmed) return { ok: false, orderId, exitCode: 1 };

    for (let t = 0; t < this.cfg.holdSeconds; t += 5) {
      await sleep(5000);
      const q = await this.call('hold mark', ['order-book', this.cfg.symbol, '--num', '1']);
      const mark = bestBook(q.json);
      if (mark) log(`    mark t+${t + 5}s bid=${mark.bid}`);
    }

    const exitQuote = await this.call('exit book', ['order-book', this.cfg.symbol, '--num', '1']);
    const exitBook = bestBook(exitQuote.json);
    const exitFields = exitBook ? { bid: exitBook.bid, ask: exitBook.ask } : null;
    const closePrice = stockLimit(exitFields, 'sell');
    const close = await this.call('sell', ['sim', 'order', 'sell', this.cfg.symbol, String(qty), '--account', PIN.account_id,
      '--market', STOCK_MARKET, '--type', 'limit', '--price', String(closePrice), '--session', 'RTH', '--text', `${code}-C`], { mutating: true });
    const closeId = String(pick(close.json ?? {}, ['order_id', 'orderId']).value ?? '');
    if (!close.ok || !closeId || closeId === '0') {
      this.note('S4d', 'SELL accepted', 'FAIL', { order_id: closeId, stderr: (close.stderr || '').slice(0, 300), json: close.json },
        'POSITION MAY REMAIN OPEN: reconcile and flatten by hand; do not resubmit blindly');
      return { ok: false, orderId, closeId, exitCode: 1 };
    }
    this.note('S4d', 'SELL accepted', 'PASS', { order_id: closeId });
    const exit = await this.poll(closeId, qty);
    const after = await this.positions();
    const remaining = after.filter((r) => num(pick(r, ['qty', 'quantity', 'position_qty']).value) > 0);
    this.note('S4e', 'Flat after the close', exit.filled === qty && remaining.length === 0 ? 'PASS' : 'FAIL', { exit, remaining: remaining.length });

    const now = Date.now() * 1000;
    const hist = await this.call('history for fees', ['sim', 'order', 'history', '--account', PIN.account_id, '--market', STOCK_MARKET,
      '--start', String(now - 3_600_000_000), '--end', String(now), '--page-size', '50']);
    const feeRows = hist.ok ? rows(hist.json).filter((r) => String(pick(r, ['text', 'remark']).value ?? '').startsWith(`${code}-`)) : [];
    const fees = feeRows.reduce((sum, r) => sum + (num(pick(r, ['fee', 'total_fee', 'commission']).value) ?? 0), 0);
    this.note('S4f', 'Round-trip fees readable from order history', feeRows.length === 2 && fees > 0 ? 'PASS' : 'UNKNOWN',
      { matched_orders: feeRows.length, fees_sum: fees },
      feeRows.length === 2 ? undefined : 'fee field name/shape unconfirmed; read probe/out/*/call_log.json before modelling stock fees');
    return { ok: exit.filled === qty && remaining.length === 0, orderId, closeId, exitCode: 0 };
  }

  async run() {
    if (!(await this.stageEnvironment())) return { ok: false, exitCode: 3 };
    const pinPositions = rows((await this.call('positions pinned', ['sim', 'position', '--account', PIN.account_id, '--market', 'US_OPTION'])).json);
    const market = await this.stageMarket(PIN, pinPositions.length);
    if (!market.ok) return { ok: false, exitCode: 3 };
    const fields = await this.stageQuote();
    if (!fields) return { ok: false, exitCode: 3 };
    if (!this.cfg.execute) {
      await this.stageMaxQty(stockLimit(fields, 'buy'));
      this.note('S5', 'Read-only pass complete', 'PASS', { symbol: this.cfg.symbol }, 'mutating stages need --execute AND DRMB_PROBE_AUTHORIZE=PAPER_OK');
      return { ok: true, exitCode: 0 };
    }
    return await this.stageRoundTrip(fields, market.funds);
  }

  finish(result) {
    writeFileSync(join(this.dir, 'findings.json'), JSON.stringify({ run: this.dir, at: new Date().toISOString(), result, findings: this.findings }, null, 2));
    writeFileSync(join(this.dir, 'call_log.json'), JSON.stringify(this.calls, null, 2));
    log(`\n  artifacts: ${this.dir}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    let probe = null;
    try {
      const cfg = parseArgs(process.argv.slice(2));
      if (cfg.help) { log('usage: node probe/moomoo_sim_stock_probe.mjs --symbol US.SPY [--shares 1] [--execute --yes] [--hold-seconds 0]'); return; }
      probe = new Probe(cfg);
      const result = await probe.run();
      probe.finish(result);
      process.exitCode = result.exitCode;
    } catch (e) {
      if (probe) probe.finish({ ok: false, error: e.message });
      console.error(`[probe] ${e.message}`);
      process.exitCode = e instanceof ProhibitedCommand || e instanceof SafetyAbort ? 1 : 1;
    }
  })();
}
