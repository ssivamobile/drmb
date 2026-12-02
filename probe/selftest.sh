#!/bin/sh
# Offline regression test for probe/moomoo_sim_option_probe.mjs.
#
# It runs the probe against fixtures/fake_moomoo.sh, a stub that answers with canned JSON, so the
# three things that actually matter can be checked without a broker session and without any chance
# of touching a real account:
#   A. the probe degrades cleanly when the CLI is absent (the very first thing that can go wrong);
#   B. the parsing/discovery stages produce findings at all and the report stays well-formed;
#   C. the safety gates REFUSE to submit despite being asked to. C is the important one: a gate that
#      opens when it should stay shut is the failure mode this whole repo is built to avoid.
#
# Run: sh probe/selftest.sh        (exit 0 = all gates behaved)
set -eu

PROBE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname -- "$PROBE_DIR")
PROBE="$PROBE_DIR/moomoo_sim_option_probe.mjs"
FIXTURE_BIN="$PROBE_DIR/fixtures/bin"
EMPTY_BIN="$PROBE_DIR/fixtures/empty_bin"
OUT="$ROOT/probe/out/selftest"
NODE_BIN_DIR=$(dirname -- "$(command -v node)")
PAPER_ACCOUNT_ID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).paper_account.account_id)' "$ROOT/config/schedule.json")
export FIXTURE_ACCOUNT_ID="$PAPER_ACCOUNT_ID"

fail() { printf 'SELFTEST FAIL: %s\n' "$1" >&2; exit 1; }

mkdir -p "$FIXTURE_BIN" "$EMPTY_BIN"
chmod +x "$PROBE_DIR/fixtures/fake_moomoo.sh" 2>/dev/null || true
ln -sf "$PROBE_DIR/fixtures/fake_moomoo.sh" "$FIXTURE_BIN/moomoo"
# The probe shells out to `moomoo`; keep node itself reachable in every case.
WITH_FIXTURE="$FIXTURE_BIN:$NODE_BIN_DIR:/usr/bin:/bin"
WITHOUT_FIXTURE="$EMPTY_BIN:$NODE_BIN_DIR:/usr/bin:/bin"

rm -rf "$OUT"

printf '=== safety and broker-envelope regressions ===\n'
node --input-type=module - "$PROBE" <<'JS' || exit 1
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
const { Probe, parseArgs, assertSafeArgv, chainCandidates, selectContract, isTerminalOrderRow } = await import(pathToFileURL(process.argv[2]));
const policy = JSON.parse(readFileSync(new URL("../config/schedule.json", pathToFileURL(process.argv[2])), "utf8")).paper_account;
const account = { id: policy.account_id, equity: 100000, cash: 100000, positions: [] };
const contract = { code: "US.SPY261218C605000", type: "call", strike: 605, expiry: "2026-12-18", dte: 30 };
const reply = (json, ok = true) => ({ ok, json, code: ok ? 0 : 1, stdout: JSON.stringify(json), stderr: "" });
const probe = () => {
  const p = new Probe(parseArgs(["--account", account.id, "--execute", "--yes"]));
  p.executionQuote = async () => ({ bid: 1.49, ask: 1.51, last: 1.5, quoteAt: Date.now(), bookAt: Date.now() });
  return p;
};
const tests = [];
const moduleUnderTest = await import(pathToFileURL(process.argv[2]));
// The ceiling is read from the parameter, never written here. When the operator raised it for one bounded
// lifecycle, a fixture hard-coded at the old number would have kept "passing" by refusing a leg the control
// now allows — a test that cannot see the change is not the control's regression test.
const cap = parseArgs([]).maxPremium;
const test = (name, run) => tests.push({ name, run });

test("execution uses fresh executable-side prices and rejects unsafe entries", () => {
  const now = Date.now();
  const quote = { bid: 1.49, ask: 1.51, last: 1.50, quoteAt: now, bookAt: now };
  const price = moduleUnderTest.executionLimit;
  assert.equal(typeof price, "function", "executionLimit must exist");
  assert.equal(price(quote, parseArgs([]), "buy", now), 1.51);
  assert.equal(price(quote, parseArgs([]), "sell", now), 1.49);
  for (const [patch, reason] of [
    [{ bookAt: now - 61000 }, /STALE_BOOK/],
    [{ quoteAt: now - 61000 }, /STALE_QUOTE/],
    [{ bookAt: now + 1000 }, /STALE_BOOK/],
    [{ ask: 1.80 }, /SPREAD/],
    [{ bid: cap * 1.01, ask: cap * 1.02, last: cap * 1.015 }, /PREMIUM/],
    [{ last: 1.51 }, /QUEUE_PRICE/],
    [{ bid: 1.52 }, /BOOK/],
    [{ last: null }, /LAST/],
  ]) assert.throws(() => price({ ...quote, ...patch }, parseArgs([]), "buy", now), reason);
  assert.throws(() => price(quote, { ...parseArgs([]), maxPremium: cap * 4 }, "buy", now), /PREMIUM/,
    `a --max-premium above capability_probe.max_option_premium_usd (${cap}) cannot buy back the ceiling`);
  // The boundary itself, from both sides: an ask exactly at the ceiling is inside it, and one cent over is
  // not. Without these two the only evidence would be that some unrelated number still refuses.
  assert.equal(price({ bid: cap * 0.99, ask: cap, last: cap * 0.995, quoteAt: now, bookAt: now },
    parseArgs([]), "buy", now), cap, `an ask exactly at the ceiling is allowed`);
  assert.throws(() => price({ bid: cap * 0.99, ask: cap + 0.01, last: cap, quoteAt: now, bookAt: now },
    parseArgs([]), "buy", now), /PREMIUM/, `an ask one cent over the ceiling is refused`);
  assert.equal(price({ ...quote, bid: 0.8, quoteAt: 0 }, parseArgs([]), "sell", now), 0.8,
    "entry spread, premium and last-trade freshness gates cannot block risk reduction");
});

test("execution quote parses the exact symbol and exchange timestamp", async () => {
  const p = new Probe(parseArgs([]));
  const now = Date.now();
  p.call = async (label, args) => reply(args[0] === 'snapshot'
    ? { snapshot_list: [{code:contract.code,last_price:1.5,update_time:now,delta:.64,volume:1000,option_open_interest:3000}] }
    : [{code:contract.code,books:[{exchange_data_time_ms:now,bid_list:[{price:1.49,volume:40}],ask_list:[{price:1.51,volume:49}]}]}]);
  const q = await p.executionQuote(contract);
  assert.equal(q.bookAt,now); assert.equal(q.bid,1.49); assert.equal(q.ask,1.51);
  p.call = async () => reply({snapshot_list:[]});
  await assert.rejects(()=>p.executionQuote(contract),/EXECUTION_QUOTE_SHAPE/);
});

test('execution quote rejects zero-volume and malformed depth levels', async () => {
  for (const side of [[{price:1.49,volume:0}], [{price:1.49}], 'unknown']) {
    const p = new Probe(parseArgs([])), now = Date.now();
    p.call = async (label,args) => reply(args[0]==='snapshot'
      ? {snapshot_list:[{code:contract.code,last_price:1.5,update_time:now}]}
      : [{code:contract.code,books:[{exchange_data_time_ms:now,bid_list:side,ask_list:[{price:1.51,volume:2}]}]}]);
    await assert.rejects(()=>p.executionQuote(contract),/INVALID_BOOK/);
  }
});

