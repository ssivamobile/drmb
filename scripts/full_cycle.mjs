#!/usr/bin/env node
/**
 * full_cycle.mjs — the driver that turns the routine's stage list into ONE continuous, resumable workflow.
 *
 * WHAT IT IS
 * The coordinator (prompts/orchestrator.md) runs a chain: guard -> research -> screening -> audit -> SIGNATURE ->
 * monitor -> flatten -> execution -> reporting. This script reads state/ and answers one question deterministically:
 * "which stage is next, who does it, and with what command?" The coordinator loops
 *
 *     run this -> do the single `next` action -> run this again -> ... -> exit 0
 *
 * so a crashed or restarted session resumes at the first unfinished stage instead of re-running the chain, and a stage
 * can never be skipped by an agent that simply forgot it. Every verdict comes from files, never from the transcript.
 *
 * WHAT IT NEVER DOES
 * It places no order, spawns no agent, writes nothing under state/ (except with --emit-pending, which writes unsigned
 * approval files to a directory you name), and never reads or writes kill_switch for anything but reporting it. The
 * SIGNATURE stage is a manual operator step by design: the auditor cannot sign and the executor must not.
 *
 * EXIT CODES  0 chain complete   10 next stage is an AGENT   11 next stage needs the OPERATOR
 *             12 next stage is CODE you run   3 HALT (unsafe or unreadable; reasons on stderr)   2 bad usage
 *
 * USAGE  node scripts/full_cycle.mjs [--state-dir DIR] [--root DIR] [--now ISO] [--json] [--emit-pending DIR]
 *        node scripts/full_cycle.mjs --selftest
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadYaml } from './yaml_lite.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { loadPublicKey, verifyDoc, signDoc } from './audit_sign.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '..');
const etDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ms));
const etHour = (ms) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(new Date(ms))) % 24;
const etMinute = (ms) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', minute: '2-digit' }).format(new Date(ms)));
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const jsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __unparseable: l.slice(0, 80) }; } }) : []);
/** Last line per decision_id wins (the ledgers are append-only). */
const latest = (rows, key) => [...new Map(rows.filter((r) => r[key]).map((r) => [r[key], r])).values()];

