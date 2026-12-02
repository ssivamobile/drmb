#!/usr/bin/env node
/**
 * monitor_tick.mjs — the completed monitor tick, performed in code.
 *
 * WHY THIS EXISTS
 * The ticks on 18 and 19 Nov were each a fresh scratch script under `.run/` with the broker figures pasted
 * into a `const broker = { cash: 100000, positions: 0, … }` literal by the run that had just read them.
 * That costs twice. Wall clock: a fast tick took a median 63.1s and completed ticks landed 95.7-183.7s
 * apart against `execution.heartbeat_max_age_seconds: 60`, so every entry was refused with WATCHDOG_SILENT
 * all morning. Evidence: the reconciliation compared `state/budget.json` against numbers a model had
 * copied out of the transcript, which does not prove the book is flat. A tick that does not itself read
 * the broker cannot be what authorises an entry.
 *
 * WHAT `fast` OWEs
 * scripts/monitor_tick_mode.mjs decides the scope, not this file. A fast tick owes the real broker reads,
 * the account pin, the position-count reconciliation, a schema-valid heartbeat and one decision line. It
 * skips the chain, exit, heat and ladder work that only a position needs — which is why it is only allowed
 * when there is no position.
 *
 * WHAT IT REFUSES
 * Anything but `fast`: it exits 2 and writes nothing, so a full or halt tick stays the monitor agent's
 * job instead of becoming a partial tick that claims to have completed. It also refuses another account,
 * an unreadable read, an order status it cannot prove terminal, and any disagreement between the broker
 * and our books. On every refusal no heartbeat is published, because an incomplete tick must not be able
 * to enable entries.
 *
 * USAGE
 *   node scripts/monitor_tick.mjs --selftest
 *   node scripts/monitor_tick.mjs --dry-run
 *   node scripts/monitor_tick.mjs
 *   node scripts/monitor_tick.mjs --read-from DIR [--run-id ID] [--tick-started ISO] [--now ISO] [--state-dir DIR]
 *
 * --read-from is how the MCP-only local lane uses this file: the run saves the four sim_* payloads it read
 * (accounts.json, funds.json, positions.json, orders.json) into its own directory and the tick is executed
 * here. --fixture-dir is the same reader under its original test name.
 *
 * Exits 0 published a heartbeat, 2 the code said full or halt (state untouched), 3 a mismatch or an
 * unreadable read, 4 the account pin failed.
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tickMode } from './monitor_tick_mode.mjs';
import { rollover } from './budget_rollover.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readYaml(path) {
  const script = 'require "yaml"; require "json"; print (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json';
  const r = spawnSync('ruby', ['-e', script, path], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot read YAML at ${path}: ${(r.stderr || 'ruby failed').trim()}`);
  return JSON.parse(r.stdout);
}

/** The only account this system may touch. Read from config, never from an argument. */
export function paperAccount(root = ROOT) {
  const pin = JSON.parse(readFileSync(join(root, 'config/schedule.json'), 'utf8')).paper_account;
  if (!pin || typeof pin.account_id !== 'string' || pin.account_kind !== 'SIMULATE'
      || !Number.isInteger(pin.account_type) || !Number.isInteger(pin.market_id)) {
    throw new Error('PAPER_ACCOUNT_PIN_MISSING');
  }
  if (pin.account_id !== '2037813' || pin.account_type !== 1 || pin.market_id !== 100) throw new Error('PAPER_ACCOUNT_PIN_MISMATCH');
  return pin;
}

/**
 * An open position is exposure, not a row. On 19 Nov the stock probe left `pstn_id 719735` behind as
 * `qty "0", mv "0"`, and `sim position --market US_OPTION` returns that stock row anyway — the CLI's
 * market filter does not restrict the position list. Counting rows would then report one open position
 * forever, disagree with the budget, and wedge the heartbeat after the first round trip. A row with no
 * quantity but a nonzero market value is treated as open, because that combination is not understood and
 * guessing it flat is the wrong direction.
 */
/** Open rows of the position ledger text: last line per position_id wins, qty > 0 and not closed. */
export function openLedgerRows(text) {
  const by = new Map();
  for (const l of text.split('\n')) { if (l.trim()) { const p = JSON.parse(l); if (p?.position_id) by.set(p.position_id, p); } }
  return [...by.values()].filter((p) => Number(p.qty) > 0 && String(p.state ?? 'open') !== 'closed');
}

export function openPositionsOf(rows) {
  return rows.filter((r) => Number(r?.qty) !== 0 || Number(r?.mv) !== 0);
}

/**
 * A row is working unless this file can *prove* it is finished. Two shapes are provable:
 * `cum_qty === qty` with a positive quantity (fully filled — the 19 Nov stock round trip returned orders
 * 3117912 and 3117916 as `status 4, qty 1, cum_qty 1`), and the cancelled shape recorded in
 * docs/cli_surface.md (`status 5, cum_qty 0`, order 3115997). A partial fill, an unlisted status or a
 * missing field is working, which sends the tick to `full`. The status enum is deliberately not trusted on
 * its own — docs/cli_surface.md says to reconcile against `cum_qty` and `sim position`, not a code.
 */