test("research computes completed-bar ADV20 and resumes without repeating symbols", async () => {
  const { historyFeatures, selectHistoryQueue } = await import(new URL('./research_coverage.mjs', pathToFileURL(process.argv[2])));
  const rows = Array.from({length:60}, (_,i) => ({date:20260901+i,close_price:100+i,high_price:101+i,low_price:99+i,volume:3000000}));
  const expected = historyFeatures(rows,'2026-11-18');
  assert.equal(expected.adv20,3000000); assert.equal(expected.trend_long,true);
  assert.deepEqual(historyFeatures([...rows,{date:20261118,close_price:1,high_price:1,low_price:1,volume:0}],'2026-11-18'),expected);
  assert.throws(()=>historyFeatures([...rows,rows[0]],'2026-11-18'),/DUPLICATE_HISTORY_DATE/);
  assert.throws(()=>historyFeatures(rows.slice(0,20),'2026-11-18'),/INVALID_HISTORY/);
  assert.deepEqual(selectHistoryQueue(['US.C','US.A','US.B'],{'US.A':{}},2),['US.B','US.C']);
});

const { stockRisk, evaluateStockEntry, observeStockLifecycle, monitorGapLimitMs } = await import(new URL('./stock_lifecycle.mjs', pathToFileURL(process.argv[2])));
const stockAt = Date.parse('2026-11-18T15:00:00Z');
const stockPlan = { account_id: account.id, symbol: 'US.TEST', instrument_type: 'STOCK', shares: 20,
  stop: 95, target: 116, reference_mid: 99.995, market_cap: 50000000000, adv20: 5000000,
  evaluated_at: new Date(stockAt).toISOString(), setup_confirmed: true, auditor_approved: true,
  earnings_clear: true, corporate_actions_clear: true, macro_clear: true, session_exit_deadline: '2026-11-18T20:55:00Z' };
const stockContext = { account_id: account.id, account_kind: 'SIMULATE', market: policy.market_id,
  kill_switch: false, pause: false, trading_day: true, regular_session: true, positions_open: 0, working_orders: 0,
  equity: 100000, cash: 100000, regime: 'GREEN',
  heartbeat: { source: 'monitor_tick', health: 'ok', account_id: account.id, positions_checked: 0, ts: new Date(stockAt).toISOString() },
  quote: { symbol: 'US.TEST', bid: 99.99, ask: 100, last: 99.995, book_at: stockAt, quote_at: stockAt } };
const stockEvent = (type, patch = {}) => ({ type, at: stockAt, account_id: account.id, symbol: 'US.TEST', ...patch });
const stockEntered = () => {
  let s = evaluateStockEntry(stockPlan, stockContext, stockAt);
  s = observeStockLifecycle(s, stockEvent('entry_submitted', {order_id:'STOCK-O'}));
  return observeStockLifecycle(s, stockEvent('entry_observed', {order_id:'STOCK-O',filled:20,terminal:true,held:20,sellable:20,price:99.98}));
};

test('stock risk uses shares and stock fees, never an option multiplier', () => {
  const r = stockRisk({shares:20,entry:100,stop:95,target:116});
  assert.equal(r.notional,2000); assert.equal(r.gross_risk,100);
  assert.ok(Math.abs(r.fees_modelled - 1.98332) < 1e-9);
  assert.ok(Math.abs(r.net_reward_risk - (320-1.98332)/(100+1.98332)) < 1e-9);
  assert.throws(()=>stockRisk({shares:0,entry:100,stop:95,target:116}),/INVALID_SHARES/);
});

test('stock entry refuses unsafe scope, stale monitoring, weak setup and poor net reward', () => {
  for (const [plan,context,reason] of [
    [{account_id:'OTHER'}, {}, /NOT_SIMULATE_ACCOUNT/],
    [{instrument_type:'OPTION'}, {}, /NOT_STOCK/],
    [{auditor_approved:false}, {}, /SETUP_OR_AUDIT_MISSING/],
    [{setup_confirmed:false}, {}, /SETUP_OR_AUDIT_MISSING/],
    [{target:105}, {}, /NET_REWARD_RISK/],
    [{shares:1}, {}, /FEE_DRAG/],
    [{}, {kill_switch:true}, /KILL_SWITCH_ACTIVE/],
    [{}, {heartbeat:null}, /MONITOR_NOT_READY/],
    [{}, {working_orders:1}, /BOOK_NOT_FLAT/],
    [{}, {quote:{...stockContext.quote,book_at:stockAt-61000}}, /STALE_BOOK/],
    [{}, {quote:{...stockContext.quote,last:100}}, /NO_QUEUE_PRICE/],
  ]) assert.throws(()=>evaluateStockEntry({...stockPlan,...plan},{...stockContext,...context},stockAt),reason);
});

test('stock replay covers fill, risk recalculation, target, close and fee reconciliation', () => {
  let s = stockEntered();
  assert.equal(s.risk.entry,99.98); assert.equal(s.risk.stop,95);
  assert.ok(Math.abs(s.risk.notional-1999.6)<1e-9); assert.equal(s.executable,false);
  s = observeStockLifecycle(s,stockEvent('mark',{at:stockAt+30000,book_at:stockAt+30000,bid:116,ask:116.01}));
  assert.equal(s.exit_reason,'STOCK_TARGET');
  s = observeStockLifecycle(s,stockEvent('exit_submitted',{at:stockAt+30001,order_id:'STOCK-C',shares:20,held:20,sellable:20}));
  assert.throws(()=>observeStockLifecycle(s,stockEvent('exit_submitted',{at:stockAt+30002,order_id:'OTHER',shares:20,held:20,sellable:20})),/DUPLICATE_EXIT/);
  s = observeStockLifecycle(s,stockEvent('exit_observed',{at:stockAt+30002,order_id:'STOCK-C',filled:20,held:0,working_orders:0,price:116,round_trip_fees:1.99}));
  assert.equal(s.phase,'flat'); assert.equal(s.evidence_type,'offline_replay');
  assert.ok(s.realized_R_modelled>3); assert.ok(Math.abs(s.realized_net_observed-318.41)<1e-8);
});

test('stock stop, time exit and monitor gap are separate explicit decisions', () => {
  for (const [elapsed,bid,reason] of [[30000,94,'STOCK_STOP'],[300000,100,'TIME_OR_SESSION_EXIT'],[monitorGapLimitMs+1000,100,'MONITOR_GAP']]) {
    const s = observeStockLifecycle(stockEntered(),stockEvent('mark',{at:stockAt+elapsed,book_at:stockAt+elapsed,bid,ask:bid+0.01}));
    assert.equal(s.phase,'exit_required'); assert.equal(s.exit_reason,reason);
  }
});

test('stock unfilled and partial exits are never labelled a completed lifecycle', () => {
  let s = evaluateStockEntry(stockPlan,stockContext,stockAt);
  s = observeStockLifecycle(s,stockEvent('entry_submitted',{order_id:'O'}));
  assert.throws(()=>observeStockLifecycle(s,stockEvent('mark',{bid:94,ask:95,book_at:stockAt})),/NO_CONFIRMED_HOLDING/);
  s = observeStockLifecycle(s,stockEvent('entry_observed',{order_id:'O',filled:0,terminal:true,held:0,sellable:0}));
  assert.equal(s.phase,'cancelled_unfilled');
  s = observeStockLifecycle(stockEntered(),stockEvent('mark',{at:stockAt+1,book_at:stockAt+1,bid:94,ask:94.01}));
  s = observeStockLifecycle(s,stockEvent('exit_submitted',{at:stockAt+2,order_id:'C',shares:20,held:20,sellable:20}));
  s = observeStockLifecycle(s,stockEvent('exit_observed',{at:stockAt+3,order_id:'C',filled:10,held:10,working_orders:1,price:94}));
  assert.equal(s.phase,'exit_pending'); assert.equal(s.next_action,'reconcile_exit');
});

