#!/usr/bin/env node
/**
 * scripts/preflight_order.mjs — the deterministic gate between an approved shortlist record and an
 * order reaching Moomoo. prompts/execution_agent.md must run this and use ITS OUTPUT COMMAND rather
 * than assembling argv by hand.
 *
 * WHY A SCRIPT AND NOT A PROMPT INSTRUCTION
 * Every other guard in this repo is a number an LLM is asked to compare correctly, under time
 * pressure, in prose. That is fine for research and wrong for the last step before capital moves.
 * This file is the part of the system that does not need to be clever: it re-reads the record, the
 * budget and the calendar, applies the caps as arithmetic, and either prints a command or refuses.
 * An agent that ignores it can still be caught by the monitor, but an agent that consults it cannot
 * be talked into a live order, a reset, or a 41st submission by a convincing paragraph.
 *
 * IT PRINTS THE COMMAND IT AUTHORIZES
 * Not a boolean. The argv is emitted as a JSON array so the caller can exec it without quoting
 * decisions of its own, and so the audit log records exactly what was approved rather than what was
 * later typed. `mcp` carries the same order as sim_trade_input_order arguments for the cloud executor,
 * which passes that object verbatim instead of assembling one.
 *
 * USAGE
 *   node scripts/preflight_order.mjs --record state/shortlist.jsonl --line 3 \
 *        --budget state/budget.json --mode open
 *   node scripts/preflight_order.mjs --record state/closes.jsonl --line 0 \
 *        --budget state/budget.json --mode close
 *
 * --mode picks the document shape: open validates against schema/shortlist.schema.json (a proposal to
 * add risk), close against schema/close_record.schema.json (a pointer at a live position plus fresh
 * marks plus the rule id that fired). Optional paths: --positions state/positions.jsonl,
 * --flatten state/flatten_instruction.json, --pause state/PAUSE.
 *
 * EXIT 0 = one authorized command printed. 1 = refused, with every blocker listed. 2 = unusable
 * inputs (which is also a refusal; a gate that cannot read its inputs does not wave things through).
 *
 * DEPENDS ON: ruby, for YAML. macOS ships it, and config/*.yaml is the source of truth; parsing YAML
 * with a regex here would silently drift from the file it is supposed to enforce.
 */

import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPublicKey, verifyDoc } from './audit_sign.mjs';
import { checkTrigger, etHm } from './exits.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// A refusal is the normal, useful output of this script, not an exception: it prints the full list of
// blockers as JSON so the caller logs them as a rejection decision instead of parsing a stack trace.
function refuse(blockers, code = 1) {
  process.stdout.write(`${JSON.stringify({ authorized: false, mode: MODE, blockers }, null, 2)}\n`);
  process.exit(code);
}

const flags = (() => {
  const out = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 1) {
    if (!a[i].startsWith('--')) throw new Error(`unexpected argument ${a[i]}`);
    const k = a[i].slice(2);
    const v = a[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`--${k} needs a value`);
    out[k] = v;
    i += 1;
  }
  return out;
})();

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new Error(`cannot read JSON at ${path}: ${e.message}`); }
}

