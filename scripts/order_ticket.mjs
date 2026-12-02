#!/usr/bin/env node
/**
 * order_ticket.mjs — the bookkeeping around ONE order, so that "the executor ran the gate" is a record and not a
 * promise in a prompt.
 *
 * WHAT THIS IS NOT
 * It does not submit. This lane's only order transport is the moomoo MCP tool `sim_trade_input_order`, which is
 * invoked by the agent, and a local script cannot call it (the CLI is forbidden here, and docs/mcp_surface.md
 * says why). So nothing in the repo can make the call impossible without a ticket. What it CAN do is make every
 * order leave evidence that is checkable afterwards: an order at the broker with no ticket, or with arguments
 * different from the ones the gate authorized, is a finding (`audit`), not a silent success.
 *
 *   authorize  runs scripts/preflight_order.mjs in-process with the SAME arguments, refuses duplicates, reserves
 *              one slot in budget.orders_reserved_in_flight BEFORE the caller submits (a crash leaves the book
 *              over-counted, never under-counted), appends a ticket carrying the exact mcp.arguments and their
 *              SHA-256, and prints the object to pass verbatim to sim_trade_input_order.
 *   settle     after the caller has seen the order's terminal state: release the reservation and count the
 *              order. `unknown` (submit timed out) deliberately changes nothing: the order may be live.
 *   audit      compare the broker's order rows against the tickets and write violations for any order that did not
 *              come through the gate or does not match what it authorized.
 *
 * USAGE
 *   node scripts/order_ticket.mjs authorize <every preflight_order.mjs flag> [--state-dir DIR]
 *   node scripts/order_ticket.mjs settle --ticket T-... --outcome filled|partial|cancelled|rejected|not_submitted|unknown
 *                                        [--order-id ID] [--filled-qty N] [--state-dir DIR]
 *   node scripts/order_ticket.mjs audit --orders <broker orders json> [--state-dir DIR]
 *   node scripts/order_ticket.mjs --selftest
 *
 * kill_switch is never read for write and never written here. Exit 0 ok, 1 refused/finding, 2 unusable input.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTCOMES = new Set(['filled', 'partial', 'cancelled', 'rejected', 'not_submitted', 'unknown']);
// An order the broker accepted counts against the daily cap even if it was then cancelled or filled for nothing.
// `rejected` (no order id came back) and `not_submitted` (the caller never made the call) did not reach the book.
const COUNTS = new Set(['filled', 'partial', 'cancelled']);

export const sha256 = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex');

export function readTickets(stateDir) {
  const p = join(stateDir, 'tickets.jsonl');
  const byId = new Map();
  if (!existsSync(p)) return byId;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { throw new Error(`TICKETS_CORRUPT: unparseable line in ${p}`); }
    byId.set(r.ticket_id, { ...(byId.get(r.ticket_id) ?? {}), ...r });
  }
  return byId;
}

function writeBudget(stateDir, mutate) {
  const real = realpathSync(join(stateDir, 'budget.json'));
  const budget = JSON.parse(readFileSync(real, 'utf8'));
  const before = budget.kill_switch;
  mutate(budget);
  if (budget.kill_switch !== before) throw new Error('KILL_SWITCH_TOUCHED: refusing to write a budget whose kill_switch changed');
  const tmp = `${real}.ticket.tmp`;
  writeFileSync(tmp, `${JSON.stringify(budget, null, 1)}\n`);
  renameSync(tmp, real);
  return budget;
}

const bare = (s) => String(s ?? '').replace(/^US\./, '');

/** Why a new ticket must not be issued, or null. Pure: takes the tickets as they stand. */
export function duplicateReason(tickets, mode, args) {
  for (const t of tickets.values()) {
    const live = t.state === 'RESERVED' || t.state === 'UNKNOWN';
    if (mode === 'open' && t.mode === 'open' && t.decision_id === args.decision_id && (live || COUNTS.has(t.outcome))) {
      return `DUPLICATE_SUPPRESSED: ${t.ticket_id} already ${t.state}${t.outcome ? ` (${t.outcome})` : ''} for ${args.decision_id}`;
    }
    if (mode === 'close' && t.mode === 'close' && t.position_id === args.position_id && live) {
      return `DUPLICATE_SUPPRESSED: ${t.ticket_id} is an unsettled close of ${args.position_id}; settle it before another close of the same position`;
    }
  }
  return null;
}