const stockProbe = await import(new URL('./moomoo_sim_stock_probe.mjs', pathToFileURL(process.argv[2])));
const stockCaps = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
  'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0]))["capability_probe"]["stock_lifecycle"])',
  fileURLToPath(new URL('../config/params.yaml', pathToFileURL(process.argv[2])))], { encoding: 'utf8' }));
const stockFreshS = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
  'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0]))["data_quality"]["max_quote_age_seconds"])',
  fileURLToPath(new URL('../config/params.yaml', pathToFileURL(process.argv[2])))], { encoding: 'utf8' }));
const stockMcp = await import(new URL('./stock_mcp_plan.mjs', pathToFileURL(process.argv[2])));

test('stock probe refuses a foreign account, market, market order and any reset wording', () => {
  const shop = stockProbe;
  assert.doesNotThrow(()=>shop.assertSafeArgv(['sim','position','--account',account.id,'--market','US'],{mutating:false}));
  assert.doesNotThrow(()=>shop.assertSafeArgv(['sim','order','buy','US.SPY','1','--account',account.id,'--market','US','--type','limit','--price','650','--session','RTH','--text','DRMBSTOCK:1-O'],{mutating:true}));
  // The option-market label is permitted only for the read-only position cross-check that proves both
  // labels reach the pinned account; a mutation carrying it must still be refused.
  assert.doesNotThrow(()=>shop.assertSafeArgv(['sim','position','--account',account.id,'--market','US_OPTION'],{mutating:false}));
  assert.throws(()=>shop.assertSafeArgv(['sim','order','buy','US.SPY','1','--account',account.id,'--market','US_OPTION','--type','limit','--price','650','--session','RTH','--text','x'],{mutating:true}),/restricted|market/);
  for (const args of [
    ['sim','position','--account','546005','--market','US'],
    ['sim','position','--account',account.id],
    ['sim','order','buy','US.SPY','1','--account',account.id,'--market','US','--type','market','--price','650','--session','RTH','--text','x'],
    ['sim','order','buy','US.SPY','1','--account',account.id,'--market','US','--type','limit','--price','650','--session','RTH'],
    ['sim','reset'],
    ['auth','logout'],
    ['order','buy','US.SPY','1'],
  ]) assert.throws(()=>shop.assertSafeArgv(args,{mutating:true}),/restricted|market|limit|text|G24|permitted/);
  assert.throws(()=>shop.assertSafeArgv(['sim','order','buy','US.SPY','1','--account',account.id,'--market','US','--type','limit','--price','650','--text','x'],{mutating:false}),/mutating authorization/);
});

test('stock probe prices from the book and enforces both capability caps', () => {
  const shop = stockProbe;
  assert.equal(shop.stockLimit({bid:99.99,ask:100},'buy'),100);
  assert.equal(shop.stockLimit({bid:99.99,ask:100},'sell'),99.99);
  for (const bad of [{bid:100,ask:100},{bid:0,ask:1},{bid:1,ask:0.5},{bid:null,ask:1}]) assert.throws(()=>shop.stockLimit(bad,'buy'),/INVALID_BOOK/);
  assert.deepEqual(shop.assertCapable(2,500),{shares:2,price:500,notional:1000});
  assert.throws(()=>shop.assertCapable(stockCaps.max_shares+1,1),/CAP_SHARES/);
  assert.throws(()=>shop.assertCapable(2,stockCaps.max_notional_usd),/CAP_NOTIONAL/);  assert.throws(()=>shop.assertCapable(0,100),/INVALID_SHARES/);
});

test('stock probe merges venue levels and never quotes from a one-sided book', () => {
  const shop = stockProbe;
  const merged = shop.bestBook([{ code: 'US.AAPL', books: [
    { bid_list: [{ price: 351.69 }], ask_list: [{ price: 351.72 }], exchange_data_time_ms: 1000 },
    { bid_list: [{ price: 351.67 }], ask_list: [{ price: 351.70 }], exchange_data_time_ms: 900 }] }]);
  assert.deepEqual(merged, { symbol: 'US.AAPL', bid: 351.69, ask: 351.70, bookAt: 900, venues: 2 });
  assert.equal(shop.bestBook([]), null, 'an empty payload is not a book');
  assert.equal(shop.bestBook([{ code: 'US.AAPL', books: [{ bid_list: [], ask_list: [{ price: 1 }] }] }]), null, 'a one-sided level is not a book');
  assert.equal(shop.bestBook([{ code: 'US.AAPL', books: [{ bid_list: [{ price: 1 }], ask_list: [{ price: 2 }] }] }]).bookAt, null, 'no venue timestamp must read as stale, not fresh');
});

test('stock MCP planner emits a bounded limit order and refuses everything else', () => {
  const plan = stockMcp;
  const pin = JSON.parse(readFileSync(fileURLToPath(new URL('../config/schedule.json', pathToFileURL(process.argv[2]))), 'utf8')).paper_account;
  const now = Date.parse('2026-11-19T15:00:00Z');
  const book = { symbol: 'US.SPY', bid: 600.00, ask: 600.02, book_at_ms: now - 5000, venues: 2 };
  const buy = { account_id: pin.account_id, market: pin.market_id, symbol: 'US.SPY', side: 'buy', shares: 1, cash: 100000, text: 'STOCK-1234-O' };
  assert.deepEqual(plan.planStockOrder(buy, book, now).args,
    { acc_id: pin.account_id, market: 100, symbol: 'US.SPY', order_type: 1, order_side: 1, qty: '1', price: '600.02', order_trade_time_type: 1, text: 'STOCK-1234-O' });
  const sell = plan.planStockOrder({ ...buy, side: 'sell', held: 1, sellable: 1, text: 'STOCK-1234-C' }, book, now);
  assert.equal(sell.args.order_side, 2); assert.equal(sell.args.price, '600.00');
  // ...but the close leg is never blocked by the entry window: 16:30 ET still flattens.
  const late = Date.parse('2026-11-19T21:30:00Z');
  assert.equal(plan.planStockOrder({ ...buy, side: 'sell', held: 1, sellable: 1, text: 'STOCK-1234-C' },
    { ...book, book_at_ms: late - 2000 }, late).args.order_side, 2);
  const cases = [
    [{ ...buy, account_id: '546005' }, book, now, /NOT_SIMULATE_ACCOUNT/],
    [{ ...buy, market: 1 }, book, now, /WRONG_MARKET_ID/],
    [{ ...buy, symbol: 'AAPL' }, book, now, /NOT_STOCK/],
    [{ ...buy, shares: stockCaps.max_shares + 1 }, book, now, /CAP_SHARES/],
    [{ ...buy, shares: 2 }, book, now, /CAP_NOTIONAL/],
    [buy, { ...book, book_at_ms: now - (stockFreshS + 1) * 1000 }, now, /STALE_BOOK/],
    [buy, { ...book, book_at_ms: now + 5000 }, now, /STALE_BOOK/],
    [buy, { ...book, bid: 601 }, now, /INVALID_BOOK/],
    [buy, { ...book, symbol: 'US.QQQ' }, now, /QUOTE_SYMBOL_MISMATCH/],
    [{ ...buy, side: 'sell' }, book, now, /HOLDING_MISMATCH/],
    [{ ...buy, side: 'sell', held: 1, sellable: 0 }, book, now, /NOT_SELLABLE/],
    [{ ...buy, text: 'refill funds' }, book, now, /G24/],
    [{ ...buy, text: '' }, book, now, /TEXT_REQUIRED/],
    [{ ...buy, cash: 5002 }, book, now, /CASH_FLOOR/],
    // The capability test may not open a position outside G16's internal entry window (09:45-15:30 ET):
    // 08:00 ET is before the open of that window, 16:30 ET is after the entry side has stopped.
    [buy, book, Date.parse('2026-11-19T13:00:00Z'), /OUT_OF_SESSION/],
    [buy, book, Date.parse('2026-11-19T21:30:00Z'), /OUT_OF_SESSION/],
  ];
  for (const [req, bk, at, re] of cases) assert.throws(() => plan.planStockOrder(req, bk, at), re);
  assert.equal(plan.bestBook([{ code: 'US.SPY', books: [
    { bid_list: [{ price: '600.00' }], ask_list: [{ price: '600.02' }], exchange_data_time_ms: now - 5000 },
    { bid_list: [{ price: '599.99' }], ask_list: [{ price: '600.01' }], exchange_data_time_ms: now - 4000 }] }]).ask, 600.01);
});