/** YAML -> JSON via ruby. Failures are fatal here: an unreadable config must stop the system. */
function readYaml(path) {
  const script = 'require "yaml"; require "json"; print (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json';
  const r = spawnSync('ruby', ['-e', script, path], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot read YAML at ${path}: ${(r.stderr || 'ruby failed').trim()}`);
  return JSON.parse(r.stdout);
}

const MODE = flags.mode ?? 'open';
if (MODE !== 'open' && MODE !== 'close') throw new Error('--mode must be open or close');

/* --------------------------------------------------------------- the record */

let record;
if (flags['record-json']) {
  record = JSON.parse(flags['record-json']);
} else if (flags.record) {
  const path = resolve(ROOT, flags.record);
  const text = readFileSync(path, 'utf8');
  // Both shapes are accepted because the gate has to be usable against a live state/*.jsonl AND
  // against a single pretty-printed example. Whole-file JSON is tried first: a JSONL file is, by
  // definition, not one document, so the attempt fails and the line-wise path is taken.
  let whole = null;
  try { whole = JSON.parse(text); } catch { /* not a single document; fall through */ }
  if (whole !== null && flags.line === undefined) {
    record = whole;
  } else {
    const lines = text.split('\n').filter((l) => l.trim());
    const idx = Number(flags.line ?? 0);
    if (!Number.isInteger(idx) || idx < 0 || idx >= lines.length) throw new Error(`--line ${flags.line} out of range (file has ${lines.length} records)`);
    record = JSON.parse(lines[idx]);
  }
} else {
  throw new Error('either --record <jsonl> or --record-json <json> is required');
}

/* -------------------------------------------------- schema conformance, inline */
// A hand-rolled subset validator rather than a dependency: the schemas in schema/ only use keywords
// we can check in thirty lines, and "the record satisfies the contract" is the one assertion this
// gate should make itself instead of trusting a caller to have run ajv earlier.
function typeOk(doc, t) {
  switch (t) {
    case 'string': return typeof doc === 'string';
    case 'number': return typeof doc === 'number' && Number.isFinite(doc);
    case 'integer': return Number.isInteger(doc);
    case 'boolean': return typeof doc === 'boolean';
    case 'null': return doc === null;
    case 'object': return doc !== null && typeof doc === 'object' && !Array.isArray(doc);
    case 'array': return Array.isArray(doc);
    default: return true;
  }
}

function validate(doc, schema, pathLabel = '$', blockers = []) {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(doc, t))) {
      blockers.push(`${pathLabel}: expected ${types.join(' or ')}, got ${doc === null ? 'null' : Array.isArray(doc) ? 'array' : typeof doc}`);
      return blockers;
    }
  }
  if ('const' in schema && doc !== schema.const) blockers.push(`${pathLabel}: must be exactly ${JSON.stringify(schema.const)}, got ${JSON.stringify(doc)}`);
  if (schema.enum && !schema.enum.includes(doc)) blockers.push(`${pathLabel}: ${JSON.stringify(doc)} not in enum`);
  if (typeof doc === 'number') {
    if (schema.minimum !== undefined && doc < schema.minimum) blockers.push(`${pathLabel}: ${doc} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && doc > schema.maximum) blockers.push(`${pathLabel}: ${doc} > maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && doc <= schema.exclusiveMinimum) blockers.push(`${pathLabel}: ${doc} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && doc >= schema.exclusiveMaximum) blockers.push(`${pathLabel}: ${doc} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
  }
  if (typeof doc === 'string' && schema.pattern && !new RegExp(schema.pattern).test(doc)) blockers.push(`${pathLabel}: does not match ${schema.pattern}`);
  if (Array.isArray(doc)) {
    if (schema.minItems && doc.length < schema.minItems) blockers.push(`${pathLabel}: ${doc.length} items < minItems ${schema.minItems}`);
    if (schema.items) doc.forEach((v, i) => validate(v, schema.items, `${pathLabel}[${i}]`, blockers));
  }
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    (schema.required || []).forEach((k) => { if (doc[k] === undefined) blockers.push(`${pathLabel}.${k}: required and absent`); });
    const props = schema.properties || {};
    Object.keys(doc).forEach((k) => {
      if (props[k]) validate(doc[k], props[k], `${pathLabel}.${k}`, blockers);
      else if (schema.additionalProperties === false) blockers.push(`${pathLabel}.${k}: not permitted by the schema`);
    });
  }
  return blockers;
}

const schemaPath = resolve(ROOT, flags.schema ?? (MODE === 'close' ? 'schema/close_record.schema.json' : 'schema/shortlist.schema.json'));
const schema = readJson(schemaPath);
/* The two modes validate two different documents on purpose. A shortlist record is a proposal to add
   risk; a close record is a pointer at a position we already hold plus fresh marks plus the rule id
   that fired. Forcing a close through the entry schema would either demand fields that no longer mean
   anything (the entry-time bid/ask, the composite score) or, worse, let a close be authorized from
   yesterday's marks. */
// The book is read, never written back onto the record. Copying current_bid into bid to reuse the entry
// code path looked tidy and broke everything: both schemas say additionalProperties:false, so the
// injected fields failed their own validation and every close was refused. A gate that refuses by
// accident is worse than one that authorizes by accident, because it gets disabled rather than fixed.
const book = MODE === 'open'
  ? { bid: record.bid, ask: record.ask, mark_ts: record.ts }
  : { bid: record.current_bid, ask: record.current_ask, mark_ts: record.marked_at };
const schemaBlockers = validate(record, schema, '$record', []);
if (schemaBlockers.length) {
  refuse(schemaBlockers.map((b) => `SCHEMA (${MODE}): ${b}`));
}
// executor_view in the schema means "the record plus the auditor's yes". Rather than resolving that
// $ref here, say it directly: an entry needs the approval, a close does not, because the exit plan
// written at entry already carries authorized_by_auditor_ts.
if (MODE === 'open' && record.approved_by_auditor !== true) {
  refuse([`AUDIT: approved_by_auditor is ${JSON.stringify(record.approved_by_auditor)}, must be exactly true (handbook 8.2)`]);
}
// A boolean is not an approval. Entries add risk, so they fail CLOSED on authentication: with no public key
// configured, or with a signature that does not verify over the record as it stands now, nothing is authorized.
// (The close path below degrades differently on purpose: see the flatten check.)
let auditorKey = null;
try { auditorKey = loadPublicKey(ROOT); } catch (e) { refuse([`AUDIT: ${e.message}`], 2); }
if (MODE === 'open') {
  if (!auditorKey) {
    refuse(['AUDIT: no auditor public key at config/auditor_pubkey.json — an unauthenticated approval cannot authorize a new position (run scripts/audit_sign.mjs keygen; docs/runbook.md)']);
  }
  const why = verifyDoc('approval', record, auditorKey);
  if (why) refuse([`AUDIT: approval is not authentic — ${why}`]);
}

/* ------------------------------------------------------------------ budget */

const budgetPath = resolve(ROOT, flags.budget ?? 'state/budget.json');
if (!existsSync(budgetPath)) throw new Error(`no budget at ${budgetPath} — nothing may be ordered without a current budget`);
const budget = readJson(budgetPath);
const paperAccount = readJson(resolve(ROOT, 'config/schedule.json')).paper_account;
if (paperAccount?.account_id !== '2037813' || paperAccount.account_kind !== 'SIMULATE'
    || Number(paperAccount.account_type) !== 1 || paperAccount.market_id !== 100) {
  refuse(['G00: paper account policy must pin SIMULATE 2037813/type 1/market 100']);
}
const blockers = [];
if (budget.account_id !== paperAccount.account_id || (flags.account !== undefined && flags.account !== paperAccount.account_id)) {
  blockers.push(`G00: account restricted to ${paperAccount.account_id}; budget=${budget.account_id}, caller=${flags.account ?? paperAccount.account_id}`);
}

// G00. The single most important line in the file, and deliberately the first.
if (budget.account_kind !== 'SIMULATE') blockers.push(`G00: budget.account_kind is ${JSON.stringify(budget.account_kind)}, not "SIMULATE"`);
if (!budget.account_id || /REPLACE_ME|REPLACE_AFTER/.test(budget.account_id)) blockers.push(`G00: budget.account_id is unresolved (${budget.account_id}) — run the Day-1 probe and record Q2c`);
if (flags.account && budget.account_id && flags.account !== budget.account_id) blockers.push(`account mismatch: caller asked for ${flags.account}, budget pins ${budget.account_id}`);

// Kill switch and pause file. A close is always allowed: risk reduction is never blocked.
if (MODE === 'open') {
  if (budget.kill_switch === true) blockers.push('kill_switch is true — no new risk may be taken');
  const pauseFile = resolve(ROOT, flags.pause ?? 'state/PAUSE');
  if (existsSync(pauseFile)) blockers.push(`state/PAUSE exists (${readFileSync(pauseFile, 'utf8').trim().slice(0, 120)}) — flatten-only mode`);
}

// Staleness. A budget from yesterday would silently re-permit yesterday's headroom.
//
// ONE CLOCK, AND IT IS THE ET CLOCK. `budget.date` and a flatten instruction's `signed_at` are US
// session stamps, so they can only be compared against the session date. This used to fall back to
// `new Date().toISOString()`, the UTC date, while the calendar block below uses the ET date of the same
// instant — two clocks in one gate. They disagree between 00:00Z and 04:59Z, which is 08:00-12:59 for
// the operator running this repo from Singapore (UTC+8). An entry can never be caught by it (inside
// 09:45-15:30 ET the UTC and ET dates are equal by construction), so what it actually refused was an
// EXIT, or an auditor's signature, during the ET evening — the one moment a human is most likely to be
// flattening by hand, and the gate must never be the reason an exit does not go out.
//
// `--date` stays honored: a replay of an old session has to be able to say which session. It is no
// longer ever the *source* of the truth. See selftest_gate.sh, "== the trading date is an ET date ==".
// The offset is LOOKED UP, not assumed. `-5` is EST, which is right from the first Sunday in November to
// the second Sunday in March and wrong for the other eight months. On the wrong side of a DST boundary the
// gate derived a session date an hour early (so 00:00-00:59 ET belonged to the previous session) and, worse
// for the calendar block below, compared every blackout window against a wall clock an hour off — a 14:00
// EDT instant read as 13:00 sits outside a 13:30-14:30 FOMC window that it is actually inside. The lookup
// uses the IANA zone, so it also follows the rules if they ever change, instead of baking in a formula.
// `--et-utc-offset` remains as an explicit override for replays; it is no longer the default.
const ET_ZONE = 'America/New_York';
function etOffsetHours(at) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: ET_ZONE, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(at).reduce((acc, p) => (acc[p.type] = p.value, acc), {});
  } catch { return NaN; }
  if (!parts.year || !parts.hour) return NaN;
  // Floor the instant to whole seconds: the wall clock Intl reports has no sub-second part, and leaving
  // milliseconds in the minuend makes the difference non-integral (still fine after the rounding below,
  // but it would make the "is this a real offset" check depend on how the Date was built).
  const whole = Math.floor(at.getTime() / 1000) * 1000;
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  const hours = (wall - whole) / 3600000;
  return Number.isFinite(hours) ? hours : NaN;
}
const nowClk = new Date(flags.now ?? new Date());
let etOffset = flags['et-utc-offset'] !== undefined ? Number(flags['et-utc-offset']) : etOffsetHours(nowClk);
if (!Number.isFinite(etOffset)) {
  // Falling back to -5 keeps the gate able to authorize an EXIT. A NaN date would refuse every close for
  // "budget.date is not today (NaN-NaN-NaN)", which is the one failure mode this gate must never produce.
  // On the entry path we block instead: a new position cannot be justified by a session date we guessed.
  const msg = `could not resolve the ${ET_ZONE} UTC offset for ${nowClk.toISOString()} (no ICU timezone data?)`;
  if (MODE === 'open') blockers.push(`${msg} — refusing to guess a session date for a new position`);
  console.error(`WARNING: ${msg}; falling back to -5 (EST) for the close path only`);
  etOffset = flags['et-utc-offset'] !== undefined ? Number(flags['et-utc-offset']) : -5;
}
const etToday = new Date(nowClk.getTime() + etOffset * 3600000).toISOString().slice(0, 10);
let today = etToday;
if (flags.date && flags.date !== etToday) {
  const mismatch = `--date ${flags.date} is not the ET trading date of --now (${etToday}) — pass no --date, or the session date you mean`;
  // Entry: refuse. Every counter in the budget would be read against the wrong session's headroom.
  // Close: warn and carry on. Risk reduction is never blocked here, and the caller may legitimately be
  // replaying a past session, in which case the explicit date is more correct than the live one.
  if (MODE === 'open') blockers.push(mismatch); else console.error(`WARNING: ${mismatch}`);
}
if (flags.date) today = flags.date;
if (budget.date && budget.date !== today) blockers.push(`budget.date ${budget.date} is not today (${today}) — the monitor must refresh it before any order`);
if (budget.as_of) {
  const ageMin = (Date.now() - new Date(budget.as_of).getTime()) / 60000;
  if (!Number.isFinite(ageMin)) blockers.push(`budget.as_of is not a parseable timestamp: ${budget.as_of}`);
  else if (ageMin > Number(flags['max-age-min'] ?? 20)) blockers.push(`budget is ${ageMin.toFixed(1)} min old (> ${flags['max-age-min'] ?? 20}) — re-mark from the broker first`);
}

// Counters. Compare against the INTERNAL cap, not the challenge's 200: the reserve exists so a burst
// of exits near the limit is never refused by the exchange.
if (MODE === 'open') {
  const executed = Number(budget.orders_executed_today ?? 0);
  const inFlight = Number(budget.orders_reserved_in_flight ?? 0);
  const internalCap = Number(budget.orders_today_internal_cap ?? 40);
  if (executed + inFlight >= internalCap) blockers.push(`order budget exhausted locally: ${executed} executed + ${inFlight} in flight >= internal cap ${internalCap} (challenge cap ${budget.orders_today_challenge_cap ?? 200})`);
  const openPos = Number(budget.positions_open ?? 0);
  const posCap = Number(budget.positions_internal_cap ?? 8);
  if (openPos >= posCap) blockers.push(`positions_open ${openPos} >= internal cap ${posCap}`);
}

/* ------------------------------------------------------------------ params */

const params = readYaml(resolve(ROOT, 'config/params.yaml'));
const rules = readYaml(resolve(ROOT, 'config/challenge_rules.yaml'));

// A required numeric key that is absent, misspelled or non-numeric is a BLOCKER, never a default. The 20 Nov
// incident (AGENTS.md "Where numbers live") was a cap that read `?? 0` / `NaN` and so refused nothing; every
// cap below used to share that shape. `need` returns the number, or records why it could not and returns NaN
// (every comparison against NaN is false, so the recorded blocker is what refuses).
function need(source, dotted, label, { positive = true } = {}) {
  const v = dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), source);
  const n = typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || (positive && n <= 0)) {
    blockers.push(`CONFIG: ${label} is ${JSON.stringify(v)} — a required numeric key is absent or invalid; the gate fails closed rather than disabling the check`);
    return NaN;
  }
  return n;
}

// Both sides need serialization: two concurrent closes could sell more than the long holdings.
const runId = flags['run-id'] ?? process.env.DRMB_RUN_ID;
const leaseToken = flags['lease-token'] ?? process.env.DRMB_LEASE_TOKEN;
if (!runId || !leaseToken) blockers.push('EXECUTION_LEASE: run id and remote lease token are required');
else {
  const runtimeState = flags['runtime-state'] ?? process.env.DRMB_RUNTIME_STATE ?? '/data/workspace/drmb-state-2037813';
  const lease = spawnSync('bash', [resolve(ROOT, 'scripts/cloud_state.sh'), 'lease-check', runId, leaseToken], {
    encoding: 'utf8', env: { ...process.env, DRMB_SRC: ROOT, DRMB_STATE: resolve(ROOT, runtimeState) },
  });
  if (lease.status !== 0) blockers.push('EXECUTION_LEASE: remote ownership could not be verified — stop and reconcile');
  else {
    let verified;
    try { verified = JSON.parse(lease.stdout); } catch {}
    if (verified?.holder !== runId || verified?.token !== leaseToken || verified?.account_id !== paperAccount.account_id) {
      blockers.push('EXECUTION_LEASE: remote ownership result is invalid');
    }
  }
}

// Heartbeat freshness constrains entries only; losing the monitor must never prevent a verified exit.
if (MODE === 'open') {
  const heartbeatPath = resolve(ROOT, flags.heartbeat ?? process.env.DRMB_HEARTBEAT ?? 'state/heartbeat.json');
  if (!existsSync(heartbeatPath)) blockers.push('WATCHDOG_SILENT: heartbeat missing — no completed monitor tick');
  else {
    let heartbeat;
    try { heartbeat = readJson(heartbeatPath); }
    catch { blockers.push('WATCHDOG_SILENT: unreadable heartbeat JSON'); }
    if (heartbeat !== undefined) {
      const heartbeatSchema = readJson(resolve(ROOT, 'schema/heartbeat.schema.json'));
      if (heartbeat?.source !== 'monitor_tick') blockers.push('WATCHDOG_SILENT: not a completed monitor tick');
      const invalid = validate(heartbeat, heartbeatSchema);
      if (invalid.length) blockers.push(`WATCHDOG_SILENT: invalid monitor tick — ${invalid.join('; ')}`);
      else {
        const age = (nowClk.getTime() - Date.parse(heartbeat.ts)) / 1000;
        if (!Number.isFinite(age) || age < 0) blockers.push('WATCHDOG_SILENT: heartbeat timestamp is invalid or in the future');
        else if (age > params.execution.heartbeat_max_age_seconds) blockers.push(`WATCHDOG_SILENT: heartbeat age ${age}s exceeds params.execution.heartbeat_max_age_seconds`);
        if (heartbeat.account_id !== paperAccount.account_id) blockers.push('WATCHDOG_SILENT: heartbeat belongs to another account');
        if (heartbeat.positions_checked !== budget.positions_open) blockers.push('WATCHDOG_SILENT: position count differs from the completed monitor tick');
      }
    }
  }
}

if (MODE === 'open') {
  // Regime gate. RED means risk_per_trade is 0 by construction, so a positive size is a contradiction.
  const regime = String(budget.regime ?? 'AMBER').toUpperCase();
  // RED is a legitimate 0 (entries off), so this one key is read without the positive-only rule and then refused below.
  const riskPct = need(params, `sizing.risk_per_trade_pct_of_equity.${regime.toLowerCase()}`, `params.sizing.risk_per_trade_pct_of_equity.${regime.toLowerCase()}`, { positive: false });
  if (Number.isFinite(riskPct) && riskPct <= 0) blockers.push(`regime ${regime} carries risk_per_trade ${riskPct} — no entry is sized`);
  // Drawdown ladder (scripts/drawdown.mjs writes budget.drawdown_rung_active). The rung's ACTION is read from params, never
  // restated here: pausing/halting/disabling rungs refuse the entry outright, derating rungs cap this record's risk at half the
  // regime's ceiling, and an action this file does not recognise refuses (fail closed) rather than being ignored.
  const rungRaw = budget.drawdown_rung_active;
  if (rungRaw !== null && rungRaw !== undefined) {
    const rungId = `L${String(rungRaw).replace(/^L/i, '')}`;
    const rung = (params.drawdown_ladder ?? []).find((r) => r.id === rungId);
    const action = String(rung?.action ?? '');
    if (!rung) blockers.push(`DRAWDOWN: budget.drawdown_rung_active ${JSON.stringify(rungRaw)} is not a rung in params.drawdown_ladder — fail closed`);
    else if (/^(pause|full_halt|set_strategy_suspect)/.test(action)) blockers.push(`DRAWDOWN: rung ${rungId} (${action}) is active — no new risk`);
    else if (/^(halve_risk|derate_size_50pct)/.test(action)) {
      const ceiling = riskPct * 0.5;
      if (!(Number(record.risk_pct_equity) <= ceiling + 1e-9)) blockers.push(`DRAWDOWN: rung ${rungId} (${action}) halves risk per trade to ${ceiling}; this record risks ${record.risk_pct_equity}`);
    } else blockers.push(`DRAWDOWN: rung ${rungId} has action ${JSON.stringify(action)}, which this gate does not know how to apply — fail closed`);
  }
  const scoreCut = need(params, 'composite_score.shortlist_keep_min', 'params.composite_score.shortlist_keep_min');
  if (record.score !== undefined && record.score < scoreCut) {
    blockers.push(`score ${record.score} below shortlist cut ${scoreCut}`);
  }

  // Heat: existing heat plus this trade's planned risk must stay under the internal ceiling.
  // budget.heat_pct is in PERCENT POINTS (2.0 = 2% of equity); the params cap is a fraction, hence the * 100.
  const heatCap = need(params, 'sizing.max_portfolio_heat_pct_of_equity', 'params.sizing.max_portfolio_heat_pct_of_equity') * 100;
  const newHeat = Number(record.risk_pct_equity ?? 0) * 100;
  if (Number(budget.heat_pct ?? 0) + newHeat > heatCap + 1e-9) {
    blockers.push(`portfolio heat ${Number(budget.heat_pct ?? 0)} + ${newHeat} = ${(Number(budget.heat_pct ?? 0) + newHeat).toFixed(2)}% > internal cap ${heatCap}%`);
  }

  // Concentration. Derived here from the ledger and the record's own dollars, never read from the record:
  // `notional_pct_of_equity` and `sector_heat_pct` are not fields the shortlist schema carries (it is
  // additionalProperties:false, so they are rejected rather than ignored). Reading them with `?? 0` made
  // both caps inert for every proposal that could validate. A proposer must not choose its own denominator
  // either, so every measure below is dollars / budget.equity.
  const equity = Number(budget.equity ?? 0);
  const thisNotional = Number(record.premium_notional ?? 0);
  if (!(equity > 0)) blockers.push(`budget.equity is ${budget.equity} — concentration cannot be measured against it`);
  if (!(thisNotional > 0)) blockers.push(`premium_notional is ${record.premium_notional} — the dollars at risk must be stated`);

  const openRows = [];
  const posPathOpen = resolve(ROOT, flags.positions ?? 'state/positions.jsonl');
  if (existsSync(posPathOpen)) {
    // Append-only, last line wins — the same rule the close path uses, so a position halved at X3 is
    // counted once at its current qty rather than twice.
    const byId = new Map();
    for (const line of readFileSync(posPathOpen, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let p; try { p = JSON.parse(line); } catch { blockers.push(`unparseable line in ${posPathOpen} — the ledger is corrupt, stop and reconcile`); continue; }
      if (p?.position_id) byId.set(p.position_id, p);
    }
    for (const p of byId.values()) if (Number(p.qty ?? 0) > 0 && String(p.state ?? 'open') !== 'closed') openRows.push(p);
  } else if (Number(budget.positions_open ?? 0) > 0) {
    blockers.push(`budget says ${budget.positions_open} position(s) are open but ${posPathOpen} does not exist — concentration is unmeasurable, fail closed`);
  }

  if (equity > 0 && thisNotional > 0) {
    const pct = (n) => (n / equity) * 100;
    const stopFrac = need(params, 'sizing.stop_fraction_of_premium', 'params.sizing.stop_fraction_of_premium');
    const up = (s) => String(s ?? '').toUpperCase();

    const notionalCap = need(params, 'sizing.max_position_notional_pct_of_equity', 'params.sizing.max_position_notional_pct_of_equity') * 100;
    if (pct(thisNotional) > notionalCap + 1e-9) {
      blockers.push(`notional ${pct(thisNotional).toFixed(2)}% of equity > ${notionalCap}% cap`);
    }

    const unpriced = openRows.filter((p) => !(Number(p.premium_notional) > 0));
    if (unpriced.length) blockers.push(`${unpriced.length} open position(s) carry no premium_notional — concentration is unmeasurable, fail closed`);
    const openPremium = openRows.reduce((s, p) => s + Number(p.premium_notional ?? 0), 0);
    const premiumCap = need(params, 'sizing.max_portfolio_premium_pct_of_equity', 'params.sizing.max_portfolio_premium_pct_of_equity') * 100;
    if (pct(openPremium + thisNotional) > premiumCap + 1e-9) {
      blockers.push(`premium at risk ${pct(openPremium + thisNotional).toFixed(2)}% of equity > ${premiumCap}% budget (${openRows.length} open)`);
    }

    // G12: the challenge caps one stock at 40% of assets; we self-cap lower. A long option's exposure is
    // the premium paid, which is the same denominator the organizer uses.
    const symCap = need(params, 'sizing.max_single_underlying_notional_pct', 'params.sizing.max_single_underlying_notional_pct') * 100;
    {
      const sameSym = openRows.filter((p) => up(p.symbol) === up(record.symbol));
      const symNotional = sameSym.reduce((s, p) => s + Number(p.premium_notional ?? 0), 0) + thisNotional;
      if (pct(symNotional) > symCap + 1e-9) {
        blockers.push(`G12: ${record.symbol} exposure ${pct(symNotional).toFixed(2)}% of equity > internal cap ${symCap}%`);
      }
    }

    // Sector heat is planned stop risk: an open long option's planned risk is its premium times the stop
    // fraction — the same arithmetic the proposal used when it was sized.
    const sectorCap = need(params, 'sizing.max_sector_heat_pct_of_equity', 'params.sizing.max_sector_heat_pct_of_equity') * 100;
    {
      const thisRisk = Number(record.risk_pct_equity ?? 0) * equity;
      const sectorRisk = openRows.filter((p) => up(p.sector) === up(record.sector))
        .reduce((s, p) => s + Number(p.premium_notional ?? 0) * stopFrac, 0) + thisRisk;
      if (pct(sectorRisk) > sectorCap + 1e-9) {
        blockers.push(`sector ${record.sector} heat ${pct(sectorRisk).toFixed(2)}% > ${sectorCap}% cap`);
      }
    }
  }

  // Blackout windows: no NEW entry inside one, but a blackout never blocks risk reduction.
  const cal = readYaml(resolve(ROOT, 'config/macro_calendar.yaml'));
  const unconfirmed = (cal.events ?? []).filter((e) => e.confirmed !== true && String(e.type) !== 'MARKET_HOLIDAY');
  if (unconfirmed.length) {
    console.error(`WARNING: ${unconfirmed.length} calendar row(s) are confirmed:false — ${unconfirmed.map((e) => `${e.type} ${e.date} ${e.time}`).join('; ')}.`);
    console.error("         They are enforced below, which means an approximated timestamp can block a real trade.");
    console.error("         Confirm each against its source URL, or delete the row. See docs/runbook.md step 2.");
  }
  // nowClk / etOffset come from the staleness block above: one clock for the whole gate, so the session
  // date a blackout is matched against is the same session date the budget was matched against.
  const nowEt = new Date(nowClk.getTime() + etOffset * 3600000);
  const hhmm = `${String(nowEt.getUTCHours()).padStart(2, '0')}:${String(nowEt.getUTCMinutes()).padStart(2, '0')}`;
  const ymd = etToday;   // same value, same source: the calendar and the budget cannot disagree on the day
  for (const ev of cal.events ?? []) {
    if (String(ev.date) !== ymd) continue;
    if (String(ev.type) === 'MARKET_HOLIDAY') { blockers.push(`${ev.type} on ${ev.date}: the US market is closed`); continue; }
    if (ev.time === 'all_day') { blockers.push(`${ev.type} all day ${ev.date}`); continue; }
    const [h, m] = String(ev.time).split(':').map(Number);
    const minsNow = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    const evMin = h * 60 + m;
    const before = Number(ev.blackout_before_min ?? 0);
    const after = Number(ev.blackout_after_min ?? 0);
    if (minsNow >= evMin - before && minsNow <= evMin + after) {
      blockers.push(`blackout ${ev.type} ${ev.time} ET (${before}m before / ${after}m after) — ${hhmm} ET is inside it`);
    }
  }

  // Entry window and order type, from params rather than the prompt's memory of them.
  const win = params.execution?.entry_window_et;
  if (win) {
    if (hhmm < String(win.start ?? '09:45')) blockers.push(`${hhmm} ET before the entry window start ${win.start}`);
    if (hhmm > String(win.end ?? '15:30')) blockers.push(`${hhmm} ET after the entry window end ${win.end}`);
  }
  if (params.execution?.order_type && params.execution.order_type !== 'limit') blockers.push(`params.execution.order_type is ${params.execution.order_type}; only limit orders are authorized`);

  // The contract must have come from a chain response, not from string concatenation. Checked by
  // requiring the record to carry the chain it was read from; a hand-built OCC symbol fails here.
  if (record.contract_source && !/chain/.test(String(record.contract_source))) {
    blockers.push(`contract_source says ${record.contract_source}; contract codes must be copied from \`moomoo option chain\``);
  }
}

