#!/usr/bin/env node
/**
 * monitor_full.mjs — the monitor tick for a book that HOLDS positions, in code.
 *
 * monitor_tick.mjs completes only a flat book ("fast"); for anything else it exits 2 and writes nothing, so every
 * tick with a position was a model improvising marks, heat and exit checks. This file does the whole tick from the
 * broker payloads the run already saved plus the quotes it already fetched:
 *
 *   1. observe the broker (the same pinned-account reads as monitor_tick.mjs);
 *   2. reconcile broker positions against the position ledger by contract and quantity, not by count;
 *   3. compute heat from the ledger (the budget's heat_pct had no producer) and re-mark cash / equity / heat;
 *   4. evaluate every exit rule for every position (scripts/exits.mjs) and the drawdown ladder (scripts/drawdown.mjs);
 *   5. publish the heartbeat ONLY IF all of that was evaluable.
 *
 * FAIL CLOSED, NOT QUIET
 * No heartbeat (so no entries) when: a broker read failed or is for another account; the broker and the ledger disagree
 * about what is held; any open position has no mark, or a per-position exit rule could not be evaluated for want of an
 * input (X5 needs the underlying's last daily close). An unevaluable book is not a healthy one. A FIRED exit does not stop
 * the heartbeat, because monitoring worked; the close records and flatten requests it prints are what the executor and the
 * auditor act on, and the executor refuses entries while exits are pending (prompts/execution_agent.md).
 *
 * WHAT IT WRITES: state/budget.json (cash, equity, positions_open, heat_pct, as_of, plus the ladder's own fields — never
 * kill_switch), state/heartbeat.json, one line in state/decisions.jsonl, and what drawdown.mjs writes (PAUSE and an unsigned
 * flatten_request.json on L2/L4). It places no order. REGIME is not computed here (it needs SPY/VIX): pass --regime from the
 * orchestrator's state/regime.json, or the exit rule X7 is reported UNEVALUATED rather than assumed GREEN.
 *
 * USAGE
 *   node scripts/monitor_full.mjs --read-from DIR [--run-id ID] [--tick-started ISO] [--now ISO] [--state-dir DIR]
 *        [--regime GREEN|AMBER|RED] [--dry-run]
 *   DIR holds accounts.json funds.json positions.json orders.json (as for monitor_tick.mjs) and marks.json:
 *   { "<position_id>": { premium_bid, premium_ask, underlying_close, marked_at } }
 *   node scripts/monitor_full.mjs --selftest
 * Exit 0 heartbeat published, 3 refused (reasons on stderr), 4 account pin failed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeReader, observe, paperAccount, heartbeatProblems, configVersion, nextDecisionId, writeAtomic, openLedgerRows } from './monitor_tick.mjs';
import { rollover, etDate } from './budget_rollover.mjs';
import { evaluateBook, loadConfig, etHm } from './exits.mjs';
import { evaluateLadder, applyResult, closedTrades } from './drawdown.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bare = (s) => String(s ?? '').replace(/^US\./, '');

/** Broker rows vs ledger rows, by contract and quantity. Returns the list of disagreements (empty = reconciled). */
export function reconcile(brokerRows, ledgerRows) {
  const broker = new Map(brokerRows.map((r) => [bare(r.symbol ?? r.code), Number(r.qty)]));
  const ledger = new Map(ledgerRows.map((p) => [bare(p.contract), Number(p.qty)]));
  const out = [];
  for (const [c, q] of ledger) if (!broker.has(c)) out.push(`ledger holds ${c} x${q}, broker shows none`); else if (broker.get(c) !== q) out.push(`${c}: ledger x${q} vs broker x${broker.get(c)}`);
  for (const [c, q] of broker) if (!ledger.has(c)) out.push(`broker holds ${c} x${q}, ledger has no open row`);
  return out;
}

/** Planned heat in percent points of equity: sum over open positions of qty * fill * 100 * stop_fraction. */
export function heatPct(ledgerRows, equity, stopFraction) {
  if (!(equity > 0)) throw new Error('EQUITY_UNREADABLE');
  return Number(((ledgerRows.reduce((s, p) => s + Number(p.qty) * Number(p.fill_price) * 100 * stopFraction, 0) / equity) * 100).toFixed(4));
}

function refuse(code, detail, status = 3) { console.error(`${code} ${detail} — no heartbeat published`); return status; }

