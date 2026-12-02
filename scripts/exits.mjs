#!/usr/bin/env node
/**
 * exits.mjs — the exit rules of config/params.yaml `exits`, evaluated in code.
 *
 * WHY THIS EXISTS
 * params.yaml wrote X0..X10 as strings ("premium <= 0.55 * fill") for an agent to read and apply. The gate
 * (preflight_order.mjs) checked that a cited rule id EXISTED and sized the close from it, but nothing computed
 * whether the rule had fired. The stop loss — the one control that bounds a single trade — therefore depended on a
 * model noticing, every tick, that a number had crossed another. This file is that arithmetic, read-only: it prints
 * what each open position owes and never submits, never writes state, never touches kill_switch.
 *
 * HOW IT DECIDES
 *  - FIRST MATCH WINS, in params `exits[].priority` order, exactly as the config says.
 *  - A rule whose input is missing is UNEVALUATED, not "not triggered" (params.data_quality.missing_field_policy:
 *    reject). Unevaluated rules are listed beside the verdict so a silent skip cannot pass for a clean book.
 *  - Per-position rules (X0 X1 X10 X2 X5 X3 X4 X6) yield a close record shaped for `preflight_order.mjs --mode close`,
 *    requested_by "watchdog". Portfolio rules (X7 X8 X9, flatten_class) yield a FLATTEN REQUEST for the auditor to
 *    sign as state/flatten_instruction.json; this file cannot originate a flatten, same as the executor.
 *  - pnl_R = (premium_bid - fill_price) / (fill_price * sizing.stop_fraction_of_premium). The bid, because that is
 *    what a sell limit can realise; a mid-based R would call a profit that cannot be taken.
 *  - X0 compares the BID with the position's own stop_premium (set once at entry, raised to breakeven by X3), not
 *    with 0.55 * fill recomputed, so a breakeven stop after X3 is honoured.
 *  - X1 (dte <= 21) applies only to a position that was OPENED above the floor. params sleeves.15dte opens at
 *    <= 18 DTE on purpose, and X1 on those would close every one of them on the tick after the fill.
 *
 * USAGE
 *   node scripts/exits.mjs --positions state/positions.jsonl --marks marks.json --now <ISO>
 *        [--regime GREEN|AMBER|RED] [--equity N] [--heat-pct N]
 *   marks.json: { "<position_id>": { premium_bid, premium_ask, underlying_close, marked_at } }  (from the broker reads)
 *   node scripts/exits.mjs --selftest
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { etDate } from './budget_rollover.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ calendar helpers */
const ymdToDay = (ymd) => Math.floor(Date.parse(`${ymd}T00:00:00Z`) / 86400000);
export const daysBetween = (fromYmd, toYmd) => ymdToDay(toYmd) - ymdToDay(fromYmd);
/** Session days d with from < d <= to: weekdays that are not market holidays. */
export function sessionsBetween(fromYmd, toYmd, holidays) {
  let n = 0;
  for (let d = ymdToDay(fromYmd) + 1; d <= ymdToDay(toYmd); d += 1) {
    const dow = new Date(d * 86400000).getUTCDay();
    const ymd = new Date(d * 86400000).toISOString().slice(0, 10);
    if (dow !== 0 && dow !== 6 && !holidays.has(ymd)) n += 1;
  }
  return n;
}
export function etHm(ms) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  return `${p.find((x) => x.type === 'hour').value}:${p.find((x) => x.type === 'minute').value}`;
}

/** The number of contracts an exit sells: the gate computes the same figure, so the two cannot disagree. */
export const contractsToClose = (rule, qty) => (Number(rule.close_fraction ?? 1) >= 1 ? qty : Math.max(1, Math.ceil(qty * Number(rule.close_fraction))));

function req(obj, dotted) {
  const v = dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`CONFIG: ${dotted} is ${JSON.stringify(v)} — required numeric key absent`);
  return v;
}

