#!/usr/bin/env node
/**
 * drawdown.mjs — the drawdown ladder (params.yaml `drawdown_ladder`, L1..L6) computed from equity and the closed-trade
 * record, which until now existed only as text. Without it there was no daily loss limit and no max-drawdown stop.
 *
 * WHAT IT WRITES (only with --apply; the default is a dry run)
 *   state/drawdown.json          its own memory: peak_equity, day_open_equity, day_open_date, l3_peak. The budget schema is
 *                                closed (additionalProperties:false) and has no home for these.
 *   state/budget.json            ONLY drawdown_rung_active, day_pnl_pct, peak_to_trough_pct, consecutive_losses,
 *                                closed_trades_total. It refuses to write if kill_switch would change.
 *   state/PAUSE                  on L2 and L4 (rungs that require a manual unpause). Written if absent, NEVER removed or
 *                                rewritten: relaxing a control is a human's act.
 *   state/flatten_request.json   on L2 and L4: the open position ids and the rung, UNSIGNED. It is not a flatten
 *                                instruction. The auditor decides, the operator-run signer signs, the executor submits.
 * It places no order and never sets or clears kill_switch.
 *
 * HOW THE RUNGS ARE READ (each decision is recorded in the output)
 *   L1 day loss >= trigger          entries paused; clears by itself on the next session because day_open_equity resets.
 *   L2 day loss >= trigger          PAUSE + flatten request; PAUSE stays until a human removes it.
 *   L3 peak drawdown >= trigger     risk per trade halved "until new_equity_high": latched with the peak it triggered at,
 *                                   released only when equity exceeds that peak.
 *   L4 peak drawdown >= trigger     PAUSE + flatten request, manual unpause.
 *   L5 N consecutive losing closes  risk derated 50%. The params text says "for the next 3 trades"; this implementation
 *                                   derates while the streak is >= N and ends it at the first win. That is an approximation
 *                                   of the text, chosen because counting "next 3 trades" needs a per-trade counter no file
 *                                   carries today. Say so if you want the counter built.
 *   L6 N consecutive closes < 0.3R  entries disabled (strategy suspect).
 * The single integer in budget.drawdown_rung_active is the most restrictive active rung (L4, L2, L6, L1, L3, L5); the gate
 * maps that rung's params action to a refusal or a halved risk ceiling (scripts/preflight_order.mjs).
 *
 * USAGE
 *   node scripts/drawdown.mjs --equity <broker total_asset> --now <ISO> [--state-dir state] [--apply]
 *   node scripts/drawdown.mjs --selftest
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { etDate } from './budget_rollover.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRECEDENCE = [4, 2, 6, 1, 3, 5];   // most restrictive first

const num = (v, label) => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`CONFIG: ${label} is ${JSON.stringify(v)} — required numeric key absent`); return v; };

/** Closed trades, oldest first, from the position ledger (last line per position_id wins). */
export function closedTrades(lines) {
  const by = new Map();
  for (const l of lines) { if (l.trim()) { const p = JSON.parse(l); if (p?.position_id) by.set(p.position_id, p); } }
  return [...by.values()].filter((p) => p.state === 'closed' && p.final && Number.isFinite(Date.parse(p.final.closed_ts)))
    .sort((a, b) => Date.parse(a.final.closed_ts) - Date.parse(b.final.closed_ts)).map((p) => p.final);
}
const trailing = (trades, pred) => { let n = 0; for (let i = trades.length - 1; i >= 0 && pred(trades[i]); i -= 1) n += 1; return n; };