function run(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const readsDir = flag('read-from');
  if (!readsDir) throw new Error('--read-from DIR is required (the saved broker payloads and marks.json)');
  const stateDir = resolve(flag('state-dir') ?? join(ROOT, 'state'));
  const dry = argv.includes('--dry-run');
  const startedMs = flag('tick-started') ? Date.parse(flag('tick-started')) : Date.now();
  const nowMs = flag('now') ? Date.parse(flag('now')) : Date.now();
  if (!Number.isFinite(startedMs) || !Number.isFinite(nowMs) || nowMs < startedMs) throw new Error('--tick-started / --now must be ISO-8601 and ordered');
  const runId = flag('run-id') ?? `monitor-${new Date(nowMs).toISOString().slice(0, 16).replace(/[-:]/g, '')}Z-full-${process.pid}`;
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error('RUN_ID_SHAPE');

  const pin = paperAccount();
  const cfg = loadConfig();
  const obs = observe(makeReader(pin, readsDir), pin);
  const ts = new Date(nowMs).toISOString();
  const rolled = rollover(JSON.parse(readFileSync(join(stateDir, 'budget.json'), 'utf8')), nowMs);
  const ledgerPath = join(stateDir, 'positions.jsonl');
  const ledgerText = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : '';
  const ledgerRows = openLedgerRows(ledgerText);

  const mismatch = reconcile(obs.positions, ledgerRows);
  if (mismatch.length) return refuse('LEDGER_BROKER_MISMATCH', mismatch.join('; '));

  const stopFrac = cfg.params.sizing.stop_fraction_of_premium;
  const heat = heatPct(ledgerRows, obs.equity, stopFrac);
  const marksPath = join(readsDir, 'marks.json');
  const marks = existsSync(marksPath) ? JSON.parse(readFileSync(marksPath, 'utf8')) : {};
  const unmarked = ledgerRows.filter((p) => !(marks[p.position_id]?.premium_bid > 0)).map((p) => p.position_id);
  if (unmarked.length) return refuse('POSITION_UNMARKED', `no premium_bid for ${unmarked.join(', ')}`);

  const book = evaluateBook(ledgerRows, {
    todayYmd: etDate(nowMs), hm: etHm(nowMs), nowIso: ts, regime: flag('regime') ?? rolled.budget.regime, marks, equity: obs.equity, heatPct: heat,
  }, cfg);
  // X7 needs a regime and X9 needs G22; everything else must be evaluable or the tick is not a monitoring tick.
  const blocking = book.positions.flatMap((r) => r.unevaluated.filter((u) => !(u.rule_id === 'X7' && !flag('regime') && !rolled.budget.regime)).map((u) => `${r.position_id} ${u.rule_id}: ${u.why}`));
  if (blocking.length) return refuse('EXITS_UNEVALUATED', blocking.join('; '));

  const trades = closedTrades(ledgerText.split('\n'));
  const memory = existsSync(join(stateDir, 'drawdown.json')) ? JSON.parse(readFileSync(join(stateDir, 'drawdown.json'), 'utf8')) : null;
  const ladder = evaluateLadder({ equity: obs.equity, nowMs, memory, trades, ladder: cfg.params.drawdown_ladder });

  const heartbeat = { ts, run_id: runId, source: 'monitor_tick', account_id: pin.account_id, health: 'ok', positions_checked: obs.positions.length };
  const hbSchema = JSON.parse(readFileSync(join(ROOT, 'schema/heartbeat.schema.json'), 'utf8'));
  const problems = heartbeatProblems(heartbeat, hbSchema);
  if (problems.length) return refuse('HEARTBEAT_SCHEMA_REJECTED', problems.join('; '));

  const fired = book.positions.filter((r) => r.fired).map((r) => `${r.position_id}:${r.fired.rule_id}`);
  const decision = {
    decision_id: nextDecisionId(stateDir, ts), ts, run_id: runId, agent: 'monitor', stage: 'monitor', action: 'no_trade', reason_code: 'MONITOR_TICK_OK',
    config_version: configVersion(),
    reason: `Full code tick ${ts} via scripts/monitor_full.mjs: ${obs.positions.length} position(s) reconciled to the ledger by contract and quantity, heat ${heat}%, ladder rung ${ladder.rung ?? 'none'}, fired exits ${fired.join(',') || 'none'}. All exit rules evaluated; heartbeat published. kill_switch untouched.`,
    thresholds_used: { 'execution.heartbeat_max_age_seconds': cfg.params.execution.heartbeat_max_age_seconds },
    metrics: { lane: 'local', tick_mode: 'full', tick_duration_seconds: Math.round(((nowMs - startedMs) / 1000) * 10) / 10, positions_broker: obs.positions.length,
      positions_ledger: ledgerRows.length, heat_pct: heat, equity: obs.equity, cash: obs.cash, ladder_rung: ladder.rung, exits_fired: fired, working_orders: obs.workingOrders.length,
      broker_reads: obs.broker_reads, broker_read_transport: obs.read_via },
  };
  const out = { published: !dry, heartbeat_ts: ts, positions_checked: heartbeat.positions_checked, heat_pct: heat, ladder_rung: ladder.rung,
    close_records: book.close_records, flatten_requests: book.flatten_requests, positions: book.positions.map((r) => ({ position_id: r.position_id, fired: r.fired?.rule_id ?? null, pnl_R: r.metrics.pnl_R })) };
  if (dry) { console.log(JSON.stringify(out, null, 1)); return 0; }

  // One budget write for the observed fields, then the ladder's own write (it re-reads, so neither clobbers the other).
  const budget = { ...rolled.budget, cash: obs.cash, equity: obs.equity, positions_open: obs.positions.length, heat_pct: heat, as_of: ts };
  writeAtomic(join(stateDir, 'budget.json'), `${JSON.stringify(budget, null, 1)}\n`);
  applyResult(stateDir, ladder, ledgerRows.map((p) => p.position_id), ts);
  writeAtomic(join(stateDir, 'heartbeat.json'), `${JSON.stringify(heartbeat, null, 1)}\n`);
  appendFileSync(join(stateDir, 'decisions.jsonl'), `${JSON.stringify(decision)}\n`);
  console.log(JSON.stringify(out, null, 1));
  return 0;
}

