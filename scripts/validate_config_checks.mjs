#!/usr/bin/env node
/**
 * validate_config_checks.mjs — the structural checks validate_config.sh used to run as inline ruby, now in node
 * (one runtime for the whole repo). Subcommands: parse <file> | coupling | key <dotted> | cadence | bare
 * Exit 0 pass, 1 fail; messages mirror the old output.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadYaml } from './yaml_lite.mjs';

const has = (o, k) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, k);
const dig = (o, ...ks) => ks.reduce((v, k) => (has(v, k) ? v[k] : undefined), o);
const num = (v) => (typeof v === 'number' ? v : undefined);
const [cmd, arg] = process.argv.slice(2);

function coupling() {
  const params = loadYaml('config/params.yaml');
  const props = JSON.parse(readFileSync('schema/shortlist.schema.json', 'utf8')).properties || {};
  const c = params.contract || {}; const sz = params.sizing || {}; const liq = c.liquidity || {};
  const fail = [];
  const rows = [
    ['dte', dig(c, 'dte', 'min_at_entry'), dig(c, 'dte', 'max_at_entry')],
    ['delta', dig(c, 'delta', 'min'), dig(c, 'delta', 'max')],
    ['premium_mid', dig(c, 'premium_usd', 'min'), dig(c, 'premium_usd', 'max')],
    ['spread_pct', 0, liq.max_spread_pct_of_mid],
    ['open_interest', liq.min_open_interest, undefined],
    ['volume', liq.min_option_volume_today, undefined],
    ['contracts', dig(sz, 'contracts', 'min'), dig(sz, 'contracts', 'max')],
    ['fee_pct_of_R', undefined, sz.max_fee_drag_pct_of_R ?? sz.min_fee_drag_pct_of_R],
    ['score', dig(params, 'composite_score', 'shortlist_keep_min'), 1],
  ];
  const show = (v) => (v === undefined || v === null ? 'nil' : String(v));
  for (const [field, wmin, wmax] of rows) {
    const sp = props[field];
    if (!sp) { console.log(`  note ${field}: not a top-level schema property, checked by hand`); continue; }
    const gmin = sp.minimum; const gmax = sp.maximum;
    const near = (a, b) => a === undefined || a === null || b === undefined || b === null || Math.abs(Number(a) - Number(b)) < 1e-9;
    if (near(wmin, gmin) && near(wmax, gmax)) console.log(`  ok   ${field}: schema ${show(gmin)}..${show(gmax)} == params ${show(wmin)}..${show(wmax)}`);
    else fail.push(`${field}: params ${show(wmin)}..${show(wmax)} but schema ${show(gmin)}..${show(gmax)}`);
  }
  if (has(sz, 'min_fee_drag_pct_of_R') && !has(sz, 'max_fee_drag_pct_of_R')) fail.push('params.yaml names the fee ceiling min_fee_drag_pct_of_R; it is a MAXIMUM. Rename it.');
  fail.forEach((m) => console.log(`  FAIL ${m}`));
  return fail.length ? 1 : 0;
}

function cadence() {
  const p = loadYaml('config/params.yaml');
  const s = JSON.parse(readFileSync('config/schedule.json', 'utf8'));
  const interval = dig(p, 'execution', 'monitor_tick_interval_seconds'); const ceiling = dig(p, 'execution', 'heartbeat_max_age_seconds');
  if (!(Number.isInteger(interval) && interval > 0 && typeof ceiling === 'number' && interval < ceiling)) { console.error('  FAIL completed-monitor cadence must be positive and below the heartbeat ceiling'); return 1; }
  const trigger = s.schedules.find((r) => r.key === 'monitor_cycle').body.trigger_policy;
  if (!(trigger.type === 'interval' && trigger.expression === `PT${interval}S`)) { console.error('  FAIL monitor schedule cadence does not match params.execution.monitor_tick_interval_seconds'); return 1; }
  console.log('  ok   monitor cadence couples to params; actual cloud completion latency remains unverified');
  return 0;
}

function walk(d) {
  let out = [];
  let names; try { names = readdirSync(d); } catch { return out; }
  for (const n of names) { const p = join(d, n); let st; try { st = statSync(p); } catch { continue; } out = st.isDirectory() ? out.concat(walk(p)) : out.concat(p); }
  return out;
}

function bare() {
  const params = loadYaml('config/params.yaml');
  const sections = Object.keys(params);
  const files = ['prompts', 'config', 'docs', 'tools', 'schema', 'scripts', 'state'].flatMap(walk).concat(['README.md', 'AGENTS.md'])
    .filter((f) => !/probe\/out|fixtures\/bin|\.jsonl$/.test(f));
  const refs = new Map();
  for (const f of files) {
    let txt; try { txt = readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of txt.matchAll(/`([a-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)`/g)) {
      const tok = m[1];
      if (/\.(json|md|ya?ml|mjs|sh|py|js|txt|csv)$/.test(tok)) continue;
      if (!sections.includes(tok.split('.')[0])) continue;
      const cand = [tok.split('..')[0]];
      if (tok.includes('..')) { const [a, b] = tok.split('..'); cand.push(b.includes('.') ? b : `${a.split('.').slice(0, -1).join('.')}.${b}`); }
      for (let k of cand) { k = k.replace(/\[[^\]]*\]/g, ''); refs.set(k, [...new Set([...(refs.get(k) || []), f])]); }
    }
  }
  const missing = [...refs].filter(([k]) => { let v = params; for (const s of k.split('.')) { if (!has(v, s)) return true; v = v[s]; } return false; });
  if (!missing.length) { console.log(`  ok   ${refs.size} bare key citations resolve across ${files.length} files`); return 0; }
  missing.forEach(([k, w]) => console.log(`  FAIL \`${k}\` cites no parameter — ${w.join(', ')}`));
  return 1;
}

try {
  if (cmd === 'parse') { loadYaml(arg); process.exitCode = 0; }
  else if (cmd === 'key') { let v = loadYaml('config/params.yaml'); for (const k of arg.split('.')) v = has(v, k) ? v[k] : undefined; process.exitCode = v === undefined || v === null ? 1 : 0; }
  else if (cmd === 'coupling') process.exitCode = coupling();
  else if (cmd === 'cadence') process.exitCode = cadence();
  else if (cmd === 'bare') process.exitCode = bare();
  else { console.error('usage: parse <file> | coupling | key <dotted> | cadence | bare'); process.exitCode = 2; }
} catch (e) { console.error(e.message); process.exitCode = 1; }