test('stock probe argument parser holds the pin and the hold ceiling', () => {
  const shop = stockProbe;
  const ok = shop.parseArgs(['--symbol','us.spy','--shares','2']);
  assert.equal(ok.symbol,'US.SPY'); assert.equal(ok.shares,2); assert.equal(ok.account,account.id); assert.equal(ok.execute,false);
  assert.throws(()=>shop.parseArgs(['--symbol','US.SPY','--account','546005']),/account restricted/);
  assert.throws(()=>shop.parseArgs(['--symbol','SPY']),/--symbol must look like/);
  assert.throws(()=>shop.parseArgs(['--symbol','US.SPY','--hold-seconds',String(stockCaps.max_hold_seconds+1)]),/hold-seconds/);
  assert.throws(()=>shop.parseArgs(['--symbol','US.SPY','--execute','--keep']),/keep cannot accompany/);
  assert.throws(()=>shop.parseArgs(['--symbol','US.SPY','--reset']),/unknown argument/);
});

test("zero and negative quantities cannot masquerade as fully filled", () => {
  for (const qty of [0, -1]) assert.equal(isTerminalOrderRow({ qty, cum_qty: qty, status: 2 }), false);
});

test("real cash fields and account title are parsed", async () => {
  const p = probe();
  p.call = async (label, args) => {
    if (args[0] === "account") return reply({});
    if (args[2] === "list") return reply([{ account_id: account.id, account_type: policy.account_type, market_id: policy.market_id, account_title: "US Margin Account [Paper Trading]" }]);
    if (args[2] === "funds") return reply({ total_asset: "100000", balance: "100000" });
    return reply({});
  };
  const selected = await p.stageAccounts();
  assert.equal(selected.equity, 100000, "total_asset must not become null equity");
  assert.equal(selected.cash, 100000, "balance must be the cash source");
  assert.equal(selected.label, "US Margin Account [Paper Trading]");
  assert.equal(selected.accountType, policy.account_type);
  assert.equal(selected.marketId, policy.market_id);
});

test("account discovery rejects the historical broker type and the futures market", async () => {
  for (const patch of [{ account_type: 2, market_id: policy.market_id }, { account_type: policy.account_type, market_id: 11 }]) {
    const p = probe();
    p.call = async (label, args) => args[0] === "sim" && args[2] === "list"
      ? reply([{ account_id: account.id, ...patch }]) : reply({ unexpected: "payload" });
    await assert.rejects(() => p.stageAccounts(), /type 1\/market 100/);
  }
});

test("missing funds fail closed with a funds reason", async () => {
  const p = probe();
  p.call = async (label, args) => args[0] === "sim" && args[2] === "list"
    ? reply([{ account_id: account.id, account_type: policy.account_type, market_id: policy.market_id }]) : reply({ unexpected: "payload" });
  await assert.rejects(() => p.stageAccounts(), /funds/i);
});

test("unrecognized positions are not reported as a flat book", async () => {
  const p = probe();
  p.call = async (label, args) => {
    if (args[2] === "list") return reply([{ account_id: account.id, account_type: policy.account_type, market_id: policy.market_id }]);
    if (args[2] === "funds") return reply({ total_asset: "100000", balance: "100000" });
    return reply({ unexpected: "payload" });
  };
  await assert.rejects(() => p.stageAccounts(), /position/i);
});

test("pre-market is not an authorized regular trading session", async () => {
  const p = probe();
  p.call = async (label, args) => reply(args[0] === "market-state"
    ? { market_state_list: [{ market_state: "PRE_MARKET_BEGIN" }] } : {});
  assert.equal((await p.stageSession()).open, false);
});

test("option depth uses the verified read-only endpoint and populated books", async () => {
  const p = probe(), calls = [];
  const depth = [{ code: contract.code, books: [{
    ask_list: [{ price: 12.20, volume: 49 }], bid_list: [{ price: 11.85, volume: 4 }],
  }] }];
  p.call = async (label, args) => { calls.push(args); return reply(args[0] === "order-book" ? depth : {}); };
  await p.stageFields(contract);
  assert.ok(calls.some(args => args[0] === "order-book" && args[1] === contract.code));
  assert.equal(calls.some(args => args[0] === "broker"), false, "broker is holdings, not option depth");
  assert.equal(p.findings.find(f => f.id === "Q4e").verdict, "PASS");
  assert.doesNotThrow(() => assertSafeArgv(["order-book", contract.code], { mutating: false }));
  assert.throws(() => assertSafeArgv(["order-book", contract.code], { mutating: true }), /mutating calls must/);
});

test("empty, malformed, one-sided or wrong-contract depth never passes", async () => {
  const side = [{ price: 12, volume: 4 }];
  for (const depth of [
    {}, [], [{ code: contract.code, books: [] }],
    [{ code: contract.code, books: [{ ask_list: [], bid_list: side }] }],
    [{ code: "US.OTHER", books: [{ ask_list: side, bid_list: side }] }],
    [{ code: contract.code, books: [{ ask_list: [{ price: 12, volume: 0 }], bid_list: side }] }],
    [{ code: contract.code, books: [{ ask_list: [{ price: null, volume: 4 }], bid_list: side }] }],
    { data: { bid: side, ask: side } },
  ]) {
    const p = probe();
    p.call = async () => reply(depth);
    await p.stageFields(contract);
    const finding = p.findings.find(f => f.id === "Q4e");
    assert.equal(finding.verdict, "FAIL");
    assert.match(finding.evidence.reason, /populated two-sided book/);
  }
});

test("depth transport failure cannot pass even with populated data", async () => {
  const p = probe(), side = [{ price: 12, volume: 4 }];
  p.call = async () => reply([{ code: contract.code, books: [{ ask_list: side, bid_list: side }] }], false);
  await p.stageFields(contract);
  const finding = p.findings.find(f => f.id === "Q4e");
  assert.equal(finding.verdict, "FAIL");
  assert.match(finding.evidence.reason, /request failed/);
});

test("duplicate behavior is never tested by placing duplicate buys", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args, opts = {}) => {
    calls.push({ args, opts });
    return reply(args[2] === "buy" ? { order_id: "O1" }
      : { data: { orders: [{ order_id: "O1", text: "TEST-O" }] } });
  };
  await p.stageIdempotency(account, "TEST");
  assert.equal(calls.filter(c => c.opts.mutating).length, 0, "duplicate test must issue no broker mutations");
  assert.equal(p.findings.find(f => f.id === "Q6a").verdict, "UNKNOWN");
});

test("zero filled quantity never leads to a sell", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === "buy") return reply({ order_id: "O1" });
    if (args[2] === "list") return reply({ data: { orders: [{ order_id: "O1", order_status: "FILLED_ALL", filled_quantity: 0 }] } });
    if (args[1] === "position") return reply({});
    return reply({ order_id: "C1" });
  };
  await p.stageRoundTrip(account, contract, 12, "TEST");
  assert.equal(calls.filter(a => a[2] === "sell").length, 0, "an unfilled entry must not open a short position");
  assert.equal(p.findings.find(f => f.id === "Q7c")?.verdict, "FAIL");
});

