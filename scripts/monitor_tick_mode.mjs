#!/usr/bin/env node
/**
 * monitor_tick_mode.mjs — decides how much work a monitor tick must do.
 *
 * WHY THIS EXISTS
 * Every monitor tick took ~135s of wall clock, so completed ticks landed 105-191s apart against a 60s
 * heartbeat ceiling, and entries stayed refused all day (125 WATCHDOG_SILENT refusals on 2026-11-18).
 * Raising the ceiling was tried and falsified in params@0000005. The lever is tick duration.
 *
 * A tick on a flat book with no working orders has nothing to protect: there is no stop to evaluate, no
 * heat to shed and no ladder to walk. It still has to read the broker and publish an honest heartbeat,
 * but it does not have to do the option-chain, exit and heat work that only a position needs.
 *
 * THE RULE IS CODE, NOT PROSE
 * `fast` is only returned when every protective precondition holds. Anything unexpected — a position,
 * a working order, a positions file that disagrees, an outstanding flatten instruction, an active
 * drawdown rung, equity that moved without a trade, or an unreadable broker read — selects `full` or
 * `halt`. The prompt cites this module so a run cannot talk itself into a shorter tick.
 *
 * USAGE
 *   node scripts/monitor_tick_mode.mjs --selftest
 *   node scripts/monitor_tick_mode.mjs --positions p.json --orders o.json --budget state/budget.json \
 *     --cash 100000 --equity 100000 [--positions-file-rows N] [--flatten-outstanding]
 *
 * Prints {"mode":"fast|full|halt","reasons":[...]} on stdout.
 */

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadLadder() {
  return JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
    'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0]))["drawdown_ladder"])', join(ROOT, 'config', 'params.yaml')], { encoding: 'utf8' }));
}

/**
 * @param {object} obs
 * @param {Array|null} obs.positions      broker rows, or null when the read failed
 * @param {Array}      obs.workingOrders  broker rows with a non-terminal status
 * @param {number}     obs.cash
 * @param {number}     obs.equity
 * @param {number}     obs.budgetEquity   equity recorded in state/budget.json
 * @param {number}     [obs.positionsFileCount]  open rows in state/positions.jsonl
 * @param {boolean}    [obs.flattenOutstanding]
 * @param {string|null}[obs.activeRung]   state/budget.json -> drawdown_rung_active
 * @param {Array}      ladder             params.drawdown_ladder
 */
export function tickMode(obs, ladder) {
  const reasons = [];
  if (!Array.isArray(obs?.positions)) return { mode: 'halt', reasons: ['POSITIONS_UNREADABLE'] };
  if (!Number.isFinite(obs.cash) || !Number.isFinite(obs.equity)) return { mode: 'halt', reasons: ['FUNDS_UNREADABLE'] };

  if (obs.positions.length > 0) reasons.push('POSITIONS_OPEN');
  if ((obs.positionsFileCount ?? 0) > 0) reasons.push('POSITIONS_FILE_DISAGREES');
  if ((obs.workingOrders?.length ?? 0) > 0) reasons.push('WORKING_ORDERS');
  if (obs.flattenOutstanding) reasons.push('FLATTEN_INSTRUCTION_OUTSTANDING');
  if (obs.activeRung) reasons.push('DRAWDOWN_RUNG_ACTIVE');

  const l1 = ladder.find((r) => r.id === 'L1')?.trigger_pct;
  if (!Number.isFinite(l1)) return { mode: 'halt', reasons: ['LADDER_UNCONFIGURED'] };
  if (Number.isFinite(obs.budgetEquity) && obs.budgetEquity > 0) {
    // Half of the first ladder rung: below this, a flat book's equity change is fees, not a loss event.
    if (Math.abs(obs.equity - obs.budgetEquity) > obs.budgetEquity * (l1 / 2)) reasons.push('EQUITY_MOVED_WITHOUT_A_TRADE');
  }

  return reasons.length ? { mode: 'full', reasons } : { mode: 'fast', reasons: ['BOOK_FLAT_NO_ORDERS'] };
}

function selftest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  const ladder = [{ id: 'L1', trigger_pct: 0.025 }];
  const base = { positions: [], workingOrders: [], cash: 100000, equity: 100000, budgetEquity: 100000, positionsFileCount: 0, flattenOutstanding: false, activeRung: null };

  assert(tickMode(base, ladder).mode === 'fast', 'flat book with no orders must be fast');
  assert(tickMode({ ...base, positions: [{ symbol: 'US.SPY' }] }, ladder).reasons.includes('POSITIONS_OPEN'), 'a position must force the full path');
  assert(tickMode({ ...base, workingOrders: [{ order_id: '1' }] }, ladder).reasons.includes('WORKING_ORDERS'), 'a working order must force the full path');
  assert(tickMode({ ...base, positionsFileCount: 1 }, ladder).reasons.includes('POSITIONS_FILE_DISAGREES'), 'our own book must not be ignored');
  assert(tickMode({ ...base, flattenOutstanding: true }, ladder).reasons.includes('FLATTEN_INSTRUCTION_OUTSTANDING'), 'an unexecuted flatten must force the full path');
  assert(tickMode({ ...base, activeRung: 'L1' }, ladder).reasons.includes('DRAWDOWN_RUNG_ACTIVE'), 'an active rung must force the full path');
  assert(tickMode({ ...base, equity: 97499 }, ladder).reasons.includes('EQUITY_MOVED_WITHOUT_A_TRADE'), 'equity beyond half of L1 must force the full path');
  assert(tickMode({ ...base, equity: 99750 }, ladder).mode === 'fast', 'fees-level equity drift must not force the full path');
  assert(tickMode({ ...base, positions: null }, ladder).mode === 'halt', 'an unreadable position read must halt');
  assert(tickMode({ ...base, cash: null }, ladder).mode === 'halt', 'unreadable funds must halt');
  assert(tickMode(base, []).mode === 'halt', 'an unconfigured ladder must halt rather than guess');
  // Only the flat/no-order combination may be fast, whatever else is present.
  for (const obs of [{ positions: [1] }, { workingOrders: [1] }, { flattenOutstanding: true }, { activeRung: 'L2' }, { positionsFileCount: 2 }]) {
    assert(tickMode({ ...base, ...obs }, ladder).mode === 'full', `fast leaked through ${JSON.stringify(Object.keys(obs))}`);
  }
  console.log('monitor_tick_mode: selftest passed');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes('--selftest')) { selftest(); process.exit(0); }
    const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
    const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
    const rows = (j) => Array.isArray(j) ? j : (j?.data?.positions ?? j?.positions ?? j?.data ?? []);
    const budget = read(flag('budget') ?? join(ROOT, 'state', 'budget.json'));
    const obs = {
      positions: read(flag('positions')), workingOrders: rows(read(flag('orders'))),
      cash: Number(flag('cash')), equity: Number(flag('equity')), budgetEquity: Number(budget.equity),
      positionsFileCount: Number(flag('positions-file-rows') ?? 0),
      flattenOutstanding: argv.includes('--flatten-outstanding'), activeRung: budget.drawdown_rung_active ?? null,
    };
    console.log(JSON.stringify(tickMode(obs, loadLadder())));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
