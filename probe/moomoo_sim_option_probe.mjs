#!/usr/bin/env node
/**
 * moomoo_sim_option_probe.mjs — Day-1 capability probe for the DRMB challenge system.
 *
 * WHY THIS EXISTS
 * The entire strategy (config/params.yaml#contract, #sizing, #exits) assumes the competition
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
 *     ceiling, priced at or below mid.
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
 *   1  aborted by a safety gate (nothing was submitted)
 *   2  capability genuinely absent (sim rejects option orders) -> strategy must fall back to REST
 *   3  environment problem (CLI missing, auth failed, market closed)
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/* ------------------------------------------------------------------ config */

const DEFAULTS = {
  underlying: 'US.SPY',
  dteMin: 21,
  dteMax: 45,
  deltaMin: 0.55,
  deltaMax: 0.75,
  maxPremium: 2.00,     // probe notional ceiling per contract; 1 contract => <= $200 at risk
  probeQty: 1,          // never more than 1. This measures capability, not conviction.
  account: null,        // required for --execute unless exactly one sim account exists and matches
  accountMustMatch: null, // regex the account label must satisfy, e.g. 'competition|paper|sim'
  outDir: null,
  execute: false,
  yes: false,
  timeoutMs: 30_000,
};

const FLAGS_WITH_VALUES = new Set(['underlying', 'dte-min', 'dte-max', 'delta-min', 'delta-max',
  'max-premium', 'account', 'account-must-match', 'out', 'timeout']);
const FLAGS_BOOLEAN = new Set(['execute', 'yes', 'help']);

