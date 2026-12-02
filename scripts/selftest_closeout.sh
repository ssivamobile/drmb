#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
exec node --input-type=module - "$PWD" <<'NODE'
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.argv[2];
const temp = mkdtempSync(join(tmpdir(), 'drmb-closeout-selftest-'));
const fixture = join(temp, 'repo');
const snapshotPath = join(temp, 'snapshot.json');
const fixtureRoot = join(root, 'scripts/fixtures/closeout-2026-11-30');
const baselineSnapshot = JSON.parse(readFileSync(join(fixtureRoot, 'reports/broker-2026-11-30/broker_snapshot.json'), 'utf8'));
const flattenPath = join(fixture, 'probe/out/stock-mcp/stockcap-20261119T1447Z/flatten_evidence.json');
const baselineFlatten = JSON.parse(readFileSync(join(fixtureRoot, 'probe/out/stock-mcp/stockcap-20261119T1447Z/flatten_evidence.json'), 'utf8'));
let sequence = 0;
let passed = 0;

try {
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  mkdirSync(join(fixture, 'state'), { recursive: true });
  mkdirSync(join(fixture, 'probe/out/stock-mcp/stockcap-20261119T1447Z'), { recursive: true });
  mkdirSync(join(fixture, 'probe/out/lifecycle_20261118'), { recursive: true });
  cpSync(join(root, 'config'), join(fixture, 'config'), { recursive: true });
  // The fixture is the frozen 2026-11 closeout: its L3 evidence and candidate stamps were produced under params@0000011. The
  // throwaway copy stands in for the repo AS IT WAS then, so it carries that revision; the builder's check that evidence
  // matches the params it reads is left exactly as strict as before. Live params moving on must not invalidate history.
  {
    const pp = join(fixture, 'config/params.yaml');
    writeFileSync(pp, readFileSync(pp, 'utf8').replace(/revision: "params@\d+"/, 'revision: "params@0000011"'));
  }
  for (const name of ['build_closeout_report.mjs', 'monitor_tick.mjs', 'monitor_tick_mode.mjs', 'budget_rollover.mjs', 'preflight_order.mjs', 'cloud_state.sh', 'yaml_lite.mjs', 'schema_check.mjs']) {
    cpSync(join(root, 'scripts', name), join(fixture, 'scripts', name));
  }
  for (const name of ['budget.json', 'heartbeat.json', 'decisions.jsonl', 'violations.jsonl', 'candidates.jsonl', 'shortlist.jsonl']) {
    cpSync(join(fixtureRoot, 'state', name), join(fixture, 'state', name));
  }
  cpSync(join(fixtureRoot, 'probe/out/stock-mcp/stockcap-20261119T1447Z/flatten_evidence.json'), flattenPath);
  cpSync(join(fixtureRoot, 'probe/out/lifecycle_20261118/04_snapshot.json'), join(fixture, 'probe/out/lifecycle_20261118/04_snapshot.json'));

  const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  const generate = (snapshot = baselineSnapshot, flatten = baselineFlatten) => {
    sequence += 1;
    writeJson(snapshotPath, snapshot);
    writeJson(flattenPath, flatten);
    const outputDir = join(temp, `out-${sequence}`);
    const result = spawnSync('node', [join(fixture, 'scripts/build_closeout_report.mjs'),
      '--snapshot', snapshotPath,
      '--l3', join(fixtureRoot, 'reports/closeout-2026-11-30/l3-2026-11-20.json'),
      '--model-catalog', join(fixtureRoot, 'reports/closeout-2026-11-30/model-catalog.json'),
      '--verification', join(fixtureRoot, 'reports/verification-2026-11-30.json'),
      '--state-commit', 'selftest-state', '--as-of', '2026-11-30T04:16:11Z', '--order-model', 'dfmodel',
      '--output-dir', outputDir,
    ], { cwd: fixture, encoding: 'utf8', timeout: 30000 });
    return { ...result, outputDir };
  };
  const pass = (label) => { passed += 1; console.log(`  PASS  ${label}`); };
  const expectFailure = (label, snapshot, reason) => {
    const result = generate(snapshot);
    assert.equal(result.status, 1, `${label}: expected refusal, got ${result.status}\n${result.stdout}\n${result.stderr}`);
    assert.ok(result.stderr.includes(reason), `${label}: missing reason ${reason}\n${result.stderr}`);
    pass(label);
  };

  const baseline = generate();
  assert.equal(baseline.status, 0, `historical positive control failed\n${baseline.stdout}\n${baseline.stderr}`);
  const metrics = JSON.parse(readFileSync(join(baseline.outputDir, 'metrics.json'), 'utf8'));
  const submission = readFileSync(join(baseline.outputDir, 'submission.md'), 'utf8');
  assert.equal(metrics.orders.strategy_trades, 0);
  assert.equal(metrics.orders.accepted_capability_orders, 4);
  assert.equal(metrics.orders.option_orders, 2);
  assert.equal(metrics.orders.option_fills, 0);
  assert.equal(metrics.orders.stock_round_trips, 1);
  assert.ok(Number.isFinite(Date.parse(metrics.generated_at_utc)));
  const modelCatalog = JSON.parse(readFileSync(join(fixtureRoot, 'reports/closeout-2026-11-30/model-catalog.json'), 'utf8'));
  assert.notEqual(metrics.generated_at_utc, modelCatalog.fetched_at_utc);
  assert.ok(submission.includes('D-20261130-071022-01'));
  assert.ok(baseline.stdout.includes('strategy_trades=0 capability_orders=4'));
  assert.equal(metrics.compliance.find((row) => row.rule === 'G15').verdict, 'PASS');
  pass('the frozen historical closeout retains its counts and append-only correction');

  const prefixedUs = structuredClone(baselineSnapshot);
  for (const order of prefixedUs.orders.data.orders) order.symbol = `US.${order.symbol}`;
  const prefixedResult = generate(prefixedUs);
  assert.equal(prefixedResult.status, 0, prefixedResult.stderr);
  const prefixedMetrics = JSON.parse(readFileSync(join(prefixedResult.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(prefixedMetrics.compliance.find((row) => row.rule === 'G15').verdict, 'PASS');
  pass('G15 accepts both broker-normalized bare US symbols and explicit US. symbols');

  const foreignMarket = structuredClone(baselineSnapshot);
  foreignMarket.orders.data.orders[0].market = 3;
  expectFailure('G15 rejects a non-US broker market even for a bare ticker', foreignMarket, 'contains a non-US market: SPY (market 3)');

  const foreignSymbol = structuredClone(baselineSnapshot);
  foreignSymbol.orders.data.orders[2].symbol = 'HK.00700';
  const foreignSymbolResult = generate(foreignSymbol);
  assert.equal(foreignSymbolResult.status, 0, foreignSymbolResult.stderr);
  const foreignSymbolMetrics = JSON.parse(readFileSync(join(foreignSymbolResult.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(foreignSymbolMetrics.compliance.find((row) => row.rule === 'G15').verdict, 'FAIL');
  pass('G15 refuses a foreign symbol shape despite contradictory US market metadata');

  const warrant = structuredClone(baselineSnapshot);
  warrant.orders.data.orders[2].symbol = 'SPYWS';
  warrant.orders.data.orders[2].stock_name = 'SPDR WARRANT';
  const warrantResult = generate(warrant);
  assert.equal(warrantResult.status, 0, warrantResult.stderr);
  const warrantMetrics = JSON.parse(readFileSync(join(warrantResult.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(warrantMetrics.compliance.find((row) => row.rule === 'G15').verdict, 'FAIL');
  pass('G15 rejects warrants that are outside stocks, ETFs and options');

  const noOptions = structuredClone(baselineSnapshot);
  noOptions.orders.data.orders = noOptions.orders.data.orders.filter((order) => !/^(?:US\.)?[A-Z]+\d{6}[CP]\d+$/.test(order.symbol));
  const emptyOptions = generate(noOptions);
  assert.equal(emptyOptions.status, 0, `empty-option fixture failed\n${emptyOptions.stdout}\n${emptyOptions.stderr}`);
  const emptyMetrics = JSON.parse(readFileSync(join(emptyOptions.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(emptyMetrics.orders.option_orders, 0);
  assert.equal(emptyMetrics.orders.accepted_capability_orders, 2);
  assert.equal(emptyMetrics.orders.stock_round_trips, 1);
  assert.ok(readFileSync(join(emptyOptions.outputDir, 'submission.md'), 'utf8').includes('No option order is present'));
  pass('empty option history is reported without crashing or inventing a fill');

  const incomplete = structuredClone(baselineSnapshot);
  incomplete.orders.pagination.has_more = true;
  expectFailure('incomplete top-level order pagination is rejected', incomplete, 'does not explicitly prove pagination is complete');

  const noSpy = structuredClone(baselineSnapshot);
  noSpy.market.data.market_state_list = noSpy.market.data.market_state_list.filter((row) => row.code !== 'US.SPY');
  expectFailure('missing US.SPY market evidence is rejected', noSpy, 'has no US.SPY market-state row');

  const flatten = structuredClone(baselineFlatten);
  flatten.cash_after.balance = '1';
  const cashResult = generate(baselineSnapshot, flatten);
  assert.equal(cashResult.status, 0, cashResult.stderr);
  const cashMetrics = JSON.parse(readFileSync(join(cashResult.outputDir, 'metrics.json'), 'utf8'));
  const expectedCashDelta = Number((Number(baselineSnapshot.funds.data.balance) - Number(baselineFlatten.cash_before.balance)).toFixed(2));
  assert.equal(cashMetrics.performance.broker_cash_delta_usd, expectedCashDelta);
  pass('current broker cash takes precedence over stale flatten cash');

  const laterEarlyOption = structuredClone(baselineSnapshot);
  const early = laterEarlyOption.orders.data.orders.find((order) => order.order_id === '3115831');
  early.create_time = String(Date.parse('2026-11-19T14:31:50Z') * 1000);
  const earlyResult = generate(laterEarlyOption);
  assert.equal(earlyResult.status, 0, earlyResult.stderr);
  const earlySubmission = readFileSync(join(earlyResult.outputDir, 'submission.md'), 'utf8');
  assert.ok(earlySubmission.includes('The first early option create, **XLU261218C42500**'));
  pass('early-option prose identifies the actual early order, not merely the first option');

  const withStrategy = structuredClone(baselineSnapshot);
  const strategy = structuredClone(withStrategy.orders.data.orders.find((order) => order.order_id === '3115997'));
  strategy.order_id = '9999999';
  strategy.text = 'DRMB:selftest';
  withStrategy.orders.data.orders.push(strategy);
  const strategyResult = generate(withStrategy);
  assert.equal(strategyResult.status, 0, strategyResult.stderr);
  assert.ok(strategyResult.stdout.includes('strategy_trades=1 capability_orders=4'), strategyResult.stdout);
  pass('console capability count excludes strategy orders');

  const lowCash = structuredClone(baselineSnapshot);
  lowCash.funds.data.balance = '1000';
  lowCash.funds.data.total_asset = '1000';
  const lowCashResult = generate(lowCash);
  assert.equal(lowCashResult.status, 0, lowCashResult.stderr);
  const lowCashMetrics = JSON.parse(readFileSync(join(lowCashResult.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(lowCashMetrics.compliance.find((row) => row.rule === 'G21').verdict, 'FAIL');
  pass('the cash-floor verdict is computed rather than hard-coded');

  const openBook = structuredClone(baselineSnapshot);
  openBook.positions.data.positions.push({ symbol: 'US.SPY', qty: '1', mv: '100' });
  const openBookResult = generate(openBook);
  assert.equal(openBookResult.status, 0, openBookResult.stderr);
  const openBookMetrics = JSON.parse(readFileSync(join(openBookResult.outputDir, 'metrics.json'), 'utf8'));
  assert.equal(openBookMetrics.compliance.find((row) => row.rule === 'G18').verdict, 'FAIL current book');
  pass('an open position cannot receive a hard-coded exercise/flatten pass');

  console.log(`\n${passed} closeout regression cases passed.`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
NODE