/* ------------------------------------------------------------------ the rules */
/** @returns {{holds: boolean|null, why: string}}  null = an input is missing, so the rule could not be evaluated */
function predicate(id, p, ctx, cfg, m) {
  const rule = cfg.byId[id];
  const unk = (why) => ({ holds: null, why });
  const took = (r) => (p.exits_taken ?? []).some((e) => e.rule_id === r);
  switch (id) {
    case 'X0': {
      if (!(ctx.mark?.premium_bid > 0)) return unk('no premium_bid');
      return { holds: ctx.mark.premium_bid <= p.stop_premium, why: `bid ${ctx.mark.premium_bid} vs stop ${p.stop_premium}` };
    }
    case 'X1': {
      const floor = req(cfg.params, 'contract.dte.force_exit_at');
      return { holds: m.entry_dte > floor && m.dte <= floor, why: `dte ${m.dte} (opened at ${m.entry_dte}) vs floor ${floor}` };
    }
    case 'X10': {
      const abs = req(cfg.params, 'contract.dte.absolute_force_exit_at');
      return { holds: m.dte <= abs, why: `dte ${m.dte} vs ${abs}` };
    }
    case 'X2': {
      if (!p.earnings_date) return unk('no earnings_date');
      const s = sessionsBetween(ctx.todayYmd, p.earnings_date, cfg.holidays);
      return { holds: p.earnings_date >= ctx.todayYmd && s <= 1, why: `${s} session(s) to earnings ${p.earnings_date}` };
    }
    case 'X9': {
      const g22 = cfg.g22;
      if (!g22?.final_day || !g22?.final_day_flatten_deadline_et) return unk('G22.final_day / deadline missing');
      const deadline = String(g22.final_day_flatten_deadline_et).replace(/_ET$/, '');
      return { holds: ctx.todayYmd === String(g22.final_day) && ctx.hm >= deadline, why: `${ctx.todayYmd} ${ctx.hm} vs ${g22.final_day} ${deadline}` };
    }
    case 'X5': {
      if (!(ctx.mark?.underlying_close > 0) || !(p.structural_stop_level > 0)) return unk('no underlying_close or structural_stop_level');
      const c = ctx.mark.underlying_close; const lvl = p.structural_stop_level;
      return { holds: p.side === 'long_put' ? c > lvl : c < lvl, why: `close ${c} vs structural level ${lvl} (${p.side})` };
    }
    case 'X7': {
      if (!ctx.regime) return unk('regime not supplied');
      return { holds: String(ctx.regime).toUpperCase() === 'RED', why: `regime ${ctx.regime}` };
    }
    case 'X8': {
      if (!ctx.x8) return unk('heat/equity not supplied');
      return { holds: ctx.x8.has(p.position_id), why: 'selected by the heat reduction' };
    }
    case 'X3': {
      if (m.pnl_R === null) return unk('no premium_bid');
      return { holds: !took('X3') && !['de_risked_1', 'de_risked_2'].includes(p.state) && m.pnl_R >= 1.0, why: `${m.pnl_R.toFixed(2)}R, X3 ${took('X3') ? 'already taken' : 'not yet taken'}` };
    }
    case 'X4': {
      if (m.pnl_R === null) return unk('no premium_bid');
      return { holds: (took('X3') || p.state === 'de_risked_1') && !took('X4') && p.state !== 'de_risked_2' && m.pnl_R >= 2.0, why: `${m.pnl_R.toFixed(2)}R` };
    }
    case 'X6': {
      if (m.pnl_R === null) return unk('no premium_bid');
      return { holds: m.sessions_held >= 4 && m.pnl_R < 0.3, why: `${m.sessions_held} sessions held, ${m.pnl_R.toFixed(2)}R` };
    }
    default: return unk(`no evaluator for ${id}${rule ? '' : ' (not in params.exits)'}`);
  }
  // eslint-disable-next-line no-unreachable
}

export function metricsFor(p, ctx, cfg) {
  const stopFrac = req(cfg.params, 'sizing.stop_fraction_of_premium');
  const bid = ctx.mark?.premium_bid;
  const fillDay = etDate(Date.parse(p.fill_ts));
  return {
    dte: daysBetween(ctx.todayYmd, p.expiry),
    entry_dte: daysBetween(fillDay, p.expiry),
    sessions_held: sessionsBetween(fillDay, ctx.todayYmd, cfg.holidays),
    pnl_R: bid > 0 ? (bid - p.fill_price) / (p.fill_price * stopFrac) : null,
  };
}