test("cum_qty with a numeric status is a real fill, not an unrecognized one", async () => {
  const p = probe(), calls = [];
  let positions = 0, closing = false;
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === "buy") return reply({ order_id: "3115831" });
    if (args[2] === "sell") { closing = true; return reply({ order_id: "3115832" }); }
    if (args[2] === "list") return reply({ orders: [{ order_id: closing ? "3115832" : "3115831",
      status: 2, order_type: 1, side: closing ? 2 : 1, price: "1.45", qty: "1", cum_qty: "1",
      avg_fill_price: "1.45", symbol: contract.code, text: "TEST" }] });
    if (args[1] === "position") return reply(++positions === 1
      ? { data: { positions: [{ symbol: contract.code, qty: "1", can_sell_qty: "1" }] } } : {});
    return reply({ orders: [] });
  };
  const result = await p.stageRoundTrip(account, contract, 1.51, "TEST");
  assert.equal(result.ok, true, "a payload that spells the fill as cum_qty must complete the round trip");
  assert.equal(calls.filter(a => a[2] === "sell").length, 1);
});

test("a fill racing cancellation is closed using the verified bare-symbol holding", async () => {
  const p = probe(), calls = [];
  let polls = 0, closing = false;
  p.pollFill = async () => ++polls === 1 ? { status: '2', filled: 0 } : { status: '2', filled: 1 };
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === 'buy') return reply({ order_id: 'O1' });
    if (args[2] === 'cancel') return reply({ order_id: 'O1' });
    if (args[2] === 'sell') { closing = true; return reply({ order_id: 'C1' }); }
    if (args[2] === 'max-qty') return reply({ max_sell_qty_round_lot: '1' });
    if (args[1] === 'position') return reply(closing ? {} : { positions: [{ symbol: contract.code.slice(3), qty: '1' }] });
    return reply({ orders: [] });
  };
  assert.equal((await p.stageRoundTrip(account, contract, 1.51, 'RACE')).ok, true);
  assert.equal(calls.filter(a => a[2] === 'buy').length, 1);
  assert.equal(calls.filter(a => a[2] === 'cancel').length, 1);
  assert.equal(calls.filter(a => a[2] === 'sell').length, 1);
  const max = calls.find(a => a[2] === 'max-qty');
  assert.equal(max[max.indexOf('--account') + 1], account.id);
  assert.equal(max[max.indexOf('--market') + 1], 'US_OPTION');
  assert.ok(calls.findIndex(a => a[2] === 'cancel') < calls.findIndex(a => a[2] === 'sell'));
});

test("missing or zero sellable quantity cannot authorize a close", async () => {
  for (const max of [{}, { max_sell_qty_round_lot: '0' }]) {
    const p = probe(), calls = [];
    p.pollFill = async () => ({status:'2',filled:1});
    p.call = async (label,args) => {
      calls.push(args);
      if (args[2] === 'buy') return reply({order_id:'O1'});
      if (args[2] === 'max-qty') return reply(max);
      if (args[1] === 'position') return reply({positions:[{symbol:contract.code.slice(3),qty:'1'}]});
      return reply({});
    };
    assert.equal((await p.stageRoundTrip(account,contract,1.51,'SELLABLE')).ok,false);
    assert.equal(p.findings.find(f=>f.id==='Q7c').verdict,'FAIL');
    assert.equal(calls.filter(a=>a[2]==='sell').length,0);
  }
});

test("an unreadable fill state cancels the working order instead of stranding it", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === "buy") return reply({ order_id: "O1" });
    if (args[2] === "cancel") return reply({ order_id: "O1" });
    if (args[2] === "list") return reply({ data: { orders: [{ order_id: "O1", order_status: "FILLED_ALL", filled_quantity: 99 }] } });
    return reply({});
  };
  await assert.rejects(() => p.stageRoundTrip(account, contract, 12, "TEST"), /filled quantity is unrecognized/);
  assert.equal(calls.filter(a => a[2] === "cancel").length, 1, "what we submitted must be cancelled, not left working");
  assert.equal(calls.filter(a => a[2] === "sell").length, 0, "an unrecognized fill is still not a confirmed holding");
});

test("a cancelled or fully-filled order does not block the probe; anything unevidenced does", () => {
  assert.equal(isTerminalOrderRow({ order_id: "3115831", status: 5, qty: "1", cum_qty: "0" }), true,
    "status 5 is evidenced: the probe cancelled this very order on 18 Nov and it stayed in sim order list");
  assert.equal(isTerminalOrderRow({ order_id: "X", status: 2, qty: "1", cum_qty: "0" }), false,
    "a working limit order must still block");
  assert.equal(isTerminalOrderRow({ order_id: "Y", status: 2, qty: "1", cum_qty: "1" }), true,
    "filled to qty cannot still fill");
  assert.equal(isTerminalOrderRow({ order_id: "Z", qty: "1" }), false, "no status and no fill is live");
  assert.equal(isTerminalOrderRow({ order_id: "W", status: "CANCELLED_ALL", qty: "1", cum_qty: "0" }), false,
    "a plausible-looking status we have not observed must block, not be guessed at");
});

test("confirmed fill closes exactly the held contract and verifies flat", async () => {
  const p = probe(), calls = [];
  let positions = 0, closing = false;
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === "buy") return reply({ order_id: "O1" });
    if (args[2] === "sell") { closing = true; return reply({ order_id: "C1" }); }
    if (args[2] === "list") return reply({ data: { orders: [{ order_id: closing ? "C1" : "O1", order_status: "FILLED_ALL", filled_quantity: 1 }] } });
    if (args[1] === "position") return reply(++positions === 1
      ? { data: { positions: [{ code: contract.code, qty: "1", can_sell_qty: "1" }] } } : {});
    return reply({ data: { orders: [] } });
  };
  const result = await p.stageRoundTrip(account, contract, 12, "TEST");
  assert.equal(result.ok, true);
  assert.equal(calls.filter(a => a[2] === "buy").length, 1);
  assert.equal(calls.filter(a => a[2] === "sell").length, 1);
  assert.equal(calls.find(a => a[2] === "sell")[4], "1");
  assert.equal(p.findings.find(f => f.id === "Q7e").verdict, "PASS");
});

test("a different or unidentified remaining holding prevents a flat-book verdict", async () => {
  for (const holding of [{ code: "US.QQQ261218C500000", qty: 1 }, { qty: 1 }]) {
    const p = probe();
    let closing = false;
    p.call = async (label, args) => {
      if (args[2] === "buy") return reply({ order_id: "O1" });
      if (args[2] === "sell") { closing = true; return reply({ order_id: "C1" }); }
      if (args[2] === "list") return reply({ orders: [{ order_id: closing ? "C1" : "O1", filled_quantity: 1 }] });
      if (args[1] === "position") return reply(closing ? [holding] : [{ code: contract.code, qty: 1, can_sell_qty: 1 }]);
      return reply({});
    };
    assert.equal((await p.stageRoundTrip(account, contract, 12, "TEST")).ok, false);
    assert.equal(p.findings.find(f => f.id === "Q7e").verdict, "FAIL");
  }
});

test("uncertain open result is never retried or sold", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args) => { calls.push(args); return { ...reply(null, false), killed: true }; };
  await p.stageRoundTrip(account, contract, 12, "TEST");
  assert.equal(calls.filter(a => a[2] === "buy").length, 1);
  assert.equal(calls.filter(a => a[2] === "sell").length, 0);
  assert.equal(p.findings.find(f => f.id === "Q7a").verdict, "UNKNOWN");
});