// `gate` is a parameter, not an environment variable, so nothing a caller can set at run time swaps the gate out.
function authorize(argv, gate = join(ROOT, 'scripts/preflight_order.mjs')) {
  const rest = []; let stateDir = join(ROOT, 'state');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--state-dir') { stateDir = resolve(argv[i + 1]); i += 1; } else rest.push(argv[i]);
  }
  const at = (n) => rest.indexOf(`--${n}`);
  const val = (n) => (at(n) >= 0 ? rest[at(n) + 1] : undefined);
  if (at('budget') < 0) rest.push('--budget', join(stateDir, 'budget.json'));
  const r = spawnSync(process.execPath, [gate, ...rest], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  process.stderr.write(r.stderr ?? '');
  let out; try { out = JSON.parse(r.stdout); } catch { console.error('GATE_UNREADABLE: preflight printed no JSON'); return 2; }
  if (r.status !== 0 || out.authorized !== true || !out.mcp?.arguments) { console.log(r.stdout.trimEnd()); return r.status === 2 ? 2 : 1; }

  const mode = out.mode; const args = out.mcp.arguments;
  const position_id = out.position_id ?? null;
  const tickets = readTickets(stateDir);
  const dup = duplicateReason(tickets, mode, { decision_id: out.decision_id, position_id });
  if (dup) { console.log(JSON.stringify({ authorized: false, mode, blockers: [dup] }, null, 2)); return 1; }

  writeBudget(stateDir, (b) => { b.orders_reserved_in_flight = Number(b.orders_reserved_in_flight ?? 0) + 1; });
  const ticket = {
    ticket_id: `T-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${randomBytes(2).toString('hex')}`,
    ts: new Date().toISOString(), mode, decision_id: out.decision_id, position_id,
    state: 'RESERVED', args_sha256: sha256(args), mcp_arguments: args,
  };
  appendFileSync(join(stateDir, 'tickets.jsonl'), `${JSON.stringify(ticket)}\n`);
  console.log(JSON.stringify({ authorized: true, ticket_id: ticket.ticket_id, args_sha256: ticket.args_sha256, mode, mcp: out.mcp }, null, 2));
  return 0;
}

function settle(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const stateDir = resolve(flag('state-dir') ?? join(ROOT, 'state'));
  const id = flag('ticket'); const outcome = flag('outcome');
  if (!id || !OUTCOMES.has(outcome)) throw new Error(`settle needs --ticket and --outcome in ${[...OUTCOMES].join('|')}`);
  const t = readTickets(stateDir).get(id);
  if (!t) throw new Error(`no ticket ${id}`);
  if (t.state !== 'RESERVED' && t.state !== 'UNKNOWN') throw new Error(`ticket ${id} is already ${t.state}; a settled ticket is never re-settled`);
  if (outcome === 'unknown') {
    // Submit timed out. The order may be live, so the reservation stays and nothing is counted until it is reconciled.
    appendFileSync(join(stateDir, 'tickets.jsonl'), `${JSON.stringify({ ticket_id: id, ts: new Date().toISOString(), state: 'UNKNOWN', outcome })}\n`);
    console.log(JSON.stringify({ ticket_id: id, state: 'UNKNOWN', note: 'reconcile with sim_trade_history_order_list before any resubmit' }));
    return 0;
  }
  writeBudget(stateDir, (b) => {
    b.orders_reserved_in_flight = Math.max(0, Number(b.orders_reserved_in_flight ?? 0) - 1);
    if (COUNTS.has(outcome)) b.orders_executed_today = Number(b.orders_executed_today ?? 0) + 1;
  });
  appendFileSync(join(stateDir, 'tickets.jsonl'), `${JSON.stringify({
    ticket_id: id, ts: new Date().toISOString(), state: 'SETTLED', outcome, order_id: flag('order-id') ?? null,
    filled_qty: flag('filled-qty') === undefined ? null : Number(flag('filled-qty')),
  })}\n`);
  console.log(JSON.stringify({ ticket_id: id, state: 'SETTLED', outcome, counted: COUNTS.has(outcome) }));
  return 0;
}

