#!/usr/bin/env node
/**
 * moomoo_sim_option_probe.mjs — Day-1 capability probe for the DRMB challenge system.
 *
 * WHY THIS EXISTS
 * The entire strategy (config/params.yaml#contract, #sizing, #exits) assumes the authorized paper-testing
 * PAPER account can buy and sell single-leg US options through the `moomoo` CLI. The published
 * docs support that assumption but do not prove it: `moomoo-sim-trading` is documented as
 * "paper STOCK accounts", `moomoo-grid-strategy` is explicitly out of scope for options, and the
 * CLI's own `sim order` help text says `--market US_OPTION` is a valid value without documenting
 * whether the sim backend routes it. This probe turns that assumption into a measurement before
 * four agent prompts, a risk engine and eleven schedules are built on top of it.
 *
 * THREE FACTS TAKEN FROM THE CLI SOURCE THAT SHAPE THIS FILE
 *   1. `moomoo sim order ...` is NOT behind the CLI's dry-run gate. Live `order` and `crypto order`
 *      preview and demand `--execute <code>`; sim commands submit immediately. So THIS script
 *      implements its own two-of-two authorization plus a typed confirmation code.
 *   2. Omitting `--account` makes the CLI silently use the FIRST simulated account. Every mutating
 *      call here passes `--account` explicitly, resolved and asserted beforehand.
 *   3. Omitting `--market` makes the CLI default to HK. Every call passes `--market US_OPTION`.
 *
 * SAFETY
 *   - Read stages run by default. Mutating stages need --execute AND DRMB_PROBE_AUTHORIZE=PAPER_OK
 *     AND a typed confirmation code, and are additionally capped at 1 contract under a premium
 *     ceiling, priced at a fresh ask within the configured spread and slippage bounds.
 *   - It is structurally incapable of touching a live account: `moomoo()` refuses any argv whose
 *     first token is not in the allowlist, and `order` / `crypto` / `auth logout` / anything
 *     resembling a reset or refill are not in it.
 *   - It never calls a reset/restore/refill endpoint (challenge rule G24 = disqualification).
 *
 * USAGE
 *   node probe/moomoo_sim_option_probe.mjs                      # read-only: Q0a-Q5a answered, Q6/Q7 left UNKNOWN
 *   node probe/moomoo_sim_option_probe.mjs --underlying=US.SPY
 *   node probe/moomoo_sim_option_probe.mjs --execute            # full round trip, asks for confirmation
 *   node probe/moomoo_sim_option_probe.mjs --execute --yes      # unattended (agent-driven) after env var
 *
 * EXIT CODES  (a definitive negative is a SUCCESSFUL probe run — it saves a week of building)
 *   0  every asked question answered
 *   1  safety abort or incomplete round trip; read the call log before repeating
 *   2  probe submission rejected; the broker response determines the reason
 *   3  environment problem (CLI missing, auth failed, market closed)
 */

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const PARAMS = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', join(ROOT, 'config', 'params.yaml')], { encoding: 'utf8' }));
const PAPER_ACCOUNT = JSON.parse(readFileSync(join(ROOT, 'config', 'schedule.json'), 'utf8')).paper_account;
if (PAPER_ACCOUNT?.account_id !== '2037813' || PAPER_ACCOUNT.account_kind !== 'SIMULATE'
    || Number(PAPER_ACCOUNT.account_type) !== 1 || PAPER_ACCOUNT.market_id !== 100) {
  throw new Error('paper account policy must pin non-competition SIMULATE 2037813/type 1/market 100');
}

/* ------------------------------------------------------------------ config */

const DEFAULTS = {
  underlying: 'US.SPY',
  dteMin: 21,
  dteMax: 45,
  deltaMin: 0.55,
  deltaMax: 0.75,
  maxPremium: PARAMS.capability_probe.max_option_premium_usd,
  probeQty: PARAMS.capability_probe.max_option_contracts,
  account: PAPER_ACCOUNT.account_id,
  accountMustMatch: null, // regex the account label must satisfy, e.g. 'paper|sim'
  outDir: null,
  execute: false,
  yes: false,
  timeoutMs: 30_000,
};

const FLAGS_WITH_VALUES = new Set(['underlying', 'dte-min', 'dte-max', 'delta-min', 'delta-max',
  'max-premium', 'account', 'account-must-match', 'out', 'timeout']);
const FLAGS_BOOLEAN = new Set(['execute', 'yes', 'help']);