const CANCELLED_WITHOUT_FILL = new Set([5]);
export function workingOrdersOf(rows) {
  return rows.filter((o) => {
    const qty = Number(o?.qty);
    const cum = Number(o?.cum_qty);
    if (Number.isFinite(qty) && qty > 0 && cum === qty) return false;
    if (CANCELLED_WITHOUT_FILL.has(Number(o?.status)) && cum === 0) return false;
    return true;
  });
}

/** Empty broker reads come back as `{}`, populated ones as `{orders: […]}` or a bare array. */
export function rowsFrom(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload[key])) return payload[key];
    if (Object.keys(payload).length === 0) return [];
    const single = Object.values(payload);
    if (single.length === 1 && Array.isArray(single[0])) return single[0];
    throw new Error(`UNEXPECTED_SHAPE:${key}`);
  }
  throw new Error(`UNREADABLE:${key}`);
}

function cli(args) {
  const r = spawnSync('moomoo', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`CLI_FAIL ${args.join(' ')}: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 200)}`);
  try { return JSON.parse(r.stdout); } catch { throw new Error(`CLI_JSON ${args.join(' ')}: ${String(r.stdout).trim().slice(0, 120)}`); }
}

const CLI_READS = ['sim account list', 'sim account funds', 'sim position US_OPTION', 'sim order list US_OPTION'];
const MCP_READS = ['sim_trade_account_list', 'sim_trade_cash_info', 'sim_trade_position_list', 'sim_trade_history_order_list'];

function unwrapEnvelope(payload, name) {
  if (payload && typeof payload === 'object' && 'ret_code' in payload) {
    if (Number(payload.ret_code) !== 0) throw new Error(`BROKER_READ_FAILED ${name} ret_code=${payload.ret_code} ${String(payload.ret_msg).slice(0, 80)}`);
    return payload.data ?? {};
  }
  return payload;
}

export function makeReader(pin, readsDir) {
  if (readsDir) {
    const at = (n) => unwrapEnvelope(JSON.parse(readFileSync(join(readsDir, n), 'utf8')), n);
    // The names recorded in the decision line are the calls that produced these payloads. On this lane
    // that is the MCP connector (docs/mcp_surface.md §3b), never the CLI — a decision that claimed
    // `sim account list` would be claiming a read the local run contract forbids.
    return {
      via: 'mcp-payload-dir',
      reads: MCP_READS,
      accounts: () => at('accounts.json'), funds: () => at('funds.json'), positions: () => at('positions.json'), orders: () => at('orders.json'),
    };
  }
  const fmt = ['--format', 'json'];
  return {
    via: 'cli',
    reads: CLI_READS,
    accounts: () => cli(['sim', 'account', 'list', ...fmt]),
    funds: () => cli(['sim', 'account', 'funds', '--account', pin.account_id, ...fmt]),
    positions: () => cli(['sim', 'position', '--account', pin.account_id, '--market', 'US_OPTION', ...fmt]),
    orders: () => cli(['sim', 'order', 'list', '--account', pin.account_id, '--market', 'US_OPTION', ...fmt]),
  };
}

/**
 * The pin is checked before any other read is trusted, and a broker row that disagrees about account_type
 * or market_id stops the tick. Account 546005 is a real HK paper account on this login and it must not be
 * readable as if it were the competition account.
 */
export function observe(reader, pin) {
  const accounts = rowsFrom(reader.accounts(), 'accounts');
  const row = accounts.find((a) => String(a?.account_id) === pin.account_id);
  if (!row) throw new Error(`ACCOUNT_PIN_ABSENT:${pin.account_id}`);
  if (Number(row.account_type) !== Number(pin.account_type) || Number(row.market_id) !== pin.market_id) {
    throw new Error(`ACCOUNT_PIN_MISMATCH:${pin.account_id} type=${row.account_type} market=${row.market_id}`);
  }
  const funds = reader.funds();
  const positionRows = rowsFrom(reader.positions(), 'positions');
  const orders = rowsFrom(reader.orders(), 'orders');
  const cash = Number(funds.balance);
  const equity = Number(funds.total_asset);
  return {
    account: row, positions: openPositionsOf(positionRows), positionRows,
    ghostPositionRows: positionRows.length - openPositionsOf(positionRows).length,
    orders, workingOrders: workingOrdersOf(orders), cash, equity,
    read_via: reader.via || 'cli', broker_reads: reader.reads || CLI_READS,
  };
}

/**
 * The decision, with no file access. Returns what to write, or nothing at all when the tick is not a
 * completed fast tick.
 */