export function plan({ root = DEFAULT_ROOT, stateDir = join(root, 'state'), reportsDir = join(root, 'reports'), nowMs = Date.now() } = {}) {
  const today = etDate(nowMs);
  const stages = [];
  const add = (id, kind, status, detail, extra = {}) => stages.push({ id, kind, status, detail, ...extra });
  const halt = (detail) => { add('guard', 'code', 'halt', detail); return finish(); };
  const finish = () => {
    const open = stages.find((s) => !['done', 'skipped'].includes(s.status));
    const code = !open ? 0 : open.status === 'halt' ? 3 : open.kind === 'agent' ? 10 : open.kind === 'operator' ? 11 : 12;
    return { as_of: new Date(nowMs).toISOString(), et_date: today, entries_allowed: entries.allowed, entries_blocked_by: entries.why, next: open ?? null, exit_code: code, stages };
  };
  const entries = { allowed: true, why: [] };

  // ---- 0 guard ---------------------------------------------------------------------------------------------------
  let params; let pin; let budget;
  try {
    params = loadYaml(join(root, 'config/params.yaml'));
    pin = readJson(join(root, 'config/schedule.json')).paper_account;
    budget = readJson(join(stateDir, 'budget.json'));
  } catch (e) { return halt(`config or state/budget.json unreadable: ${e.message.split('\n')[0]}`); }
  if (pin?.account_id !== '2037813' || pin.account_kind !== 'SIMULATE') return halt('config/schedule.json paper_account is not the pinned SIMULATE 2037813');
  if (String(budget.account_id) !== pin.account_id || budget.account_kind !== 'SIMULATE') return halt(`state/budget.json is for ${budget.account_id}/${budget.account_kind}, not the pinned account`);
  if (budget.date !== today) {
    add('guard', 'code', 'ready', `budget.date ${budget.date} is not the ET date ${today}`, { command: `node scripts/budget_rollover.mjs --budget state/budget.json --now ${new Date(nowMs).toISOString()} --apply` });
    entries.allowed = false; entries.why.push('budget not rolled');
    return finish();
  }
  if (budget.kill_switch !== false) { entries.allowed = false; entries.why.push('kill_switch is not false (operator-only; entries not authorised)'); }
  if (existsSync(join(stateDir, 'PAUSE'))) { entries.allowed = false; entries.why.push('state/PAUSE present (flatten-only)'); }
  if (budget.drawdown_rung_active != null) {
    const rung = Array.isArray(params.drawdown_ladder) ? params.drawdown_ladder[Number(budget.drawdown_rung_active) - 1] : null;
    if (!rung) return halt(`drawdown_rung_active ${budget.drawdown_rung_active} is not a rung in params.drawdown_ladder`);
    if (/^(pause|full_halt|set_strategy_suspect)/.test(rung.action)) { entries.allowed = false; entries.why.push(`drawdown rung ${rung.id}: ${rung.action}`); }
  }
  add('guard', 'code', 'done', `pin ${pin.account_id} SIMULATE, budget dated ${today}${entries.allowed ? '' : `; ENTRIES OFF: ${entries.why.join('; ')}`}`);

  // ---- 1 research ------------------------------------------------------------------------------------------------
  const decisions = jsonl(join(stateDir, 'decisions.jsonl'));
  const decidedToday = (stage, action) => decisions.some((d) => d.ts && etDate(Date.parse(d.ts)) === today && d.stage === stage && (!action || d.action === action));
  const candToday = jsonl(join(stateDir, 'candidates.jsonl')).filter((c) => c.ts && etDate(Date.parse(c.ts)) === today);
  let regimeToday = false;
  try { const rg = readJson(join(stateDir, 'regime.json')); regimeToday = rg.ts ? etDate(Date.parse(rg.ts)) === today : rg.date === today; } catch { /* absent */ }
  if (!entries.allowed) add('research', 'agent', 'skipped', 'entries are off');
  else if ((candToday.length || decidedToday('research')) && regimeToday) add('research', 'agent', 'done', `${candToday.length} candidate rows and a regime stamped today`);
  else add('research', 'agent', 'agent', 'no candidates/regime stamped today', { child: 'research', task: 'research_premarket' });

  // ---- 2 screening -----------------------------------------------------------------------------------------------
  const shortlist = latest(jsonl(join(stateDir, 'shortlist.jsonl')), 'decision_id').filter((r) => r.ts && etDate(Date.parse(r.ts)) === today);
  if (!entries.allowed) add('screening', 'agent', 'skipped', 'entries are off');
  else if (shortlist.length || decidedToday('screening')) add('screening', 'agent', 'done', `${shortlist.length} shortlist record(s) today`);
  else add('screening', 'agent', 'agent', 'no shortlist or screening decision today', { child: 'screening', task: 'screening_shortlist' });

  // ---- 3 audit ---------------------------------------------------------------------------------------------------
  const unaudited = shortlist.filter((r) => typeof r.approved_by_auditor !== 'boolean');
  const approved = shortlist.filter((r) => r.approved_by_auditor === true);
  if (!entries.allowed) add('audit', 'agent', 'skipped', 'entries are off');
  else if (!shortlist.length) add('audit', 'agent', 'skipped', 'nothing was shortlisted (an explicit no_trade day)');
  else if (unaudited.length) add('audit', 'agent', 'agent', `${unaudited.length} record(s) with approved_by_auditor null`, { child: 'monitor_auditor', task: 'auditor_plan_review' });
  else add('audit', 'agent', 'done', `${approved.length} approved, ${shortlist.length - approved.length} rejected`);

  // ---- 4 signature (manual, on purpose) --------------------------------------------------------------------------
  let key = null; let keyErr = null;
  try { key = loadPublicKey(root); } catch (e) { keyErr = e.message; }
  const unsigned = []; const signed = [];
  for (const r of approved) {
    const f = join(stateDir, 'approvals', `${r.decision_id}.json`);
    let doc = null; try { doc = readJson(f); } catch { /* absent */ }
    const why = !key ? 'no auditor public key' : !doc ? 'no signed file' : doc.decision_id !== r.decision_id ? 'signed file is for another decision' : verifyDoc('approval', doc, key);
    (why ? unsigned : signed).push({ decision_id: r.decision_id, file: `state/approvals/${r.decision_id}.json`, why, record: r });
  }
  if (!entries.allowed || !approved.length) add('signature', 'operator', 'skipped', !entries.allowed ? 'entries are off' : 'no approved record');
  else if (!unsigned.length) add('signature', 'operator', 'done', `${signed.length} approval(s) carry a valid auditor signature`);
  else add('signature', 'operator', 'operator', `${unsigned.length} approval(s) need the operator's signature: ${unsigned.map((u) => `${u.decision_id} (${u.why})`).join('; ')}`,
    { commands: [keyErr ? `fix config/auditor_pubkey.json: ${keyErr}` : (!key ? 'node scripts/audit_sign.mjs keygen --private-out <path OUTSIDE the repo> --public-out config/auditor_pubkey.json' : null),
      ...unsigned.map((u) => `node scripts/full_cycle.mjs --emit-pending <dir>   # then: node scripts/audit_sign.mjs sign approval <dir>/${u.decision_id}.json --key-file <private.pem>; copy the signed file to ${u.file}`)].filter(Boolean), pending: unsigned.map((u) => ({ decision_id: u.decision_id, file: u.file })) });

  // ---- 5 monitor -------------------------------------------------------------------------------------------------
  let hbAge = null;
  try { hbAge = (nowMs - Date.parse(readJson(join(stateDir, 'heartbeat.json')).ts)) / 1000; } catch { /* absent */ }
  const ceiling = params.execution?.heartbeat_max_age_seconds;
  const fresh = Number.isFinite(hbAge) && hbAge >= -5 && hbAge <= ceiling;
  const mustMonitorNow = stages.every((s) => !['agent', 'operator'].includes(s.status)); // never ask for a tick the chain cannot yet use
  if (fresh) add('monitor', 'code', 'done', `completed tick ${Math.round(hbAge)}s old (ceiling ${ceiling}s)`);
  else add('monitor', 'code', mustMonitorNow ? 'ready' : 'pending', Number.isFinite(hbAge) ? `heartbeat ${Math.round(hbAge)}s old > ${ceiling}s` : 'no heartbeat', {
    command: 'node scripts/monitor_tick_mode.mjs ...  then  node scripts/monitor_tick.mjs --read-from .run/<run_id>  (flat book)  |  node scripts/monitor_full.mjs --read-from .run/<run_id>  (held positions)' });

  // ---- 6 flatten (exits are never blocked by anything above) -----------------------------------------------------
  const hasReq = existsSync(join(stateDir, 'flatten_request.json')); const instrPath = join(stateDir, 'flatten_instruction.json');
  let instr = null; try { instr = readJson(instrPath); } catch { /* absent */ }
  const open = latest(jsonl(join(stateDir, 'positions.jsonl')), 'position_id').filter((p) => Number(p.qty) > 0 && p.state !== 'closed');
  if (instr) {
    const sigWhy = key ? verifyDoc('flatten', instr, key) : null;
    const stillOpen = (instr.position_ids ?? []).filter((id) => open.some((p) => p.position_id === id));
    if (key && sigWhy) add('flatten', 'operator', 'operator', `flatten_instruction.json is not signed (${sigWhy})`, { commands: ['node scripts/audit_sign.mjs sign flatten state/flatten_instruction.json --key-file <private.pem>'] });
    else if (stillOpen.length) add('flatten', 'agent', 'agent', `${stillOpen.length} instructed position(s) still open`, { child: 'execution', task: 'execute state/flatten_instruction.json verbatim' });
    else add('flatten', 'agent', 'done', 'every instructed position is closed');
  } else if (hasReq) add('flatten', 'agent', 'agent', 'state/flatten_request.json exists with no instruction', { child: 'monitor_auditor', task: 'write state/flatten_instruction.json listing every position_id in the request' });
  else add('flatten', 'agent', 'skipped', 'no flatten request');

  // ---- 7 execution -----------------------------------------------------------------------------------------------
  const ticketed = new Set(jsonl(join(stateDir, 'tickets.jsonl')).map((t) => t.decision_id).filter(Boolean));
  const toExecute = signed.filter((s) => !ticketed.has(s.decision_id));
  if (!entries.allowed) add('execution', 'agent', 'skipped', 'entries are off (exits are handled by the flatten stage)');
  else if (!signed.length) add('execution', 'agent', 'skipped', 'no signed approval');
  else if (!toExecute.length) add('execution', 'agent', 'done', 'every signed approval has a ticket');
  else add('execution', 'agent', fresh ? 'agent' : 'pending', `${toExecute.length} signed approval(s) without a ticket`, { child: 'execution', task: 'one entry cycle for the signed approvals',
    commands: toExecute.map((t) => `node scripts/order_ticket.mjs authorize --record ${t.file} --run-id <run_id> --lease-token <token> ...  (then sim_trade_input_order with the printed arguments, then order_ticket.mjs settle)`) });

  // ---- 8 reporting -----------------------------------------------------------------------------------------------
  const afterClose = etHour(nowMs) * 60 + etMinute(nowMs) >= 16 * 60 + 20;
  if (!afterClose) add('reporting', 'agent', 'skipped', 'before 16:20 ET');
  else if (existsSync(join(reportsDir, 'daily', `${today}.md`))) add('reporting', 'agent', 'done', `reports/daily/${today}.md exists`);
  else add('reporting', 'agent', 'agent', `reports/daily/${today}.md is missing`, { child: 'reporting', task: 'daily_report' });

  const out = finish();
  out.unsigned = unsigned.map(({ record, ...u }) => ({ ...u, record }));
  return out;
}