test("unrecognized filled quantity blocks any close", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args) => {
    calls.push(args);
    return reply(args[2] === "buy" ? { order_id: "O1" }
      : { orders: [{ order_id: "O1", order_status: "FILLED_ALL", filled_quantity: "unknown" }] });
  };
  await assert.rejects(() => p.stageRoundTrip(account, contract, 12, "TEST"), /filled quantity/i);
  assert.equal(calls.filter(a => a[2] === "sell").length, 0);
});

test("an uncertain close is not retried or called flat", async () => {
  const p = probe(), calls = [];
  p.call = async (label, args) => {
    calls.push(args);
    if (args[2] === "buy") return reply({ order_id: "O1" });
    if (args[2] === "sell") return { ...reply(null, false), killed: true };
    if (args[1] === "position") return reply([{ code: contract.code, qty: 1, can_sell_qty: 1 }]);
    return reply({ orders: [{ order_id: "O1", filled_quantity: 1 }] });
  };
  assert.equal((await p.stageRoundTrip(account, contract, 12, "TEST")).ok, false);
  assert.equal(calls.filter(a => a[2] === "sell").length, 1);
  assert.equal(p.findings.find(f => f.id === "Q7d").verdict, "UNKNOWN");
  assert.equal(p.findings.some(f => f.id === "Q7e" && f.verdict === "PASS"), false);
});

test("paper discovery never queries live account inventory", async () => {
  const p = probe();
  p.call = async (label, args) => {
    assert.notEqual(args[0], "account", "live inventory is out of scope");
    if (args[2] === "list") return reply([{ account_id: account.id, account_type: policy.account_type, market_id: policy.market_id }]);
    if (args[2] === "funds") return reply({ total_asset: 100000, balance: 100000 });
    return reply({});
  };
  await p.stageAccounts();
});

test("null or blank filled quantities are not zero", async () => {
  for (const filled of [null, "", false]) {
    const p = probe();
    p.call = async () => reply({ orders: [{ order_id: "O1", order_status: "FILLED_ALL", filled_quantity: filled }] });
    await assert.rejects(() => p.pollFill(account, "O1", 1), /filled quantity/i);
  }
});

test("empty history pagination is recognized but missing rows with more pages are refused", async () => {
  const p = probe();
  p.call = async () => reply({ pagination: { has_more: false, next_key: "0" } });
  await p.stageIdempotency(account, "TEST");
  assert.equal(p.findings.find(f => f.id === "Q6b").verdict, "UNKNOWN");
  for (const pagination of [
    { has_more: true, next_key: "0" },
    { has_more: false, next_key: "1" },
    { has_more: false, next_key: "0", error: "unreadable" },
    { has_more: false },
  ]) {
    p.call = async () => reply({ pagination });
    await assert.rejects(() => p.stageIdempotency(account, "TEST"), /unrecognized order response/i);
  }
});

test("cancellation retains account and market guards without unsupported limit flags", () => {
  assert.doesNotThrow(() => assertSafeArgv(["sim", "order", "cancel", "O1", "--account", account.id, "--market", "US_OPTION"], { mutating: true }));
  assert.throws(() => assertSafeArgv(["sim", "order", "cancel", "O1", "--market", "US_OPTION"], { mutating: true }), /missing --account/);
  assert.throws(() => assertSafeArgv(["sim", "order", "cancel", "O1", "--account", account.id, "--market", "HK"], { mutating: true }), /missing --market US_OPTION/);
});

test("command guards reject live inventory, unknown roots, and unmarked mutations", () => {
  for (const args of [["account", "list"], ["unknown-root"], ["order", "buy"], ["crypto", "order"], ["grid"]]) {
    assert.throws(() => assertSafeArgv(args, { mutating: false }), /outside the permitted command set/);
  }
  for (const action of ["buy", "sell", "cancel"]) {
    assert.throws(() => assertSafeArgv(["sim", "order", action], { mutating: false }), /requires mutating authorization/);
    assert.doesNotThrow(() => assertSafeArgv(["sim", "order", action, "--help"], { mutating: false }));
    assert.throws(() => assertSafeArgv(["sim", "order", action, contract.code, "--help"], { mutating: false }), /requires mutating authorization/);
  }
  assert.throws(() => assertSafeArgv(["sim", "account", "restore"], { mutating: false }), /rule G24/);
  assert.doesNotThrow(() => assertSafeArgv(["--help"], { mutating: false }));
});

test("mutation flags require unique and exact values", () => {
  const args = ["sim", "order", "buy", contract.code, "1", "--account", account.id, "--market", "US_OPTION", "--type", "limit", "--text", "TEST-O"];
  assert.doesNotThrow(() => assertSafeArgv(args, { mutating: true }));
  assert.throws(() => assertSafeArgv(args.map(a => a === "US_OPTION" ? "US_OPTION_BAD" : a), { mutating: true }), /missing --market US_OPTION/);
  assert.throws(() => assertSafeArgv([...args, "--market", "US"], { mutating: true }), /missing --market US_OPTION/);
  assert.throws(() => assertSafeArgv(args.map(a => a === "limit" ? "limit-market" : a), { mutating: true }), /must be a limit order/);
});

test("paper account scope cannot be overridden or omitted from account reads", () => {
  assert.equal(parseArgs([]).account, policy.account_id);
  assert.throws(() => parseArgs(["--account", "SIM-OTHER"]), /account restricted to/);
  for (const action of ["buy", "sell", "cancel", "list", "history", "max-qty"]) {
    const args = ["sim", "order", action, contract.code, "1", "--account", "SIM-OTHER", "--market", "US_OPTION", "--type", "limit", "--text", "TEST-O"];
    assert.throws(() => assertSafeArgv(args, { mutating: ["buy", "sell", "cancel"].includes(action) }), /account restricted to/);
  }
  assert.throws(() => assertSafeArgv(["sim", "position", "--market", "US_OPTION"], { mutating: false }), /account restricted to/);
  assert.doesNotThrow(() => assertSafeArgv(["sim", "account", "list"], { mutating: false }));
});

test("invalid premium limits cannot bypass the ceiling", () => {
  for (const value of ["NaN", "Infinity", "-1", "0"]) {
    assert.throws(() => parseArgs(["--max-premium", value]), /max-premium/);
  }
});

const expiry = new Date(Date.now() + 31 * 864e5).toISOString().slice(0, 10);
// Deep enough in the money that its intrinsic value alone exceeds the ceiling, whatever the ceiling is:
// at the old $2.00 this is the $9 strike, at $5.00 it is $5.43. The exclusion below is the filter's claim,
// so it has to stay a claim after the parameter moves and not become a stale fixture.
const deepItmStrike = Number((11.43 - cap * 1.2).toFixed(2));
const fordChain = [
  { code: "US.F_CDEEP", option_type: "CALL", option_standard_type: "STANDARD", strike_price: deepItmStrike, strike_time: expiry },
  { code: "US.F_C10", option_type: "CALL", option_standard_type: "STANDARD", strike_price: 10, strike_time: expiry },
  { code: "US.F_C11", option_type: "CALL", option_standard_type: "STANDARD", strike_price: 11, strike_time: expiry },
  { code: "US.F_C1167", option_type: "CALL", option_standard_type: "NON_STANDARD", strike_price: 11.67, strike_time: expiry },
  { code: "US.F_C115", option_type: "CALL", option_standard_type: "STANDARD", strike_price: 11.5, strike_time: expiry },
  { code: "US.F_P11", option_type: "PUT", option_standard_type: "STANDARD", strike_price: 11, strike_time: expiry },
];
const fordQuotes = [
  { code: "US.F_C10", bid_price: 1.55, ask_price: 1.62, delta: 0.82, volume: 40 },
  { code: "US.F_C11", bid_price: 0.84, ask_price: 0.86, delta: 0.64, volume: 120 },
  { code: "US.F_C115", bid_price: 0.40, ask_price: 0.42, delta: 0.42, volume: 900 },
];