/** X8: shed the worst risk-adjusted losers until planned heat is back under heat_stop_reduce_to_pct. */
export function selectX8(positions, ctx, cfg) {
  const equity = ctx.equity; const heatPct = ctx.heatPct;
  if (!(equity > 0) || !Number.isFinite(heatPct)) return null;
  const cap = req(cfg.params, 'sizing.max_portfolio_heat_pct_of_equity') * 100;
  const target = req(cfg.params, 'sizing.heat_stop_reduce_to_pct') * 100;
  const stopFrac = req(cfg.params, 'sizing.stop_fraction_of_premium');
  const chosen = new Set();
  if (heatPct <= cap) return chosen;
  let heat = heatPct;
  const ranked = positions.map((p) => ({ p, m: metricsFor(p, { ...ctx, mark: ctx.marks?.[p.position_id] }, cfg) }))
    .filter((x) => x.m.pnl_R !== null && x.m.pnl_R < 0)          // the gate refuses an X8 on a position at or above 0R
    .sort((a, b) => a.m.pnl_R - b.m.pnl_R);
  for (const { p } of ranked) {
    if (heat <= target) break;
    chosen.add(p.position_id);
    heat -= ((Number(p.premium_notional) || p.fill_price * 100 * p.qty) * stopFrac / equity) * 100;
  }
  return chosen;
}

/** One rule against one position: used by the gate to re-check a cited exit_rule_id. {holds: true|false|null, why}. */
export function checkTrigger(ruleId, p, ctx, cfg) {
  return predicate(ruleId, p, ctx, cfg, metricsFor(p, ctx, cfg));
}

export function evaluatePosition(p, ctx, cfg) {
  const m = metricsFor(p, ctx, cfg);
  const unevaluated = []; let fired = null;
  for (const rule of cfg.exits) {
    const r = predicate(rule.id, p, ctx, cfg, m);
    if (r.holds === null) { unevaluated.push({ rule_id: rule.id, why: r.why }); continue; }
    if (r.holds && !fired) fired = { rule_id: rule.id, why: r.why, flatten_class: Boolean(rule.flatten_class), close_fraction: Number(rule.close_fraction ?? 1), contracts_to_close: contractsToClose(rule, p.qty) };
  }
  return { position_id: p.position_id, fired, unevaluated, metrics: { ...m, pnl_R: m.pnl_R === null ? null : Number(m.pnl_R.toFixed(3)) } };
}

export function evaluateBook(positions, ctx, cfg) {
  const marks = ctx.marks ?? {};
  const x8 = selectX8(positions, { ...ctx, marks }, cfg);
  const results = positions.map((p) => evaluatePosition(p, { ...ctx, mark: marks[p.position_id], x8 }, cfg));
  const close_records = []; const flatten_requests = {};
  results.forEach((r, i) => {
    const p = positions[i]; const mk = marks[p.position_id];
    if (!r.fired) return;
    if (r.fired.flatten_class) { (flatten_requests[r.fired.rule_id] ??= []).push(p.position_id); return; }
    if (!(mk?.premium_bid > 0) || !(mk?.premium_ask > 0) || !mk?.marked_at) { r.fired.record_blocked = 'close record needs premium_bid, premium_ask and marked_at'; return; }
    close_records.push({
      position_id: p.position_id, decision_id: p.decision_id, contract: p.contract, exit_rule_id: r.fired.rule_id,
      contracts_to_close: r.fired.contracts_to_close, current_bid: mk.premium_bid, current_ask: mk.premium_ask,
      marked_at: mk.marked_at, requested_by: 'watchdog', reason: `${r.fired.rule_id}: ${r.fired.why}`.slice(0, 400),
    });
  });
  return { as_of: ctx.nowIso, positions: results, close_records, flatten_requests: Object.entries(flatten_requests).map(([rule_id, position_ids]) => ({ rule_id, position_ids })) };
}