function cli(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(flag('root') ?? DEFAULT_ROOT);
  const stateDir = resolve(flag('state-dir') ?? join(root, 'state'));
  const nowMs = flag('now') ? Date.parse(flag('now')) : Date.now();
  if (!Number.isFinite(nowMs)) { console.error('--now must be ISO-8601'); return 2; }
  const p = plan({ root, stateDir, reportsDir: join(root, 'reports'), nowMs });
  const dir = flag('emit-pending');
  if (dir) {
    mkdirSync(dir, { recursive: true });
    for (const u of p.unsigned ?? []) writeFileSync(join(dir, `${u.decision_id}.json`), `${JSON.stringify(u.record)}\n`);
  }
  const { unsigned: _u, ...pub } = p;
  if (argv.includes('--json')) console.log(JSON.stringify(pub, null, 1));
  else {
    console.log(`full_cycle ${p.et_date}  entries ${p.entries_allowed ? 'ALLOWED' : `OFF (${p.entries_blocked_by.join('; ')})`}`);
    for (const s of p.stages) console.log(`  ${s.status.padEnd(8)} ${s.id.padEnd(10)} [${s.kind}] ${s.detail}`);
    if (p.next) {
      console.log(`NEXT: ${p.next.id} (${p.next.kind})${p.next.child ? ` -> child ${p.next.child}: ${p.next.task}` : ''}`);
      for (const c of [p.next.command, ...(p.next.commands ?? [])].filter(Boolean)) console.log(`      ${c}`);
    } else console.log('COMPLETE: every applicable stage is done.');
  }
  if (p.exit_code === 3) console.error(`HALT ${p.stages.find((s) => s.status === 'halt')?.detail}`);
  return p.exit_code;
}