export function buildTick({ pin, obs, budget, ladder, nowMs, startedMs, priorHeartbeat, positionsFileRows, flattenOutstanding, configVersion, runId, ceilingS }) {
  const ts = new Date(nowMs).toISOString();
  const rolled = rollover(budget, nowMs);
  const base = rolled.budget;

  const agrees = {
    cash: base.cash === obs.cash,
    equity: base.equity === obs.equity,
    positions_open: base.positions_open === obs.positions.length,
  };
  const verdict = tickMode({
    positions: obs.positions,
    workingOrders: obs.workingOrders,
    cash: obs.cash,
    equity: obs.equity,
    budgetEquity: base.equity,
    positionsFileCount: positionsFileRows,
    flattenOutstanding,
    activeRung: base.drawdown_rung_active ?? null,
  }, ladder);

  const gap = priorHeartbeat?.ts && Number.isFinite(Date.parse(priorHeartbeat.ts))
    ? Math.round(((nowMs - Date.parse(priorHeartbeat.ts)) / 1000) * 10) / 10
    : null;
  const duration = Math.round(((nowMs - startedMs) / 1000) * 10) / 10;

  const common = {
    mode: verdict.mode,
    reasons: verdict.reasons,
    tick_agrees: agrees,
    completed_tick_gap_s: gap,
    heartbeat_ceiling_s: ceilingS,
    duration_s: duration,
    ts,
  };
  if (!Object.values(agrees).every(Boolean)) return { ...common, publishes: false, fatal: 'STATE_MISMATCH' };
  if (verdict.mode !== 'fast') return { ...common, publishes: false, fatal: null };

  const heartbeat = {
    ts, run_id: runId, source: 'monitor_tick', account_id: pin.account_id,
    health: 'ok', positions_checked: obs.positions.length,
  };
  const decision = {
    decision_id: null, ts, run_id: runId, agent: 'monitor', stage: 'monitor',
    action: 'no_trade', reason_code: 'MONITOR_TICK_OK', config_version: configVersion,
    reason: `Code tick ${ts} via scripts/monitor_tick.mjs. ${verdict.reasons.join(',')} after real reads of account ${pin.account_id} (type ${obs.account.account_type}, market ${obs.account.market_id}): ${obs.positions.length} position(s), ${obs.workingOrders.length} working order(s), cash ${obs.cash}, total_asset ${obs.equity}. Budget agreed on cash/equity/positions_open. Heartbeat published; no exit, heat or ladder subject on a flat book. Duration ${duration}s, prior completed tick ${gap ?? 'unknown'}s vs ceiling ${ceilingS}s. kill_switch untouched.`,
    thresholds_used: { 'execution.heartbeat_max_age_seconds': ceilingS },
    metrics: {
      lane: 'local',
      tick_mode: verdict.mode,
      tick_mode_reasons: verdict.reasons,
      tick_duration_seconds: duration,
      completed_tick_gap_s: gap,
      heartbeat_ceiling_s: ceilingS,
      cadence_ok: gap === null ? null : gap <= ceilingS,
      positions_broker: obs.positions.length,
      position_rows_returned: obs.positionRows.length,
      ghost_position_rows: obs.ghostPositionRows,
      positions_local: base.positions_open,
      positions_file_rows: positionsFileRows,
      working_orders: obs.working_orders ?? obs.workingOrders.length,
      orders_seen_in_read: obs.orders.length,
      flatten_instruction_present: flattenOutstanding,
      cash: obs.cash,
      equity: obs.equity,
      budget_rolled: rolled.reason,
      broker_reads: obs.broker_reads || CLI_READS,
      broker_read_transport: obs.read_via || 'cli',
    },
  };
  const budgetPatch = { cash: obs.cash, equity: obs.equity, positions_open: obs.positions.length, as_of: ts };
  return { ...common, publishes: true, fatal: null, heartbeat, decision, budgetPatch, rolled };
}

/** Producer-side check against the same schema the entry gate enforces. Never a substitute for the gate. */
export function heartbeatProblems(hb, schema) {
  const out = [];
  const props = schema.properties ?? {};
  const required = schema.required ?? [];
  for (const k of required) if (hb[k] === undefined) out.push(`$.${k}: required and absent`);
  if (schema.additionalProperties === false) {
    for (const k of Object.keys(hb)) if (!props[k]) out.push(`$.${k}: not allowed by schema`);
  }
  for (const [k, s] of Object.entries(props)) {
    if (hb[k] === undefined) continue;
    if (s.type === 'string' && typeof hb[k] !== 'string') out.push(`$.${k}: not a string`);
    if (s.type === 'integer' && !Number.isInteger(hb[k])) out.push(`$.${k}: not an integer`);
    if ('const' in s && hb[k] !== s.const) out.push(`$.${k}: must be ${JSON.stringify(s.const)}`);
    if (s.pattern && typeof hb[k] === 'string' && !new RegExp(s.pattern).test(hb[k])) out.push(`$.${k}: does not match ${s.pattern}`);
    if (s.format === 'date-time' && (typeof hb[k] !== 'string' || !Number.isFinite(Date.parse(hb[k])))) out.push(`$.${k}: not a valid date-time`);
    if (s.minimum !== undefined && hb[k] < s.minimum) out.push(`$.${k}: below minimum ${s.minimum}`);
  }
  return out;
}