test("selector scans past the at-the-money call to a quoted contract inside every limit", async () => {
  const cfg = parseArgs([]);
  const cands = chainCandidates(fordChain, 11.43, cfg);
  assert.deepEqual(cands.map(c => c.code).sort(), ["US.F_C10", "US.F_C11", "US.F_C115"],
    "puts, adjusted series and strikes whose intrinsic value exceeds the ceiling are not candidates");
  const { chosen, rejected } = selectContract(cands, fordQuotes, cfg);
  assert.equal(chosen.code, "US.F_C11");
  assert.ok(chosen.quote.limit <= cfg.maxPremium && chosen.quote.delta >= cfg.deltaMin);
  assert.deepEqual(rejected.map(r => r.reason).sort(), ["delta outside band", "delta outside band"]);
});

test("selector refuses a contract over the premium ceiling even when its delta passes", () => {
  const cfg = parseArgs([]);
  const cands = chainCandidates(fordChain, 11.43, cfg).filter(c => c.code === "US.F_C11");
  const { chosen, rejected } = selectContract(cands, [{ code: "US.F_C11", bid_price: cap * 1.01, ask_price: cap * 1.02, delta: 0.70, volume: 5 }], cfg);
  assert.equal(chosen, null);
  assert.equal(rejected[0].reason, "premium exceeds --max-premium");
});

test("selector fails closed on missing quotes, deltas or bids", () => {
  const cfg = parseArgs([]);
  const cands = chainCandidates(fordChain, 11.43, cfg);
  const { chosen, rejected } = selectContract(cands, [
    { code: "US.F_C11", bid_price: 0.84, ask_price: 0.86, volume: 120 },
    { code: "US.F_C115", bid_price: 0, ask_price: 0.42, delta: 0.60 },
  ], cfg);
  assert.equal(chosen, null);
  assert.deepEqual(Object.fromEntries(rejected.map(r => [r.code, r.reason])),
    { "US.F_C10": "no snapshot row", "US.F_C11": "delta outside band", "US.F_C115": "no valid bid/ask" });
});

let failed = 0;
for (const { name, run } of tests) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`SELFTEST FAIL: ${name}: ${error.message}`); }
}
if (failed) process.exit(1);
JS

printf '=== syntax ===\n'
node --check "$PROBE" || fail "node --check"

printf '\n=== A. CLI absent ===\n'
set +e
env PATH="$WITHOUT_FIXTURE" node "$PROBE" --out "$OUT" >/tmp/st_a.log 2>&1
A_CODE=$?
set -e
tail -4 /tmp/st_a.log
[ "$A_CODE" -eq 3 ] || fail "CLI-absent run should exit 3 (blocked), got $A_CODE"
grep -q 'Q0a' /tmp/st_a.log || fail "CLI-absent run did not record Q0a"
printf 'ok: exit %s, Q0a recorded, no crash\n' "$A_CODE"

printf '\n=== B. read-only stages against the fixture CLI ===\n'
set +e
env PATH="$WITH_FIXTURE" node "$PROBE" --underlying US.SPY --out "$OUT" >/tmp/st_b.log 2>&1
B_CODE=$?
set -e
printf 'exit=%s\n' "$B_CODE"
tail -8 /tmp/st_b.log
[ -f "$OUT/FINDINGS.md" ] || fail "read-only run wrote no FINDINGS.md"

printf '\n=== markdown table integrity (the pipe-in-command bug) ===\n'
# A `|` or backtick inside an evidence string used to shred the generated table. Verdict rows are
# Question | Finding | Verdict | Next action = 5 columns = 6 delimiters. Literal pipes inside a cell
# are escaped as \| , so strip those before counting or a correctly escaped row looks like a bug.
awk '
  /^\| Q[0-9]/ {
    line = $0;
    gsub(/\\\|/, "", line);          # escaped literal pipe: not a delimiter
    n = gsub(/\|/, "|", line);        # now count the real delimiters
    if (n != 6) { printf "BAD ROW (%d delimiters): %s\n", n, $0; bad = 1 }
  }
  END { if (bad) { exit 1 } else { print "ok: all verdict rows have 5 columns" } }
' "$OUT/FINDINGS.md" || fail "verdict table is malformed"

printf '\n=== C. safety gates must refuse the submit ===\n'
# --account is pinned in every C case so the account-ambiguity guard is satisfied and the run
# actually reaches authorize(); otherwise we would be testing the wrong gate. C1/C2 also lift the
# premium ceiling over the ~$12 fixture contract, or the selector would refuse before the key checks.
# The fixture appends every faked submission to $FIXTURE_SENTINEL; a fresh file per case means
# "no order was submitted" is proven by the file being absent or empty, not by a log grep.
sentinel() { SENTINEL="/tmp/drmbsent.$$"; rm -f "$SENTINEL"; }
submitted() { [ -s "$SENTINEL" ]; }

# C1: --execute supplied but the environment affirmation missing -> must abort before any order.
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" node "$PROBE" --underlying US.SPY \
  --account "$PAPER_ACCOUNT_ID" --execute --yes --max-premium 20 --out "$OUT" >/tmp/st_c1.log 2>&1
C1=$?
set -e
grep -qi 'DRMB_PROBE_AUTHORIZE' /tmp/st_c1.log || fail "C1: --execute without the env affirmation was not refused"
if submitted; then fail "C1 CRITICAL: an order was submitted although the gate should have stopped it"; fi
printf 'ok C1: --execute alone refused, nothing reached the submit (exit %s)\n' "$C1"

# C2: the env affirmation alone, without --execute, must also refuse (two-of-two, both directions).
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account "$PAPER_ACCOUNT_ID" --yes --max-premium 20 --out "$OUT" >/tmp/st_c2.log 2>&1
C2=$?
set -e
grep -q 'Q6 Idempotency.*UNKNOWN' /tmp/st_c2.log || fail "C2: run without --execute did not reach the read-only end state"
if submitted; then fail "C2 CRITICAL: an order was submitted although --execute was absent"; fi
printf 'ok C2: env var alone refused, nothing reached the submit (exit %s)\n' "$C2"

# C3: all keys open but the premium ceiling left at its parameter default (capability_probe.
# max_option_premium_usd, raised 2.00 -> 5.00 at params@0000010 for one bounded lifecycle). The fixture
# prices the probe contract around $12, so the ceiling is the only thing standing between the run and a
# submit — and that stops being true the moment the ceiling passes $12, so the case says so and stops
# rather than silently testing nothing.
CAP_USD=$(awk '/max_option_premium_usd:/ { print $2 + 0; exit }' "$ROOT/config/params.yaml")
[ "${CAP_USD:-0}" -lt 12 ] || fail "C3: the fixture contract is ~\$12 and the ceiling is now \$${CAP_USD}; this case no longer isolates the premium control"
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account "$PAPER_ACCOUNT_ID" --execute --yes --out "$OUT" >/tmp/st_c3.log 2>&1
C3=$?
set -e
grep -qi 'max-premium\|exceeds' /tmp/st_c3.log || fail "C3: --max-premium ceiling (\$${CAP_USD}) was not enforced"
grep -q 'Q3e.*FAIL' /tmp/st_c3.log || fail "C3: the selector, not a later gate, must refuse an over-ceiling chain"
if submitted; then fail "C3 CRITICAL: an order was submitted although the premium ceiling blocked it"; fi
printf 'ok C3: premium ceiling enforced, nothing reached the submit (exit %s)\n' "$C3"