/* ------------------------------------------------------------- the command */

// challenge_rules.yaml publishes `limits` as an ARRAY of {id: G10, ...}. This used to index it as an object
// (`rules.limits.G10`, `rules.limits.G21`), which is always undefined: the G10 cross-check compared two
// hardcoded fallbacks with each other and the G21 floor was a literal 5000 that no config edit could move.
const ruleById = (id) => (Array.isArray(rules?.limits) ? rules.limits.find((r) => r?.id === id) : undefined) ?? {};
const g10 = ruleById('G10');
const organizerLimit = need(g10, 'organizer_limit', 'challenge_rules G10.organizer_limit');
const internalLimit = need(g10, 'internal_limit', 'challenge_rules G10.internal_limit');
if (organizerLimit < 200) blockers.push(`G10 organizer_limit is ${organizerLimit}; the 200/day assumption behind the reserve is gone`);
if (internalLimit !== Number(budget.orders_today_internal_cap)) {
  blockers.push(`G10 internal_limit ${internalLimit} != budget.orders_today_internal_cap ${budget.orders_today_internal_cap} — one of these is stale`);
}

// G21 cash floor. Long options are cash-buy-to-open, so the notional is the exposure and the floor is
// arithmetic rather than a margin model.
if (MODE === 'open') {
  const floorUsd = need(ruleById('G21'), 'internal_cash_floor_usd', 'challenge_rules G21.internal_cash_floor_usd');
  const cash = Number(budget.cash ?? 0);
  const notionalUsd = Number(record.premium_notional ?? 0);
  if (!Number.isFinite(cash) || cash <= 0) blockers.push(`G21: budget.cash is ${budget.cash} — the broker's funds must be re-read before an entry`);
  else if (cash - notionalUsd < floorUsd) blockers.push(`G21: paying ${notionalUsd} of ${cash} cash leaves ${Math.round(cash - notionalUsd)} < the ${floorUsd} floor`);
}