/** Findings for a list of broker order rows against the tickets. Pure. */
export function auditOrders(rows, tickets) {
  const byText = new Map();
  for (const t of tickets.values()) if (t.mcp_arguments?.text) byText.set(t.mcp_arguments.text, t);
  const findings = [];
  for (const o of rows) {
    const t = byText.get(o.text);
    if (!t) { findings.push({ kind: 'OFF_GATE_ORDER', order_id: o.order_id, symbol: o.symbol, observed: `no ticket carries text ${JSON.stringify(o.text)}` }); continue; }
    const a = t.mcp_arguments; const bad = [];
    if (bare(o.symbol) !== bare(a.symbol)) bad.push(`symbol ${o.symbol} != ${a.symbol}`);
    if (Number(o.side) !== Number(a.order_side)) bad.push(`side ${o.side} != ${a.order_side}`);
    if (Number(o.price) !== Number(a.price)) bad.push(`price ${o.price} != ${a.price}`);
    if (Number(o.qty) !== Number(a.qty)) bad.push(`qty ${o.qty} != ${a.qty}`);
    if (Number(o.order_type) !== Number(a.order_type)) bad.push(`order_type ${o.order_type} != ${a.order_type}`);
    if (bad.length) findings.push({ kind: 'ARGS_MISMATCH', order_id: o.order_id, ticket_id: t.ticket_id, symbol: o.symbol, observed: bad.join('; ') });
  }
  return findings;
}

function audit(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const stateDir = resolve(flag('state-dir') ?? join(ROOT, 'state'));
  const payload = JSON.parse(readFileSync(flag('orders') ?? (() => { throw new Error('--orders <file> is required'); })(), 'utf8'));
  const rows = Array.isArray(payload) ? payload : (payload.orders ?? payload.data?.orders ?? []);
  const findings = auditOrders(rows, readTickets(stateDir));
  const ts = new Date();
  findings.forEach((f, i) => {
    const stamp = ts.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    appendFileSync(join(stateDir, 'violations.jsonl'), `${JSON.stringify({
      violation_id: `V-${stamp}-${String(i + 1).padStart(2, '0')}`, ts: ts.toISOString(), guard_id: 'G00', rule_source: 'internal_policy',
      rule_text: 'Every order is authorized by scripts/preflight_order.mjs and carries a ticket from scripts/order_ticket.mjs.',
      limit: 'order matches its ticket', observed: `${f.kind}: ${f.observed}`, kind: 'guard_bypassed', severity: 'P0', detected_by: 'monitor',
      would_have_been_rejected_locally: false, order_id: f.order_id == null ? undefined : String(f.order_id), symbol: f.symbol,
      remediation: 'Detected only; no order was changed. Operator review required before any further entry.',
    })}\n`);
  });
  console.log(JSON.stringify({ checked: rows.length, findings }, null, 1));
  return findings.length ? 1 : 0;
}

