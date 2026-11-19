#!/usr/bin/env node
/**
 * budget_rollover.mjs — move state/budget.json onto a new ET trading date.
 *
 * WHY THIS EXISTS
 * scripts/preflight_order.mjs refuses any entry when `budget.date` is not the ET date ("the monitor must
 * refresh it before any order"). Nothing in the tree did that on a schedule: the 2026-11-18 entry cycle
 * rolled it from an ad-hoc .run/ scratch script, and the scratch monitors also carried a hardcoded
 * orders_executed_today. A control that only a throwaway script satisfies is not a control.
 *
 * WHAT IT TOUCHES
 * Exactly four fields: date, orders_executed_today, orders_reserved_in_flight, day_pnl_pct. Everything
 * else — kill_switch, notes, equity, cash, heat, the rung — is preserved byte for byte, because those are
 * either operator-owned or broker observations that the monitor re-marks a moment later.
 *
 * WHAT IT REFUSES
 * A budget dated ahead of the ET clock (a rollback or a clock problem), an unreadable file, an
 * unparseable clock, and an ET date that is not strictly later than the file's own. It never advances a
 * date backwards and never writes when nothing has rolled.
 */

import { readFileSync, writeFileSync, renameSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The ET calendar date for an instant, as YYYY-MM-DD. Never derived from the host clock. */
export function etDate(ms) {
  if (!Number.isFinite(ms)) throw new Error('INVALID_CLOCK');
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const out = `${get('year')}-${get('month')}-${get('day')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out)) throw new Error('INVALID_CLOCK');
  return out;
}

/**
 * The single decision point. Returns { changed, budget, reason }. Throws on anything it cannot read,
 * because a budget it does not understand is exactly the file it must not rewrite.
 */
export function rollover(budget, now) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) throw new Error('BUDGET_UNREADABLE');
  if (typeof budget.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(budget.date)) throw new Error('BUDGET_DATE_UNREADABLE');
  if (typeof budget.kill_switch !== 'boolean') throw new Error('BUDGET_KILL_SWITCH_UNREADABLE');
  const today = etDate(now);
  if (budget.date === today) return { changed: false, reason: 'ALREADY_CURRENT', budget };
  if (budget.date > today) return { changed: false, reason: `BUDGET_DATE_AHEAD: ${budget.date} > ${today} ET`, budget };
  return {
    changed: true,
    reason: `ROLLED ${budget.date} -> ${today}`,
    budget: {
      ...budget,
      date: today,
      orders_executed_today: 0,
      orders_reserved_in_flight: 0,
      day_pnl_pct: 0,
    },
  };
}

function selftest() {
  const base = {
    account_id: '5829941', account_kind: 'SIMULATE', date: '2026-11-18', as_of: '2026-11-18T22:00:59.074Z',
    kill_switch: false, notes: ['operator note'], equity: 100000, cash: 100000, heat_pct: 0,
    orders_executed_today: 2, orders_reserved_in_flight: 1, day_pnl_pct: -0.4, drawdown_rung_active: null,
  };
  const at = (iso) => Date.parse(iso);
  const asserts = [];
  const check = (name, fn) => { try { fn(); asserts.push(`ok   ${name}`); } catch (e) { asserts.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };
  const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); };

  check('same ET date is a no-op', () => {
    const r = rollover(base, at('2026-11-18T23:30:00Z'));
    eq(r.changed, false, 'changed'); eq(r.reason, 'ALREADY_CURRENT', 'reason');
    eq(r.budget, base, 'budget untouched');
  });
  check('a new ET date resets exactly four fields and preserves the rest', () => {
    const r = rollover(base, at('2026-11-19T14:00:00Z'));
    eq(r.changed, true, 'changed');
    const b = r.budget;
    eq([b.date, b.orders_executed_today, b.orders_reserved_in_flight, b.day_pnl_pct],
      ['2026-11-19', 0, 0, 0], 'reset fields');
    eq([b.kill_switch, b.notes, b.equity, b.cash, b.heat_pct, b.drawdown_rung_active, b.as_of],
      [false, ['operator note'], 100000, 100000, 0, null, '2026-11-18T22:00:59.074Z'], 'preserved fields');
  });
  check('the ET boundary is the New York clock, not UTC', () => {
    // 02:00Z on 19 Nov is still 21:00 ET on 18 Nov.
    eq(rollover(base, at('2026-11-19T02:00:00Z')).changed, false, 'still 18 Nov in ET');
    // 05:00Z on 19 Nov is 00:00 ET on 19 Nov.
    eq(rollover(base, at('2026-11-19T05:00:00Z')).changed, true, '19 Nov in ET');
  });
  check('a budget dated ahead of the clock is refused, not rolled back', () => {
    const r = rollover({ ...base, date: '2026-11-20' }, at('2026-11-19T14:00:00Z'));
    eq(r.changed, false, 'changed'); if (!/BUDGET_DATE_AHEAD/.test(r.reason)) throw new Error(r.reason);
  });
  check('unreadable inputs throw instead of rewriting', () => {
    for (const bad of [null, [], { ...base, date: 'yesterday' }, { ...base, kill_switch: 'false' }]) {
      let threw = false; try { rollover(bad, at('2026-11-19T14:00:00Z')); } catch { threw = true; }
      if (!threw) throw new Error(`accepted ${JSON.stringify(bad)}`);
    }
    let threw = false; try { rollover(base, NaN); } catch { threw = true; }
    if (!threw) throw new Error('accepted an invalid clock');
  });
  check('kill_switch is never written', () => {
    const r = rollover({ ...base, kill_switch: true }, at('2026-11-19T14:00:00Z'));
    eq(r.budget.kill_switch, true, 'kill_switch preserved as true');
  });

  console.log(asserts.join('\n'));
  console.log(process.exitCode ? 'budget_rollover: selftest FAILED' : 'budget_rollover: selftest passed');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes('--selftest')) { selftest(); } else {
      const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
      const path = flag('budget') ?? resolve(ROOT, 'state', 'budget.json');
      const nowText = flag('now');
      if (!nowText) throw new Error('--now <ISO-8601 with offset> is required; the host clock is not the ET clock');
      const now = Date.parse(nowText);
      const budget = JSON.parse(readFileSync(path, 'utf8'));
      const result = rollover(budget, now);
      if (result.changed && argv.includes('--apply')) {
        const real = realpathSync(path);
        const tmp = `${real}.rollover.tmp`;
        writeFileSync(tmp, `${JSON.stringify(result.budget, null, 1)}\n`);
        renameSync(tmp, real);
      }
      console.log(JSON.stringify({ changed: result.changed, reason: result.reason, date: result.budget.date, applied: result.changed && argv.includes('--apply') }));
      if (result.changed && !argv.includes('--apply')) console.log('dry run: pass --apply to write');
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