/* ------------------------------------------------------------------ config + CLI */
function readYaml(file) {
  const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot read YAML at ${file}: ${(r.stderr || 'ruby failed').trim()}`);
  return JSON.parse(r.stdout);
}
export function loadConfig(root = ROOT) {
  const params = readYaml(join(root, 'config/params.yaml'));
  const rules = readYaml(join(root, 'config/challenge_rules.yaml'));
  const cal = readYaml(join(root, 'config/macro_calendar.yaml'));
  const exits = [...(params.exits ?? [])].sort((a, b) => a.priority - b.priority);
  return {
    params, exits, byId: Object.fromEntries(exits.map((e) => [e.id, e])),
    g22: (rules.limits ?? []).find((r) => r.id === 'G22'),
    holidays: new Set((cal.events ?? []).filter((e) => e.type === 'MARKET_HOLIDAY').map((e) => String(e.date))),
  };
}
export function readLedger(path) {
  const by = new Map();
  for (const l of readFileSync(path, 'utf8').split('\n')) { if (l.trim()) { const p = JSON.parse(l); if (p?.position_id) by.set(p.position_id, p); } }
  return [...by.values()].filter((p) => Number(p.qty) > 0 && String(p.state ?? 'open') !== 'closed');
}

function selftest() {
  let bad = 0;
  const t = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`); if (!cond) bad += 1; };
  const cfg = loadConfig();
  const base = { position_id: 'P-20261117-094500-01', decision_id: 'D-20261117-094500-01', contract: 'US.NVDA261218C205000', symbol: 'US.NVDA', side: 'long_call',
    qty: 4, fill_price: 7.39, fill_ts: '2026-11-17T14:30:00Z', stop_premium: 4.06, expiry: '2026-12-18', earnings_date: '2027-02-24', structural_stop_level: 200, state: 'open', premium_notional: 2956 };
  const mk = (bid) => ({ premium_bid: bid, premium_ask: bid + 0.2, underlying_close: 210, marked_at: '2026-11-18T19:59:00Z' });
  const ev = (p, mark, over = {}) => evaluatePosition({ ...base, ...p }, { todayYmd: '2026-11-18', hm: '15:00', regime: 'GREEN', mark, ...over }, cfg);
  const id = (r) => r.fired?.rule_id ?? null;

  t('a healthy position fires nothing', id(ev({}, mk(7.5))) === null);
  t('X0: bid at the stop fires X0 and beats everything below it', id(ev({}, mk(4.0))) === 'X0');
  t('X0 honours a breakeven stop raised by X3', id(ev({ stop_premium: 7.39 }, mk(7.3))) === 'X0');
  const x3 = ev({}, mk(14.8));
  t('X3 at >= 1R sells half (2 of 4), not a view of the submitter', id(x3) === 'X3' && x3.fired.contracts_to_close === 2, `R=${x3.metrics.pnl_R}`);
  const x4 = ev({ qty: 2, state: 'de_risked_1', exits_taken: [{ rule_id: 'X3' }] }, mk(14.8));
  t('X4 follows X3 and sells a quarter of what is left (ceil, min 1)', id(x4) === 'X4' && x4.fired.contracts_to_close === 1);
  t('X3 never fires twice', id(ev({ qty: 2, state: 'de_risked_1', exits_taken: [{ rule_id: 'X3' }] }, mk(10.5))) === null);
  t('X1 closes a position opened above the 21-DTE floor once it crosses it', id(ev({}, mk(7.5), { todayYmd: '2026-11-30' })) === 'X1');
  t('X1 does NOT close a 15-DTE-sleeve position that was opened under the floor', id(ev({ expiry: '2026-12-04' }, mk(7.5), { todayYmd: '2026-11-20' })) === null);
  t('X10 still protects that sleeve at 7 DTE', id(ev({ expiry: '2026-12-04' }, mk(7.5), { todayYmd: '2026-11-30' })) === 'X10');
  t('X2: earnings one session out closes', id(ev({ earnings_date: '2026-11-19' }, mk(7.5))) === 'X2');
  t('X2 counts the Thanksgiving holiday as no session (25th -> 27th is one session)', id(ev({ earnings_date: '2026-11-27' }, mk(7.5), { todayYmd: '2026-11-25' })) === 'X2');
  t('X6: 4 sessions held and under 0.3R closes', id(ev({ fill_ts: '2026-11-12T14:30:00Z' }, mk(7.6))) === 'X6');
  t('X6 spares a position that is working (>= 0.3R)', id(ev({ fill_ts: '2026-11-12T14:30:00Z' }, mk(8.6))) === null);
  t('X5: a long call whose underlying closed under the structural level', id(ev({}, { ...mk(7.5), underlying_close: 199 })) === 'X5');
  t('X5: a long put is the mirror image', id(ev({ side: 'long_put' }, { ...mk(7.5), underlying_close: 201 })) === 'X5');
  const red = ev({}, mk(7.5), { regime: 'RED' });
  t('X7 is a flatten-class rule, never a watchdog close', id(red) === 'X7' && red.fired.flatten_class === true);
  t('a missing mark is UNEVALUATED, not clean', ev({}, undefined).unevaluated.some((u) => u.rule_id === 'X0') && id(ev({}, undefined)) === null);
  t('X9 is evaluated from G22, not restated', ev({ expiry: '2027-01-15' }, mk(7.5), { todayYmd: String(cfg.g22.final_day), hm: '12:55' }).fired?.rule_id === 'X9');

  const second = { ...base, position_id: 'P-20261117-094500-02', decision_id: 'D-20261117-094500-02', contract: 'US.NVDA261218C210000' };
  const bookCtx = { todayYmd: '2026-11-18', hm: '15:00', regime: 'GREEN', nowIso: '2026-11-18T20:00:00Z', equity: 100000, heatPct: 13.4,
    marks: { [base.position_id]: mk(9.5), [second.position_id]: mk(5.0) } };
  const book = evaluateBook([base, second], bookCtx, cfg);
  t('X8 sheds the loser, never the winner', book.flatten_requests.length === 1 && book.flatten_requests[0].rule_id === 'X8' && book.flatten_requests[0].position_ids.join() === second.position_id, JSON.stringify(book.flatten_requests));
  const quiet = evaluateBook([base, second], { ...bookCtx, heatPct: 8 }, cfg);
  t('no X8 while heat is under the ceiling', quiet.flatten_requests.length === 0);
  const closing = evaluateBook([base], { ...bookCtx, heatPct: 2, marks: { [base.position_id]: mk(4.0) } }, cfg);
  const rec = closing.close_records[0];
  t('a per-position exit yields a close record in the gate\'s own schema', rec && Object.keys(rec).every((k) => ['position_id', 'decision_id', 'contract', 'exit_rule_id', 'contracts_to_close', 'current_bid', 'current_ask', 'marked_at', 'requested_by', 'reason'].includes(k)) && rec.requested_by === 'watchdog' && rec.exit_rule_id === 'X0' && rec.contracts_to_close === 4);
  const noAsk = evaluateBook([base], { ...bookCtx, heatPct: 2, marks: { [base.position_id]: { premium_bid: 4.0, marked_at: 'x' } } }, cfg);
  t('a fired rule with no ask cannot build a record and says why', noAsk.close_records.length === 0 && /needs premium_bid/.test(noAsk.positions[0].fired.record_blocked));
  let threw = false; try { evaluatePosition(base, { todayYmd: '2026-11-18', mark: mk(7.5) }, { ...cfg, params: { ...cfg.params, sizing: {} } }); } catch { threw = true; }
  t('a missing config key throws instead of defaulting', threw);
  console.log(bad ? 'exits: selftest FAILED' : 'exits: selftest passed');
  return bad ? 1 : 0;
}

function main(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--selftest')) return selftest();
  const posFile = resolve(ROOT, flag('positions') ?? 'state/positions.jsonl');
  if (!existsSync(posFile)) throw new Error(`no position ledger at ${posFile} — what we hold cannot be verified (fail closed)`);
  const nowMs = Date.parse(flag('now') ?? (() => { throw new Error('--now <ISO-8601> is required; the host clock is not the ET clock'); })());
  const cfg = loadConfig();
  const marks = flag('marks') ? JSON.parse(readFileSync(resolve(flag('marks')), 'utf8')) : {};
  const out = evaluateBook(readLedger(posFile), {
    todayYmd: etDate(nowMs), hm: etHm(nowMs), nowIso: new Date(nowMs).toISOString(), regime: flag('regime'), marks,
    equity: flag('equity') === undefined ? undefined : Number(flag('equity')), heatPct: flag('heat-pct') === undefined ? undefined : Number(flag('heat-pct')),
  }, cfg);
  console.log(JSON.stringify(out, null, 1));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