export function evaluateLadder({ equity, nowMs, memory, trades, ladder }) {
  if (!(equity > 0)) throw new Error('EQUITY_UNREADABLE: the ladder cannot be evaluated without a positive broker equity (fail closed)');
  const by = Object.fromEntries(ladder.map((r) => [r.id, r]));
  const today = etDate(nowMs);
  const mem = { peak_equity: memory?.peak_equity ?? equity, day_open_equity: memory?.day_open_equity ?? equity, day_open_date: memory?.day_open_date ?? today, l3_peak: memory?.l3_peak ?? null };
  if (mem.day_open_date !== today) { mem.day_open_date = today; mem.day_open_equity = equity; }   // a new session starts from where it opens
  if (equity > mem.peak_equity) mem.peak_equity = equity;
  const dayDd = (mem.day_open_equity - equity) / mem.day_open_equity;
  const peakDd = (mem.peak_equity - equity) / mem.peak_equity;

  const active = new Set();
  if (dayDd >= num(by.L1?.trigger_pct, 'L1.trigger_pct')) active.add(1);
  if (dayDd >= num(by.L2?.trigger_pct, 'L2.trigger_pct')) active.add(2);
  // L3 latches at the peak it triggered under and releases only on a NEW high (equity above that peak).
  if (mem.l3_peak !== null && equity > mem.l3_peak) mem.l3_peak = null;
  if (mem.l3_peak === null && peakDd >= num(by.L3?.trigger_pct, 'L3.trigger_pct')) mem.l3_peak = mem.peak_equity;
  if (mem.l3_peak !== null) active.add(3);
  if (peakDd >= num(by.L4?.trigger_pct, 'L4.trigger_pct')) active.add(4);
  const losses = trailing(trades, (t) => t.win === false || Number(t.realized_R) < 0);
  const weak = trailing(trades, (t) => Number(t.realized_R) < 0.3);
  if (losses >= num(by.L5?.trigger_consecutive_losses, 'L5.trigger_consecutive_losses')) active.add(5);
  if (weak >= num(by.L6?.trigger_consecutive_below_0_3R, 'L6.trigger_consecutive_below_0_3R')) active.add(6);

  const rung = PRECEDENCE.find((r) => active.has(r)) ?? null;
  return {
    memory: mem, active: [...active].sort(), rung,
    pause: active.has(2) || active.has(4), flatten_request: active.has(2) || active.has(4) ? (active.has(4) ? 'L4' : 'L2') : null,
    budget_patch: {
      drawdown_rung_active: rung, day_pnl_pct: Number((-dayDd * 100).toFixed(4)), peak_to_trough_pct: Number((-peakDd * 100).toFixed(4)),
      consecutive_losses: losses, closed_trades_total: trades.length,
    },
  };
}

function readYaml(file) {
  const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot read YAML at ${file}: ${(r.stderr || 'ruby failed').trim()}`);
  return JSON.parse(r.stdout);
}
const writeAtomic = (path, text) => { const tmp = `${path}.dd.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); };

export function applyResult(stateDir, res, openPositionIds, nowIso) {
  writeAtomic(join(stateDir, 'drawdown.json'), `${JSON.stringify(res.memory, null, 1)}\n`);
  const real = realpathSync(join(stateDir, 'budget.json'));
  const budget = JSON.parse(readFileSync(real, 'utf8'));
  const kill = budget.kill_switch;
  Object.assign(budget, res.budget_patch);
  if (budget.kill_switch !== kill) throw new Error('KILL_SWITCH_TOUCHED');
  writeAtomic(real, `${JSON.stringify(budget, null, 1)}\n`);
  const wrote = [];
  if (res.pause && !existsSync(join(stateDir, 'PAUSE'))) { writeFileSync(join(stateDir, 'PAUSE'), `${nowIso} drawdown rung L${res.rung} — flatten-only; a human removes this file\n`); wrote.push('PAUSE'); }
  if (res.flatten_request) {
    writeAtomic(join(stateDir, 'flatten_request.json'), `${JSON.stringify({ rule_id: res.flatten_request, requested_at: nowIso, position_ids: openPositionIds, signed: false,
      note: 'NOT a flatten instruction. The auditor decides, the signer signs state/flatten_instruction.json, the executor submits.' }, null, 1)}\n`);
    wrote.push('flatten_request.json');
  }
  return wrote;
}