export function parseArgs(argv) {
  const cfg = { ...DEFAULTS, outDir: null };
  const unknown = [];
  // Accept both --key=value and --key value. Rejecting the second form is the kind of sharp edge
  // that gets a safety flag typed wrong under time pressure.
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) { unknown.push(raw); continue; }
    const body = raw.slice(2);
    let k = body;
    let v;
    const eq = body.indexOf('=');
    if (eq >= 0) {
      k = body.slice(0, eq);
      v = body.slice(eq + 1);
    } else if (FLAGS_WITH_VALUES.has(k)) {
      v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${k} requires a value`);
      i += 1;
    }
    if (!FLAGS_WITH_VALUES.has(k) && !FLAGS_BOOLEAN.has(k)) { unknown.push(raw); continue; }
    switch (k) {
      case 'underlying': cfg.underlying = String(v || '').toUpperCase(); break;
      case 'dte-min': cfg.dteMin = Number(v); break;
      case 'dte-max': cfg.dteMax = Number(v); break;
      case 'delta-min': cfg.deltaMin = Number(v); break;
      case 'delta-max': cfg.deltaMax = Number(v); break;
      case 'max-premium': cfg.maxPremium = Number(v); break;
      case 'account': cfg.account = v; break;
      case 'account-must-match': cfg.accountMustMatch = v; break;
      case 'out': cfg.outDir = v; break;
      case 'timeout': cfg.timeoutMs = Number(v); break;
      case 'execute': cfg.execute = true; break;
      case 'yes': cfg.yes = true; break;
      case 'help': cfg.help = true; break;
      default: unknown.push(raw);
    }
  }
  if (unknown.length) throw new Error(`unknown argument(s): ${unknown.join(' ')}`);
  if (cfg.account !== PAPER_ACCOUNT.account_id) throw new Error(`account restricted to ${PAPER_ACCOUNT.account_id}`);
  if (!/^US\.[A-Z][A-Z0-9.\-=]{0,9}$/.test(cfg.underlying)) {
    throw new Error(`--underlying must look like US.AAPL / US.SPY, got ${cfg.underlying}`);
  }
  if (!Number.isFinite(cfg.maxPremium) || cfg.maxPremium <= 0) throw new Error('--max-premium must be finite and positive');
  if (![cfg.dteMin, cfg.dteMax].every(Number.isInteger) || cfg.dteMin <= 0 || cfg.dteMax < cfg.dteMin) throw new Error('invalid DTE band');
  if (![cfg.deltaMin, cfg.deltaMax].every(Number.isFinite) || cfg.deltaMin < 0 || cfg.deltaMax > 1 || cfg.deltaMax < cfg.deltaMin) throw new Error('invalid delta band');
  cfg.probeQty = 1;
  return cfg;
}

/* --------------------------------------------------------------- utilities */

const log = (...a) => console.log(...a);
const warn = (...a) => console.error('[probe]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every outbound call is funnelled through here.
 *  The set below was read off the CLI source (quote_rest.go `init()`), which registers a spec as a root
 *  command ONLY IF it is not claimed by one of the 15 aggregate commands. So `option-data`, `capital`,
 *  `broker`, `plate`, `search`… are callable and their flat constituents are NOT — for the reader who
 *  wants the wrong form to check against: `moomoo plate-stock` (citation-check:ignore) is not a command
 *  even though specs.go lists it, because `plate --view stocks`
 *  swallowed it. Anything that could place a live order is absent by construction.
 */
const READ_ONLY_COMMANDS = new Set(['version', 'check', 'search', 'market-state', 'trading-days',
  'quote', 'snapshot', 'basicinfo', 'kline', 'capital', 'option-data', 'order-book', 'broker', 'company',
  'corporate-actions', 'economic-calendar', 'financials', 'plate', 'research', 'shareholders',
  'short', 'valuation', 'watchlist', 'option', 'stock-screen', 'option-screen']);
const MANAGED_COMMANDS = new Set(['sim', 'auth', '--help']);
const ALLOWED_ROOT_COMMANDS = new Set([...READ_ONLY_COMMANDS, ...MANAGED_COMMANDS]);

class ProhibitedCommand extends Error {}

export function assertSafeArgv(args, { mutating }) {
  const root = args[0];
  const flagValue = (name) => {
    const values = args.flatMap((arg, i) => arg === name ? [args[i + 1]] : arg.startsWith(`${name}=`) ? [arg.slice(name.length + 1)] : []);
    return values.length === 1 && typeof values[0] === 'string' && values[0] && !values[0].startsWith('--') ? values[0] : null;
  };
  if (args.some((t) => /reset|refill|recharge|restore|revive/i.test(String(t)))) throw new ProhibitedCommand('rule G24: reset/refill is disqualification');
  if (!ALLOWED_ROOT_COMMANDS.has(root)) throw new ProhibitedCommand(`${root} is outside the permitted command set`);
  if (root === '--help' && args.length !== 1) throw new ProhibitedCommand('root help must have no other arguments');
  if (root === 'auth' && args[1] !== 'status') throw new ProhibitedCommand(`only 'auth status' is permitted, got ${args.join(' ')}`);
  if (root === 'sim') {
    const mutation = args[1] === 'order' && ['buy', 'sell', 'cancel'].includes(args[2]);
    const orderHelp = args.length === 4 && args[1] === 'order' && args[3] === '--help';
    if (mutation && !mutating && !orderHelp) throw new ProhibitedCommand('paper order mutation requires mutating authorization');
    const read = args[1] === 'position'
      || (args[1] === 'account' && ['list', 'funds'].includes(args[2]))
      || (args[1] === 'order' && ['list', 'history', 'max-qty'].includes(args[2]));
    if (!mutation && !read && !args.includes('--help')) throw new ProhibitedCommand('unsupported paper command');
    const discovery = args.length === 3 && args[1] === 'account' && args[2] === 'list';
    const help = args[args.length - 1] === '--help' && args.length <= 4;
    if (!discovery && !help && flagValue('--account') !== PAPER_ACCOUNT.account_id) throw new ProhibitedCommand(`account restricted to ${PAPER_ACCOUNT.account_id}; missing --account or foreign account`);
  }
  if (mutating) {
    if (root !== 'sim' || args[1] !== 'order') throw new ProhibitedCommand('mutating calls must be `sim order ...`');
    if (!flagValue('--account')) throw new ProhibitedCommand('mutating call missing --account (CLI would use the FIRST sim account)');
    if (flagValue('--market') !== 'US_OPTION') throw new ProhibitedCommand('mutating call missing --market US_OPTION (CLI would default to HK)');
    if (!['buy', 'sell', 'cancel'].includes(args[2])) throw new ProhibitedCommand('unsupported paper order mutation');
    if (args[2] !== 'cancel') {
      if (flagValue('--type') !== 'limit') throw new ProhibitedCommand('mutating call must be a limit order');
      if (!flagValue('--text')) throw new ProhibitedCommand('mutating call must carry the correlation key in --text');
    }
  }
  return { unknown: false };
}

// Mutated by stageSurface once the CLI has told us whether it takes --format at all.
let FORMAT_ARGS = ['--format', 'json'];

async function moomoo(args, { mutating = false, timeoutMs = 30_000, raw = false } = {}) {
  assertSafeArgv(args, { mutating });
  // `--format json` is appended to every call except the ones that must see the CLI's own words. Q0d
  // proves the flag is real and empties FORMAT_ARGS if it is not — better one honest FAIL than twenty
  // calls that all die on "unknown flag" and read as a dead broker. `raw` is for the help-text calls
  // (Q0d-Q0f): asking the help renderer for JSON is how you end up parsing a document that no longer
  // contains the text you are asserting about.
  const full = raw || !FORMAT_ARGS.length ? [...args] : [...args, ...FORMAT_ARGS];
  const t0 = Date.now();
  const res = await new Promise((done) => {
    const child = spawn('moomoo', full, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); done({ spawnError: e.message, stdout: '', stderr: '', code: -1, ms: Date.now() - t0, killed: false, argv: full }); });
    child.on('close', (code) => { clearTimeout(timer); done({ spawnError: null, stdout: out, stderr: err, code, ms: Date.now() - t0, killed, argv: full }); });
  });
  res.json = safeJson(res.stdout);
  return res;
}

/** The CLI can prepend non-JSON lines; take the outermost JSON value it contains. */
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

function unwrap(payload) {
  // CLI wraps REST results in various envelopes; find the first array/object that carries data.
  if (payload == null) return { data: null, envelope: null };
  for (const path of [['data'], ['data', 'data'], ['result'], ['data', 'result'], []]) {
    let cur = payload;
    for (const k of path) cur = cur?.[k];
    if (cur == null) continue;
    if (Array.isArray(cur)) return { data: cur, envelope: path.join('.') || 'root' };
    if (typeof cur === 'object') {
      for (const k of ['option_chain', 'accounts', 'orders', 'positions', 'items', 'list', 'rows', 'data']) {
        if (Array.isArray(cur[k])) return { data: cur[k], envelope: `${path.join('.')}.${k}` };
      }
    }
  }
  return { data: payload, envelope: 'raw' };
}

function brokerRows(payload, kind) {
  const rows = unwrap(payload).data;
  if (Array.isArray(rows) && rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return rows;
  // The real CLI returns {} for an empty paper position or order list.
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0) return [];
  if (kind === 'order' && payload && Object.keys(payload).length === 1
      && payload.pagination?.has_more === false && payload.pagination.next_key === '0'
      && Object.keys(payload.pagination).every((key) => ['has_more', 'next_key'].includes(key))) return [];
  throw new SafetyAbort(`unrecognized ${kind} response; do not assume an empty book`);
}

function pick(obj, names) {
  for (const n of names) {
    const hit = deepFind(obj, n);
    if (hit !== undefined) return { key: n, value: hit };
  }
  return { key: null, value: undefined };
}

function deepFind(obj, key, depth = 0) {
  if (obj == null || depth > 6) return undefined;
  if (typeof obj !== 'object') return undefined;
  if (!Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Array.isArray(obj) ? obj : Object.values(obj)) {
    const hit = deepFind(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Field inventory for a response: every key name at any depth, arrays sampled to 5 elements.
 *  The probe's job is discovery, so this must not silently miss a field that only row 3 has. */
function collectKeys(obj, depth = 0, into = new Set()) {
  if (obj == null || depth > 5 || typeof obj !== 'object') return into;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 5)) collectKeys(item, depth + 1, into);
    return into;
  }
  for (const [k, v] of Object.entries(obj)) { into.add(k); collectKeys(v, depth + 1, into); }
  return into;
}

const num = (v) => { if (!['number', 'string'].includes(typeof v) || String(v).trim() === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

function daysUntil(dateStr) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.round((d.getTime() - Date.now()) / 86_400_000);
}


function probeLimit(bid, ask) {
  if (bid == null || ask == null || bid <= 0 || ask < bid) return null;
  return ask;
}

export function executionLimit(fields, cfg, side, now = Date.now()) {
  if (!['buy', 'sell'].includes(side)) throw new SafetyAbort('INVALID_SIDE');
  const bid = num(fields?.bid), ask = num(fields?.ask);
  if (!(bid > 0 && ask >= bid)) throw new SafetyAbort('INVALID_BOOK');
  const ageLimit = PARAMS.data_quality.max_quote_age_seconds * 1000;
  const fresh = ts => Number.isFinite(ts) && ts <= now && now - ts <= ageLimit;
  if (!fresh(fields.bookAt)) throw new SafetyAbort('STALE_BOOK');
  // Exits do not inherit entry liquidity, premium or last-trade gates.
  if (side === 'sell') return bid;
  if (!fresh(fields.quoteAt)) throw new SafetyAbort('STALE_QUOTE');
  const cap = PARAMS.capability_probe.max_option_premium_usd;
  if (!(cfg.maxPremium > 0 && cfg.maxPremium <= cap && ask <= cfg.maxPremium)) throw new SafetyAbort('PREMIUM_CEILING');
  const mid = (bid + ask) / 2;
  if ((ask - bid) / mid > PARAMS.contract.liquidity.max_spread_pct_of_mid) throw new SafetyAbort('SPREAD_LIMIT');
  if (ask > mid * (1 + PARAMS.execution.max_slippage_pct_of_recorded_mid)) throw new SafetyAbort('SLIPPAGE_LIMIT');
  const last = num(fields.last);
  if (!(last > 0)) throw new SafetyAbort('INVALID_LAST');
  if (last < bid || last > ask || ask <= last) throw new SafetyAbort('NO_QUEUE_PRICE');
  return ask;
}

// Terminal means "cannot still fill". Only two things are evidenced, both from order 3115831 on
// 18 Nov 2026: status 5 after `sim order cancel`, and cum_qty equal to qty. Everything else — an
// unknown integer, a missing field, a string status — counts as live and blocks the probe, because
// the precondition exists to stop a submission landing on top of an order nobody is watching.
export function isTerminalOrderRow(row) {
  const status = String(pick(row, ['status', 'order_status', 'state']).value ?? '');
  if (status === '5') return true;
  const cum = num(pick(row, ['cum_qty', 'filled_quantity', 'filled_qty', 'traded_qty']).value);
  const qty = num(pick(row, ['qty', 'quantity']).value);
  return cum != null && qty != null && qty > 0 && cum === qty;
}

const SNAPSHOT_CANDIDATES_MAX = 20;

export function chainCandidates(rows, underlying, cfg) {
  return rows
    .map((r) => ({
      code: String(pick(r, ['code', 'option_symbol']).value ?? ''),
      type: String(pick(r, ['option_type', 'type']).value ?? '').toLowerCase(),
      strike: num(pick(r, ['strike_price', 'strike']).value),
      expiry: String(pick(r, ['strike_time', 'expiry_date', 'exptime']).value ?? '').slice(0, 10),
      standard: pick(r, ['option_standard_type']).value,
    }))
    .filter((r) => r.code && r.strike && r.expiry && r.type === 'call' && r.standard === 'STANDARD')
    .map((r) => ({ ...r, dte: daysUntil(r.expiry) }))
    .filter((r) => r.dte != null && r.dte >= cfg.dteMin && r.dte <= cfg.dteMax)
    // A call costs at least its intrinsic value, so strikes deeper than the ceiling cannot be quoted under it.
    .filter((r) => r.strike > underlying - cfg.maxPremium && r.strike <= underlying * 1.02)
    .sort((a, b) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30) || Math.abs(a.strike - underlying) - Math.abs(b.strike - underlying))
    .slice(0, SNAPSHOT_CANDIDATES_MAX);
}

export function selectContract(cands, snapshotRows, cfg) {
  const byCode = new Map(snapshotRows.map((r) => [String(pick(r, ['code', 'symbol']).value ?? ''), r]));
  const eligible = [], rejected = [];
  for (const c of cands) {
    const row = byCode.get(c.code);
    if (!row) { rejected.push({ code: c.code, reason: 'no snapshot row' }); continue; }
    const bid = num(pick(row, ['bid_price', 'bid']).value);
    const ask = num(pick(row, ['ask_price', 'ask']).value);
    const delta = num(pick(row, ['delta', 'option_delta']).value);
    const volume = num(pick(row, ['volume']).value);
    const limit = probeLimit(bid, ask);
    const quote = { bid, ask, delta, volume, limit };
    if (limit == null) rejected.push({ code: c.code, reason: 'no valid bid/ask', ...quote });
    else if (limit > cfg.maxPremium) rejected.push({ code: c.code, reason: 'premium exceeds --max-premium', ...quote });
    else if (delta == null || delta < cfg.deltaMin || delta > cfg.deltaMax) rejected.push({ code: c.code, reason: 'delta outside band', ...quote });
    else eligible.push({ ...c, quote, spreadPct: (ask - bid) / ((ask + bid) / 2) });
  }
  // Ranking only: authorize() re-reads the chosen contract and re-applies every limit before submission.
  eligible.sort((a, b) => Number(b.quote.volume > 0) - Number(a.quote.volume > 0)
    || a.spreadPct - b.spreadPct || Math.abs(a.dte - 30) - Math.abs(b.dte - 30));
  return { chosen: eligible[0] ?? null, eligible, rejected };
}

/** Round-trip fee model from config/challenge_rules.yaml#fees, kept in sync by comment. */
function feeModel(contracts, premium) {
  const rate = premium <= 0.10 ? 0.15 : 0.65;
  const perSide = (n) => Math.max(1.99, rate * n) + 0.30 * n;
  const sellSideExtras = (0.00279 + 0.015) * contracts;
  const rt = perSide(contracts) + perSide(contracts) + sellSideExtras;
  return { per_open: perSide(contracts), per_close: perSide(contracts) + sellSideExtras, round_trip: rt, rate_used: rate };
}

/* ------------------------------------------------------------ probe runner */

export class Probe {
  constructor(cfg) {
    this.cfg = cfg;
    this.findings = [];   // {id, question, verdict, evidence, next_action}
    this.calls = [];
    this.artifacts = {};
  }

  note(id, question, verdict, evidence, next_action) {
    this.findings.push({ id, question, verdict, evidence, next_action });
    const mark = { PASS: '✓', FAIL: '✗', UNKNOWN: '?', INFO: '·' }[verdict] ?? '·';
    log(`  ${mark} ${id} ${question} -> ${verdict}${next_action ? `\n      ↳ ${next_action}` : ''}`);
  }

  async call(label, args, opts = {}) {
    if (opts.mutating) {
      const { DRMB_RUN_ID: holder, DRMB_LEASE_TOKEN: token, DRMB_RUNTIME_STATE: state } = process.env;
      if (!holder || !token || !state?.startsWith('/')) throw new SafetyAbort('EXECUTION_LEASE: probe requires its own active lease');
      try {
        execFileSync('bash', [join(ROOT, 'scripts/cloud_state.sh'), 'lease-check', holder, token], {
          env: { ...process.env, DRMB_SRC: ROOT, DRMB_STATE: state }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
        });
      } catch { throw new SafetyAbort('EXECUTION_LEASE: ownership unverified; no mutation submitted'); }
    }
    const r = await moomoo(args, opts);
    this.calls.push({ label, argv: r.argv, code: r.code, ms: r.ms, killed: r.killed,
      spawnError: r.spawnError, stdoutHead: (r.stdout || '').slice(0, 4000), stderrHead: (r.stderr || '').slice(0, 2000) });
    const ok = !r.spawnError && r.code === 0 && !r.killed;
    if (!ok) warn(`${label}: exit=${r.code}${r.spawnError ? ` spawn=${r.spawnError}` : ''}${r.killed ? ' (timeout)' : ''} ${(r.stderr || '').split('\n')[0] || ''}`);
    if (opts.dump) this.artifacts[opts.dump] = { ok, json: r.json, stdout: r.stdout, stderr: r.stderr, ms: r.ms };
    return { ok, ...r };
  }

  /* ---------------- Stage 0b: the command surface itself ---------------- */
  /* Every command name in this repo's prompts, scripts and configs is a claim about a binary we do not
     own. Six such claims were wrong before this stage existed — five flat names (`plate-list`,
     `plate-stocks`, `capital-flow`, `news-search`, `financials-statements`) that the CLI's aggregate
     commands swallow, and one (`moomoo rank gainers`, citation-check:ignore) that was never a command at all. Each was
     plausible, each would have failed at runtime on Day 1, and a trading prompt that fails at runtime
     fails by not trading. So the probe asks the CLI what it is called rather than trusting this file.
     Help is local rendering: this stage costs no API calls and runs without a token. */
  async stageSurface() {
    log('\n[0b] COMMAND SURFACE (from `moomoo --help`, no network)');
    const h = await this.call('root help', ['--help'], { raw: true, dump: 'help_root' });
    const text = `${h.stdout || ''}\n${h.stderr || ''}`;
    const names = new Set([...text.matchAll(/^\s{2,}([a-z][a-z0-9-]{1,28})\s{2,}/gm)].map((m) => m[1]));
    if (!names.size) {
      this.note('Q0d', 'Command surface readable', 'UNKNOWN', text.slice(0, 300),
        'the root help did not list commands in the expected shape — read probe/out/*/help_root and check the parse before trusting anything below');
      return;
    }
    // What the rest of the repo depends on, spelled the way the CLI spells it. `flags` are the ones whose
    // absence changes behaviour rather than just erroring: a missing --session silently trades the wrong
    // session, a missing --text silently removes the only idempotency key we have.
    const DEPENDS = [
      { cmd: 'sim order buy',  flags: ['--account', '--market', '--type', '--price', '--session', '--text'] },
      { cmd: 'sim order sell', flags: ['--account', '--market', '--type', '--price', '--session', '--text'] },
      { cmd: 'sim order list', flags: ['--account', '--market'] },
      { cmd: 'sim order cancel', flags: ['--account', '--market'] },
      { cmd: 'sim position',   flags: ['--account', '--market'] },
      { cmd: 'sim account funds', flags: ['--account'] },
      { cmd: 'option chain',   flags: ['--start', '--end'] },
      { cmd: 'market-state',   flags: [] },
      { cmd: 'order-book',     flags: ['--num'] },
      { cmd: 'trading-days',   flags: ['--market', '--start', '--end'] },
      { cmd: 'plate',          flags: ['--view', '--market', '--plate-class', '--plate-code'] },
    ];
    // The negative control. If `plate-list` shows up as its own command then the aggregate reading of the
    // source is wrong and refresh_universe.sh should have used it; if it does NOT show up, every citation
    // of it anywhere in this repo is a bug waiting for Day 1. Refusals need a positive control, and so
    // does the claim that a command does not exist.
    const SWALLOWED = ['plate-list', 'plate-stock', 'owner-plate', 'capital-flow', 'news-search', 'financials-statements'];
    const missingRoots = [], stillRoots = [], missingFlags = [];
    for (const d of DEPENDS) {
      const root = d.cmd.split(' ')[0];
      if (!names.has(root)) { missingRoots.push(`${d.cmd}: ROOT ABSENT`); continue; }
      const sub = await this.call(`${d.cmd} --help`, [...d.cmd.split(' '), '--help'], { raw: true, dump: `help_${d.cmd.replace(/ /g, '_')}` });
      const body = `${sub.stdout || ''}\n${sub.stderr || ''}`;
      const gone = d.flags.filter((f) => !body.includes(f));
      if (gone.length) missingFlags.push(`${d.cmd}: no ${gone.join(' ')}`);
    }
    for (const s of SWALLOWED) if (names.has(s)) stillRoots.push(s);
    const hasFormat = /--format/.test(text);
    this.note('Q0d', '`--format json` is a real flag', hasFormat ? 'PASS' : 'FAIL',
      (text.match(/.*--format.*/)?.[0] ?? 'no --format anywhere in root help').trim().slice(0, 200),
      hasFormat ? undefined : 'every read in this repo appends --format json; if the flag is not real, the output format is the CLI default and the parsers are wrong');
    const broken = [...missingRoots, ...missingFlags];
    this.note('Q0e', `${DEPENDS.length} commands the system depends on are callable with the flags we pass`,
      broken.length ? 'FAIL' : 'PASS', broken.join('; ') || 'all present',
      broken.length ? 'fix the citations in prompts/, config/ and scripts/ before Day 1 — an agent cannot call a command the CLI does not have' : undefined);
    this.note('Q0f', 'flat names swallowed by aggregates are NOT roots (negative control)',
      stillRoots.length ? 'FAIL' : 'PASS', stillRoots.length ? `present as roots: ${stillRoots.join(', ')}` : `${SWALLOWED.join(', ')} correctly absent`,
      stillRoots.length ? 'the aggregate reading was wrong — use the flat form in refresh_universe.sh' : 'keep using `plate --view …`, `search --type …`, `capital --view …`');
    if (!hasFormat) { FORMAT_ARGS = []; warn('root help does not mention --format; running the remaining stages without it and trusting safeJson on whatever comes back'); }
  }

  /* ---------------- Stage 0: environment ---------------- */
  async stageEnv() {
    log('\n[0] ENVIRONMENT');
    const v = await this.call('version', ['version'], { dump: 'version' });
    if (!v.ok && v.spawnError?.includes('ENOENT')) {
      this.note('Q0a', 'moomoo CLI installed?', 'FAIL', v.spawnError,
        'curl -fsSL https://raw.githubusercontent.com/MoomooOpen/moomoo-cli/main/scripts/install.sh | sh  (installs to ~/.moomoo/bin)');
      return false;
    }
    this.note('Q0a', 'moomoo CLI installed?', 'PASS', (v.stdout || '').trim().split('\n')[0]);

    const au = await this.call('auth status', ['auth', 'status'], { dump: 'auth_status' });
    const authJson = au.json ?? {};
    const quotePerm = pick(authJson, ['quote_permission', 'has_quote_permission', 'market_permission']);
    const tradePerm = pick(authJson, ['trade_permission', 'has_trade_permission', 'sim_trade_permission']);
    this.note('Q0b', 'OAuth token valid', au.ok ? 'PASS' : 'FAIL', { quotePerm: quotePerm.value, tradePerm: tradePerm.value },
      au.ok ? undefined : 'run `moomoo auth login` (no OpenD required)');

    const ck = await this.call('check', ['check'], { dump: 'check' });
    this.note('Q0c', 'API connectivity (`moomoo check`)', ck.ok ? 'PASS' : 'FAIL', (ck.stdout || ck.stderr || '').toString().slice(0, 300));
    return au.ok && ck.ok;
  }

  /* ---------------- Stage 1: session ---------------- */
  async stageSession() {
    log('\n[1] SESSION / HOLIDAY GUARD');
    // market-state takes POSITIONAL SYMBOLS in MARKET.CODE form. The first run of this probe (17 Nov,
    // v0.5.0) settled that by failing: 'US' returns "symbol must use MARKET.CODE format". Passing the bare
    // label and reading the error back was deliberate — this file does not guess a grammar it can ask the
    // binary about — and the answer is recorded here so nobody re-runs the guess. trading-days is the
    // opposite: three flags, all required, with defaults that quietly mean HK and a TODAY..TODAY+30 window
    // — a holiday guard that defaults to HK is a guard off.
    const ms = await this.call('market-state', ['market-state', this.cfg.underlying], { dump: 'market_state' });
    const win = [new Date().toISOString().slice(0, 10), new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10)];
    const td = await this.call('trading-days', ['trading-days', '--market', 'US', '--start', win[0], '--end', win[1]], { dump: 'trading_days' });
    const listed = Array.isArray(ms.json?.market_state_list) ? ms.json.market_state_list : [];
    const state = String(listed[0]?.market_state ?? '').toLowerCase();
    const open = ms.ok && td.ok && ['open', 'morning', 'afternoon'].includes(state);
    this.sessionOpen = open;
    // Q1a asks whether the session read WORKS, not whether the market is up: an open=false is expected at
    // 07:00 ET and must not be reported as a broken platform. One observed state string is also not a
    // vocabulary, so an unrecognised value is recorded rather than mapped.
    this.note('Q1a', `market state readable for ${this.cfg.underlying}`,
      ms.ok ? (listed.length ? 'PASS' : 'FAIL') : 'FAIL',
      { market_state: listed[0]?.market_state ?? String(ms.stderr || '').slice(0, 200), session_open: listed.length ? open : undefined,
        note: 'an open=false here is fine for read-only stages but blocks --execute; the state vocabulary beyond the observed value is undocumented' },
      ms.ok ? (listed.length ? undefined : 'the response carried no market_state_list — the shape changed, re-read docs/cli_surface.md')
            : 'the positional symbol grammar is wrong again — read help_market-state and fix every `moomoo market-state` citation in prompts/ and config/');
    this.note('Q1b', '`trading-days` usable as the holiday guard', td.ok ? 'PASS' : 'FAIL', (td.stdout || '').slice(0, 240),
      td.ok ? 'wire this into every schedule as the first call (Thanksgiving 26 Nov falls on a 1-5 cron)' : 'use a static calendar instead');
    return { open, ms, td };
  }

  /* ---------------- Stage 2: account assertion ---------------- */
  async stageAccounts() {
    log('\n[2] ACCOUNT DISCOVERY + ASSERTION');
    const list = await this.call('sim account list', ['sim', 'account', 'list'], { dump: '02_accounts' });
    const { data } = unwrap(list.json);
    const accounts = Array.isArray(data) ? data : [];
    if (!accounts.length) {
      this.note('Q2a', 'Simulated (paper) account reachable', 'FAIL', list.stdout?.slice(0, 300),
        'confirm the authorized paper-testing account is provisioned and that OAuth carries sim-trade permission');
      throw new SafetyAbort('no simulated account — refusing to continue');
    }
    const labelOf = (a) => String(pick(a, ['account_title', 'account_name', 'name', 'acc_name', 'nickname', 'label']).value ?? '');
    const idOf = (a) => String(pick(a, ['acc_id', 'account_id', 'id']).value ?? '');
    const summarized = accounts.map((a) => ({
      id: idOf(a), label: labelOf(a),
      accountType: Number(pick(a, ['account_type']).value),
      marketId: Number(pick(a, ['market_id']).value),
      keys: [...collectKeys(a)],
    }));
    log(`  ${accounts.length} simulated account(s): ${summarized.map((s) => `${s.id} "${s.label}"`).join(' | ')}`);

    this.note('Q2b', 'Account discovery stays paper-only', 'INFO', { source: 'sim account list' },
      'live-account inventory is outside the probe scope');

    if (this.cfg.account !== PAPER_ACCOUNT.account_id) throw new SafetyAbort(`account restricted to ${PAPER_ACCOUNT.account_id}`);
    const chosen = summarized.find((s) => s.id === PAPER_ACCOUNT.account_id);
    if (!chosen) throw new SafetyAbort('approved non-competition paper account is absent from broker discovery');
    if (chosen.accountType !== Number(PAPER_ACCOUNT.account_type) || chosen.marketId !== PAPER_ACCOUNT.market_id) {
      throw new SafetyAbort(`approved paper account must enumerate as type ${PAPER_ACCOUNT.account_type}/market ${PAPER_ACCOUNT.market_id}`);
    }
    if (this.cfg.accountMustMatch && !new RegExp(this.cfg.accountMustMatch, 'i').test(`${chosen.id} ${chosen.label}`)) throw new SafetyAbort('approved paper account does not match the requested label constraint');

    this.note('Q2c', 'Target paper account pinned', 'PASS', chosen,
      'budget and every account-scoped call must match the approved paper account policy');
    const funds = await this.call('sim funds', ['sim', 'account', 'funds', '--account', chosen.id], { dump: '02c_funds' });
    const equity = num(pick(funds.json ?? {}, ['total_asset', 'total_assets', 'equity', 'net_value']).value);
    const cash = num(pick(funds.json ?? {}, ['balance', 'cash']).value);
    const readable = funds.ok && equity != null && cash != null;
    this.note('Q2d', 'Paper equity and cash parsed from the broker', readable ? 'PASS' : 'FAIL', { equity, cash, raw_keys: [...collectKeys(funds.json ?? {})] });
    if (!readable) throw new SafetyAbort('paper funds are unreadable; entries remain blocked');
    const pos = await this.call('sim positions', ['sim', 'position', '--account', chosen.id, '--market', 'US_OPTION'], { dump: '02d_positions' });
    if (!pos.ok) throw new SafetyAbort('paper positions are unreadable; do not assume a flat book');
    const positions = brokerRows(pos.json, 'position');
    Object.assign(chosen, { equity, cash, positions, kind: 'SIMULATE' });
    this.note('Q2e', 'US_OPTION positions parsed', 'PASS', { positions, fields: [...collectKeys(pos.json)] });
    return chosen;
  }

  /* ---------------- Stage 3: chain discovery ---------------- */
  async stageChain() {
    log(`\n[3] OPTION CHAIN @ ${this.cfg.underlying}`);
    const from = new Date(Date.now() + this.cfg.dteMin * 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + this.cfg.dteMax * 86_400_000).toISOString().slice(0, 10);

    // Deliberately query BOTH ways: the CLI's default range is the next 30 days, which is narrower
    // than our 21-45 DTE band. If explicit dates return rows the default does not, every agent must
    // pass --start/--end or it will silently reject good expiries with NO_EXPIRY_IN_BAND.
    const def = await this.call('chain (default range)', ['option', 'chain', this.cfg.underlying], { dump: '03_chain_default' });
    const exp = await this.call('chain (--start/--end)', ['option', 'chain', this.cfg.underlying, '--start', from, '--end', to], { dump: '03_chain_window' });

    const rows = unwrap(exp.json).data;
    if (!Array.isArray(rows) || !rows.length) {
      this.note('Q3a', 'Chain returns 21-45 DTE rows', 'FAIL', { requested: { from, to }, default_rows: Array.isArray(unwrap(def.json).data) ? unwrap(def.json).data.length : 0 },
        'no expiry in band today; retry a nearer-dated underlying or widen --dte-max');
      return null;
    }
    const defaultRows = Array.isArray(unwrap(def.json).data) ? unwrap(def.json).data : [];
    this.note('Q3a', 'Chain returns rows in the target DTE band', 'PASS', { explicit_rows: rows.length, default_window_rows: defaultRows.length });
    this.note('Q3b', 'Explicit --start/--end is REQUIRED for a 21-45 DTE band',
      rows.length > defaultRows.length ? 'PASS' : 'INFO',
      { explanation: 'the CLI defaults to a 30-day window (option.go: defaultOptionChainDays = 30)' },
      'add --start/--end to every chain call in prompts/screening_agent.md (already noted there)');

    const sample = rows[0];
    const codeKey = pick(sample, ['code', 'option_symbol', 'symbol']);
    this.note('Q3c', 'Contract symbol grammar is READ from the chain, never built', 'PASS', {
      key_used: codeKey.key, examples: rows.slice(0, 3).map((r) => String(pick(r, ['code', 'option_symbol']).value)),
    });
    this.note('Q3d', 'Chain row field inventory (drives the screening gates)', 'INFO', {
      fields: [...collectKeys(sample)],
      needed: ['strike_price', 'strike_time', 'option_type', 'code'],
      missing: ['strike_price', 'strike_time', 'option_type', 'code'].filter((k) => !collectKeys(sample).has(k)),
    }, 'fields absent here must come from `quote`/`snapshot`, or the gate cannot be enforced');

    const uq = await this.call('underlying quote', ['quote', this.cfg.underlying], { dump: '03b_underlying_quote' });
    const underlying = num(pick(uq.json ?? {}, ['last_price', 'price', 'current_price']).value);
    if (!underlying) { this.note('Q3e', 'Underlying last price available', 'FAIL', uq.json); return null; }
    const cands = chainCandidates(rows, underlying, this.cfg);
    if (!cands.length) {
      this.note('Q3e', 'A quoted contract within the probe limits exists', 'FAIL', { underlying, candidate_count: 0 },
        'no standard call in the DTE band has a strike that the --max-premium ceiling could cover; choose a lower-priced underlying');
      return null;
    }
    const snap = await this.call('candidate snapshots', ['snapshot', ...cands.map((c) => c.code)], { dump: '03c_candidate_snapshots' });
    const snapRows = Array.isArray(snap.json?.snapshot_list) ? snap.json.snapshot_list
      : Array.isArray(snap.json?.data?.snapshot_list) ? snap.json.data.snapshot_list : null;
    if (!snap.ok || !snapRows) {
      this.note('Q3e', 'A quoted contract within the probe limits exists', 'FAIL', { stderr: String(snap.stderr || '').slice(0, 200) },
        'candidate quotes are unreadable; nothing is selected without a quote');
      return null;
    }
    const { chosen, eligible, rejected } = selectContract(cands, snapRows, this.cfg);
    const reasons = rejected.reduce((a, r) => ((a[r.reason] = (a[r.reason] ?? 0) + 1), a), {});
    if (!chosen) {
      this.note('Q3e', 'A quoted contract within the probe limits exists', 'FAIL', { underlying, scanned: cands.length, reasons, rejected },
        `none of ${cands.length} quoted calls passed: ${Object.entries(reasons).map(([k, v]) => `${v} ${k}`).join(', ')}`);
      return null;
    }
    this.note('Q3e', 'Quoted contract selected within the probe limits', 'PASS', { chosen, eligible: eligible.length, scanned: cands.length, reasons },
      'selection is not authorization; premium and delta are re-read and re-checked before submission');
    return { chosen, rows, underlying };
  }

  /* ---------------- Stage 4: field audit on one contract ---------------- */
  async stageFields(contract) {
    log(`\n[4] FIELD / GREEK AVAILABILITY @ ${contract.code}`);
    const q = await this.call('quote(contract)', ['quote', contract.code], { dump: '04_quote' });
    const s = await this.call('snapshot(contract)', ['snapshot', contract.code], { dump: '04_snapshot' });
    const od = await this.call('option-data', ['option-data', contract.code], { dump: '04_option_data' });
    const ob = await this.call('option order book', ['order-book', contract.code], { dump: '04_order_book' });

    const all = [q.json, s.json, od.json].filter(Boolean);
    const keys = new Set(all.flatMap((o) => [...collectKeys(o)]));
    const greekish = [...keys].filter((k) => /^(delta|gamma|theta|vega|rho|iv|implied[_a-z]*|open_interest|oi|volume|avg[_a-z]*volume|pre[_a-z]*close|high|low|last[_a-z]*|bid|ask|price)$|implied_vol|openint/i.test(k));
    const delta = pick(all[0] ?? {}, ['delta', 'option_delta', 'delta_']);
    const iv = pick({}, ['implied_volatility', 'iv', 'vol', 'option_iv']);
    for (const src of all) {
      if (delta.value === undefined) { const h = pick(src, ['delta']); if (h.value !== undefined) { delta.key = h.key; delta.value = h.value; } }
      if (iv.value === undefined) { const h = pick(src, ['implied_volatility', 'iv', 'option_iv', 'vol']); if (h.value !== undefined) { iv.key = h.key; iv.value = h.value; } }
    }
    const bid = num(pick(all[0] ?? {}, ['bid', 'bid_price', 'buy']).value ?? pick(s.json ?? {}, ['bid', 'bid_price']).value);
    const ask = num(pick(all[0] ?? {}, ['ask', 'ask_price', 'sell']).value ?? pick(s.json ?? {}, ['ask', 'ask_price']).value);
    const oi = num(pick(all[0] ?? {}, ['open_interest', 'oi', 'openinterest']).value);
    const vol = num(pick(all[0] ?? {}, ['volume', 'vol']).value);

    this.note('Q4a', 'Delta available directly from Moomoo', delta.value !== undefined ? 'PASS' : 'FAIL',
      { key: delta.key, value: delta.value },
      delta.value === undefined ? 'fallback: compute via tools/bs.mjs from mid + underlying + DTE; if that also fails the candidate is rejected with NO_GREEKS (fail-closed)' : 'screening gate `contract.delta` is enforceable');
    this.note('Q4b', 'IV available', iv.value !== undefined ? 'PASS' : 'FAIL', { key: iv.key, value: iv.value },
      iv.value === undefined ? 'derive with tools/bs.mjs; record iv_basis=black_scholes_fallback' : 'gate `contract.iv` enforceable; start state/iv_cache.jsonl today so IV rank becomes available');
    this.note('Q4c', 'Bid/ask present (spread gate)', bid != null && ask != null && ask >= bid ? 'PASS' : 'FAIL', { bid, ask, spread_pct_of_mid: bid != null && ask != null ? (((ask - bid) / ((ask + bid) / 2)) * 100).toFixed(2) + '%' : null });
    this.note('Q4d', 'OI + today volume present (liquidity gates)', oi != null && vol != null ? 'PASS' : 'FAIL', { open_interest: oi, volume: vol });
    const depthRow = Array.isArray(ob.json) ? ob.json.find(row => row?.code === contract.code) : null;
    const books = Array.isArray(depthRow?.books) ? depthRow.books : [];
    const populatedBooks = books.filter(book => ['ask_list', 'bid_list'].every(side =>
      Array.isArray(book?.[side]) && book[side].length > 0
      && book[side].every(level => num(level?.price) > 0 && num(level?.volume) > 0)));
    const depthAvailable = ob.ok && populatedBooks.length > 0;
    this.note('Q4e', 'Order book depth for options', depthAvailable ? 'PASS' : 'FAIL', {
      code: contract.code, books: books.length, populated_books: populatedBooks.length,
      reason: !ob.ok ? 'order-book request failed' : depthAvailable ? 'populated two-sided book observed'
        : 'no populated two-sided book for the requested contract',
    }, depthAvailable ? 'depth observed; re-read before applying the partial-fill guard G17'
      : 'depth unavailable; retain the configured strike-volume sizing guard');
    this.note('Q4f', 'Full observed field list for one contract', 'INFO', { greekish_fields: greekish, all_field_count: keys.size });
    return { bid, ask, oi, vol, delta: delta.value, iv: iv.value };
  }

  /* ---------------- Stage 5: max-qty (read-only, no submit) ---------------- */
  async stageMaxQty(account, contract, refPrice) {
    if (!account || !refPrice) return;
    log('\n[5] MAX QUOTABLE SIZE (read-only)');
    const r = await this.call('sim max-qty', ['sim', 'order', 'max-qty', contract.code, '--account', account.id,
      '--market', 'US_OPTION', '--type', 'limit', '--price', String(refPrice)], { dump: '05_max_qty' });
    this.note('Q5a', 'sim `max-qty` accepts an option symbol', r.ok ? 'PASS' : 'FAIL', r.json ?? (r.stderr || '').slice(0, 200),
      r.ok ? 'use as a pre-submit sanity check on buying power' : 'rely on cash from `sim account funds` minus the 5k internal floor');
  }

  /* ---------------- Stage 6: idempotency / remark round-trip ---------------- */
  async stageIdempotency(account, correlationText) {
    log('\n[6] REMARK ROUND-TRIP (no duplicate orders submitted)');
    this.note('Q6a', 'Broker deduplication deliberately not exercised', 'UNKNOWN', { duplicate_submissions: 0 },
      'never rely on broker deduplication; reconcile state before any retry');
    const list = await this.call('order list', ['sim', 'order', 'list', '--account', account.id, '--market', 'US_OPTION'], { dump: '06_order_list' });
    if (!list.ok) throw new SafetyAbort('paper order list is unreadable; remark reconciliation is unknown');
    const rows = brokerRows(list.json, 'order');
    const found = rows.filter((r) => String(pick(r, ['text', 'remark']).value ?? '').startsWith(`${correlationText}-`));
    this.note('Q6b', '`--text` round-trips into the order list', found.length ? 'PASS' : 'UNKNOWN', { matches: found.length },
      found.length ? 'remark observed; it is a correlation token, not a deduplication guarantee' : 'remark not observed in this list; reconcile by broker order id');
    return { listOk: true };
  }

  async executionQuote(contract) {
    const snapshot = await this.call('execution snapshot', ['snapshot', contract.code]);
    const depth = await this.call('execution book', ['order-book', contract.code]);
    if (!snapshot.ok || !depth.ok) throw new SafetyAbort('EXECUTION_QUOTE_UNREADABLE');
    const row = snapshot.json?.snapshot_list?.find(r => r.code === contract.code);
    const books = Array.isArray(depth.json) ? depth.json.find(r => r.code === contract.code)?.books : null;
    if (!row || !Array.isArray(books) || books.length !== 1) throw new SafetyAbort('EXECUTION_QUOTE_SHAPE');
    const book = books[0];
    if (![book.bid_list, book.ask_list].every(side => Array.isArray(side) && side.length > 0
      && side.every(level => num(level?.price) > 0 && num(level?.volume) > 0))) throw new SafetyAbort('INVALID_BOOK');
    const bids = book.bid_list.map(r => num(r.price));
    const asks = book.ask_list.map(r => num(r.price));
    const fields = { bid: Math.max(...bids), ask: Math.min(...asks), last: num(row.last_price),
      quoteAt: num(row.update_time), bookAt: num(book.exchange_data_time_ms),
      delta: num(row.delta), oi: num(row.option_open_interest), vol: num(row.volume) };
    this.artifacts.execution_quote = { captured_at: new Date().toISOString(), fields };
    return fields;
  }

  async pollFill(account, orderId, quantity) {
    const deadline = Date.now() + 90_000;
    let status = '', filled = 0;
    while (Date.now() < deadline) {
      const list = await this.call('poll', ['sim', 'order', 'list', '--account', account.id, '--market', 'US_OPTION']);
      if (!list.ok) throw new SafetyAbort(`order ${orderId} state unreadable; reconcile before any further mutation`);
      const rows = brokerRows(list.json, 'order');
      const order = rows.find((r) => String(pick(r, ['order_id', 'orderId']).value) === orderId);
      if (order) {
        status = String(pick(order, ['order_status', 'status', 'state']).value ?? '');
        filled = num(pick(order, ['filled_quantity', 'filled_qty', 'traded_qty', 'cum_qty', 'cum_quantity', 'deal_num']).value);
        if (filled == null || filled < 0 || filled > quantity) throw new SafetyAbort(`order ${orderId} filled quantity is unrecognized`);
        if (filled === quantity || status === '5' || /cancel|reject|fail|fill|completed/i.test(status)) break;
      }
      await sleep(3000);
    }
    return { status, filled };
  }

  /* ---------------- Stage 7: full round trip + fee reconciliation ---------------- */
  async stageRoundTrip(account, contract, limitPrice, correlationText) {
    log('\n[7] BUY-TO-OPEN → FILL → SELL-TO-CLOSE → FLAT');
    const current = await this.executionQuote(contract);
    const refreshedLimit = executionLimit(current, this.cfg, 'buy');
    if (refreshedLimit > limitPrice) throw new SafetyAbort('ENTRY_PRICE_MOVED; re-evaluate instead of chasing');
    limitPrice = refreshedLimit;
    const open = await this.call('buy to open', ['sim', 'order', 'buy', contract.code, String(this.cfg.probeQty),
      '--account', account.id, '--market', 'US_OPTION', '--type', 'limit', '--price', String(limitPrice),
      '--session', 'RTH', '--text', `${correlationText}-O`], { mutating: true, dump: '07_open' });
    const orderId = String(pick(open.json ?? {}, ['order_id', 'orderId']).value ?? '');
    if (!open.ok || !orderId || orderId === '0') {
      this.note('Q7a', 'Sim accepts BUY TO OPEN on a US option', open.killed || open.spawnError || open.json == null || open.ok ? 'UNKNOWN' : 'FAIL',
        { exit: open.code, stderr: (open.stderr || '').slice(0, 400), json: open.json },
        'do not retry: reconcile the non-competition paper account before diagnosing a rejected or uncertain submission');
      return { ok: false };
    }
    this.note('Q7a', 'Sim accepts BUY TO OPEN on a US option', 'PASS', { order_id: orderId, ms: open.ms });
    let entry;
    try {
      entry = await this.pollFill(account, orderId, this.cfg.probeQty);
    } catch (err) {
      // An unreadable fill state used to abort with the order still working at the broker. Aborting is
      // still the right call, but risk reduction comes first: cancel what we submitted, then rethrow.
      const cancel = await this.call('cancel after unreadable fill', ['sim', 'order', 'cancel', orderId,
        '--account', account.id, '--market', 'US_OPTION'], { mutating: true, dump: '07_cancel_abort' });
      this.note('Q7cleanup', 'Cancellation requested after an unreadable fill state', cancel.ok ? 'INFO' : 'UNKNOWN',
        { order_id: orderId, reason: err.message },
        'verify the cancellation and the positions by hand; no sell was submitted');
      throw err;
    }
    if (entry.filled !== this.cfg.probeQty && entry.status !== '5') {
      const cancel = await this.call('cancel unfilled entry', ['sim', 'order', 'cancel', orderId,
        '--account', account.id, '--market', 'US_OPTION'], { mutating: true, dump: '07_cancel_entry' });
      entry = await this.pollFill(account, orderId, this.cfg.probeQty);
      this.note('Q7cleanup', 'Entry reconciled after cancellation request', entry.status === '5' || entry.filled === this.cfg.probeQty ? 'INFO' : 'UNKNOWN',
        { cancel_requested: cancel.ok, entry }, 'a fill racing cancellation must still be closed');
    }
    this.note('Q7b', 'Entry filled quantity is confirmed', entry.filled === this.cfg.probeQty ? 'PASS' : 'FAIL', entry);
    const pos = await this.call('positions after fill', ['sim', 'position', '--account', account.id, '--market', 'US_OPTION'], { dump: '07_position' });
    if (!pos.ok) throw new SafetyAbort('positions after entry are unreadable; no sell submitted');
    const held = brokerRows(pos.json, 'position');
    const matching = held.filter((r) => String(pick(r, ['symbol', 'code']).value ?? '').replace(/^US\./, '') === contract.code.replace(/^US\./, ''));
    const quantity = matching.length === 1 ? num(pick(matching[0], ['qty', 'quantity', 'position_qty']).value) : null;
    let sellable = matching.length === 1 ? num(pick(matching[0], ['can_sell_qty', 'available_qty']).value) : null;
    if (quantity === this.cfg.probeQty && sellable == null) {
      const max = await this.call('sellable holding', ['sim', 'order', 'max-qty', contract.code,
        '--account', account.id, '--market', 'US_OPTION', '--type', 'limit', '--price', String(limitPrice)]);
      if (!max.ok) throw new SafetyAbort('sellable holding is unreadable');
      sellable = num(pick(max.json, ['max_sell_qty_round_lot']).value);
    }
    const confirmed = entry.filled === this.cfg.probeQty && quantity === this.cfg.probeQty && sellable >= this.cfg.probeQty;
    this.note('Q7c', 'Long and sellable quantity confirmed in the book', confirmed ? 'PASS' : 'FAIL', { quantity, sellable, matching });
    if (!confirmed) return { ok: false, orderId };
    const closePrice = executionLimit(await this.executionQuote(contract), this.cfg, 'sell');
    const close = await this.call('sell to close', ['sim', 'order', 'sell', contract.code, String(quantity),
      '--account', account.id, '--market', 'US_OPTION', '--type', 'limit', '--price', String(closePrice),
      '--session', 'RTH', '--text', `${correlationText}-C`], { mutating: true, dump: '07_close' });
    const closeId = String(pick(close.json ?? {}, ['order_id', 'orderId']).value ?? '');
    const closeAccepted = close.ok && closeId && closeId !== '0';
    this.note('Q7d', 'SELL TO CLOSE accepted for confirmed holdings', closeAccepted ? 'PASS' : 'UNKNOWN', { order_id: closeId },
      closeAccepted ? undefined : 'close result uncertain or rejected; reconcile without resubmission');
    if (!closeAccepted) return { ok: false, orderId, closeId };
    const exit = await this.pollFill(account, closeId, quantity);
    const after = await this.call('positions after close', ['sim', 'position', '--account', account.id, '--market', 'US_OPTION'], { dump: '07b_position_after' });
    if (!after.ok) throw new SafetyAbort('positions after close are unreadable; flatness is not established');
    const remaining = brokerRows(after.json, 'position');
    const flat = exit.filled === quantity && remaining.every((r) => num(pick(r, ['qty', 'quantity', 'position_qty']).value) === 0);
    this.note('Q7e', 'Close fill confirmed and book returns to flat', flat ? 'PASS' : 'FAIL', { exit, remaining },
      flat ? undefined : 'HUMAN ACTION REQUIRED: reconcile resting orders and remaining positions; do not repeat the probe');
    if (!flat) return { ok: false, orderId, closeId };
    const hist = await this.call('order history', ['sim', 'order', 'history', '--account', account.id, '--market', 'US_OPTION', '--page-size', '20'], { dump: '07c_history' });
    if (!hist.ok) throw new SafetyAbort('order history unreadable; fee reconciliation is unknown');
    const detail = brokerRows(hist.json, 'order').filter((r) => [orderId, closeId].includes(String(pick(r, ['order_id', 'orderId']).value)));
    this.note('Q7f', 'Order history retrievable', 'PASS', { probe_orders_found: detail.length });
    const fees = [orderId, closeId].map((id) => {
      const row = detail.find((r) => String(pick(r, ['order_id', 'orderId']).value) === id);
      return row ? num(pick(row, ['fee', 'total_fee', 'fees', 'commission']).value) : null;
    });
    const feeSeen = fees.every((fee) => fee != null) ? fees.reduce((a, b) => a + b, 0) : null;
    const model = feeModel(quantity, limitPrice);
    this.note('Q7g', 'Measured round-trip fees, scoped to the two probe orders', feeSeen == null ? 'UNKNOWN' : 'INFO',
      { modelled_round_trip: model.round_trip, observed: feeSeen },
      feeSeen == null ? 'fees remain modelled, not measured' : 'compare both observed legs with the challenge fee model before claiming agreement');
    return { ok: true, orderId, closeId };
  }

  /* ---------------- authorization ---------------- */
  async authorize(account, contract, fields) {
    const fail = (why) => { this.note('QA', 'Mutating stages authorized?', 'FAIL', why, 'read-only findings are complete; nothing was submitted'); throw new SafetyAbort(why); };
    let limitPrice = probeLimit(fields?.bid, fields?.ask);
    if (!this.cfg.execute) fail('--execute not passed');
    if (process.env.DRMB_PROBE_AUTHORIZE !== 'PAPER_OK') fail('env DRMB_PROBE_AUTHORIZE!=PAPER_OK (two-of-two: a flag and an env var must both agree)');
    if (!account || account.kind !== 'SIMULATE' || account.id !== PAPER_ACCOUNT.account_id || this.cfg.account !== PAPER_ACCOUNT.account_id
        || account.accountType !== Number(PAPER_ACCOUNT.account_type) || account.marketId !== PAPER_ACCOUNT.market_id) {
      fail(`account restricted to verified non-competition paper account ${PAPER_ACCOUNT.account_id}/type ${PAPER_ACCOUNT.account_type}/market ${PAPER_ACCOUNT.market_id}`);
    }
    if (!this.sessionOpen) fail('regular trading session not confirmed');
    if (!contract || !limitPrice || fields.bid <= 0 || fields.ask < fields.bid) fail('no selectable contract with valid bid/ask');
    if (account.equity <= 0 || account.cash < limitPrice * 100 * this.cfg.probeQty) fail('paper funds do not cover the probe');
    if (account.positions.length) fail('probe requires a flat non-competition option book');
    const orders = await this.call('orders before probe', ['sim', 'order', 'list', '--account', account.id, '--market', 'US_OPTION'], { dump: '06_orders_before' });
    if (!orders.ok) fail('paper order inventory is unreadable');
    const rowsBefore = brokerRows(orders.json, 'order');
    const live = rowsBefore.filter((r) => !isTerminalOrderRow(r));
    if (live.length) fail(`probe requires no working paper order; ${live.length} of ${rowsBefore.length} row(s) are not terminal`);
    fields = await this.executionQuote(contract);
    limitPrice = executionLimit(fields, this.cfg, 'buy');
    if (limitPrice > this.cfg.maxPremium) fail(`probe premium ${limitPrice} exceeds --max-premium ${this.cfg.maxPremium}; notional would be ${limitPrice * 100}`);
    const delta = num(fields.delta);
    if (delta == null || delta < this.cfg.deltaMin || delta > this.cfg.deltaMax) fail('probe delta is outside the configured band');

    const notional = limitPrice * 100 * this.cfg.probeQty;
    const correlation = `DRMBPROBE:${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
    log('\n─────────── SUBMISSION PREVIEW (the CLI does not do this for sim orders) ───────────');
    log(`  account      ${account.id}  "${account.label}"   (kind: SIMULATED — never a live account)`);
    log(`  contract     ${contract.code}  ${contract.type} ${contract.strike} exp ${contract.expiry} (${contract.dte} DTE)`);
    log(`  action       BUY ${this.cfg.probeQty} TO OPEN, limit ${limitPrice}, session RTH`);
    log(`  market       US_OPTION`);
    log(`  --text key   ${correlation}`);
    log(`  notional     $${notional.toFixed(2)}   (this is also the maximum possible loss)`);
    log(`  modelled RT fees  $${feeModel(this.cfg.probeQty, limitPrice).round_trip.toFixed(2)}`);
    log(`  cleanup      SELL TO CLOSE at a freshly observed bid, only after fill and sellable holdings are confirmed`);
    log('──────────────────────────────────────────────────────────────────────────────');

    if (!this.cfg.yes) {
      const code = String((correlation.charCodeAt(8) * 7 + Math.round(limitPrice * 100)) % 900 + 100);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((r) => rl.question(`\nType the confirmation code ${code} to submit (anything else aborts): `, r));
      rl.close();
      if (answer.trim() !== code) fail('confirmation code mismatch');
    }
    return { account, contract, limitPrice, correlation };
  }

  /* ---------------- report ---------------- */
  write() {
    // Evidence and next_action strings routinely contain `|` (shell pipes) and backticks, both of
    // which would shred the markdown table below. Escape for the cell, not for the reader.
    const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/`/g, "'").replace(/\n/g, ' ');
    const dir = this.cfg.outDir;
    for (const [name, payload] of Object.entries(this.artifacts)) {
      writeFileSync(join(dir, `${name}.json`), JSON.stringify({ captured_at: new Date().toISOString(), ...payload }, null, 2));
    }
    writeFileSync(join(dir, 'findings.json'), JSON.stringify({ cfg: this.cfg, env: process.version, findings: this.findings, calls: this.calls }, null, 2));

    const md = [
      '# Moomoo simulated option-order probe — findings',
      '',
      `Generated ${new Date().toISOString()} · underlying \`${this.cfg.underlying}\` · mutating stages \`${this.cfg.execute ? 'ENABLED' : 'SKIPPED'}\``,
      '',
      'This run answers the Day-1 question: **can the authorized non-competition paper account trade single-leg US',
      'options through the `moomoo` CLI, and which fields does the risk engine actually get to read?**',
      'Every answer below is a measurement, not a doc citation.',
      '',
      '| # | Question | Verdict | Evidence | Consequence |',
      '|---|---|---|---|---|',
      ...this.findings.map((f) => `| ${cell(f.id)} | ${cell(f.question)} | ${f.verdict} | \`${cell(JSON.stringify(f.evidence)).slice(0, 160)}\` | ${f.next_action ? cell(f.next_action) : '—'} |`),
      '',
      '## Call log',
      '',
      '| label | exit | ms | argv |',
      '|---|---|---|---|',
      ...this.calls.map((c) => `| ${cell(c.label)} | ${c.code} | ${c.ms} | \`moomoo ${cell(c.argv.join(' '))}\` |`),
      '',
      '## Hand-written notes to fold back into the repo',
      '- [ ] pin `state/budget.json.account_id` to the account id in `02_accounts.json`',
      '- [ ] add the real contract-symbol grammar to `schema/shortlist.schema.json#contract` (do not construct symbols anywhere)',
      '- [ ] replace provisional field names in `schema/order_event.schema.json` with the observed keys',
      '- [ ] record the observed `order_status` strings as the enum in that schema',
      '- [ ] if Q4a/Q4b failed: wire `tools/bs.mjs` into Screening and keep the `NO_GREEKS` reject',
      '- [ ] if Q3b failed to widen: add `--start/--end` to every chain invocation in `prompts/`',
      '- [ ] broker deduplication is not exercised; verify local reconcile-before-retry without submitting duplicate broker orders',
      '- [ ] if Q7g is UNKNOWN: state in `reports/submission.md` that fees are modelled, not measured',
      '',
    ].join('\n');
    writeFileSync(join(dir, 'FINDINGS.md'), md);
    return dir;
  }

  async run() {
    const cfg = this.cfg;
    log(`DRMB Day-1 probe — underlying ${cfg.underlying}, DTE band ${cfg.dteMin}-${cfg.dteMax}, mutating=${cfg.execute}`);
    log(`output → ${cfg.outDir}\n(this directory is excluded from git; it can contain account ids)`);

    let envOk = true, account = null, chainRes = null, fields = null, authz = null;
    try {
      envOk = await this.stageEnv();
      if (!envOk) throw new EnvironmentAbort('environment checks failed — resolve auth/CLI before anything else');
      await this.stageSurface();
      await this.stageSession();
      account = await this.stageAccounts();
      chainRes = await this.stageChain();
      if (!chainRes) throw new EnvironmentAbort('no selectable contract; read-only findings are still useful');
      fields = await this.stageFields(chainRes.chosen);
      await this.stageMaxQty(account, chainRes.chosen, fields?.ask ?? chainRes.chosen.strike);

      if (cfg.execute) {
        authz = await this.authorize(account, chainRes.chosen, fields);
        const trip = await this.stageRoundTrip(authz.account, authz.contract, authz.limitPrice, authz.correlation);
        if (!trip.ok) throw new SafetyAbort('round trip incomplete; reconcile the non-competition paper account before repeating');
        await this.stageIdempotency(authz.account, authz.correlation);
      } else {
        this.note('Q6', 'Idempotency + round trip + fee reconciliation', 'UNKNOWN', 'requires --execute plus DRMB_PROBE_AUTHORIZE=PAPER_OK', 'run the mutating pass once on a live session before building Execution');
      }
    } catch (e) {
      if (e instanceof SafetyAbort) { log(`\nSAFETY ABORT: ${e.message}`); this.finish(cfg, 1); return; }
      if (e instanceof EnvironmentAbort) { log(`\nENVIRONMENT: ${e.message}`); this.finish(cfg, 3); return; }
      throw e;
    }
    this.finish(cfg, 0);
  }

  finish(cfg, code) {
    const dir = this.write();
    const verdicts = this.findings.reduce((a, f) => ((a[f.verdict] = (a[f.verdict] ?? 0) + 1), a), {});
    log(`\n${'='.repeat(78)}\nfindings written to ${dir}/FINDINGS.md`);
    log(`verdicts: ${JSON.stringify(verdicts)}  calls: ${this.calls.length}`);
    const hardFail = this.findings.find((f) => f.id.startsWith('Q7a') && f.verdict === 'FAIL');
    if (hardFail) { log('\nProbe submission rejected; inspect the broker response before inferring a capability limit.'); code = 2; }
    process.exitCode = code;
  }
}

class SafetyAbort extends Error {}
class EnvironmentAbort extends Error {}

/* ------------------------------------------------------------------ entry */

const HELP = `DRMB Day-1 capability probe — see the header comment for the full rationale.
Read-only by default. Mutating stages need BOTH --execute AND DRMB_PROBE_AUTHORIZE=PAPER_OK.`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cfg = parseArgs(process.argv.slice(2));
    if (cfg.help) { log(HELP); process.exit(0); }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    cfg.outDir = resolve(ROOT, cfg.outDir ?? join('probe', 'out', `option-probe-${stamp}`));
    if (!existsSync(cfg.outDir)) mkdirSync(cfg.outDir, { recursive: true });
    if (cfg.execute) log('NOTE: --execute places and closes ONE option contract in the paper account.');
    await new Probe(cfg).run();
  } catch (e) {
    warn(`fatal: ${e.message}`);
    process.exitCode = 1;
  }
}
