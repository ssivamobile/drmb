#!/usr/bin/env bash
# Print what still stands between this working copy and a sanctioned local MCP paper run.
# The broker is never called here: readiness is evaluated from saved MCP envelopes plus read-only local state.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
exec node --input-type=module - "$@" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const root = process.cwd();
const { heartbeatProblems, openPositionsOf, workingOrdersOf } = await import(
  pathToFileURL(path.resolve(root, 'scripts/monitor_tick.mjs')).href
);
const args = process.argv.slice(2);
const gaps = [];
const notes = [];
const passes = [];
const flag = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] ?? fallback : fallback;
};
const orderModelKey = flag('order-model', 'dfmodel');
const researchModelKey = flag('research-model', 'efficient');
const explicitEvidence = flag('evidence', '');
const asOfArg = flag('as-of', '');
const asOf = Date.parse(asOfArg || new Date().toISOString());
if (!Number.isFinite(asOf)) {
  console.error('check_day1_readiness: --as-of must be an ISO timestamp');
  process.exit(2);
}
const gap = (scope, message) => gaps.push({ scope, message });
const note = (message) => notes.push(message);
const pass = (message) => passes.push(message);
const unique = (values) => [...new Set(values)];
const readJson = (file, label, required = true) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (required) gap('local', `${label} is missing or invalid: ${file}`);
    return null;
  }
};
const yamlJson = (file) => {
  const result = spawnSync('ruby', ['-rjson', '-ryaml', '-e',
    'print JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    gap('local', `could not parse ${file}: ${String(result.stderr || result.error).trim().split('\n')[0]}`);
    return null;
  }
  try { return JSON.parse(result.stdout); } catch {
    gap('local', `could not parse ${file} as JSON`);
    return null;
  }
};
const envelopeOk = (value) => value && Number(value.ret_code) === 0 && value.ret_msg === 'success';
const finiteNumber = (value) => (typeof value === 'number'
  || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
const etNow = new Date(asOf);
const etParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(etNow).reduce((out, part) => (out[part.type] = part.value, out), {});
const today = `${etParts.year}-${etParts.month}-${etParts.day}`;
const etClock = `${etParts.hour}:${etParts.minute}`;

const params = yamlJson('config/params.yaml');
const universeConfig = yamlJson('config/universe.yaml');
const schedule = readJson('config/schedule.json', 'config/schedule.json');
const pin = schedule?.paper_account;
if (pin?.account_id !== '2037813' || pin.account_kind !== 'SIMULATE' || Number(pin.account_type) !== 1 || pin.market_id !== 100) {
  gap('local', 'config/schedule.json must pin SIMULATE account 2037813/type 1/market 100; no other account is permitted');
}
const stateRepoPolicy = schedule?.state_repository;
if (stateRepoPolicy?.name !== 'drmb-state-2037813' || stateRepoPolicy.mount_path !== '/data/workspace/drmb-state-2037813') {
  gap('local', 'config/schedule.json must name the isolated drmb-state-2037813 state repository');
}
const heartbeatCeiling = Number(params?.execution?.heartbeat_max_age_seconds);
const entryWindow = params?.execution?.entry_window_et;
if (!Number.isInteger(heartbeatCeiling) || heartbeatCeiling <= 0
    || typeof entryWindow?.start !== 'string' || typeof entryWindow?.end !== 'string') {
  gap('local', 'config/params.yaml is missing valid execution heartbeat/entry-window settings');
}
const checkFreshness = (label, raw) => {
  const observedAt = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  const age = Number.isFinite(observedAt) ? Math.floor((asOf - observedAt) / 1000) : null;
  if (age !== null && age >= 0 && Number.isInteger(heartbeatCeiling) && heartbeatCeiling > 0
      && age <= heartbeatCeiling) {
    pass(`${label} evidence is ${age}s old (ceiling ${heartbeatCeiling}s)`);
    return true;
  }
  gap('local', `${label} evidence is ${age === null ? 'undated or invalid' : `${age}s old`}; ` +
    'recapture it in the same fresh read-only bundle before a run');
  return false;
};

let evidenceDir = explicitEvidence ? path.resolve(root, explicitEvidence) : '';
if (!evidenceDir) {
  const runDir = path.join(root, '.run');
  const candidates = fs.existsSync(runDir) ? fs.readdirSync(runDir)
    .filter((name) => !name.includes('selftest'))
    .map((name) => path.join(runDir, name, 'accounts.json'))
    .filter((file) => fs.existsSync(file))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
  evidenceDir = candidates[0] ? path.dirname(candidates[0]) : '';
}
const evidence = {};
for (const name of ['accounts', 'funds', 'positions', 'orders', 'market', 'trading_days',
  'model-catalog', 'automations', 'connector', 'tick_started']) {
  evidence[name] = evidenceDir && fs.existsSync(path.join(evidenceDir, `${name}.txt`))
    ? fs.readFileSync(path.join(evidenceDir, `${name}.txt`), 'utf8').trim()
    : evidenceDir && fs.existsSync(path.join(evidenceDir, `${name}.json`))
      ? readJson(path.join(evidenceDir, `${name}.json`), `${name}.json`)
      : null;
}
if (!evidenceDir || !evidence.accounts) {
  gap('local', 'no saved MCP evidence bundle contains accounts.json; capture a fresh read-only bundle first');
}

const window = params?.meta?.challenge_window;
if (window) {
  note(`today is ${today} ET; the historical competition window is ${window.start}..${window.end}. ` +
    'Post-window work remains paper-only and does not rewrite the closeout.');
}

const modelCatalogFresh = checkFreshness('model-catalog', evidence['model-catalog']?.fetched_at_utc);
const automationsFresh = checkFreshness('automation inventory', evidence.automations?.observed_at_utc);
const connectorFresh = evidence.connector
  ? checkFreshness('connector inventory', evidence.connector.observed_at_utc)
  : false;
if (evidence.connector) {
  const connector = evidence.connector;
  if (connectorFresh && connector.enabled === true && connector.status === 'ready') {
    pass(`Moomoo connector ${connector.serverId ?? connector.serverName ?? ''} is enabled and ready`);
  } else {
    gap('external', 'the Moomoo MCP connector is not ready or its inventory is stale; repair its authorization in Qoder Settings');
  }
} else {
  note('connector metadata was not supplied; successful saved MCP envelopes are the transport evidence.');
}

const accounts = envelopeOk(evidence.accounts) ? evidence.accounts.data?.accounts : null;
let accountAttested = false;
if (!Array.isArray(accounts)) {
  gap('external', 'sim_trade_account_list did not return a successful accounts array');
} else {
  const row = accounts.find((account) => String(account?.account_id) === String(pin?.account_id));
  if (!row) {
    gap('external', `SIMULATE account ${pin?.account_id} is absent from sim_trade_account_list ` +
      `(${accounts.length} other account(s) returned); direct reads cannot replace this attestation. ` +
      'Ask Moomoo/platform support to restore or explain the omission; never substitute another account.');
  } else if (Number(row.account_type) !== Number(pin?.account_type) || Number(row.market_id) !== Number(pin?.market_id)) {
    gap('external', `SIMULATE account ${pin?.account_id} has type ${row.account_type}/market ${row.market_id}, ` +
      `not type ${pin?.account_type}/market ${pin?.market_id}; stop and reconcile the pin with Moomoo.`);
  } else {
    accountAttested = true;
    pass(`SIMULATE account ${pin?.account_id} is enumerated as type ${pin?.account_type}/market ${pin?.market_id}`);
  }
}

const funds = envelopeOk(evidence.funds) ? evidence.funds.data : null;
const positionRows = envelopeOk(evidence.positions) ? evidence.positions.data?.positions : null;
const positions = Array.isArray(positionRows) ? openPositionsOf(positionRows) : null;
const orders = envelopeOk(evidence.orders) ? evidence.orders.data?.orders : null;
const workingOrders = Array.isArray(orders) ? workingOrdersOf(orders) : null;
const fundsShapeOk = funds && finiteNumber(funds.balance) && finiteNumber(funds.total_asset);
const invalidPositionRows = Array.isArray(positionRows) ? positionRows.filter((row) =>
  !row || !finiteNumber(row.qty) || !finiteNumber(row.mv)) : [];
if (!fundsShapeOk || !Array.isArray(positions) || !Array.isArray(orders)) {
  gap('external', 'one or more pinned cash/position/order-history reads failed or changed shape');
} else {
  pass(`pinned reads succeeded: cash ${funds.balance}, equity ${funds.total_asset}, ` +
    `${positions.length} open position(s), ${orders.length} history row(s)`);
  if (invalidPositionRows.length) {
    gap('external', `${invalidPositionRows.length} position row(s) have unreadable quantity or market value`);
  }
  if (evidence.orders.pagination?.has_more !== false) {
    gap('external', 'order history does not explicitly prove pagination is complete; fetch every page and retain has_more=false');
  }
  if (workingOrders.length) {
    gap('local', `${workingOrders.length} working or indeterminate order(s) remain; reconcile them before any new entry`);
  }
}

const budget = readJson('state/budget.json', 'state/budget.json');
if (fs.existsSync('state/PAUSE')) {
  gap('operator', 'state/PAUSE exists: opens are blocked until the operator closes the incident');
}
if (budget) {
  if (String(budget.account_id) !== String(pin?.account_id) || budget.account_kind !== 'SIMULATE') {
    gap('local', 'state/budget.json does not match the pinned SIMULATE account');
  }
  if (budget.kill_switch !== false) {
    gap('operator', `kill_switch is ${String(budget.kill_switch)} in state/budget.json, not false; only the operator may release it`);
  } else {
    pass('kill_switch is false; this check did not change it');
  }
  if (budget.date !== today) {
    gap('local', `state/budget.json is dated ${budget.date}, not ${today}; a completed monitor tick must roll it from broker evidence`);
  }
  const budgetMarkAt = Date.parse(budget.as_of);
  const budgetAge = Number.isFinite(budgetMarkAt) ? Math.floor((asOf - budgetMarkAt) / 1000) : null;
  if (budgetAge !== null && budgetAge >= 0 && Number.isInteger(heartbeatCeiling) && heartbeatCeiling > 0
      && budgetAge <= heartbeatCeiling) {
    pass(`budget broker mark is ${budgetAge}s old (readiness ceiling ${heartbeatCeiling}s)`);
  } else {
    gap('local', `state/budget.json as_of is ${budgetAge === null ? 'missing or invalid' : `${budgetAge}s old`}; ` +
      'a completed monitor tick must re-mark it from broker evidence');
  }
  if (fundsShapeOk && Array.isArray(positions)) {
    const matches = Number(budget.cash) === Number(funds.balance)
      && Number(budget.equity) === Number(funds.total_asset)
      && Number(budget.positions_open) === positions.length;
    if (matches) pass('budget cash/equity/position count agrees with the saved broker reads');
    else gap('local', 'state/budget.json disagrees with broker cash/equity/position count; reconcile through monitor_tick.mjs');
  }
}

const heartbeat = readJson('state/heartbeat.json', 'state/heartbeat.json');
const heartbeatSchema = readJson('schema/heartbeat.schema.json', 'schema/heartbeat.schema.json');
let heartbeatFresh = false;
let heartbeatAge = null;
if (heartbeat) {
  const heartbeatTs = Date.parse(heartbeat.ts);
  heartbeatAge = Number.isFinite(heartbeatTs) ? Math.floor((asOf - heartbeatTs) / 1000) : null;
  const schemaProblems = heartbeatSchema ? heartbeatProblems(heartbeat, heartbeatSchema) : ['schema unavailable'];
  const shapeOk = schemaProblems.length === 0
    && String(heartbeat.account_id) === String(pin?.account_id);
  const positionCountMatches = Array.isArray(positions) && heartbeat.positions_checked === positions.length;
  heartbeatFresh = shapeOk && positionCountMatches && heartbeatAge !== null && heartbeatAge >= 0
    && Number.isInteger(heartbeatCeiling) && heartbeatCeiling > 0 && heartbeatAge <= heartbeatCeiling;
  if (heartbeatFresh) {
    pass(`completed monitor heartbeat is ${heartbeatAge}s old (ceiling ${heartbeatCeiling}s)`);
  } else {
    gap('local', `completed monitor heartbeat is ${heartbeatAge === null ? 'invalid' : `${heartbeatAge}s old`} ` +
      `or does not match the pinned account/current open-position count` +
      `${schemaProblems.length ? ` (${schemaProblems.join('; ')})` : ''}; only monitor_tick.mjs may publish it`);
  }
}

const models = Array.isArray(evidence['model-catalog']?.models) ? evidence['model-catalog'].models : [];
const modelByKey = new Map(models.map((model) => [model.modelKey, model]));
if (!modelCatalogFresh || evidence['model-catalog']?.state !== 'ready' || !models.length) {
  gap('external', 'the saved model catalog is stale, not ready, or empty; query the current account catalog again');
}
if (modelByKey.size !== models.length) gap('external', 'the saved model catalog contains duplicate model keys');
const orderModel = modelByKey.get(orderModelKey);
if (orderModel?.enabled === true) pass(`order model ${orderModelKey} is enabled`);
else gap('external', `order model ${orderModelKey} is unavailable (${orderModel?.unavailableReason ?? 'not listed'}); ` +
  'restore its entitlement or obtain explicit operator approval for a different order model. Never substitute silently.');
const researchModel = modelByKey.get(researchModelKey);
if (researchModel?.enabled === true) pass(`research/liveness model ${researchModelKey} is enabled`);
else gap('external', `research/liveness model ${researchModelKey} is unavailable (${researchModel?.unavailableReason ?? 'not listed'})`);

const configuredOrderVerbs = Array.isArray(schedule?.templates?.mcp_order_verbs)
  ? schedule.templates.mcp_order_verbs.filter((verb) => typeof verb === 'string').map((verb) => verb.toLowerCase())
  : [];
const configuredOrderVerbSet = new Set(configuredOrderVerbs);
const isOrderVerb = (token) => configuredOrderVerbSet.has(token.toLowerCase())
  || (/order/i.test(token) && /(?:input|cancel|modify|place|replace|confirm)/i.test(token));
const instructionUsesOrderVerb = (text) => (text.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []).some(isOrderVerb);
const rawTasks = Array.isArray(evidence.automations?.tasks) ? evidence.automations.tasks : [];
if (!automationsFresh || !rawTasks.length) {
  gap('local', 'no fresh local automation snapshot was supplied');
}
const tasks = rawTasks.map((task) => {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    gap('local', 'the automation snapshot contains an invalid task row');
    return { name: '(invalid task)', model: undefined, enabled: true, orderCapable: true, instructionText: '' };
  }
  const instructionText = typeof task.instruction?.text === 'string' ? task.instruction.text : '';
  const derivedOrderCapable = instructionUsesOrderVerb(instructionText);
  if (!instructionText.trim()) gap('local', `automation ${task.name ?? task.id ?? '(unnamed)'} has no instruction.text; capability cannot be classified`);
  if (typeof task.enabled !== 'boolean') gap('local', `automation ${task.name ?? task.id ?? '(unnamed)'} has no boolean enabled state`);
  if (typeof task.model !== 'string' || !task.model) gap('local', `automation ${task.name ?? task.id ?? '(unnamed)'} has no model key`);
  if (task.order_capable !== undefined && typeof task.order_capable !== 'boolean') {
    gap('local', `automation ${task.name ?? task.id ?? '(unnamed)'} has a non-boolean order_capable label`);
  } else if (typeof task.order_capable === 'boolean' && task.order_capable !== derivedOrderCapable) {
    gap('local', `automation ${task.name ?? task.id ?? '(unnamed)'} has an order_capable label that disagrees with its instruction; the instruction-derived classification wins`);
  }
  return {
    ...task,
    enabled: task.enabled !== false,
    orderCapable: derivedOrderCapable || task.order_capable === true,
    instructionText,
  };
});
if (tasks.length) {
  const enabledTasks = tasks.filter((task) => task.enabled);
  const enabledOrderTasks = enabledTasks.filter((task) => task.orderCapable);
  const enabledNonOrderTasks = enabledTasks.filter((task) => !task.orderCapable);
  const badEnabledModels = enabledTasks.filter((task) => modelByKey.get(task.model)?.enabled !== true);
  if (badEnabledModels.length) {
    gap('local', `enabled automation(s) use unavailable model(s): ${badEnabledModels.map((task) => task.name).join(', ')}`);
  } else {
    pass('every enabled local automation uses an enabled model');
  }
  const failedEnabledTasks = enabledTasks.filter((task) => task.lastRunStatus !== 'succeeded');
  if (failedEnabledTasks.length) {
    const details = failedEnabledTasks.map((task) => {
      let message = typeof task.lastError === 'string' ? task.lastError : '';
      try {
        const parsed = JSON.parse(message);
        if (typeof parsed?.message === 'string') message = parsed.message;
      } catch {}
      return `${task.name}: ${message || task.lastRunStatus || 'no completed run'}`;
    });
    gap('external', `enabled automation(s) lack a successful latest run: ${details.join('; ')}; ` +
      'repair the Qoder local runtime or task and observe a successful run before relying on it');
  } else {
    pass('every enabled local automation has a successful latest run');
  }
  const wrongNonOrderModels = enabledNonOrderTasks.filter((task) => task.model !== researchModelKey);
  if (wrongNonOrderModels.length) {
    gap('local', `enabled non-order automation(s) are not pinned to ${researchModelKey}: ${wrongNonOrderModels.map((task) => task.name).join(', ')}`);
  } else {
    pass(`every enabled non-order automation is pinned to ${researchModelKey}`);
  }
  for (const task of enabledOrderTasks) {
    if (task.model !== orderModelKey || orderModel?.enabled !== true) {
      gap('local', `enabled order-capable automation ${task.name} is not pinned to the available approved order model`);
    }
  }
  const orderPrerequisitesReady = accountAttested && orderModel?.enabled === true && modelCatalogFresh;
  if (!accountAttested && enabledOrderTasks.length) {
    gap('local', 'order-capable automation(s) are enabled while account attestation is not ready');
  } else if (!orderPrerequisitesReady && !enabledOrderTasks.length) {
    pass('all order-capable automations are disabled while account/model prerequisites are unresolved');
  }
  const monitorTasks = tasks.filter((task) => /position.*monitor|monitor.*position/i.test(String(task.name ?? '')));
  const entryTasks = tasks.filter((task) => /intraday|entry/i.test(String(task.name ?? '')));
  if (monitorTasks.length !== 1) {
    gap('local', `expected exactly one position-monitor automation, found ${monitorTasks.length}`);
  } else {
    const monitor = monitorTasks[0];
    if (!monitor.orderCapable) gap('local', 'the position-monitor automation has no order verbs in its instruction');
    if (!monitor.enabled && orderPrerequisitesReady) {
      gap('local', 'the position-monitor automation is disabled; enable it with the approved order model to publish completed heartbeats');
    } else if (!monitor.enabled) {
      note('the position-monitor automation is safely disabled until account/model prerequisites clear');
    }
  }
  if (entryTasks.length !== 1) {
    gap('local', `expected exactly one intraday entry automation, found ${entryTasks.length}`);
  } else {
    const entry = entryTasks[0];
    if (!entry.orderCapable) gap('local', 'the intraday entry automation has no order verbs in its instruction');
    if (entry.enabled && !heartbeatFresh) {
      gap('local', 'the intraday entry automation is enabled without a fresh completed-monitor heartbeat');
    }
    const entryPrerequisitesReady = orderPrerequisitesReady && heartbeatFresh;
    if (!entry.enabled && entryPrerequisitesReady) {
      gap('local', 'the intraday entry automation is disabled; enable it only after every external and gate prerequisite passes');
    } else if (!entry.enabled) {
      note('the intraday entry automation is safely disabled until account/model and completed-monitor prerequisites clear');
    }
  }
}

const marketRows = envelopeOk(evidence.market) ? evidence.market.data?.market_state_list : null;
const marketRow = Array.isArray(marketRows) ? marketRows.find((row) => row?.code === 'US.SPY') : null;
const marketState = marketRow?.market_state ?? 'UNKNOWN';
const tradingDay = envelopeOk(evidence.trading_days)
  ? evidence.trading_days.data?.trading_days?.find((day) => day.time === today)
  : null;
if (!Array.isArray(marketRows) || !marketRow || !tradingDay) {
  gap('external', 'saved market-state or trading-day evidence is missing for US.SPY/today; another market row is not a substitute');
} else if (['MORNING', 'AFTERNOON'].includes(marketState)
    && String(marketRow.time_date) !== today.replaceAll('-', '')) {
  gap('external', `regular-session market-state evidence is for ${marketRow.time_date}, not ${today.replaceAll('-', '')}`);
} else if (tradingDay.trade_date_type !== 'WHOLE' && tradingDay.trade_date_type !== 'HALF') {
  gap('wait', `today is a ${tradingDay.trade_date_type} trading day; do not assume a full session`);
} else if (!['MORNING', 'AFTERNOON'].includes(marketState)) {
  gap('wait', `market state is ${marketState}; wait for a regular trading session`);
} else if (!entryWindow || etClock < entryWindow.start || etClock > entryWindow.end) {
  gap('wait', `current ET time ${etClock} is outside the configured entry window ${entryWindow.start}..${entryWindow.end}`);
} else {
  pass(`market is ${marketState}, today is ${tradingDay.trade_date_type}, ET time ${etClock} is inside the entry window`);
}

const universe = readJson('state/universe.json', 'state/universe.json');
const sectorMapPath = 'config/members/sector_map.json';
const sectorMap = fs.existsSync(sectorMapPath)
  ? readJson(sectorMapPath, sectorMapPath)
  : null;
const floor = Number(universeConfig?.fallback_if_membership_files_missing?.if_plate_walk_yields_fewer_than);
if (!universe || !sectorMap) {
  gap('local', 'state/universe.json or config/members/sector_map.json is missing; rebuild both through the sanctioned universe builder');
} else {
  const names = Array.isArray(universe.names) ? universe.names : [];
  const symbols = names.map((name) => name?.symbol);
  const symbolSet = new Set(symbols);
  const entries = sectorMap.map && typeof sectorMap.map === 'object' && !Array.isArray(sectorMap.map)
    ? Object.entries(sectorMap.map)
    : [];
  const mapSymbols = new Set(entries.map(([symbol]) => symbol));
  const count = Number.isInteger(universe.count) ? universe.count : null;
  const stamp = String(universe.fetched_at ?? universe.refreshed_at ?? '');
  const mapStamp = String(sectorMap.generated_at ?? '');
  const walk = universe.walk;
  const mapWalk = sectorMap.walk;
  const fullWalk = walk && Number.isInteger(walk.plates_available) && walk.plates_available > 0
    && walk.plates_walked === walk.plates_available && walk.partial === false
    && Number.isInteger(walk.unreadable) && walk.unreadable === 0
    && Number.isInteger(walk.throttled_retries) && walk.throttled_retries >= 0
    && Number.isInteger(walk.final_pace_ms) && walk.final_pace_ms > 0
    && Number.isInteger(walk.page_limit) && walk.page_limit > 0;
  const sameWalk = fullWalk && mapWalk && isDeepStrictEqual(mapWalk, walk);
  const missingFromMap = [...symbolSet].filter((symbol) => !mapSymbols.has(symbol));
  const extraInMap = [...mapSymbols].filter((symbol) => !symbolSet.has(symbol));
  const allowedSectors = new Set(Object.keys(universeConfig?.etfs?.sector ?? {}));
  const unmapped = new Set(Array.isArray(sectorMap.unmapped_plates) ? sectorMap.unmapped_plates : []);
  const invalidSectors = entries.filter(([, sector]) => typeof sector !== 'string' || sector.trim() === ''
    || (!allowedSectors.has(sector) && (!sector.startsWith('UNCLASSIFIED:') || !unmapped.has(sector))));
  if (!Number.isFinite(floor) || count === null || count < floor) {
    gap('local', `universe has ${count ?? 'an invalid count'} names, below the configured floor ${floor}; halt entries and rebuild it`);
  } else if (count !== names.length || symbols.some((symbol) => typeof symbol !== 'string' || symbol === '')
      || symbolSet.size !== names.length) {
    gap('local', 'universe count/name rows are inconsistent or contain duplicate/invalid symbols; rebuild it');
  } else if (!fullWalk || !sameWalk) {
    gap('local', `universe walk is incomplete (${walk?.plates_walked}/${walk?.plates_available} plates, ` +
      `partial=${walk?.partial}, unreadable=${walk?.unreadable}) or its sector-map provenance differs; rebuild both artifacts`);
  } else if (!Number.isFinite(Date.parse(stamp)) || !Number.isFinite(Date.parse(mapStamp)) || stamp !== mapStamp) {
    gap('local', 'universe and sector-map timestamps are missing, invalid, or different; rebuild both artifacts together');
  } else if (stamp.slice(0, 10) !== today || Date.parse(stamp) > asOf) {
    gap('local', `universe was refreshed ${stamp || 'at an unknown date'}, not ${today} as of this check; rebuild current eligibility and sector data`);
  } else if (!entries.length || missingFromMap.length || extraInMap.length || invalidSectors.length) {
    gap('local', `sector map does not exactly cover the universe or contains invalid sector keys ` +
      `(${missingFromMap.length} missing, ${extraInMap.length} extra, ${invalidSectors.length} invalid); rebuild both artifacts`);
  } else {
    pass(`universe and sector map agree: ${count} unique names, ${walk.plates_walked}/${walk.plates_available} plates, ` +
      `zero unreadable, matching provenance ${stamp}`);
  }
  if (universe.floors_not_applied?.length) {
    note(`universe floors not applied: ${universe.floors_not_applied.join(', ')}; downstream gates must enforce them`);
  }
}

const stateRepo = fs.realpathSync('state');
const leaseRef = 'refs/heads/drmb-runtime-lease';
const leaseScratch = `refs/drmb-readiness-lease/${process.pid}-${Date.now()}`;
const git = (gitArgs) => spawnSync('git', ['-C', stateRepo, ...gitArgs], {
  encoding: 'utf8', timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
});
let leaseScratchCreated = false;
try {
  const remote = git(['ls-remote', '--exit-code', '--heads', 'origin', leaseRef]);
  if (remote.status === 2) {
    pass('remote execution lease is absent; no run currently holds it');
  } else if (remote.status === 0) {
    const fetched = git(['fetch', '--quiet', '--no-tags', 'origin', `${leaseRef}:${leaseScratch}`]);
    if (fetched.status !== 0) throw new Error('lease fetch failed');
    leaseScratchCreated = true;
    const oid = git(['rev-parse', leaseScratch]);
    const raw = git(['show', `${oid.stdout.trim()}:lease.json`]);
    const lease = JSON.parse(raw.stdout);
    if (lease.holder === null) pass('remote execution lease is released');
    else gap('wait', `EXECUTION_BUSY: run ${lease.holder} holds the execution lease; never expire or steal it`);
  } else {
    throw new Error(remote.stderr || `git exited ${remote.status}`);
  }
} catch (error) {
  gap('external', `execution-lease status could not be verified read-only: ${error.message}`);
} finally {
  if (leaseScratchCreated) git(['update-ref', '-d', leaseScratch]);
}

checkFreshness('broker evidence bundle', evidence.tick_started);

console.log(`\nReadiness at ${new Date(asOf).toISOString()} (${today} ${etClock} ET)`);
console.log(`Evidence: ${evidenceDir || 'none'}`);
for (const message of passes) console.log(`  ok   ${message}`);
if (notes.length) {
  console.log('\nNotes:');
  for (const message of notes) console.log(`  · ${message}`);
}
if (!gaps.length) {
  console.log('\nREADY — no readiness gap found. This is not an order authorization; the gate and operator still decide.');
  process.exit(0);
}
console.log(`\nNOT READY — ${gaps.length} gap(s):`);
for (const item of gaps) console.log(`  [${item.scope}] ${item.message}`);
const next = gaps[0];
console.log(`\nNEXT [${next.scope}]: ${next.message}`);
process.exit(1);
NODE