function selftest() {
  let bad = 0;
  const t = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`); if (!cond) bad += 1; };
  const ladder = readYaml(join(ROOT, 'config/params.yaml')).drawdown_ladder;
  const now = Date.parse('2026-11-18T16:00:00Z');
  const ev = (equity, memory, trades = [], at = now) => evaluateLadder({ equity, nowMs: at, memory, trades, ladder });
  const mem0 = { peak_equity: 100000, day_open_equity: 100000, day_open_date: '2026-11-18', l3_peak: null };
  const win = (R = 1) => ({ closed_ts: '2026-11-17T20:00:00Z', realized_R: R, win: R > 0 });

  t('flat day, at the peak: no rung', ev(100000, mem0).rung === null);
  t('-2.5% on the day is L1', ev(97500, mem0).rung === 1 && !ev(97500, mem0).pause);
  const l2 = ev(96000, mem0);
  t('-4% on the day is L2: pause + flatten request', l2.rung === 2 && l2.pause && l2.flatten_request === 'L2');
  const nextDay = ev(96000, mem0, [], Date.parse('2026-11-19T16:00:00Z'));
  t('L1 clears itself the next session: the day restarts from where it opens', nextDay.active.includes(1) === false && nextDay.memory.day_open_equity === 96000);
  const l3 = ev(94000, { ...mem0, day_open_equity: 94000 });
  t('-6% from the peak is L3 (halve risk), without a pause', l3.rung === 3 && !l3.pause && l3.memory.l3_peak === 100000);
  t('L3 latches: a partial recovery does not release it', ev(97000, { ...mem0, day_open_equity: 97000, l3_peak: 100000 }).active.includes(3));
  const rel = ev(100500, { ...mem0, day_open_equity: 97000, l3_peak: 100000 });
  t('L3 releases only on a NEW equity high', !rel.active.includes(3) && rel.memory.peak_equity === 100500);
  const l4 = ev(92000, { ...mem0, day_open_equity: 92000 });
  t('-8% from the peak is L4 and outranks L3', l4.rung === 4 && l4.active.includes(3) && l4.pause && l4.flatten_request === 'L4');
  const losers = [win(-1), win(-1), win(-1)];
  t('three consecutive losses is L5', ev(100000, mem0, losers).rung === 5 && ev(100000, mem0, losers).budget_patch.consecutive_losses === 3);
  t('a win ends the streak', ev(100000, mem0, [...losers, win(1)]).rung === null);
  const weak = Array.from({ length: 8 }, () => win(0.1));
  t('eight closes under 0.3R is L6, even though none lost money', ev(100000, mem0, weak).rung === 6 && ev(100000, mem0, weak).budget_patch.consecutive_losses === 0);
  t('an unreadable equity throws instead of reporting a quiet book', (() => { try { ev(0, mem0); return false; } catch { return true; } })());
  t('missing ladder keys throw instead of defaulting', (() => { try { evaluateLadder({ equity: 1, nowMs: now, memory: mem0, trades: [], ladder: [] }); return false; } catch { return true; } })());
  t('no memory yet starts at the observed equity: nothing can have drawn down', ev(90000, null).rung === null);

  const dir = mkdtempSync(join(tmpdir(), 'drmb-dd-'));
  try {
    writeFileSync(join(dir, 'budget.json'), JSON.stringify({ kill_switch: true, notes: ['x'], drawdown_rung_active: null }));
    const wrote = applyResult(dir, l2, ['P-1', 'P-2'], '2026-11-18T16:00:00Z');
    const b = JSON.parse(readFileSync(join(dir, 'budget.json'), 'utf8'));
    t('apply writes PAUSE and an UNSIGNED flatten request', wrote.join() === 'PAUSE,flatten_request.json' && JSON.parse(readFileSync(join(dir, 'flatten_request.json'), 'utf8')).signed === false);
    t('and never writes a flatten instruction', !existsSync(join(dir, 'flatten_instruction.json')));
    t('kill_switch and notes survive; the rung is recorded', b.kill_switch === true && b.notes[0] === 'x' && b.drawdown_rung_active === 2);
    writeFileSync(join(dir, 'PAUSE'), 'human wrote this');
    applyResult(dir, l2, [], '2026-11-18T16:05:00Z');
    t('an existing PAUSE is never rewritten', readFileSync(join(dir, 'PAUSE'), 'utf8') === 'human wrote this');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log(bad ? 'drawdown: selftest FAILED' : 'drawdown: selftest passed');
  return bad ? 1 : 0;
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const stateDir = resolve(flag('state-dir') ?? join(ROOT, 'state'));
  const nowMs = Date.parse(flag('now') ?? (() => { throw new Error('--now <ISO-8601> is required'); })());
  if (!Number.isFinite(nowMs)) throw new Error('--now must be ISO-8601');
  const memory = existsSync(join(stateDir, 'drawdown.json')) ? JSON.parse(readFileSync(join(stateDir, 'drawdown.json'), 'utf8')) : null;
  const posPath = join(stateDir, 'positions.jsonl');
  const lines = existsSync(posPath) ? readFileSync(posPath, 'utf8').split('\n') : [];
  const res = evaluateLadder({ equity: Number(flag('equity')), nowMs, memory, trades: closedTrades(lines), ladder: readYaml(join(ROOT, 'config/params.yaml')).drawdown_ladder });
  const open = [...new Map(lines.filter((l) => l.trim()).map((l) => JSON.parse(l)).map((p) => [p.position_id, p])).values()].filter((p) => Number(p.qty) > 0 && p.state !== 'closed').map((p) => p.position_id);
  const wrote = argv.includes('--apply') ? applyResult(stateDir, res, open, new Date(nowMs).toISOString()) : [];
  console.log(JSON.stringify({ applied: argv.includes('--apply'), rung: res.rung, active: res.active, budget_patch: res.budget_patch, wrote }, null, 1));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