export function writeAtomic(path, text) {
  const tmp = `${path}.tick.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function nextDecisionId(stateDir, tsIso) {
  const prefix = `D-${tsIso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-`;
  let n = 0;
  try {
    for (const line of readFileSync(join(stateDir, 'decisions.jsonl'), 'utf8').split('\n')) {
      const m = line.match(/"decision_id":"(D-[0-9]{8}-[0-9]{6}-[0-9]{2,4})"/);
      if (m && m[1].startsWith(prefix)) n = Math.max(n, Number(m[1].slice(prefix.length)));
    }
  } catch { /* no ledger yet */ }
  return `${prefix}${String(n + 1).padStart(2, '0')}`;
}

export function configVersion(root = ROOT) {
  const rev = (f) => {
    const m = readFileSync(join(root, f), 'utf8').match(/^\s*revision:\s*"?([^"\n]+)"?/m);
    if (!m) throw new Error(`REVISION_ABSENT:${f}`);
    return m[1].trim();
  };
  return [rev('config/params.yaml'), rev('config/challenge_rules.yaml'), rev('config/universe.yaml'), rev('config/macro_calendar.yaml')].join(' ');
}

function run(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  // `--read-from` is the production input on this lane: a directory of the broker payloads the run itself
  // fetched over MCP. `--fixture-dir` is the same reader under its original test name. The default reader
  // shells out to the moomoo CLI, which the local run contract forbids, so before this flag existed every
  // monitor tick wrote its own wrapper (`.run/monitor-20261119T1626Z-local-49166/fast_tick.mjs`) around
  // `buildTick` — the scratch-script cost this file exists to remove, back again by another door.
  const readsDir = flag('read-from') ?? flag('fixture-dir');
  const stateDir = resolve(flag('state-dir') ?? join(ROOT, 'state'));
  const dry = argv.includes('--dry-run');
  const startedMs = flag('tick-started') ? Date.parse(flag('tick-started')) : Date.now();
  if (!Number.isFinite(startedMs)) throw new Error('--tick-started must be ISO-8601');

  const pin = paperAccount();
  const params = readYaml(join(ROOT, 'config/params.yaml'));
  const ladder = params.drawdown_ladder;
  const ceilingS = params.execution.heartbeat_max_age_seconds;

  const obs = observe(makeReader(pin, readsDir), pin);
  // Completion is sampled after the reads, not before them: `tick_duration_seconds` is the number the
  // cadence question turns on, and stamping it from the same instant that starts the clock reports 0s for a
  // tick that spent two seconds in the broker.
  const nowMs = flag('now') ? Date.parse(flag('now')) : Date.now();
  if (!Number.isFinite(nowMs) || nowMs < startedMs) throw new Error('--now must be ISO-8601 and not before --tick-started');
  const runId = flag('run-id') ?? `monitor-${new Date(nowMs).toISOString().slice(0, 16).replace(/[-:]/g, '')}Z-code-${process.pid}`;
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error('RUN_ID_SHAPE');

  const budget = JSON.parse(readFileSync(join(stateDir, 'budget.json'), 'utf8'));
  let priorHeartbeat = null;
  try { priorHeartbeat = JSON.parse(readFileSync(join(stateDir, 'heartbeat.json'), 'utf8')); } catch { /* missing heartbeat is its own gap */ }
  // OPEN positions in the append-only ledger (last line per position_id wins), not raw lines: a ledger is history, so
  // counting lines made any book that had ever held a position disagree with a flat broker read forever.
  const positionsFileRows = existsSync(join(stateDir, 'positions.jsonl')) ? openLedgerRows(readFileSync(join(stateDir, 'positions.jsonl'), 'utf8')).length : 0;

  const tick = buildTick({
    pin, obs, budget, ladder, nowMs, startedMs, priorHeartbeat, positionsFileRows,
    flattenOutstanding: existsSync(join(stateDir, 'flatten_instruction.json')),
    configVersion: configVersion(), runId, ceilingS,
  });

  if (tick.fatal) {
    console.error(`${tick.fatal} ${JSON.stringify(tick.tick_agrees)} — no heartbeat published`);
    return 3;
  }
  if (!tick.publishes) {
    console.log(JSON.stringify({ publishes: false, mode: tick.mode, reasons: tick.reasons, completed_tick_gap_s: tick.completed_tick_gap_s }));
    console.error(`mode=${tick.mode}: the full monitor must perform this tick; scripts/monitor_tick.mjs wrote nothing`);
    return 2;
  }

  const schema = JSON.parse(readFileSync(join(ROOT, 'schema/heartbeat.schema.json'), 'utf8'));
  const problems = heartbeatProblems(tick.heartbeat, schema);
  if (problems.length) {
    console.error(`HEARTBEAT_SCHEMA_REJECTED ${problems.join('; ')} — no heartbeat published`);
    return 3;
  }

  const decision = { ...tick.decision, decision_id: nextDecisionId(stateDir, tick.ts) };
  const decisionSchema = JSON.parse(readFileSync(join(ROOT, 'schema/decision.schema.json'), 'utf8'));
  const dp = Object.keys(decision).filter((k) => !(decisionSchema.properties ?? {})[k]);
  if (dp.length) { console.error(`DECISION_SCHEMA_REJECTED unknown fields ${dp.join(',')} — nothing written`); return 3; }
  for (const k of decisionSchema.required ?? []) if (decision[k] === undefined) { console.error(`DECISION_SCHEMA_REJECTED missing ${k}`); return 3; }

  if (dry) {
    console.log(JSON.stringify({ publishes: true, dry_run: true, heartbeat: tick.heartbeat, decision_id: decision.decision_id, budget_patch: tick.budgetPatch }, null, 1));
    return 0;
  }

  const rolledBudget = { ...tick.rolled.budget, ...tick.budgetPatch };
  writeAtomic(join(stateDir, 'budget.json'), `${JSON.stringify(rolledBudget, null, 1)}\n`);
  writeAtomic(join(stateDir, 'heartbeat.json'), `${JSON.stringify(tick.heartbeat, null, 1)}\n`);
  writeFileSync(join(stateDir, 'decisions.jsonl'), `${JSON.stringify(decision)}\n`, { flag: 'a' });
  console.log(JSON.stringify({
    publishes: true, decision_id: decision.decision_id, tick_mode: tick.mode,
    tick_duration_seconds: tick.duration_s, completed_tick_gap_s: tick.completed_tick_gap_s,
    cadence_ok: decision.metrics.cadence_ok,
    heartbeat_ts: tick.heartbeat.ts, positions_checked: tick.heartbeat.positions_checked,
  }));
  return 0;
}

function selftest() {
  const asserts = [];
  const check = (name, fn) => { try { fn(); asserts.push(`ok   ${name}`); } catch (e) { asserts.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };
  const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); };
  const ladder = [{ id: 'L1', trigger_pct: 0.025 }];
  const pin = { account_id: '2037813', account_kind: 'SIMULATE', account_type: 1, market_id: 100 };
  const nowMs = Date.parse('2026-11-19T15:00:00.000Z');
  const flatBudget = { date: '2026-11-19', kill_switch: false, cash: 100000, equity: 100000, positions_open: 0, orders_executed_today: 0, day_pnl_pct: 0, drawdown_rung_active: null, notes: ['keep me'] };
  const obs = (o = {}) => ({ account: { account_id: '2037813', account_type: 1, market_id: 100 }, positions: [], positionRows: [], ghostPositionRows: 0, orders: [], workingOrders: [], cash: 100000, equity: 100000, ...o });
  const tick = (o = {}) => buildTick({
    pin, obs: o.obs ?? obs(), budget: o.budget ?? flatBudget, ladder, nowMs, startedMs: nowMs - 5000,
    priorHeartbeat: 'priorHeartbeat' in o ? o.priorHeartbeat : { ts: new Date(nowMs - 40000).toISOString() },
    positionsFileRows: o.positionsFileRows ?? 0, flattenOutstanding: o.flattenOutstanding ?? false,
    configVersion: 'params@0000009 rules@0000005 universe@0000004 macro@0000001', runId: o.runId ?? 'monitor-test-run-1', ceilingS: 60,
  });

  check('a flat book with no working orders publishes', () => {
    const t = tick();
    eq(t.publishes, true, 'publishes'); eq(t.mode, 'fast', 'mode');
    eq(Object.keys(t.heartbeat).sort(), ['account_id', 'health', 'positions_checked', 'run_id', 'source', 'ts'].sort(), 'heartbeat key set');
    eq(t.heartbeat.account_id, '2037813', 'account');
    eq(t.budgetPatch, { cash: 100000, equity: 100000, positions_open: 0, as_of: t.ts }, 'budget patch is exactly the observed fields');
    eq(t.decision.reason_code, 'MONITOR_TICK_OK', 'reason code');
  });
  check('kill_switch is never in the patch, and notes survive the roll', () => {
    const t = tick({ budget: { ...flatBudget, kill_switch: true, notes: ['operator note'] } });
    if ('kill_switch' in t.budgetPatch) throw new Error('patch carries kill_switch');
    eq(t.rolled.budget.kill_switch, true, 'kill_switch preserved');
    eq(t.rolled.budget.notes, ['operator note'], 'notes preserved');
  });
  check('the published heartbeat passes the schema the gate enforces', () => {
    const schema = JSON.parse(readFileSync(join(ROOT, 'schema/heartbeat.schema.json'), 'utf8'));
    eq(heartbeatProblems(tick().heartbeat, schema), [], 'problems');
    eq(heartbeatProblems({ ...tick().heartbeat, source: 'timer' }, schema).length > 0, true, 'a timer heartbeat must be rejected');
    eq(heartbeatProblems({ ...tick().heartbeat, lease_token: 'x' }, schema).length > 0, true, 'an extra field must be rejected');
    eq(heartbeatProblems({ ...tick().heartbeat, positions_checked: '0' }, schema).length > 0, true, 'a string count must be rejected');
    eq(heartbeatProblems({ ...tick().heartbeat, account_id: 2037813 }, schema).length > 0, true, 'a numeric account id must be rejected');
    eq(heartbeatProblems({ ...tick().heartbeat, run_id: 123 }, schema).length > 0, true, 'a numeric run id must be rejected');
    eq(heartbeatProblems({ ...tick().heartbeat, ts: 'not-a-date' }, schema).length > 0, true, 'an invalid timestamp must be rejected');
  });
  check('the account pin rejects the historical account, old broker type, and another market', () => {
    const root = mkdtempSync(join(tmpdir(), 'drmb-paper-pin-'));
    try {
      mkdirSync(join(root, 'config'));
      const schedule = join(root, 'config/schedule.json');
      writeFileSync(schedule, JSON.stringify({ paper_account: { ...pin, account_id: '5829941' } }));
      let error;
      try { paperAccount(root); } catch (caught) { error = caught; }
      if (!error || !/PAPER_ACCOUNT_PIN_MISMATCH/.test(String(error))) throw new Error('another account was accepted');
      writeFileSync(schedule, JSON.stringify({ paper_account: { ...pin, account_type: 2 } }));
      error = undefined;
      try { paperAccount(root); } catch (caught) { error = caught; }
      if (!error || !/PAPER_ACCOUNT_PIN_MISMATCH/.test(String(error))) throw new Error('another broker type was accepted');
      writeFileSync(schedule, JSON.stringify({ paper_account: { ...pin, market_id: 11 } }));
      error = undefined;
      try { paperAccount(root); } catch (caught) { error = caught; }
      if (!error || !/PAPER_ACCOUNT_PIN_MISMATCH/.test(String(error))) throw new Error('another market was accepted');
      writeFileSync(schedule, JSON.stringify({ paper_account: pin }));
      eq(paperAccount(root), pin, 'approved pin');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  check('a position forces full and publishes nothing', () => {
    const rows = [{ symbol: 'XLU261218C43000' }];
    const t = tick({ obs: obs({ positions: rows }), budget: { ...flatBudget, positions_open: 1 } });
    eq(t.mode, 'full', 'mode'); eq(t.fatal, null, 'books agreeing with an open position is not a mismatch');
    eq(t.publishes, false, 'publishes'); eq(t.reasons.includes('POSITIONS_OPEN'), true, 'reason');
  });
  check('an open position the books do not know about is a mismatch, not a full tick', () => {
    const t = tick({ obs: obs({ positions: [{ symbol: 'XLU261218C43000' }] }) });
    eq(t.fatal, 'STATE_MISMATCH', 'fatal'); eq(t.publishes, false, 'publishes');
  });
  check('an unknown order status is a working order, not a fast tick', () => {
    eq(workingOrdersOf([{ status: 5, cum_qty: '0' }]), [], 'observed cancelled with no fill');
    eq(workingOrdersOf([{ status: 3, cum_qty: '0' }]).length, 1, 'status 3 is not provably terminal');
    eq(workingOrdersOf([{ status: 5, cum_qty: '2' }]).length, 1, 'a cancelled order with a fill is not flat');
    eq(workingOrdersOf([{ status: undefined, cum_qty: '0' }]).length, 1, 'a missing status is never treated as terminal');
    eq(workingOrdersOf([{ status: 4, qty: '1', cum_qty: '1', stock_symbol: 'SPY' }]), [], 'a fully filled order is not working (19 Nov stock round trip)');
    eq(workingOrdersOf([{ status: 4, qty: '2', cum_qty: '1' }]).length, 1, 'a partial fill still has an unfilled remainder');
    eq(workingOrdersOf([{ status: 4 }]).length, 1, 'a filled-looking status with no quantity fields proves nothing');
    const roundTrip = [{ order_id: '3117912', status: 4, qty: '1', cum_qty: '1' }, { order_id: '3117916', status: 4, qty: '1', cum_qty: '1' }, { order_id: '3115997', status: 5, qty: '1', cum_qty: '0' }];
    eq(workingOrdersOf(roundTrip), [], 'the whole 19 Nov order list is terminal, so the book may be fast');
  });
  check('broker and books disagreeing is fatal and publishes nothing', () => {
    const t = tick({ budget: { ...flatBudget, positions_open: 3 } });
    eq(t.fatal, 'STATE_MISMATCH', 'fatal'); eq(t.publishes, false, 'publishes');
    eq(t.tick_agrees, { cash: true, equity: true, positions_open: false }, 'which measure disagreed');
    eq(tick({ obs: obs({ cash: 99000 }) }).fatal, 'STATE_MISMATCH', 'cash drift is a mismatch, not a re-mark');
  });
  check('a working order the broker still lists forces full', () => {
    const t = tick({ obs: obs({ orders: [{ status: 1, cum_qty: '0' }], workingOrders: [{ status: 1, cum_qty: '0' }] }) });
    eq(t.mode, 'full', 'mode'); eq(t.publishes, false, 'publishes');
  });
  check('an open row in our own positions file disagrees with a flat broker read', () => {
    const t = tick({ positionsFileRows: 1 });
    eq(t.mode, 'full', 'mode'); eq(t.reasons.includes('POSITIONS_FILE_DISAGREES'), true, 'reason');
  });
  check('outstanding flatten instructions are never fast', () => {
    eq(tick({ flattenOutstanding: true }).reasons.includes('FLATTEN_INSTRUCTION_OUTSTANDING'), true, 'reason');
  });
  check('the gap and duration are measured, and cadence failure is visible without blocking the tick', () => {
    const slow = tick({ priorHeartbeat: { ts: new Date(nowMs - 150000).toISOString() } });
    eq(slow.completed_tick_gap_s, 150, 'gap'); eq(slow.publishes, true, 'this tick is still completed');
    eq(slow.decision.metrics.cadence_ok, false, 'cadence failure is recorded, and it does not stop this tick from completing');
    eq(tick({ priorHeartbeat: null }).completed_tick_gap_s, null, 'no prior heartbeat is no gap, not a zero gap');
  });
  check('a stale budget date rolls before it is re-marked, never backwards', () => {
    const t = tick({ budget: { ...flatBudget, date: '2026-11-18', orders_executed_today: 7 } });
    eq(t.rolled.budget.date, '2026-11-19', 'rolled to the ET date');
    eq(t.rolled.budget.orders_executed_today, 0, 'the daily counter reset with the date');
  });
  check('the pin is enforced before anything is trusted', () => {
    let e = '';
    try { observe(() => { throw new Error('no read should happen'); }, pin); } catch { /* reader shape */ }
    const fixture = { accounts: () => ({ accounts: [{ account_id: '546005', account_type: 1, market_id: 1 }] }), funds: () => ({}), positions: () => ({}), orders: () => ({}) };
    try { observe(fixture, pin); } catch (err) { e = err.message; }
    if (!/ACCOUNT_PIN_ABSENT/.test(e)) throw new Error(`absent pinned account read as fine: ${e}`);
    const wrongShape = { accounts: () => ({ accounts: [{ account_id: '2037813', account_type: 1, market_id: 1 }] }), funds: () => ({}), positions: () => ({}), orders: () => ({}) };
    e = '';
    try { observe(wrongShape, pin); } catch (err) { e = err.message; }
    if (!/ACCOUNT_PIN_MISMATCH/.test(e)) throw new Error(`type/market drift accepted: ${e}`);
    const oldType = { accounts: () => ({ accounts: [{ account_id: '2037813', account_type: 2, market_id: 100 }] }), funds: () => ({}), positions: () => ({}), orders: () => ({}) };
    e = '';
    try { observe(oldType, pin); } catch (err) { e = err.message; }
    if (!/ACCOUNT_PIN_MISMATCH/.test(e)) throw new Error(`old broker type accepted: ${e}`);
  });
  // The production input path, end to end: MCP payloads on disk in, heartbeat and decision line out.
  // Everything above tests buildTick as a library; the runs that improvised wrappers were working around
  // the *absence* of a tested command, so the command itself is what this case has to prove.
  check('--read-from publishes a heartbeat from saved broker payloads', () => {
    const reads = mkdtempSync(join(tmpdir(), 'drmb-tick-reads-'));
    const state = mkdtempSync(join(tmpdir(), 'drmb-tick-state-'));
    // Mixed on purpose: the connector's `data` object is what the 19 Nov runs saved, the full
    // `{ret_code, ret_msg, data}` envelope is what a run gets if it dumps the tool result verbatim, and
    // every numeric arrives as a string. Accepting only one of the three sends the run back to a wrapper.
    const acc = { accounts: [{ account_id: '2037813', account_type: 1, market_id: 100 }, { account_id: '546005', account_type: 1, market_id: 1 }] };
    writeFileSync(join(reads, 'accounts.json'), JSON.stringify(acc));
    writeFileSync(join(reads, 'funds.json'), JSON.stringify({ ret_code: 0, ret_msg: 'success', data: { balance: '99000.00', total_asset: '99997.86' } }));
    writeFileSync(join(reads, 'positions.json'), JSON.stringify([{ symbol: 'SPY', qty: '0', mv: '0', cur_price: '728.31', today_profit: '-0.15' }]));
    writeFileSync(join(reads, 'orders.json'), JSON.stringify({ orders: [{ order_id: '3117916', status: 4, qty: '1', cum_qty: '1', create_time: '1795099628000000' }] }));
    writeFileSync(join(state, 'budget.json'), JSON.stringify({ ...flatBudget, cash: 99000, equity: 99997.86 }, null, 1));
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/monitor_tick.mjs'), '--read-from', reads, '--state-dir', state,
      '--now', new Date(nowMs).toISOString(), '--tick-started', new Date(nowMs - 5000).toISOString(), '--run-id', 'monitor-selftest-run'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${(r.stderr || r.stdout).slice(0, 200)}`);
    const hb = JSON.parse(readFileSync(join(state, 'heartbeat.json'), 'utf8'));
    eq(hb.source, 'monitor_tick', 'heartbeat source');
    eq(hb.account_id, '2037813', 'heartbeat account');
    eq(hb.positions_checked, 0, 'positions checked');
    const line = JSON.parse(readFileSync(join(state, 'decisions.jsonl'), 'utf8').trim());
    eq(line.reason_code, 'MONITOR_TICK_OK', 'decision reason');
    if (line.decision_id === hb.run_id) throw new Error('decision_id must come from the ledger, not the run id');
    eq(line.metrics.broker_read_transport, 'mcp-payload-dir', 'transport recorded');
    eq(line.metrics.broker_reads, MCP_READS, 'the reads recorded are the MCP calls, not CLI argv');
    if (line.metrics.broker_reads.some((s) => s.includes(' '))) throw new Error('a payload-dir tick recorded a CLI invocation it did not make');
    const budget = JSON.parse(readFileSync(join(state, 'budget.json'), 'utf8'));
    eq(budget.kill_switch, false, 'the tick never touches the operator control');
    eq(budget.notes, ['keep me'], 'operator notes survive a production tick');
    eq(budget.equity, 99997.86, 'equity comes from the payload');
    eq(budget.as_of, hb.ts, 'the re-mark timestamp is the tick timestamp');
  });
  check('a broker read that reports failure is not read as a flat book', () => {
    const reads = mkdtempSync(join(tmpdir(), 'drmb-tick-reads-'));
    const state = mkdtempSync(join(tmpdir(), 'drmb-tick-state-'));
    writeFileSync(join(reads, 'accounts.json'), JSON.stringify({ ret_code: 0, ret_msg: 'success', data: { accounts: [{ account_id: '2037813', account_type: 1, market_id: 100 }] } }));
    writeFileSync(join(reads, 'funds.json'), JSON.stringify({ ret_code: 0, ret_msg: 'success', data: { balance: '100000', total_asset: '100000' } }));
    writeFileSync(join(reads, 'positions.json'), JSON.stringify({ ret_code: 301101, ret_msg: 'quota exceeded, retry after 60s', data: {} }));
    writeFileSync(join(reads, 'orders.json'), JSON.stringify({ orders: [] }));
    writeFileSync(join(state, 'budget.json'), JSON.stringify({ ...flatBudget, cash: 100000, equity: 100000 }, null, 1));
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/monitor_tick.mjs'), '--read-from', reads, '--state-dir', state,
      '--now', new Date(nowMs).toISOString(), '--tick-started', new Date(nowMs - 5000).toISOString()], { encoding: 'utf8' });
    if (!/BROKER_READ_FAILED/.test(r.stderr) || r.status === 0) throw new Error(`a failed position read published anyway: exit ${r.status} ${r.stderr.slice(0, 120)}`);
    if (existsSync(join(state, 'heartbeat.json'))) throw new Error('a failed read published a heartbeat');
  });
  check('a payload set for another account stops the production tick', () => {
    const reads = mkdtempSync(join(tmpdir(), 'drmb-tick-reads-'));
    const state = mkdtempSync(join(tmpdir(), 'drmb-tick-state-'));
    writeFileSync(join(reads, 'accounts.json'), JSON.stringify({ accounts: [{ account_id: '546005', account_type: 1, market_id: 1 }] }));
    writeFileSync(join(state, 'budget.json'), JSON.stringify(flatBudget, null, 1));
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/monitor_tick.mjs'), '--read-from', reads, '--state-dir', state,
      '--now', new Date(nowMs).toISOString(), '--tick-started', new Date(nowMs - 5000).toISOString()], { encoding: 'utf8' });
    if (r.status !== 4 && !/ACCOUNT_PIN/.test(r.stderr)) throw new Error(`foreign account accepted: exit ${r.status} ${r.stderr.slice(0, 120)}`);
    if (existsSync(join(state, 'heartbeat.json'))) throw new Error('a rejected tick published a heartbeat');
  });
  check('empty broker payloads parse as flat rather than as one phantom row', () => {
    eq(rowsFrom({}, 'positions'), [], 'empty object');
    eq(rowsFrom({ orders: [{ order_id: '1' }] }, 'orders'), [{ order_id: '1' }], 'wrapped');
    eq(rowsFrom([{ a: 1 }], 'positions'), [{ a: 1 }], 'bare array');
    let threw = false; try { rowsFrom({ positions: { x: 1 } }, 'positions'); } catch { threw = true; }
    if (!threw) throw new Error('an unrecognised shape was accepted');
  });
  check('a zero-quantity ghost row is not an open position, and a priced one is', () => {
    const ghost = [{ pstn_id: '719735', symbol: 'SPY', qty: '0', mv: '0', today_turnover: '-0.15' }];
    eq(openPositionsOf(ghost), [], 'the stock probe residue must not read as a held position');
    eq(openPositionsOf([{ qty: '0', mv: '500' }]).length, 1, 'a zero quantity with market value is not understood, so it counts');
    eq(openPositionsOf([{ qty: '2', mv: '0' }]).length, 1, 'a quantity is a position');
    const t = tick({ obs: obs({ positions: [], positionRows: ghost, ghostPositionRows: 1 }) });
    eq(t.publishes, true, 'a ghost row still permits the fast tick');
    eq(t.decision.metrics.ghost_position_rows, 1, 'and the ghost count is recorded rather than hidden');
  });
  check('a ledger with closed history is not an open position', () => {
    const rows = [{ position_id: 'P-1', qty: 4, state: 'open' }, { position_id: 'P-1', qty: 0, state: 'closed' }, { position_id: 'P-2', qty: 2, state: 'de_risked_1' }];
    eq(openLedgerRows(rows.map((r) => JSON.stringify(r)).join('\n')).map((r) => r.position_id), ['P-2'], 'only the live one counts');
  });
  check('decision_id keeps the ledger pattern and increments within the second', () => {
    eq(tick().decision.decision_id, null, 'buildTick must not invent an id, the ledger owns it');
    const dir = mkdtempSync(join(tmpdir(), 'drmb-tick-ledger-'));
    const stamp = `${new Date(nowMs).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`;
    const isoAt = (ms) => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    writeFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify({ decision_id: `D-${stamp}-01`, ts: new Date(nowMs).toISOString() })}\n`);
    eq(nextDecisionId(dir, new Date(nowMs).toISOString()), `D-${stamp}-02`, 'next id after one existing line');
    eq(nextDecisionId(dir, new Date(nowMs - 60000).toISOString()), `D-${isoAt(nowMs - 60000)}-01`, 'a different second starts at 01');
    const empty = mkdtempSync(join(tmpdir(), 'drmb-tick-empty-'));
    eq(/^D-[0-9]{8}-[0-9]{6}-01$/.test(nextDecisionId(empty, new Date(nowMs).toISOString())), true, 'no ledger yet still yields a valid id');
  });

  console.log(asserts.join('\n'));
  console.log(process.exitCode ? 'monitor_tick: selftest FAILED' : `monitor_tick: selftest passed (${asserts.length})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes('--selftest')) selftest();
    else process.exitCode = run(argv);
  } catch (e) {
    const msg = e.message || String(e);
    if (/ACCOUNT_PIN/.test(msg)) { console.error(`${msg} — refusing to tick another account`); process.exitCode = 4; }
    else { console.error(msg); process.exitCode = 3; }
  }
}