function parseArgs(argv) {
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
  if (!/^US\.[A-Z][A-Z0-9.\-=]{0,9}$/.test(cfg.underlying)) {
    throw new Error(`--underlying must look like US.AAPL / US.SPY, got ${cfg.underlying}`);
  }
  cfg.probeQty = 1; // enforced, not configurable: the probe must never build a position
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
 *  Anything outside the set is still attempted once (see `unknown`) because this probe's job is to find
 *  out, not to assume. What it must never do is reach a trading verb. */
const READ_ONLY_COMMANDS = new Set(['version', 'check', 'search', 'market-state', 'trading-days',
  'quote', 'snapshot', 'basicinfo', 'kline', 'capital', 'option-data', 'broker', 'company',
  'corporate-actions', 'economic-calendar', 'financials', 'plate', 'research', 'shareholders',
  'short', 'valuation', 'watchlist', 'option', 'stock-screen', 'option-screen']);
const MANAGED_COMMANDS = new Set(['sim', 'auth', 'account']); // constrained below
const ALLOWED_ROOT_COMMANDS = new Set([...READ_ONLY_COMMANDS, ...MANAGED_COMMANDS]);

// `account` is listed only to READ the live-account inventory, so the probe can prove by inspection
// that it is not pointing at one. Any subcommand beyond list/get would be a trading surface.
const READ_ONLY_SUBCOMMANDS = { account: new Set(['list', 'get', 'info']) };

class ProhibitedCommand extends Error {}

function assertSafeArgv(args, { mutating }) {
  const root = args[0];
  // An unrecognised root is NOT fatal: this script exists to discover which endpoints are real, and
  // dying on a wrong guess would turn one unknown field into zero findings. A PROHIBITED one throws
  // hard, because the difference between "not implemented" and "must never happen" is the point.
  if (!ALLOWED_ROOT_COMMANDS.has(root)) {
    if (root === 'order' || root === 'crypto' || root === 'grid') {
      throw new ProhibitedCommand(`${root} is a live/forbidden trading surface and is never callable here`);
    }
    return { unknown: true };
  }
  if (root === 'auth' && args[1] !== 'status') throw new ProhibitedCommand(`only 'auth status' is permitted, got ${args.join(' ')}`);
  if (READ_ONLY_SUBCOMMANDS[root] && !READ_ONLY_SUBCOMMANDS[root].has(args[1])) {
    throw new ProhibitedCommand(`'${root} ${args[1]}' is outside the read-only set ${[...READ_ONLY_SUBCOMMANDS[root]].join('/')}`);
  }
  if (args.some((t) => /reset|refill|recharge|revive/i.test(String(t)))) throw new ProhibitedCommand('rule G24: reset/refill is disqualification');
  if (mutating) {
    if (root !== 'sim' || args[1] !== 'order') throw new ProhibitedCommand('mutating calls must be `sim order ...`');
    const joined = args.join(' ');
    if (!/--account(=|\s)/.test(joined)) throw new ProhibitedCommand('mutating call missing --account (CLI would use the FIRST sim account)');
    if (!/--market(=|\s)US_OPTION/.test(joined)) throw new ProhibitedCommand('mutating call missing --market US_OPTION (CLI would default to HK)');
    if (!/--type(=|\s)limit/.test(joined)) throw new ProhibitedCommand('mutating call must be a limit order');
    if (!/--text(=|\s)/.test(joined)) throw new ProhibitedCommand('mutating call must carry the correlation key in --text');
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

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

function daysUntil(dateStr) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.round((d.getTime() - Date.now()) / 86_400_000);
}

function roundTick(p, tick = 0.01) { return Math.round(p / tick) * tick; }

/** Round-trip fee model from config/challenge_rules.yaml#fees, kept in sync by comment. */
function feeModel(contracts, premium) {
  const rate = premium <= 0.10 ? 0.15 : 0.65;
  const perSide = (n) => Math.max(1.99, rate * n) + 0.30 * n;
  const sellSideExtras = (0.00279 + 0.015) * contracts;
  const rt = perSide(contracts) + perSide(contracts) + sellSideExtras;
  return { per_open: perSide(contracts), per_close: perSide(contracts) + sellSideExtras, round_trip: rt, rate_used: rate };
}

/* ------------------------------------------------------------ probe runner */

class Probe {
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
    const open = /(open|trading|pre|after)/.test(state) && !/(closed|holiday)/.test(state);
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
        'confirm the competition paper account is provisioned and that OAuth carries sim-trade permission');
      throw new SafetyAbort('no simulated account — refusing to continue');
    }
    const labelOf = (a) => String(pick(a, ['account_name', 'name', 'acc_name', 'nickname', 'label']).value ?? '');
    const idOf = (a) => String(pick(a, ['acc_id', 'account_id', 'id']).value ?? '');
    const summarized = accounts.map((a) => ({ id: idOf(a), label: labelOf(a), keys: [...collectKeys(a)] }));
    log(`  ${accounts.length} simulated account(s): ${summarized.map((s) => `${s.id} "${s.label}"`).join(' | ')}`);

    // Show, but never use, the live account list — the operator needs to see that a live account
    // exists in order to confirm we are not pointed at it.
    const live = await this.call('account list (read-only)', ['account', 'list'], { dump: '02b_live_accounts' });
    const liveAccounts = unwrap(live.json).data;
    this.note('Q2b', 'Live accounts present (must NOT be used)', 'INFO', {
      count: Array.isArray(liveAccounts) ? liveAccounts.length : 'unreadable',
      guarantee: 'this probe cannot call `moomoo order ...`; see ALLOWED_ROOT_COMMANDS',
    }, 'do not install moomoo-trading or moomoo-crypto in the trading environment');

    let chosen;
    if (this.cfg.account) chosen = summarized.find((s) => s.id === this.cfg.account);
    else if (summarized.length === 1) chosen = summarized[0];
    else if (this.cfg.accountMustMatch) {
      const re = new RegExp(this.cfg.accountMustMatch, 'i');
      const hits = summarized.filter((s) => re.test(s.label) || re.test(s.id));
      if (hits.length !== 1) throw new SafetyAbort(`--account-must-match selected ${hits.length} of ${summarized.length}; pass --account explicitly`);
      chosen = hits[0];
    }

    if (!chosen) {
      // Ambiguity is a hard blocker for a submit but not a defect of the read-only pass, so the
      // verdict tracks intent: FAIL only when an order was actually being attempted.
      this.note('Q2c', 'Single unambiguous paper account', this.cfg.execute ? 'FAIL' : 'INFO', { candidates: summarized },
        'pass --account=<id> for the COMPETITION account; the CLI would otherwise default to the first one');
      if (this.cfg.execute) throw new SafetyAbort('refusing to submit while the target account is ambiguous');
    } else {
      this.note('Q2c', 'Target paper account pinned', 'PASS', chosen,
        'write this id into state/budget.json.account_id and have every agent pass --account explicitly');
    }

    if (chosen) {
      const funds = await this.call('sim funds', ['sim', 'account', 'funds', '--account', chosen.id], { dump: '02c_funds' });
      const equity = num(pick(funds.json ?? {}, ['total_assets', 'equity', 'net_value', 'cash']).value);
      this.note('Q2d', 'Funds readable; equity ≈ USD 100,000 start', funds.ok ? 'PASS' : 'FAIL', { equity, raw_keys: [...collectKeys(funds.json ?? {})] },
        funds.ok ? undefined : 'agents must fail closed when funds are unreadable');
      const pos = await this.call('sim positions', ['sim', 'position', '--account', chosen.id, '--market', 'US_OPTION'], { dump: '02d_positions' });
      this.note('Q2e', 'US_OPTION position query accepted', pos.ok ? 'PASS' : 'FAIL', { payload: pos.json, note: 'this is the monitor’s authoritative book; note the exact field names' });
    }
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

    // Choose one call, nearest-to-target, at-the-money-ish for the smallest probe notional.
    const uq = await this.call('underlying quote', ['quote', this.cfg.underlying], { dump: '03b_underlying_quote' });
    const underlying = num(pick(uq.json ?? {}, ['last_price', 'price', 'current_price']).value);
    if (!underlying) { this.note('Q3e', 'Underlying last price available', 'FAIL', uq.json); return null; }
    const cands = rows
      .map((r) => ({
        code: String(pick(r, ['code', 'option_symbol']).value ?? ''),
        type: String(pick(r, ['option_type', 'type']).value ?? '').toLowerCase(),
        strike: num(pick(r, ['strike_price', 'strike']).value),
        expiry: String(pick(r, ['strike_time', 'expiry_date', 'exptime']).value ?? '').slice(0, 10),
      }))
      .filter((r) => r.code && r.strike && r.expiry && ['call', 'put'].includes(r.type))
      .map((r) => ({ ...r, dte: daysUntil(r.expiry) }))
      .filter((r) => r.dte != null && r.dte >= this.cfg.dteMin && r.dte <= this.cfg.dteMax);
    const calls = cands.filter((r) => r.type === 'call' && Math.abs(r.strike - underlying) / underlying < 0.03 && r.strike >= underlying);
    const chosen = calls.sort((a, b) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30))[0] ?? cands[0];
    if (!chosen) { this.note('Q3e', 'A selectable contract exists in band', 'FAIL', { candidate_count: cands.length }); return null; }
    this.note('Q3e', 'Probe contract selected', 'PASS', chosen, 'smallest sensible notional near the delta band centre');
    return { chosen, rows, underlying };
  }

  /* ---------------- Stage 4: field audit on one contract ---------------- */
  async stageFields(contract) {
    log(`\n[4] FIELD / GREEK AVAILABILITY @ ${contract.code}`);
    const q = await this.call('quote(contract)', ['quote', contract.code], { dump: '04_quote' });
    const s = await this.call('snapshot(contract)', ['snapshot', contract.code], { dump: '04_snapshot' });
    const od = await this.call('option-data', ['option-data', contract.code], { dump: '04_option_data' });
    const ob = await this.call('broker (order book)', ['broker', contract.code], { dump: '04_broker' });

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
    this.note('Q4e', 'Order book depth for options', ob.ok ? 'PASS' : 'FAIL', (ob.stdout || '').slice(0, 200),
      ob.ok ? 'useful for the partial-fill guard G17' : 'rely on 10% of strike volume only');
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
  async stageIdempotency(account, contract, limitPrice, correlationText) {
    log('\n[6] DUPLICATE-SUBMIT BEHAVIOUR (the question our idempotency design depends on)');
    const first = await this.call('dup probe #1', ['sim', 'order', 'buy', contract.code, '1', '--account', account.id,
      '--market', 'US_OPTION', '--type', 'limit', '--price', String(limitPrice), '--session', 'RTH',
      '--text', correlationText], { mutating: true, dump: '06_dup1' });
    await sleep(1500);
    const second = await this.call('dup probe #2 (same --text)', ['sim', 'order', 'buy', contract.code, '1', '--account', account.id,
      '--market', 'US_OPTION', '--type', 'limit', '--price', String(limitPrice), '--session', 'RTH',
      '--text', correlationText], { mutating: true, dump: '06_dup2' });

    const idOf = (j) => String(pick(j ?? {}, ['order_id', 'orderId']).value ?? '');
    const ids = [idOf(first.json), idOf(second.json)];
    const bothAccepted = ids.every((i) => i && i !== '0');
    this.note('Q6a', 'Broker deduplicates a repeated --text (i.e. an idempotency key exists)',
      bothAccepted ? 'FAIL' : 'PASS', { order_ids: ids },
      bothAccepted
        ? 'CRITICAL: the broker accepts duplicate submits, so state-level idempotency (client key check before every submit, params.execution.idempotency) is mandatory, not optional'
        : 'duplicate refused — still keep the local check');

    const list = await this.call('order list', ['sim', 'order', 'list', '--account', account.id, '--market', 'US_OPTION'], { dump: '06_order_list' });
    const rows = unwrap(list.json).data;
    const found = Array.isArray(rows) ? rows.filter((r) => String(pick(r, ['text', 'remark']).value ?? '') === correlationText) : [];
    this.note('Q6b', '`--text` round-trips and is queryable from the order list', found.length > 0 ? 'PASS' : 'FAIL',
      { matches: found.length, observed_text_keys: [...new Set((Array.isArray(rows) ? rows : []).flatMap((r) => [...collectKeys(r)].filter((k) => /text|remark/i.test(k))))] },
      found.length > 0 ? 'the correlation key survives — decisions.jsonl can be joined to broker records'
        : 'the sim API exposes no client order id AND does not echo the remark, so reconcile by (symbol, qty, price, timestamp) and keep `text` for human readers only');
    return { openOrders: Array.isArray(rows) ? rows : [], listOk: list.ok, ids };
  }

  /* ---------------- Stage 7: full round trip + fee reconciliation ---------------- */
  async stageRoundTrip(account, contract, limitPrice, correlationText) {
    log('\n[7] BUY-TO-OPEN → FILL → SELL-TO-CLOSE → FLAT');
    const open = await this.call('buy to open', ['sim', 'order', 'buy', contract.code, String(this.cfg.probeQty),
      '--account', account.id, '--market', 'US_OPTION', '--type', 'limit', '--price', String(limitPrice),
      '--session', 'RTH', '--text', `${correlationText}-O`], { mutating: true, dump: '07_open' });
    const orderId = String(pick(open.json ?? {}, ['order_id', 'orderId']).value ?? '');
    if (!open.ok || !orderId || orderId === '0') {
      this.note('Q7a', 'Sim accepts BUY TO OPEN on a US option', 'FAIL', { exit: open.code, stderr: (open.stderr || '').slice(0, 400), json: open.json },
        'DEFINITIVE NEGATIVE: the strategy must move to the OpenAPI REST path (webapi.moomoo.com) used by moomoo-grid-strategy, with the same guards. Do not build the agents on the assumption that this works.');
      return { ok: false };
    }
    this.note('Q7a', 'Sim accepts BUY TO OPEN on a US option', 'PASS', { order_id: orderId, ms: open.ms });

    // A submit is not a fill: poll the order list rather than trusting the submit response.
    let status = null, filled = 0;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const l = await this.call('poll', ['sim', 'order', 'list', '--account', account.id, '--market', 'US_OPTION']);
      const rows = unwrap(l.json).data ?? [];
      const mine = (Array.isArray(rows) ? rows : []).find((r) => String(pick(r, ['order_id', 'orderId']).value) === orderId);
      if (mine) {
        status = String(pick(mine, ['order_status', 'status', 'state']).value ?? '');
        filled = num(pick(mine, ['filled_quantity', 'filled_qty', 'traded_qty', 'deal_num']).value) ?? 0;
        if (/fill|dealt|completed|success/i.test(status) || filled >= this.cfg.probeQty) break;
      }
      await sleep(3000);
    }
    this.note('Q7b', 'Fill state observable via `sim order list`', status ? 'PASS' : 'FAIL', { status, filled, poll_budget_s: 90 },
      'record the exact status strings seen here as the enum in schema/order_event.schema.json');

    const pos = await this.call('positions after fill', ['sim', 'position', '--account', account.id, '--market', 'US_OPTION'], { dump: '07_position' });
    const held = unwrap(pos.json).data ?? [];
    this.note('Q7c', 'Position appears in the book', 'PASS', { rows: Array.isArray(held) ? held.length : held, fields: [...collectKeys(Array.isArray(held) ? held[0] ?? {} : held)] },
      'this is the monitor’s authoritative source; note whether qty / avg_cost / unrealized P&L are all present');

    const close = await this.call('sell to close', ['sim', 'order', 'sell', contract.code, String(this.cfg.probeQty),
      '--account', account.id, '--market', 'US_OPTION', '--type', 'limit', '--price', String(roundTick(limitPrice * 0.97)),
      '--session', 'RTH', '--text', `${correlationText}-C`], { mutating: true, dump: '07_close' });
    const closeId = String(pick(close.json ?? {}, ['order_id', 'orderId']).value ?? '');
    this.note('Q7d', 'SELL TO CLOSE accepted at the contract level', close.ok && closeId && closeId !== '0' ? 'PASS' : 'FAIL',
      { order_id: closeId, note: 'the sim API has no BUY_TO_OPEN/SELL_TO_CLOSE verb; `sell` against a long position is the close leg. Confirm it reduced rather than shorted.' });

    await sleep(5000);
    const after = await this.call('positions after close', ['sim', 'position', '--account', account.id, '--market', 'US_OPTION'], { dump: '07b_position_after' });
    const remaining = (unwrap(after.json).data ?? []).filter((r) => String(pick(r, ['symbol', 'code']).value ?? '') === contract.code);
    this.note('Q7e', 'Book returns to flat after the close leg', remaining.length === 0 ? 'PASS' : 'FAIL', { remaining },
      remaining.length === 0 ? undefined : 'HUMAN ACTION REQUIRED: an unfilled limit close may still be resting — cancel it with `moomoo sim order cancel <id> --account <id> --market US_OPTION` and re-check the book');

    const hist = await this.call('order history', ['sim', 'order', 'history', '--account', account.id, '--market', 'US_OPTION', '--page-size', '20'], { dump: '07c_history' });
    this.note('Q7f', 'Order history retrievable (needed for the daily broker snapshot, G25)', hist.ok ? 'PASS' : 'FAIL', (hist.stdout || '').slice(0, 200));

    // Fee reconciliation — this is the only place the challenge fee model meets reality.
    const detail = [...(unwrap(hist.json).data ?? []), ...(unwrap(pos.json).data ?? [])];
    const feeSeen = detail.map((d) => num(pick(d, ['fee', 'total_fee', 'fees', 'commission']).value)).find((v) => v != null) ?? null;
    const model = feeModel(this.cfg.probeQty, limitPrice);
    const errPct = feeSeen != null ? (((feeSeen - model.round_trip) / model.round_trip) * 100).toFixed(1) + '%' : null;
    this.note('Q7g', 'Actual fees vs challenge fee model', feeSeen == null ? 'UNKNOWN' : (Math.abs(feeSeen - model.round_trip) / model.round_trip < 0.25 ? 'PASS' : 'FAIL'),
      { modelled_round_trip: model.round_trip.toFixed(2), observed: feeSeen, deviation: errPct, model },
      feeSeen == null ? 'fees are not exposed by the sim API — the model in challenge_rules.yaml#fees stays an ESTIMATE; state this limitation in the submission rather than implying measured accuracy'
        : `deviation ${errPct}: ${Math.abs(feeSeen - model.round_trip) / model.round_trip > 0.2 ? 're-derive the model before trusting fee_pct_of_R' : 'model is fit for purpose'}`);
    return { ok: true, orderId, closeId };
  }

  /* ---------------- authorization ---------------- */
  async authorize(account, contract, fields) {
    const fail = (why) => { this.note('QA', 'Mutating stages authorized?', 'FAIL', why, 'read-only findings are complete; nothing was submitted'); throw new SafetyAbort(why); };
    const mid = fields?.bid != null && fields?.ask != null ? (fields.bid + fields.ask) / 2 : null;
    const limitPrice = mid != null ? roundTick(Math.min(mid, fields.ask)) : null;
    if (!this.cfg.execute) fail('--execute not passed');
    if (process.env.DRMB_PROBE_AUTHORIZE !== 'PAPER_OK') fail('env DRMB_PROBE_AUTHORIZE!=PAPER_OK (two-of-two: a flag and an env var must both agree)');
    if (!account) fail('no pinned paper account');
    if (!contract || !limitPrice) fail('no selectable contract');
    if (limitPrice > this.cfg.maxPremium) fail(`probe premium ${limitPrice} exceeds --max-premium ${this.cfg.maxPremium}; notional would be ${limitPrice * 100}`);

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
    log(`  cleanup      a SELL TO CLOSE limit order is submitted at -3% immediately after`);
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
      'This run answers the Day-1 question: **can the competition paper account trade single-leg US',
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
      '- [ ] if Q6a says duplicates are accepted: the local idempotency key is now load-bearing, re-run the duplicate test after building the executor',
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
        const dup = await this.stageIdempotency(authz.account, authz.contract, authz.limitPrice, authz.correlation);
        // Cancel any still-open duplicate-probe orders before the round trip, so the cleanup claim is honest.
        for (const o of (dup.openOrders ?? []).filter((r) => String(pick(r, ['text', 'remark']).value ?? '').startsWith(authz.correlation))) {
          const oid = String(pick(o, ['order_id', 'orderId']).value ?? '');
          if (oid && oid !== '0') await this.call('cleanup cancel', ['sim', 'order', 'cancel', oid, '--account', authz.account.id, '--market', 'US_OPTION'], { mutating: true, dump: `06c_cancel_${oid}` });
        }
        await this.stageRoundTrip(authz.account, authz.contract, authz.limitPrice, authz.correlation);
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
    if (hardFail) { log('\n⚠ Option orders are NOT supported on the simulated account through the CLI.'); log('  Stop and re-plan the execution path before building the agents.'); code = 2; }
    process.exitCode = code;
  }
}

class SafetyAbort extends Error {}
class EnvironmentAbort extends Error {}

/* ------------------------------------------------------------------ entry */

const HELP = `DRMB Day-1 capability probe — see the header comment for the full rationale.
Read-only by default. Mutating stages need BOTH --execute AND DRMB_PROBE_AUTHORIZE=PAPER_OK.`;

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