function selftest() {
  let bad = 0;
  const t = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}${d ? `  ${d}` : ''}`); if (!c) bad += 1; };
  const NOW = '2026-11-18T15:00:00Z'; const nowMs = Date.parse(NOW); const TODAY = '2026-11-18';
  const tmp = mkdtempSync(join(tmpdir(), 'drmb-fc-'));
  const mk = (name, { kill = false, files = {}, key = null } = {}) => {
    const root = join(tmp, name); mkdirSync(join(root, 'config'), { recursive: true }); mkdirSync(join(root, 'state/approvals'), { recursive: true }); mkdirSync(join(root, 'reports/daily'), { recursive: true });
    writeFileSync(join(root, 'config/params.yaml'), 'execution: { heartbeat_max_age_seconds: 60 }\ndrawdown_ladder:\n  - { id: L1, action: pause_new_entries }\n');
    writeFileSync(join(root, 'config/schedule.json'), JSON.stringify({ paper_account: { account_id: '2037813', account_kind: 'SIMULATE' } }));
    if (key) writeFileSync(join(root, 'config/auditor_pubkey.json'), JSON.stringify(key.pub));
    writeFileSync(join(root, 'state/budget.json'), JSON.stringify({ account_id: '2037813', account_kind: 'SIMULATE', date: TODAY, kill_switch: kill, drawdown_rung_active: null }));
    for (const [f, v] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), typeof v === 'string' ? v : JSON.stringify(v)); }
    return root;
  };
  const run = (root, over = {}) => plan({ root, nowMs, ...over });
  const L = (...rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const ts = '2026-11-18T13:30:00Z';
  try {
    const off = run(mk('killswitch', { kill: true }));
    t('kill_switch true: entry stages are skipped, never run', !off.entries_allowed && ['research', 'screening', 'audit', 'signature', 'execution'].every((id) => off.stages.find((s) => s.id === id).status === 'skipped'));
    t('with entries off the chain still asks for a monitor tick (exit 12)', off.next?.id === 'monitor' && off.exit_code === 12);

    const nothing = run(mk('fresh'));
    t('a clean day starts at research, an agent stage (exit 10)', nothing.next?.id === 'research' && nothing.exit_code === 10 && nothing.next.child === 'research');

    const nopin = run(mk('wrongaccount', { files: { 'state/budget.json': { account_id: '5829941', account_kind: 'SIMULATE', date: TODAY, kill_switch: false } } }));
    t('another account in the budget halts the chain (exit 3)', nopin.exit_code === 3 && nopin.stages[0].status === 'halt');

    const stale = run(mk('stale', { files: { 'state/budget.json': { account_id: '2037813', account_kind: 'SIMULATE', date: '2026-11-17', kill_switch: false } } }));
    t('a budget dated yesterday asks for the rollover, not research', stale.next?.id === 'guard' && /budget_rollover/.test(stale.next.command));

    const pause = run(mk('pause', { files: { 'state/PAUSE': '' } }));
    t('state/PAUSE turns entries off', !pause.entries_allowed && pause.stages.find((s) => s.id === 'research').status === 'skipped');

    const rung = run(mk('rung', { files: { 'state/budget.json': { account_id: '2037813', account_kind: 'SIMULATE', date: TODAY, kill_switch: false, drawdown_rung_active: 1 } } }));
    t('an active pause rung turns entries off', !rung.entries_allowed && /rung L1/.test(rung.entries_blocked_by.join()));
    const badrung = run(mk('badrung', { files: { 'state/budget.json': { account_id: '2037813', account_kind: 'SIMULATE', date: TODAY, kill_switch: false, drawdown_rung_active: 9 } } }));
    t('a rung that is not in params halts', badrung.exit_code === 3);

    const sl = { decision_id: 'D-1', ts, approved_by_auditor: null };
    const screened = run(mk('screened', { files: { 'state/candidates.jsonl': L({ ts }), 'state/regime.json': { ts }, 'state/shortlist.jsonl': L(sl) } }));
    t('research and screening done, audit next (an agent stage)', screened.next?.id === 'audit' && screened.next.child === 'monitor_auditor');

    const kp = generateKeyPairSync('ed25519');
    const pub = { alg: 'ed25519', public_key_spki_b64: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
    const approvedRow = { ...sl, approved_by_auditor: true };
    const base = { 'state/candidates.jsonl': L({ ts }), 'state/regime.json': { ts }, 'state/shortlist.jsonl': L(approvedRow) };
    const waiting = run(mk('unsigned', { key: { pub }, files: base }));
    t('an approved but unsigned record stops the chain at the OPERATOR (exit 11); signing is never skipped', waiting.next?.id === 'signature' && waiting.exit_code === 11 && waiting.next.pending[0].decision_id === 'D-1');
    const nokey = run(mk('nokey', { files: base }));
    t('no public key configured is also an operator stage, never "assume signed"', nokey.next?.id === 'signature' && /keygen/.test(nokey.next.commands.join()));

    const signedDoc = signDoc('approval', approvedRow, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const okRoot = mk('signed', { key: { pub }, files: { ...base, 'state/approvals/D-1.json': signedDoc } });
    const signedPlan = run(okRoot);
    t('a valid signature moves the chain on to the monitor tick', signedPlan.stages.find((s) => s.id === 'signature').status === 'done' && signedPlan.next?.id === 'monitor');
    const tampered = run(mk('tampered', { key: { pub }, files: { ...base, 'state/approvals/D-1.json': { ...signedDoc, contracts: 99 } } }));
    t('an approval edited after signing is not accepted', tampered.next?.id === 'signature');

    const withHb = run(mk('hb', { key: { pub }, files: { ...base, 'state/approvals/D-1.json': signedDoc, 'state/heartbeat.json': { ts: new Date(nowMs - 20000).toISOString() } } }));
    t('fresh heartbeat + signed approval: execution is next', withHb.next?.id === 'execution' && withHb.exit_code === 10 && /order_ticket.mjs authorize --record state\/approvals\/D-1.json/.test(withHb.next.commands[0]));
    const oldHb = run(mk('oldhb', { key: { pub }, files: { ...base, 'state/approvals/D-1.json': signedDoc, 'state/heartbeat.json': { ts: new Date(nowMs - 120000).toISOString() } } }));
    t('a heartbeat older than the ceiling sends the chain back to the monitor first', oldHb.next?.id === 'monitor');
    const done = run(mk('ticketed', { key: { pub }, files: { ...base, 'state/approvals/D-1.json': signedDoc, 'state/heartbeat.json': { ts: new Date(nowMs - 20000).toISOString() }, 'state/tickets.jsonl': L({ decision_id: 'D-1' }) } }));
    t('a ticketed approval completes the entry chain (before 16:20 ET reporting is skipped): exit 0', done.exit_code === 0 && done.next === null);
    const late = plan({ root: mk('late', { files: { 'state/PAUSE': '', 'state/heartbeat.json': { ts: new Date(Date.parse('2026-11-18T21:30:00Z') - 10000).toISOString() } } }), nowMs: Date.parse('2026-11-18T21:30:00Z') });
    t('after 16:20 ET the daily report is the last stage', late.next?.id === 'reporting' && late.next.child === 'reporting');

    const fl = run(mk('flatreq', { files: { 'state/PAUSE': '', 'state/flatten_request.json': { position_ids: ['P-1'] }, 'state/heartbeat.json': { ts: new Date(nowMs - 5000).toISOString() } } }));
    t('a flatten request with no instruction asks the auditor for one, even with entries off', fl.next?.id === 'flatten' && fl.next.child === 'monitor_auditor');
    const flOpen = run(mk('flatopen', { key: { pub }, files: { 'state/PAUSE': '', 'state/heartbeat.json': { ts: new Date(nowMs - 5000).toISOString() }, 'state/positions.jsonl': L({ position_id: 'P-1', qty: 2, state: 'open' }),
      'state/flatten_instruction.json': signDoc('flatten', { position_ids: ['P-1'], signed_by: 'x', session_kind: 'auditor' }, kp.privateKey.export({ type: 'pkcs8', format: 'pem' })) } }));
    t('a signed instruction with positions still open goes to execution, verbatim', flOpen.next?.id === 'flatten' && flOpen.next.child === 'execution');
    const flUnsigned = run(mk('flatunsigned', { key: { pub }, files: { 'state/PAUSE': '', 'state/heartbeat.json': { ts: new Date(nowMs - 5000).toISOString() }, 'state/positions.jsonl': L({ position_id: 'P-1', qty: 2, state: 'open' }), 'state/flatten_instruction.json': { position_ids: ['P-1'], signed_by: 'x', session_kind: 'auditor' } } }));
    t('an unsigned flatten instruction waits for the operator when a key is configured', flUnsigned.next?.id === 'flatten' && flUnsigned.exit_code === 11);

    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', mk('cli', { kill: true }), '--now', NOW, '--json'], { encoding: 'utf8' });
    t('the CLI prints JSON and exits with the stage code', r.status === 12 && JSON.parse(r.stdout).next.id === 'monitor', `status=${r.status}`);
    const emitDir = join(tmp, 'pending');
    spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', mk('emit', { key: { pub }, files: base }), '--now', NOW, '--emit-pending', emitDir], { encoding: 'utf8' });
    t('--emit-pending writes the unsigned record for the operator', existsSync(join(emitDir, 'D-1.json')) && JSON.parse(readFileSync(join(emitDir, 'D-1.json'), 'utf8')).decision_id === 'D-1');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log(bad ? 'full_cycle: selftest FAILED' : 'full_cycle: selftest passed');
  return bad ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = process.argv.includes('--selftest') ? selftest() : cli(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
