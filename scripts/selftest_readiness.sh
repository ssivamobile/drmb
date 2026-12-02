#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
exec node --input-type=module - "$PWD" <<'NODE'
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const root = process.argv[2];
const temp = mkdtempSync(join(tmpdir(), 'drmb-readiness-selftest-'));
const fixture = join(temp, 'repo');
const evidenceDir = join(fixture, 'evidence');
const now = '2026-11-30T15:00:00Z';
const fresh = new Date(Date.parse(now) - 10000).toISOString();
const stale = new Date(Date.parse(now) - 61000).toISOString();
const git = (...args) => execFileSync('git', args, { stdio: 'pipe' }).toString().trim();
let passed = 0;

try {
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  mkdirSync(join(fixture, 'state'), { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  cpSync(join(root, 'config'), join(fixture, 'config'), { recursive: true });
  cpSync(join(root, 'schema'), join(fixture, 'schema'), { recursive: true });
  for (const name of ['check_day1_readiness.sh', 'monitor_tick.mjs', 'monitor_tick_mode.mjs', 'budget_rollover.mjs', 'yaml_lite.mjs', 'schema_check.mjs']) {
    cpSync(join(root, 'scripts', name), join(fixture, 'scripts', name));
  }
  cpSync(join(root, 'state/universe.json'), join(fixture, 'state/universe.json'));
  git('init', '--bare', join(temp, 'remote.git'));
  git('init', join(fixture, 'state'));
  git('-C', join(fixture, 'state'), 'remote', 'add', 'origin', join(temp, 'remote.git'));

  const schedule = JSON.parse(readFileSync(join(root, 'config/schedule.json'), 'utf8'));
  const baseline = {
    accounts: { ret_code: 0, ret_msg: 'success', data: { accounts: [{ account_id: '2037813', account_type: 1, market_id: 100 }] } },
    funds: { ret_code: 0, ret_msg: 'success', data: { balance: '100000', total_asset: '100000', hold: '0', mv: '0' } },
    positions: { ret_code: 0, ret_msg: 'success', data: { positions: [] } },
    orders: { ret_code: 0, ret_msg: 'success', data: { orders: [] }, pagination: { has_more: false } },
    market: { ret_code: 0, ret_msg: 'success', data: { market_state_list: [{ code: 'US.SPY', market_state: 'MORNING', time_date: 20261130 }] } },
    trading_days: { ret_code: 0, ret_msg: 'success', data: { trading_days: [{ time: '2026-11-30', trade_date_type: 'WHOLE' }] } },
    'model-catalog': {
      fetched_at_utc: fresh,
      state: 'ready',
      models: [
        { modelKey: 'dfmodel', enabled: true, unavailableReason: null },
        { modelKey: 'efficient', enabled: true, unavailableReason: null },
      ],
    },
    automations: {
      observed_at_utc: fresh,
      tasks: [
        { name: 'DRMB Monitor - Position Cycle (local, 60s)', enabled: true, model: 'dfmodel', lastRunStatus: 'succeeded', instruction: { text: 'Read positions, run monitor_tick.mjs, and use sim_trade_cancel_order only for an authorized flatten.' } },
        { name: 'DRMB Intraday Entry', enabled: true, model: 'dfmodel', lastRunStatus: 'succeeded', instruction: { text: 'Run preflight_order.mjs and submit its sim_trade_input_order arguments verbatim.' } },
        { name: 'Liveness', enabled: true, model: 'efficient', lastRunStatus: 'succeeded', instruction: { text: 'Read sim_trade_history_order_list and inspect preflight_order.mjs; never submit.' } },
      ],
    },
    connector: { observed_at_utc: fresh, serverName: 'moomoo', enabled: true, status: 'ready' },
    tick_started: fresh,
  };
  const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  const reset = () => {
    writeJson(join(fixture, 'config/schedule.json'), schedule);
    for (const [name, value] of Object.entries(baseline)) writeJson(join(evidenceDir, `${name}.json`), structuredClone(value));
    writeJson(join(fixture, 'state/budget.json'), {
      account_id: '2037813', account_kind: 'SIMULATE', date: '2026-11-30', as_of: fresh,
      kill_switch: false, cash: 100000, equity: 100000, positions_open: 0,
    });
    writeJson(join(fixture, 'state/heartbeat.json'), {
      ts: fresh, run_id: 'monitor-selftest', source: 'monitor_tick', account_id: '2037813', health: 'ok', positions_checked: 0,
    });
    rmSync(join(fixture, 'state/PAUSE'), { force: true });
  };
  const run = () => spawnSync('bash', [join(fixture, 'scripts/check_day1_readiness.sh'), '--evidence', evidenceDir, '--as-of', now], {
    cwd: fixture, encoding: 'utf8', timeout: 30000,
  });
  const pass = (label) => { passed += 1; console.log(`  PASS  ${label}`); };
  const expectGap = (label, mutate, needle) => {
    reset();
    mutate();
    const result = run();
    assert.equal(result.status, 1, `${label}: expected refusal, got ${result.status}\n${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(needle), `${label}: missing reason ${needle}\n${result.stdout}\n${result.stderr}`);
    pass(label);
  };

  reset();
  const ready = run();
  assert.equal(ready.status, 0, `ready positive control failed\n${ready.stdout}\n${ready.stderr}`);
  assert.ok(ready.stdout.includes('READY — no readiness gap found'));
  pass('a fresh, fully attested fixture is READY with numeric-string funds');

  expectGap('another market row cannot replace US.SPY', () => {
    const value = structuredClone(baseline.market);
    value.data.market_state_list[0].code = 'US.QQQ';
    writeJson(join(evidenceDir, 'market.json'), value);
  }, 'missing for US.SPY/today');

  expectGap('a stale model catalog is rejected', () => {
    const value = structuredClone(baseline['model-catalog']);
    value.fetched_at_utc = stale;
    writeJson(join(evidenceDir, 'model-catalog.json'), value);
  }, 'model catalog is stale');

  expectGap('a stale automation inventory is rejected', () => {
    const value = structuredClone(baseline.automations);
    value.observed_at_utc = stale;
    writeJson(join(evidenceDir, 'automations.json'), value);
  }, 'no fresh local automation snapshot');

  expectGap('an enabled automation with a failed latest run is not called ready', () => {
    const value = structuredClone(baseline.automations);
    value.tasks[2].lastRunStatus = 'failed';
    value.tasks[2].lastError = JSON.stringify({ type: 'execution-error', message: 'CHAT_SESSION_AGENT_RUNTIME_UNAVAILABLE' });
    writeJson(join(evidenceDir, 'automations.json'), value);
  }, 'Liveness: CHAT_SESSION_AGENT_RUNTIME_UNAVAILABLE');

  expectGap('a stale connector inventory is rejected', () => {
    const value = structuredClone(baseline.connector);
    value.observed_at_utc = stale;
    writeJson(join(evidenceDir, 'connector.json'), value);
  }, 'connector inventory evidence is 61s old');

  expectGap('missing instruction text cannot be classified', () => {
    const value = structuredClone(baseline.automations);
    delete value.tasks[1].instruction.text;
    writeJson(join(evidenceDir, 'automations.json'), value);
  }, 'has no instruction.text');

  expectGap('a contradictory order-capable label is rejected', () => {
    const value = structuredClone(baseline.automations);
    value.tasks[2].order_capable = true;
    writeJson(join(evidenceDir, 'automations.json'), value);
  }, 'label that disagrees with its instruction');

  expectGap('incomplete order pagination is rejected', () => {
    const value = structuredClone(baseline.orders);
    value.pagination.has_more = true;
    writeJson(join(evidenceDir, 'orders.json'), value);
  }, 'pagination is complete');

  expectGap('a stale budget broker mark is rejected', () => {
    const value = JSON.parse(readFileSync(join(fixture, 'state/budget.json'), 'utf8'));
    value.as_of = stale;
    writeJson(join(fixture, 'state/budget.json'), value);
  }, 'budget.json as_of is 61s old');

  expectGap('an invalid budget broker mark is rejected', () => {
    const value = JSON.parse(readFileSync(join(fixture, 'state/budget.json'), 'utf8'));
    value.as_of = 'not-a-date';
    writeJson(join(fixture, 'state/budget.json'), value);
  }, 'budget.json as_of is missing or invalid');

  expectGap('incomplete universe-walk provenance is rejected', () => {
    const value = JSON.parse(readFileSync(join(fixture, 'state/universe.json'), 'utf8'));
    value.walk.plates_walked -= 1;
    writeJson(join(fixture, 'state/universe.json'), value);
  }, 'universe walk is incomplete');

  expectGap('a non-paper order family is still classified as order-capable', () => {
    const value = structuredClone(baseline.automations);
    const foreignOrderTool = ['trading', 'order', 'place'].join('_');
    value.tasks[0].instruction.text = `Use ${foreignOrderTool} only.`;
    value.tasks[0].model = 'efficient';
    writeJson(join(evidenceDir, 'automations.json'), value);
  }, 'not pinned to the available approved order model');

  expectGap('config cannot restore the historical competition account', () => {
    const value = structuredClone(schedule);
    value.paper_account.account_id = '5829941';
    writeJson(join(fixture, 'config/schedule.json'), value);
  }, 'must pin SIMULATE account 2037813/type 1/market 100');

  expectGap('broker attestation rejects the historical competition account type', () => {
    const value = structuredClone(baseline.accounts);
    value.data.accounts[0].account_type = 2;
    writeJson(join(evidenceDir, 'accounts.json'), value);
  }, 'not type 1/market 100');

  expectGap('the futures market cannot replace the US securities market', () => {
    const value = structuredClone(baseline.accounts);
    value.data.accounts[0].market_id = 11;
    writeJson(join(evidenceDir, 'accounts.json'), value);
  }, 'not type 1/market 100');

  expectGap('direct reads cannot replace account enumeration', () => {
    const value = structuredClone(baseline.accounts);
    value.data.accounts = [];
    writeJson(join(evidenceDir, 'accounts.json'), value);
  }, 'absent from sim_trade_account_list');

  expectGap('a stale completed heartbeat blocks entry readiness', () => {
    const value = JSON.parse(readFileSync(join(fixture, 'state/heartbeat.json'), 'utf8'));
    value.ts = stale;
    writeJson(join(fixture, 'state/heartbeat.json'), value);
  }, 'completed monitor heartbeat is 61s old');

  console.log(`\n${passed} readiness regression cases passed.`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
NODE