// Price sanity against the quoted touch. An order priced outside the book is either a typo or stale.
// Entry is capped at the recorded mid: a buy limit above mid is us volunteering to cross the spread.
// Exit is floored at the recorded bid: an exit limit below the bid is gifting the counterparty a stop.
if (book.bid != null && book.ask != null) {
  const bid = Number(book.bid);
  const ask = Number(book.ask);
  const slip = need(params, 'execution.max_slippage_pct_of_recorded_mid', 'params.execution.max_slippage_pct_of_recorded_mid');
  if (ask < bid) blockers.push(`crossed quote on the record: bid ${bid} > ask ${ask}`);
  const mid = (bid + ask) / 2;
  const limit = Number(record.limit_price ?? (MODE === 'open' ? record.premium_mid : record.current_bid) ?? mid);
  if (!Number.isFinite(limit) || limit <= 0) blockers.push(`limit ${record.limit_price ?? record.current_bid} is not a positive price`);
  else if (MODE === 'open' && limit > mid * (1 + slip)) {
    blockers.push(`entry limit ${limit} exceeds the recorded mid ${mid.toFixed(3)} by more than ${(slip * 100).toFixed(1)}% — we cross the spread once, not twice`);
  } else if (MODE === 'close' && limit < bid * (1 - slip)) {
    blockers.push(`exit limit ${limit} is below the recorded bid ${bid} by more than ${(slip * 100).toFixed(1)}% — that hands the counterparty our stop`);
  }
}