function selftest() {
  let bad = 0;
  const t = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`); if (!cond) bad += 1; };
  const dir = mkdtempSync(join(tmpdir(), 'drmb-ticket-'));
  try {
    mkdirSync(join(dir, 'state'));
    const stateDir = join(dir, 'state');
    const budget = { kill_switch: true, orders_executed_today: 4, orders_reserved_in_flight: 0, notes: ['keep'] };
    writeFileSync(join(stateDir, 'budget.json'), JSON.stringify(budget));
    // A stub gate stands in for preflight_order.mjs: this file tests bookkeeping, the gate has its own suite.
    const stub = join(dir, 'gate.mjs');
    writeFileSync(stub, `
      const a = process.argv.slice(2); const mode = a[a.indexOf('--mode') + 1];
      if (a.includes('--refuse')) { console.log(JSON.stringify({ authorized: false, mode, blockers: ['stub refusal'] })); process.exit(1); }
      console.log(JSON.stringify({ authorized: true, mode, decision_id: 'D-1', position_id: mode === 'close' ? 'P-1' : undefined,
        mcp: { tool: 'sim_trade_input_order', arguments: { acc_id: '2037813', market: 100, symbol: 'US.X261218C100000', order_type: 1,
        order_side: mode === 'open' ? 1 : 2, order_trade_time_type: 1, price: '4.9', qty: '2', text: mode === 'open' ? 'DRMB:D-1' : 'DRMB:D-1-C-X0' } } }));`);
    const run = (fn, args) => { const log = console.log; let out = ''; console.log = (s) => { out += `${s}\n`; }; let rc; try { rc = fn === authorize ? authorize(args, stub) : fn(args); } finally { console.log = log; } return { rc, out }; };
    const bud = () => JSON.parse(readFileSync(join(stateDir, 'budget.json'), 'utf8'));

    const a1 = run(authorize, ['--mode', 'open', '--state-dir', stateDir]);
    const tk = JSON.parse(a1.out);
    t('an authorized order issues a ticket and reserves one slot', a1.rc === 0 && bud().orders_reserved_in_flight === 1 && tk.args_sha256 === sha256(tk.mcp.arguments));
    t('kill_switch and notes are never touched', bud().kill_switch === true && bud().notes[0] === 'keep');
    const a2 = run(authorize, ['--mode', 'open', '--state-dir', stateDir]);
    t('the same decision cannot be ticketed twice while live', a2.rc === 1 && /DUPLICATE_SUPPRESSED/.test(a2.out) && bud().orders_reserved_in_flight === 1);
    const r = run(authorize, ['--mode', 'open', '--refuse', '--state-dir', stateDir]);
    t('a refusal by the gate reserves nothing and writes no ticket', r.rc === 1 && /stub refusal/.test(r.out) && bud().orders_reserved_in_flight === 1 && readTickets(stateDir).size === 1);

    run(settle, ['--ticket', tk.ticket_id, '--outcome', 'unknown', '--state-dir', stateDir]);
    t('an unknown outcome keeps the reservation and counts nothing', bud().orders_reserved_in_flight === 1 && bud().orders_executed_today === 4);
    t('and still blocks a duplicate', run(authorize, ['--mode', 'open', '--state-dir', stateDir]).rc === 1);
    const s = run(settle, ['--ticket', tk.ticket_id, '--outcome', 'filled', '--order-id', '77', '--filled-qty', '2', '--state-dir', stateDir]);
    t('a filled order releases the reservation and is counted', s.rc === 0 && bud().orders_reserved_in_flight === 0 && bud().orders_executed_today === 5);
    let threw = false; try { run(settle, ['--ticket', tk.ticket_id, '--outcome', 'filled', '--state-dir', stateDir]); } catch { threw = true; }
    t('a settled ticket cannot be settled again', threw && bud().orders_executed_today === 5);
    t('a filled entry still blocks the same decision', run(authorize, ['--mode', 'open', '--state-dir', stateDir]).rc === 1);

    const c1 = JSON.parse(run(authorize, ['--mode', 'close', '--state-dir', stateDir]).out);
    t('a close is ticketed against its position', c1.authorized === true && bud().orders_reserved_in_flight === 1);
    t('a second close of the same position is refused until the first settles', run(authorize, ['--mode', 'close', '--state-dir', stateDir]).rc === 1);
    run(settle, ['--ticket', c1.ticket_id, '--outcome', 'not_submitted', '--state-dir', stateDir]);
    t('not_submitted releases the slot without counting an order', bud().orders_reserved_in_flight === 0 && bud().orders_executed_today === 5);
    t('...after which the close can be ticketed again', run(authorize, ['--mode', 'close', '--state-dir', stateDir]).rc === 0);

    const tickets = readTickets(stateDir);
    const ok = { order_id: '1', symbol: 'X261218C100000', side: 1, price: '4.90', qty: '2', order_type: 1, text: 'DRMB:D-1' };
    t('a broker order that matches its ticket is clean (US. prefix and 4.90 vs 4.9 normalised)', auditOrders([ok], tickets).length === 0);
    t('an order with no ticket is an OFF_GATE_ORDER', auditOrders([{ ...ok, text: 'hand typed' }], tickets)[0]?.kind === 'OFF_GATE_ORDER');
    t('an order with a ticket text but a different price is ARGS_MISMATCH', /price/.test(auditOrders([{ ...ok, price: '5.10' }], tickets)[0]?.observed ?? ''));
    t('a market order that borrowed a ticket text is ARGS_MISMATCH', /order_type/.test(auditOrders([{ ...ok, order_type: 3 }], tickets)[0]?.observed ?? ''));
    writeFileSync(join(dir, 'orders.json'), JSON.stringify({ orders: [{ ...ok, qty: '9' }] }));
    const au = run(audit, ['--orders', join(dir, 'orders.json'), '--state-dir', stateDir]);
    const v = JSON.parse(readFileSync(join(stateDir, 'violations.jsonl'), 'utf8').trim().split('\n').pop());
    t('audit exits 1 and writes a schema-shaped P0 violation', au.rc === 1 && v.severity === 'P0' && /^V-[0-9]{8}-[0-9]{6}-[0-9]{2}$/.test(v.violation_id) && v.kind === 'guard_bypassed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log(bad ? 'order_ticket: selftest FAILED' : 'order_ticket: selftest passed');
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    if (cmd === '--selftest') process.exitCode = selftest();
    else if (cmd === 'authorize') process.exitCode = authorize(rest);
    else if (cmd === 'settle') process.exitCode = settle(rest);
    else if (cmd === 'audit') process.exitCode = audit(rest);
    else throw new Error('usage: authorize | settle | audit | --selftest');
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