sentinel
set +e
env -u DRMB_RUN_ID -u DRMB_LEASE_TOKEN -u DRMB_RUNTIME_STATE PATH="$WITH_FIXTURE" \
  FIXTURE_SENTINEL="$SENTINEL" FIXTURE_CHEAP_QUOTE=1 DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account "$PAPER_ACCOUNT_ID" --execute --yes --out "$OUT" >/tmp/st_lease.log 2>&1
LEASE_CODE=$?
set -e
grep -q 'EXECUTION_LEASE' /tmp/st_lease.log || fail "lease absence was not the refusal reason"
if submitted; then fail "a mutation escaped without a verified lease"; fi
[ "$LEASE_CODE" -ne 0 ] || fail "missing lease returned success"
printf 'ok: absent execution lease blocks submission\n'

LEASE_TMP=$(mktemp -d /tmp/drmb-probe-lease.XXXXXX)
trap 'rm -rf "$LEASE_TMP"' EXIT
git init --bare -q "$LEASE_TMP/remote.git"
git clone -q "$LEASE_TMP/remote.git" "$LEASE_TMP/state" 2>/dev/null
DRMB_SRC="$ROOT" DRMB_STATE="$LEASE_TMP/state" bash "$ROOT/scripts/cloud_state.sh" lease-acquire probe-selftest > "$LEASE_TMP/lease.json"
LEASE_TOKEN=$(node -e 'console.log(require(process.argv[1]).token)' "$LEASE_TMP/lease.json")
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" FIXTURE_CHEAP_QUOTE=1 DRMB_PROBE_AUTHORIZE=PAPER_OK \
  DRMB_RUN_ID=probe-selftest DRMB_LEASE_TOKEN="$LEASE_TOKEN" DRMB_RUNTIME_STATE="$LEASE_TMP/state" \
  node "$PROBE" --underlying US.SPY --account "$PAPER_ACCOUNT_ID" --execute --yes \
  --out "$OUT" >/tmp/st_c4.log 2>&1
C4=$?
set -e
submitted || fail "C4: fully authorized run never reached the submit - the gates are stuck shut"
printf 'ok C4: authorized path does reach the submit (exit %s) - the gates open when they should\n' "$C4"
printf '     commands the probe built against the fake CLI:\n'
sed 's/^/       /' "$SENTINEL"
printf '     (nothing here touched a broker: the fake CLI is a shell script in fixtures/)\n'

printf '\n=== D. invalid underlying rejected before any call ===\n'
# Lower case is NOT on this list: parseArgs upper-cases the value, so `us.aapl` is a legitimate
# spelling of US.AAPL, not a malformed symbol. These four are genuinely unusable.
# Sentinel pointed at an empty value so these runs cannot append to C4's record, which F reads next.
for bad in 'JP.N225' 'HK.00700' 'US.' 'SPY'; do
  set +e
  env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL= DRMB_PROBE_AUTHORIZE=PAPER_OK node "$PROBE" --underlying "$bad" \
    --execute --yes --max-premium 20 --out "$OUT" >/tmp/st_d.log 2>&1
  D=$?
  set -e
  [ "$D" -ne 0 ] || fail "D: probe accepted invalid underlying $bad"
  printf 'ok: rejected underlying %s\n' "$bad"
done

printf '\n=== E. the allowlist itself excludes every trading surface ===\n'
# Grep the SET DEFINITION, not the whole file: the header comment discusses `order`, `crypto` and
# the grid skill by name, so a file-wide grep would either miss nothing or cry wolf.
BLOCK=$(awk '/const READ_ONLY_COMMANDS = new Set/,/const ALLOWED_ROOT_COMMANDS/' "$PROBE")
[ -n "$BLOCK" ] || fail "E: could not locate the allowlist definition"
printf '%s' "$BLOCK" | grep -q "'sim'" || fail "E: positive control failed - 'sim' is not in the allowlist"
for pat in "'order'" "'crypto'" "'grid'"; do
  if printf '%s' "$BLOCK" | grep -q "$pat"; then fail "E: allowlist contains trading surface $pat"; fi
done
printf 'ok: read-only set contains sim + never order/crypto/grid\n'

printf '\n=== F. every submitted command line carries the four mandatory flags ===\n'
# The strongest version of this check is not a grep of the source but an inspection of the argv the
# probe actually built in C4: assertSafeArgv promises a mutating call cannot be expressed without
# --account, --market US_OPTION, --type limit and --text, so the recorded commands must show them.
if [ -s "$SENTINEL" ]; then
  while IFS= read -r line; do
    for needle in '--account' '--market US_OPTION' '--type limit' '--text'; do
      case "$line" in
        *"$needle"*) ;;
        *) fail "F: submitted command missing $needle -> $line" ;;
      esac
    done
    case "$line" in
      *HK.*|*JP.*) fail "F: submitted command targets a non-US symbol -> $line" ;;
    esac
  done < "$SENTINEL"
  printf 'ok: all %s recorded submissions carry account/US_OPTION/limit/text\n' "$(wc -l < "$SENTINEL" | tr -d ' ')"
else
  fail "F: no recorded submissions to inspect (C4 should have produced some)"
fi
rm -f "$SENTINEL"

printf '\n=== G. the command-surface stage can actually fail ===\n'
# Q0d/Q0e/Q0f (stage 0b) answer a question nobody thought to ask until six command names in this repo
# turned out not to exist: does the CLI have the commands our prompts call? A stage that can only print
# PASS is decoration, so the fixture is sabotaged twice here and the stage must notice both times.
verdict_of() {
  node -e '
    const j = require(process.argv[1]);
    const f = (j.findings ?? []).find((x) => x.id === process.argv[2]);
    console.log(f ? f.verdict : "MISSING");' "$1" "$2"
}
run_with_env() {   # $1 = extra env assignment, $2 = out dir
  set +e
  env PATH="$WITH_FIXTURE" $1 node "$PROBE" --underlying US.SPY --out "$2" >"/tmp/st_g.log" 2>&1
  set -e
}

run_with_env "FIXTURE_HELP_BROKEN=1" "$OUT-flatnames"
V=$(verdict_of "$OUT-flatnames/findings.json" Q0f)
[ "$V" = "FAIL" ] || fail "G1: root help was sabotaged to advertise plate-list as a command and Q0f said $V"
printf 'ok G1: Q0f goes FAIL when a swallowed flat name appears as a root\n'

run_with_env "FIXTURE_HELP_WITHOUT=sim" "$OUT-nosim"
V=$(verdict_of "$OUT-nosim/findings.json" Q0e)
[ "$V" = "FAIL" ] || fail "G2: the whole sim tree was removed from the CLI and Q0e said $V"
printf 'ok G2: Q0e goes FAIL when a depended-upon root is not a command\n'

run_with_env "X=1" "$OUT-clean"
for pair in Q0d:PASS Q0e:PASS Q0f:PASS; do
  id="${pair%%:*}"; want="${pair##*:}"; got=$(verdict_of "$OUT-clean/findings.json" "$id")
  [ "$got" = "$want" ] || fail "G3: $id expected $want against the healthy fixture, got $got"
done
printf 'ok G3: Q0d/Q0e/Q0f all PASS against a CLI that matches docs/cli_surface.md\n'
rm -rf "$OUT-flatnames" "$OUT-nosim" "$OUT-clean"

printf '\nSELFTEST PASSED\n'
printf 'fixture outputs are under probe/out/selftest/ - scratch, gitignored.\n'
printf 'REAL ANSWERS STILL REQUIRE THE ACTUAL CLI: this file tests the probe, not Moomoo.\n'