/* ------------------------------------------------------- close authority */
/* The entry gates answer "may we take this risk". This answers the different question "is this really
   an exit, and is it the exit we already approved". Three ways a close silently becomes a new trade:
   the rule id is invented, the size is chosen by the submitter, or the position it names is not the
   position the broker shows. Each is checked against the config or the ledger rather than believed. */
let closeSeq = 1;   // which exit of this position this is; makes each partial close's remark unique (order_event.schema -C[0-9]{2})
if (MODE === 'close') {
  const rules = [...(params.exits ?? []), ...(params.drawdown_ladder ?? [])];
  const rule = rules.find((r) => r.id === record.exit_rule_id);
  if (!rule) blockers.push(`CLOSE: exit_rule_id ${record.exit_rule_id} is not an id in params.exits or params.drawdown_ladder — the record cites a rule that does not exist`);

  const maxAge = Number(params.data_quality?.max_quote_age_seconds ?? 60);
  if (record.marked_at) {
    const ageSec = (new Date(flags.now ?? Date.now()) - new Date(record.marked_at)) / 1000;
    if (!Number.isFinite(ageSec)) blockers.push(`CLOSE: marked_at is not parseable (${record.marked_at})`);
    else if (ageSec > maxAge) blockers.push(`CLOSE: marks are ${ageSec.toFixed(0)}s old (> ${maxAge}s) — an exit priced from a stale book is a market order in disguise; re-read the option quote first`);
  }

  const posPath = resolve(ROOT, flags.positions ?? 'state/positions.jsonl');
  if (!existsSync(posPath)) {
    blockers.push(`CLOSE: no position ledger at ${posPath}. What we hold cannot be verified, so what to close cannot be verified — fail closed (params.data_quality.fail_closed)`);
  } else {
    // Append-only: the last line for a position_id is the current state. Reading the first would mean
    // closing a position that was already halved at X3 and reporting a fill the broker will refuse.
    const ledger = new Map();
    for (const line of readFileSync(posPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let p; try { p = JSON.parse(line); } catch { blockers.push(`CLOSE: unparseable line in ${posPath} — the ledger is corrupt, stop and reconcile`); continue; }
      if (p?.position_id) ledger.set(p.position_id, p);
    }
    const held = ledger.get(record.position_id);
    if (!held) blockers.push(`CLOSE: ${record.position_id} is not in the position ledger — this would be an unattributed sell, i.e. a new short position, which the challenge does not permit`);
    else {
      if (held.contract !== record.contract) blockers.push(`CLOSE: record says ${record.contract} but the ledger says ${held.contract} for ${record.position_id} — we and the broker disagree about what we hold; stop and reconcile before any order`);
      // position.schema.json: open -> de_risked_1 (after X3) -> de_risked_2 (after X4) -> closed. The two de_risked states are
      // LIVE positions and the exits they still owe (the stop on the remainder above all) must stay reachable. This used to
      // compare against 'open' alone, which refused every close of a position once its first take-profit had filled.
      // `closing` (a close already in flight), `closed` and `unconfirmed` (not reconciled with the broker) are still refused.
      if (held.state && !['open', 'de_risked_1', 'de_risked_2'].includes(held.state)) blockers.push(`CLOSE: ledger state for ${record.position_id} is ${held.state}, not open`);
      const qtyHeld = Number(held.qty ?? 0);
      closeSeq = (Array.isArray(held.exits_taken) ? held.exits_taken.length : 0) + 1;
      if (record.contracts_to_close > qtyHeld) blockers.push(`CLOSE: asks ${record.contracts_to_close} contracts but the ledger holds ${qtyHeld} — the excess is a naked short`);
      if (rule) {
        // Does the cited rule actually hold NOW, from the position and the marks on this record? Only the profit-taking and
        // time rules (X3, X4, X6) are refused when it does not: selling early there is the submitter forming a view. Every
        // protective rule only WARNS, because an arithmetic disagreement here (bid vs mid, a session count at a holiday)
        // must never be the reason a stop does not go out. Rules whose inputs this record does not carry (X5's daily close,
        // X7/X8/X9's portfolio facts) are unverifiable here and are covered by the flatten instruction instead.
        const calEvents = readYaml(resolve(ROOT, 'config/macro_calendar.yaml')).events ?? [];
        const trig = checkTrigger(record.exit_rule_id, held, {
          todayYmd: today, hm: etHm(nowClk.getTime()), mark: { premium_bid: Number(record.current_bid) }, regime: budget.regime,
        }, { params, byId: Object.fromEntries(params.exits.map((e) => [e.id, e])), g22: ruleById('G22'),
             holidays: new Set(calEvents.filter((e) => e.type === 'MARKET_HOLIDAY').map((e) => String(e.date))) });
        if (trig.holds === false) {
          if (['X3', 'X4', 'X6'].includes(record.exit_rule_id)) blockers.push(`CLOSE: ${record.exit_rule_id} trigger does not hold (${trig.why}) — a profit-taking or time exit that has not fired is the submitter choosing to sell`);
          else console.error(`WARNING: ${record.exit_rule_id} trigger does not hold on this record's marks (${trig.why}); a protective exit is never refused for that`);
        }
        const frac = Number(rule.close_fraction ?? 1);
        const expect = frac >= 1 ? qtyHeld : Math.max(1, Math.ceil(qtyHeld * frac));
        if (record.contracts_to_close !== expect) blockers.push(`CLOSE: rule ${rule.id} sizes this exit at ${expect} contract(s) (${frac * 100}% of ${qtyHeld}); the record asks for ${record.contracts_to_close} — exit size comes from the rule, not the submitter`);
      }
      // X8 is the one exit whose ORDER is a decision, and the decision is "worst risk-adjusted first".
      // A flatten list that happens to contain the profitable positions is the submitter choosing which
      // trades survive — so for this rule only, a position must be under water to appear.
      if (record.exit_rule_id === 'X8') {
        const pnlR = held.mark?.pnl_R;
        if (pnlR === undefined || pnlR === null) blockers.push(`CLOSE: X8 cannot order positions without mark.pnl_R on ${record.position_id} (params.data_quality.missing_field_policy: reject)`);
        else if (Number(pnlR) >= 0) blockers.push(`CLOSE: X8 sheds the worst risk-adjusted positions, never the easiest — ${record.position_id} is at ${pnlR}R and should not be on a heat-reduction list while losers remain`);
      }
    }
  }

  const flattenClass = Boolean(rule?.flatten_class) || /^L[0-9]+$/.test(String(record.exit_rule_id));
  if (flattenClass || record.requested_by === 'auditor') {
    const fPath = resolve(ROOT, flags.flatten ?? 'state/flatten_instruction.json');
    if (!existsSync(fPath)) {
      blockers.push(`CLOSE: ${rule?.id ?? record.exit_rule_id} is a portfolio decision and there is no state/flatten_instruction.json. The auditor decides and the executor submits; an executor that flattens on its own has formed a view (handbook 8.2).`);
    } else {
      const fi = readJson(fPath);
      if (!fi.signed_by || /REPLACE|null/.test(String(fi.signed_by))) blockers.push('CLOSE: flatten instruction has no auditor signature (signed_by)');
      // With a public key configured the instruction must carry a verifiable signature. Without one this stays the
      // record check it always was, and says so: a missing control must not become a reason an exit cannot go out.
      if (auditorKey) {
        const why = verifyDoc('flatten', fi, auditorKey);
        if (why) blockers.push(`CLOSE: flatten instruction is not authentic — ${why}`);
      } else {
        console.error('WARNING: config/auditor_pubkey.json is absent, so this flatten instruction is accepted on its record fields alone (signed_by/session_kind), which anyone able to write state/ can set.');
      }
      if (fi.session_kind !== 'auditor') blockers.push(`CLOSE: flatten instruction session_kind is ${JSON.stringify(fi.session_kind)}, must be "auditor" — the executor signing its own flatten order is the exact loop separation of duties exists to break`);
      const fiDate = String(fi.signed_at ?? '').slice(0, 10);
      if (fiDate !== today) blockers.push(`CLOSE: flatten instruction signed_at ${fiDate} is not today (${today}) — a stale instruction must not flatten a portfolio on a day the auditor never ran`);
      if (Array.isArray(fi.position_ids) && !fi.position_ids.includes(record.position_id)) blockers.push(`CLOSE: ${record.position_id} is not among the positions the instruction covers (${fi.position_ids.length} listed)`);
      if (!Array.isArray(fi.position_ids)) blockers.push('CLOSE: flatten instruction has no position_ids array — "everything" is not enumerable after a partial fill, so the instruction must list what it means');
    }
  }
}

const contract = record.contract ?? record.contract_code ?? record.symbol;
const qty = MODE === 'open' ? record.contracts : (record.contracts_to_close ?? record.contracts);
if (!contract) blockers.push('no contract code on the record');
if (MODE === 'close' && (!Number.isInteger(qty) || qty <= 0)) blockers.push('a close needs contracts_to_close > 0');

if (blockers.length) refuse(blockers);

// The price this script authorizes is the same number the check above validated, and it is chosen
// from the side of the book that favors us: mid or better to get in, the current bid to get out.
const price = record.limit_price
  ?? (MODE === 'open' ? (record.premium_mid ?? (book.bid + book.ask) / 2) : book.bid);
// The correlation handle for a close is derived from the ENTRY decision id, which the close record has
// to carry because it is required by the schema and checked against the ledger. The sim API has no
// client_order_id, so --text is the only thing that pairs a fill with the decision that caused it; a
// fresh id per close would leave the ledger unreadable and duplicate detection impossible.
const text = record.correlation_text ?? `DRMB:${record.decision_id}`;
const account = flags.account ?? budget.account_id;
const session = String(params.execution?.session ?? 'RTH');
const remark = MODE === 'open' ? String(text) : `${text}-C${String(closeSeq).padStart(2, '0')}`;

// The MCP transport carries the same order as the argv below, with integer codes instead of words. Each
// code is looked up, never defaulted: an order type, side or session with no entry in params.execution.mcp
// is refused, which is what keeps the paper surface's market type (3) unreachable from this gate.
const mcpCodes = params.execution?.mcp ?? {};
const typeCode = mcpCodes.order_type_code?.[String(params.execution?.order_type ?? 'limit')];
const sideCode = mcpCodes.order_side_code?.[MODE === 'open' ? 'buy' : 'sell'];
const timeCode = mcpCodes.trade_time_type_code?.[session];
const mcpBlockers = [];
if (mcpCodes.order_tool !== 'sim_trade_input_order') mcpBlockers.push(`MCP: params.execution.mcp.order_tool is ${JSON.stringify(mcpCodes.order_tool)}, not the paper order tool`);
if (typeCode !== 1) mcpBlockers.push(`MCP: order_type_code for ${params.execution?.order_type} is ${JSON.stringify(typeCode)}; only 1 (limit) is authorized`);
if (!Number.isInteger(sideCode)) mcpBlockers.push(`MCP: no order_side_code for ${MODE === 'open' ? 'buy' : 'sell'}`);
if (!Number.isInteger(timeCode)) mcpBlockers.push(`MCP: no trade_time_type_code for session ${session}`);
if (!Number.isInteger(paperAccount.market_id)) mcpBlockers.push('MCP: config/schedule.json paper_account.market_id is not an integer — sim_trade_account_list is the source');
const maxBytes = Number(params.execution?.idempotency?.max_bytes ?? 100);
if (Buffer.byteLength(remark, 'utf8') > maxBytes) mcpBlockers.push(`MCP: correlation text is ${Buffer.byteLength(remark, 'utf8')} bytes > ${maxBytes}`);
if (mcpBlockers.length) refuse(mcpBlockers);

const mcp = {
  tool: mcpCodes.order_tool,
  arguments: {
    acc_id: String(account), market: paperAccount.market_id, symbol: String(contract),
    order_type: typeCode, order_side: sideCode, order_trade_time_type: timeCode,
    price: String(price), qty: String(qty), text: remark,
  },
};

const command = MODE === 'open'
  ? ['moomoo', 'sim', 'order', 'buy', String(contract), String(qty),
      '--account', String(account), '--market', 'US_OPTION', '--type', 'limit',
      '--price', String(price), '--session', session,
      '--text', remark, '--format', 'json']
  : ['moomoo', 'sim', 'order', 'sell', String(contract), String(qty),
      '--account', String(account), '--market', 'US_OPTION', '--type', 'limit',
      '--price', String(price), '--session', session,
      '--text', remark, '--format', 'json'];

/* Risk reduction is never blocked by an ENTRY gate — kill switch, PAUSE, regime, blackout and the order
   cap all only constrain opening, so the flatten path stays open while everything else is shut. What a
   close DOES need is everything in the close-authority section above: a live position, a rule id from
   the config, a size the rule chose, fresh marks, and for a portfolio decision an auditor signature that
   is not the submitter's own. Less permission, not none. */
process.stdout.write(`${JSON.stringify({
  authorized: true, mode: MODE, decision_id: record.decision_id ?? null,
  position_id: MODE === 'close' ? record.position_id : undefined,
  command,
  mcp,
  checked: MODE === 'open'
    ? ['G00 account kind/id', 'remote execution lease', 'completed monitor tick freshness', 'kill_switch + state/PAUSE', 'budget freshness', 'order + position caps',
       'regime, heat, notional, sector, blackout, entry window', 'auditor approval', 'price vs book']
    : ['G00 account kind/id', 'remote execution lease', 'budget freshness', 'exit_rule_id exists in params',
       'position live in the ledger, contract agrees, qty covers the size',
       'size == the rule close_fraction', 'marks within max_quote_age_seconds',
       'flatten-class rules carry an auditor signature that is not the executor\'s', 'price vs current book'],
  not_checked_by_this_script: ['broker connectivity', 'buying power at the broker', 'whether the auditor is still alive',
    'whether the position ledger is itself stale (see Q0a in the probe report)',
    'whether this decision is the RIGHT trade — it validates permission, not thesis'],
}, null, 2)}\n`);