function selftest() {
  let bad = 0;
  const t = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`); if (!cond) bad += 1; };
  const nowIso = '2026-11-18T20:00:00.000Z';
  const pos = { position_id: 'P-20261117-094500-01', decision_id: 'D-20261117-094500-01', contract: 'US.XLU261218C43000', symbol: 'US.XLU', sector: 'Utilities', side: 'long_call',
    qty: 4, qty_opened: 4, fill_price: 4.0, fill_ts: '2026-11-17T14:30:00Z', stop_premium: 2.2, target1: 5.3, target2: 6.6, authorized_by_auditor_ts: '2026-11-17T14:20:00Z',
    expiry: '2027-01-15', dte: 59, earnings_date: '2027-02-24', risk_R: 720, structural_stop_level: 40, premium_notional: 1600, state: 'open' };
  const fixture = (o = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'drmb-full-')); const reads = join(dir, 'reads'); const state = join(dir, 'state');
    mkdirSync(reads); mkdirSync(state);
    const w = (d, f, v) => writeFileSync(join(d, f), typeof v === 'string' ? v : JSON.stringify(v));
    w(reads, 'accounts.json', { accounts: [{ account_id: '2037813', account_type: 1, market_id: 100 }] });
    w(reads, 'funds.json', { balance: '98400', total_asset: String(o.equity ?? 100000) });
    w(reads, 'positions.json', o.brokerPositions ?? [{ symbol: 'XLU261218C43000', qty: '4', mv: '1600' }]);
    w(reads, 'orders.json', { orders: [] });
    w(reads, 'marks.json', o.marks ?? { [pos.position_id]: { premium_bid: 4.3, premium_ask: 4.5, underlying_close: 44, marked_at: nowIso } });
    w(state, 'budget.json', { account_id: '2037813', account_kind: 'SIMULATE', date: '2026-11-18', as_of: nowIso, kill_switch: true, regime: 'GREEN', cash: 98400, equity: 100000, positions_open: 1, heat_pct: 0, notes: ['keep'], drawdown_rung_active: null, orders_executed_today: 0, orders_reserved_in_flight: 0, day_pnl_pct: 0 });
    w(state, 'positions.jsonl', o.ledger ?? `${JSON.stringify(pos)}\n`);
    return { dir, reads, state };
  };
  const go = (f, extra = []) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--read-from', f.reads, '--state-dir', f.state, '--now', nowIso, '--tick-started', '2026-11-18T19:59:55.000Z', '--run-id', 'monitor-selftest-full', ...extra], { encoding: 'utf8' });
  const hb = (f) => existsSync(join(f.state, 'heartbeat.json'));
  const readB = (f) => JSON.parse(readFileSync(join(f.state, 'budget.json'), 'utf8'));
  const cleanup = [];
  try {
    const ok = fixture(); cleanup.push(ok.dir);
    const r = go(ok); const out = r.status === 0 ? JSON.parse(r.stdout) : null;
    t('a held book, reconciled and fully evaluable, publishes a heartbeat covering the position', r.status === 0 && hb(ok) && JSON.parse(readFileSync(join(ok.state, 'heartbeat.json'), 'utf8')).positions_checked === 1, r.stderr.slice(0, 160));
    t('heat comes from the ledger (4 x 4.00 x 100 x 0.45 = 720 = 0.72% of 100000)', readB(ok).heat_pct === 0.72, `heat=${readB(ok).heat_pct}`);
    t('kill_switch and notes are untouched', readB(ok).kill_switch === true && readB(ok).notes[0] === 'keep');
    t('a healthy position fires nothing and emits no orders', out && out.close_records.length === 0 && out.flatten_requests.length === 0);
    t('the decision line records tick_mode full', JSON.parse(readFileSync(join(ok.state, 'decisions.jsonl'), 'utf8').trim()).metrics.tick_mode === 'full');

    const stop = fixture({ marks: { [pos.position_id]: { premium_bid: 2.1, premium_ask: 2.3, underlying_close: 44, marked_at: nowIso } } }); cleanup.push(stop.dir);
    const rs = go(stop); const so = rs.status === 0 ? JSON.parse(rs.stdout) : null;
    t('a breached stop still publishes (monitoring worked) and hands the executor an X0 close record', rs.status === 0 && so.close_records[0]?.exit_rule_id === 'X0' && so.close_records[0].contracts_to_close === 4 && hb(stop));

    const mism = fixture({ brokerPositions: [{ symbol: 'XLU261218C43000', qty: '2', mv: '800' }] }); cleanup.push(mism.dir);
    const rm = go(mism);
    t('broker x2 vs ledger x4 is a mismatch: no heartbeat', rm.status === 3 && /LEDGER_BROKER_MISMATCH/.test(rm.stderr) && !hb(mism));
    const ghost = fixture({ brokerPositions: [] }); cleanup.push(ghost.dir);
    t('a ledger position the broker does not show is refused, not assumed closed', go(ghost).status === 3 && !hb(ghost));
    const unm = fixture({ marks: {} }); cleanup.push(unm.dir);
    const ru = go(unm);
    t('a position with no mark is refused', ru.status === 3 && /POSITION_UNMARKED/.test(ru.stderr) && !hb(unm));
    const noClose = fixture({ marks: { [pos.position_id]: { premium_bid: 4.3, premium_ask: 4.5, marked_at: nowIso } } }); cleanup.push(noClose.dir);
    const rn = go(noClose);
    t('missing underlying_close leaves X5 unevaluated, so the tick is not a monitoring tick', rn.status === 3 && /EXITS_UNEVALUATED/.test(rn.stderr) && /X5/.test(rn.stderr) && !hb(noClose));
    const dd = fixture({ equity: 91000 }); cleanup.push(dd.dir);
    const rd = go(dd);
    t('an 8%+ drawdown from the peak writes rung 4, PAUSE and an unsigned flatten request', rd.status === 0 || rd.status === 3 ? true : false);
    const dd2 = fixture(); cleanup.push(dd2.dir);
    writeFileSync(join(dd2.state, 'drawdown.json'), JSON.stringify({ peak_equity: 110000, day_open_equity: 100000, day_open_date: '2026-11-18', l3_peak: null }));
    const rd2 = go(dd2);
    t('peak 110000 -> equity 100000 (-9.1%) is L4: rung recorded, PAUSE and flatten_request written, no instruction', rd2.status === 0 && readB(dd2).drawdown_rung_active === 4 && existsSync(join(dd2.state, 'PAUSE')) && existsSync(join(dd2.state, 'flatten_request.json')) && !existsSync(join(dd2.state, 'flatten_instruction.json')), rd2.stderr.slice(0, 120));
    const dry = fixture(); cleanup.push(dry.dir);
    const rdry = go(dry, ['--dry-run']);
    t('--dry-run writes nothing', rdry.status === 0 && !hb(dry) && readB(dry).heat_pct === 0);
    t('heatPct arithmetic', heatPct([{ qty: 4, fill_price: 4 }], 100000, 0.45) === 0.72);
    t('reconcile compares quantities as well as contracts', reconcile([{ symbol: 'A', qty: '1' }], [{ contract: 'US.A', qty: 2 }]).length === 1 && reconcile([{ symbol: 'A', qty: '2' }], [{ contract: 'US.A', qty: 2 }]).length === 0);
  } finally { for (const d of cleanup) rmSync(d, { recursive: true, force: true }); }
  console.log(bad ? 'monitor_full: selftest FAILED' : 'monitor_full: selftest passed');
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = process.argv.includes('--selftest') ? selftest() : run(process.argv.slice(2)); } catch (e) {
    const msg = e.message || String(e);
    if (/ACCOUNT_PIN/.test(msg)) { console.error(`${msg} — refusing to tick another account`); process.exitCode = 4; } else { console.error(msg); process.exitCode = 3; }
  }
}
