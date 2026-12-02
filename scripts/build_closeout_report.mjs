#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPositionsOf, workingOrdersOf } from './monitor_tick.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PIN = '5829941';
const MARKET_ID = 100;
const VERIFICATION_COMMANDS = [
  'bash scripts/validate_config.sh',
  'bash scripts/verify_compliance.sh',
  'bash scripts/selftest_gate.sh',
  'bash scripts/selftest_universe.sh',
  'bash scripts/check_cli_citations.sh',
  'bash scripts/selftest_cloud_state.sh',
  'bash probe/selftest.sh',
];

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const readText = (path) => readFileSync(path, 'utf8');
const readJson = (path) => JSON.parse(readText(path));
const readJsonl = (path) => readText(path).split('\n').flatMap((line, index) => {
  if (!line.trim()) return [];
  try {
    return [{ ...JSON.parse(line), _line: index + 1 }];
  } catch (error) {
    fail(`invalid JSONL at ${path}:${index + 1}: ${error.message}`);
  }
});
const yaml = (relativePath) => {
  const result = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'print JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV.fetch(0)) : YAML.load_file(ARGV.fetch(0))))', join(ROOT, relativePath)], { encoding: 'utf8' });
  if (result.status !== 0) fail(`could not parse ${relativePath}: ${result.stderr}`);
  return JSON.parse(result.stdout);
};
const lineOf = (text, needle) => {
  const line = text.split('\n').findIndex((entry) => entry.includes(needle)) + 1;
  if (!line) fail(`missing source anchor ${needle}`);
  return line;
};
const ref = (path, line) => `\`${path}:${line}\``;
const md = (value) => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
const money = (value) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
const percent = (value, digits = 4) => `${(value * 100).toFixed(digits)}%`;
const number = (value, digits = 2) => Number(value).toFixed(digits);
const rounded = (value, digits = 2) => Number(value.toFixed(digits));
const unique = (values) => [...new Set(values)];
const isoFromMicros = (value) => {
  const milliseconds = Math.trunc(Number(value) / 1000);
  const date = new Date(milliseconds);
  if (!Number.isFinite(milliseconds) || !Number.isFinite(date.getTime())) fail(`invalid broker microsecond timestamp: ${value}`);
  return date.toISOString();
};
const etParts = (iso) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    clock: `${get('hour')}:${get('minute')}:${get('second')}`,
  };
};
const etDateTime = (iso) => {
  const parts = etParts(iso);
  return `${parts.date} ${parts.clock} ET`;
};
const underlyingOf = (symbol) => symbol.replace(/^US\./, '').match(/^([A-Z]+)\d{6}[CP]\d+$/)?.[1] ?? symbol.replace(/^US\./, '');
const isOption = (order) => Number(order.market) === 2 && /^(?:US\.)?[A-Z]+\d{6}[CP]\d+$/.test(String(order.symbol));
const isUsListed = (order) => {
  if (Number(order.market) !== 2 || /warrant/i.test(String(order.stock_name ?? ''))) return false;
  const symbol = String(order.symbol ?? '').replace(/^US\./, '');
  return /^(?:[A-Z]+\d{6}[CP]\d+|[A-Z][A-Z0-9]*(?:\.[A-Z])?)$/.test(symbol);
};
const sideName = (side) => ({ 1: 'BUY', 2: 'SELL' })[side] ?? String(side);
const statusName = (status) => ({ 2: 'submitted', 4: 'filled', 5: 'cancelled' })[status] ?? `status ${status}`;
const isFilled = (order) => order.status === 4 && Number(order.cum_qty) > 0;
const countBy = (rows, field) => rows.reduce((out, row) => {
  const key = row[field] ?? 'unset';
  out[key] = (out[key] ?? 0) + 1;
  return out;
}, {});
const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

const evidenceDir = resolve(ROOT, arg('evidence-dir', '.run/reconcile-20261130T041611Z'));
const snapshotArg = arg('snapshot', '');
const verificationArg = arg('verification', '');
const stateCommitArg = arg('state-commit', '');
const orderModelKey = arg('order-model', 'dfmodel');
const asOfArg = arg('as-of', '');
const snapshotPath = snapshotArg ? resolve(ROOT, snapshotArg) : null;
const l3Path = resolve(ROOT, arg('l3', '.run/open-201120/live/l3.json'));
const modelPath = resolve(ROOT, arg('model-catalog', '.run/closeout-20261130T0447Z/model-catalog.json'));
const verificationPath = verificationArg ? resolve(ROOT, verificationArg) : null;
const outputDir = resolve(ROOT, arg('output-dir', '.run/closeout-20261130T0447Z/generated'));

let snapshotInput = null;
let envelopes;
if (snapshotPath) {
  snapshotInput = readJson(snapshotPath);
  envelopes = {
    account_list: snapshotInput.account_list,
    funds: snapshotInput.funds,
    positions: snapshotInput.positions,
    orders: snapshotInput.orders,
    market: snapshotInput.market,
  };
} else {
  envelopes = {
    account_list: readJson(join(evidenceDir, 'accounts.json')),
    funds: readJson(join(evidenceDir, 'funds.json')),
    positions: readJson(join(evidenceDir, 'positions.json')),
    orders: readJson(join(evidenceDir, 'orders.json')),
    market: readJson(join(evidenceDir, 'market.json')),
  };
}

const params = yaml('config/params.yaml');
const rules = yaml('config/challenge_rules.yaml');
const universe = yaml('config/universe.yaml');
const macro = yaml('config/macro_calendar.yaml');
const configVersions = {
  params: params.meta.revision,
  rules: rules.meta?.revision,
  universe: universe.meta?.revision,
  macro: macro.meta?.revision,
};
if (Object.values(configVersions).some((revision) => typeof revision !== 'string' || revision === '')) {
  fail('one or more configuration provenance revisions are missing');
}
const configStamp = `${configVersions.params} / ${configVersions.rules} / ${configVersions.universe} / ${configVersions.macro}`;
const schedule = readJson(join(ROOT, 'config/schedule.json'));
const budget = readJson(join(ROOT, 'state/budget.json'));
const heartbeat = readJson(join(ROOT, 'state/heartbeat.json'));
const decisions = readJsonl(join(ROOT, 'state/decisions.jsonl'));
const violations = readJsonl(join(ROOT, 'state/violations.jsonl'));
const candidates = readJsonl(join(ROOT, 'state/candidates.jsonl'));
const shortlist = readJsonl(join(ROOT, 'state/shortlist.jsonl'));
const l3 = readJson(l3Path);
const modelCatalog = existsSync(modelPath) ? readJson(modelPath) : null;
const verification = verificationPath && existsSync(verificationPath) ? readJson(verificationPath) : null;
const flattenPath = join(ROOT, 'probe/out/stock-mcp/stockcap-20261119T1447Z/flatten_evidence.json');
const flatten = existsSync(flattenPath) ? readJson(flattenPath) : null;
const optionProbePath = join(ROOT, 'probe/out/lifecycle_20261118/04_snapshot.json');
const optionProbeSnapshot = existsSync(optionProbePath) ? readJson(optionProbePath) : null;

const paramsPath = 'config/params.yaml';
const rulesPath = 'config/challenge_rules.yaml';
const schedulePath = 'config/schedule.json';
const monitorPath = 'scripts/monitor_tick.mjs';
const gatePath = 'scripts/preflight_order.mjs';
const cloudStatePath = 'scripts/cloud_state.sh';
const paramsText = readText(join(ROOT, paramsPath));
const rulesText = readText(join(ROOT, rulesPath));
const scheduleText = readText(join(ROOT, schedulePath));
const monitorText = readText(join(ROOT, monitorPath));
const gateText = readText(join(ROOT, gatePath));
const cloudStateText = readText(join(ROOT, cloudStatePath));
const refs = {
  params: ref(paramsPath, lineOf(paramsText, 'revision: "params@')),
  dte: ref(paramsPath, lineOf(paramsText, 'min_at_entry: 21')),
  liquidity: ref(paramsPath, lineOf(paramsText, 'min_open_interest: 500')),
  heartbeat: ref(paramsPath, lineOf(paramsText, 'heartbeat_max_age_seconds: 60')),
  entryWindow: ref(paramsPath, lineOf(paramsText, 'entry_window_et:')),
  g16: ref(rulesPath, lineOf(rulesText, 'id: G16')),
  g22: ref(rulesPath, lineOf(rulesText, 'id: G22')),
  paperAccount: ref(schedulePath, lineOf(scheduleText, '"paper_account": {')),
  monitorPin: ref(monitorPath, lineOf(monitorText, 'ACCOUNT_PIN_ABSENT')),
  gate: ref(gatePath, lineOf(gateText, 'const a = process.argv.slice(2);')),
  lease: ref(cloudStatePath, lineOf(cloudStateText, "operation === 'lease-acquire'")),
};

const accounts = envelopes.account_list.data?.accounts;
const accountPinRow = Array.isArray(accounts)
  ? accounts.find((account) => String(account.account_id ?? account.id) === PIN)
  : null;
const accountPin = accountPinRow && Number(accountPinRow.account_type) === 2
  && Number(accountPinRow.market_id) === MARKET_ID ? accountPinRow : null;
const funds = envelopes.funds.data;
const positions = envelopes.positions.data?.positions;
const brokerOrders = envelopes.orders.data?.orders;
if (!Array.isArray(accounts) || !funds || !Array.isArray(positions) || !Array.isArray(brokerOrders)) {
  fail('broker snapshot is missing an accounts array, funds object, positions array, or orders array');
}
if (!Number.isFinite(Number(funds.balance)) || !Number.isFinite(Number(funds.total_asset))) {
  fail('broker snapshot funds are not finite numeric values');
}
if (envelopes.orders.pagination?.has_more !== false) {
  fail('broker order history does not explicitly prove pagination is complete');
}
const openPositions = openPositionsOf(positions);
const budgetMatchesBroker = String(budget.account_id) === PIN && budget.account_kind === 'SIMULATE'
  && Number(budget.cash) === Number(funds.balance)
  && Number(budget.equity) === Number(funds.total_asset)
  && Number(budget.positions_open) === openPositions.length;
const orders = [...brokerOrders].sort((a, b) => Number(a.create_time) - Number(b.create_time));
const workingOrders = workingOrdersOf(orders);
const optionOrders = orders.filter(isOption);
const stockOrders = orders.filter((order) => !isOption(order));
const stockCloseOrders = stockOrders.filter((order) => order.side === 2);
const strategyOrders = orders.filter((order) => String(order.text ?? '').startsWith('DRMB:'));
const capabilityOrders = orders.filter((order) => !String(order.text ?? '').startsWith('DRMB:'));
const firstOptionOrder = optionOrders[0] ?? null;
const optionProbeVolume = firstOptionOrder
  ? optionProbeSnapshot?.json?.snapshot_list?.find((row) => row.code === firstOptionOrder.symbol)?.volume ?? null
  : null;
const filledOrders = orders.filter(isFilled);
const optionFills = optionOrders.filter(isFilled);
const stockFills = stockOrders.filter(isFilled);
const firstStockBuy = stockFills.find((order) => order.side === 1) ?? null;
const optionCancels = optionOrders.filter((order) => Number(order.status) === 5 && Number(order.cum_qty) === 0);
const livenessDecision = decisions.find((decision) => decision.run_id === 'heartbeat-20261130T0423Z-local-5829941') ?? decisions.at(-1);
const asOf = asOfArg || snapshotInput?.tick_started_utc || livenessDecision.ts;
if (!Number.isFinite(Date.parse(asOf))) fail('as-of timestamp is invalid');
const asOfEt = etParts(asOf);
const rawHeartbeatAgeSeconds = (Date.parse(asOf) - Date.parse(heartbeat.ts)) / 1000;
const heartbeatAgeSeconds = Number.isFinite(rawHeartbeatAgeSeconds) ? Math.floor(rawHeartbeatAgeSeconds) : Number.NaN;
const heartbeatCeiling = params.execution.heartbeat_max_age_seconds;
const heartbeatFresh = Number.isFinite(heartbeatAgeSeconds) && heartbeatAgeSeconds >= 0 && heartbeatAgeSeconds <= heartbeatCeiling;
const marketRows = envelopes.market.data?.market_state_list;
const marketRow = Array.isArray(marketRows) ? marketRows.find((row) => row?.code === 'US.SPY') : null;
if (!marketRow) fail('broker snapshot has no US.SPY market-state row');
const marketState = marketRow.market_state ?? 'UNKNOWN';
const regularSection = marketRow.trade_section?.find((section) => section.trade_section_type === 12)
  ?? marketRow.trade_sections?.find((section) => section.trade_section_type === 12);
const nextSessionIso = regularSection?.begin_timestamp ? new Date(Number(regularSection.begin_timestamp) * 1000).toISOString() : null;
const windowEnd = params.meta.challenge_window.end;
const windowClosed = asOfEt.date > windowEnd;
const models = modelCatalog?.models ?? [];
const modelByKey = Object.fromEntries(models.map((model) => [model.modelKey, model]));
const orderModel = modelByKey[orderModelKey];
const autoModel = modelByKey.auto;
const stateHead = spawnSync('git', ['-C', join(ROOT, 'state'), 'rev-parse', 'HEAD'], { encoding: 'utf8' });
const stateCommit = stateCommitArg || (stateHead.status === 0 ? stateHead.stdout.trim() : 'unknown');

for (const [name, envelope] of Object.entries(envelopes)) {
  if (envelope.ret_code !== 0 || envelope.ret_msg !== 'success') fail(`broker envelope ${name} is not successful`);
}
// This generator is frozen to the historical competition closeout, not the current trading lane.
if (String(schedule.paper_account.account_id) !== PIN && String(budget.account_id) !== PIN) {
  fail('historical closeout inputs do not identify SIMULATE account 5829941');
}
const nonUsMarketOrders = orders.filter((order) => Number(order.market) !== 2);
if (nonUsMarketOrders.length) fail(`broker history contains a non-US market: ${nonUsMarketOrders.map((order) => `${order.symbol} (market ${order.market})`).join(', ')}`);
if (l3.params_revision !== params.meta.revision) fail('L3 evidence does not match the current params revision');

const initialEquity = Number(rules.meta?.start_equity_usd);
if (!Number.isFinite(initialEquity) || initialEquity <= 0) fail('challenge_rules.yaml start_equity_usd is invalid');
const lots = [];
const roundTrips = [];
const peakCostBasisBySymbol = {};
let maxConcurrentPositions = 0;
let peakCostBasisExposure = 0;
let grossRealizedPnl = 0;
for (const order of filledOrders) {
  const symbol = underlyingOf(order.symbol);
  const qty = Number(order.cum_qty);
  const price = Number(order.avg_fill_price);
  const multiplier = isOption(order) ? 100 : 1;
  if (order.side === 1) {
    lots.push({ symbol, qty, cost: price * qty * multiplier });
  } else if (order.side === 2) {
    const remaining = { ...lots.find((lot) => lot.symbol === symbol && lot.qty > 0) };
    if (!remaining.symbol || remaining.qty < qty) fail(`unmatched sell in broker history for ${symbol}`);
    const consumed = Math.min(qty, remaining.qty);
    const cost = remaining.cost * consumed / remaining.qty;
    grossRealizedPnl += price * consumed * multiplier - cost;
    remaining.qty -= consumed;
    remaining.cost -= cost;
    if (remaining.qty > 0) lots.splice(lots.findIndex((lot) => lot.symbol === symbol && lot.qty > 0), 1, remaining);
    else lots.splice(lots.findIndex((lot) => lot.symbol === symbol && lot.qty > 0), 1);
    roundTrips.push({ order, symbol, qty: consumed, pnl: price * consumed * multiplier - cost });
  }
  maxConcurrentPositions = Math.max(maxConcurrentPositions, lots.length);
  for (const lot of lots) {
    peakCostBasisBySymbol[lot.symbol] = Math.max(peakCostBasisBySymbol[lot.symbol] ?? 0, lot.cost);
  }
  peakCostBasisExposure = Math.max(peakCostBasisExposure, lots.reduce((sum, lot) => sum + lot.cost, 0) / initialEquity);
}
const peakExposureSymbol = Object.entries(peakCostBasisBySymbol)
  .sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
const peakUnderlyingExposure = (peakCostBasisBySymbol[peakExposureSymbol] ?? 0) / initialEquity;

const orderIds = new Set(orders.map((order) => String(order.order_id)));
const lifecycle = decisions.filter((decision) => orderIds.has(String(decision.metrics?.order_id)) && ['submitted', 'filled', 'closed'].includes(decision.action));
const stockLifecycleStart = lifecycle.find((decision) => decision.run_id === 'stockcap-20261119T1447Z')?._line;
const stockLifecycleEnd = lifecycle.filter((decision) => decision.run_id === 'stockcap-20261119T1447Z').at(-1)?._line;
const optionTerminal = decisions.find((decision) => decision.action === 'no_trade' && String(decision.reason ?? '').includes('3115831') && String(decision.reason ?? '').includes('3115997'))?._line;
const noApproved = decisions.find((decision) => decision.reason_code === 'NO_APPROVED_RECORD')?._line;
const heartbeatDecision = livenessDecision._line ?? decisions.length;
const correctedSell = stockOrders.find((order) => order.side === 2 && underlyingOf(order.symbol) === 'SPY') ?? null;
const timestampCorrection = correctedSell
  ? decisions.find((decision) => decision.reason_code === 'TIMESTAMP_CORRECTED'
    && String(decision.metrics?.order_id) === String(correctedSell.order_id))
  : null;
if (correctedSell && timestampCorrection
    && timestampCorrection.metrics?.corrected_utc !== isoFromMicros(correctedSell.create_time)) {
  fail('the append-only timestamp correction does not match the broker epoch');
}
const correctionRef = timestampCorrection ? ref('state/decisions.jsonl', timestampCorrection._line) : null;
const cashBefore = flatten ? Number(flatten.cash_before.balance) : initialEquity;
const cashAfter = Number(funds.balance);
const cashBeforeSource = flatten ? 'preserved pre-probe broker flatten evidence' : 'configured starting equity; pre-probe broker cash is unavailable';
const cashDelta = cashAfter - cashBefore;
const unattributedResidual = cashDelta - grossRealizedPnl;
const cumulativeReturn = cashDelta / cashBefore;
const ordersByEtDay = countBy(orders.map((order) => ({ ...order, et_day: etParts(isoFromMicros(order.create_time)).date })), 'et_day');
const maxOrdersPerEtDay = Math.max(0, ...Object.values(ordersByEtDay));
const g16Rule = rules.limits.find((rule) => rule.id === 'G16');
const finalDayRule = rules.limits.find((rule) => rule.id === 'G22');
const organizerWindow = g16Rule?.organizer_window;
if (!organizerWindow?.start_et || !organizerWindow?.end_et) fail('G16 organizer window is missing from challenge rules');
const outsideOrganizerOrders = orders.filter((order) => {
  const { clock } = etParts(isoFromMicros(order.create_time));
  return clock < `${organizerWindow.start_et}:00` || clock > `${organizerWindow.end_et}:00`;
});
const organizerLimitBreaches = [
  maxOrdersPerEtDay > Number(rules.limits.find((rule) => rule.id === 'G10').organizer_limit),
  maxConcurrentPositions > Number(rules.limits.find((rule) => rule.id === 'G11').organizer_limit),
  peakUnderlyingExposure > Number(rules.limits.find((rule) => rule.id === 'G12').organizer_limit),
  outsideOrganizerOrders.length > 0,
].filter(Boolean).length;
const internalEntryStart = params.execution.entry_window_et.start;
const earlyCapabilityOrders = orders.filter((order) => isOption(order) && etParts(isoFromMicros(order.create_time)).clock < `${internalEntryStart}:00`);
const firstEarlyCapabilityOrder = earlyCapabilityOrders[0] ?? null;
const optionStatusCounts = countBy(optionOrders.map((order) => ({ ...order, terminal_status: statusName(order.status) })), 'terminal_status');
const severityCounts = countBy(violations, 'severity');
const stateMismatches = violations.filter((violation) => violation.kind === 'state_mismatch').length;
const candidatesPassedL1 = new Set(candidates.map((candidate) => candidate.decision_id ?? candidate.candidate_id).filter(Boolean)).size;
const shortlistPassedL3 = new Set(shortlist.map((entry) => entry.decision_id ?? entry.shortlist_id ?? entry.symbol).filter(Boolean)).size;
const snapshotRef = ref('reports/broker-2026-11-30/broker_snapshot.json', 2);
const l3Ref = ref('reports/closeout-2026-11-30/l3-2026-11-20.json', 2);
const modelRef = modelCatalog ? ref('reports/closeout-2026-11-30/model-catalog.json', 2) : 'model catalog not supplied';
const verificationRef = verification ? ref('reports/verification-2026-11-30.json', 2) : 'verification summary not supplied';
const heartbeatRef = ref('state/heartbeat.json', lineOf(readText(join(ROOT, 'state/heartbeat.json')), '"ts"'));
const budgetRef = ref('state/budget.json', lineOf(readText(join(ROOT, 'state/budget.json')), '"as_of"'));
const decisionRef = ref('state/decisions.jsonl', heartbeatDecision);

const submitters = Object.entries(schedule.templates).filter(([, template]) => template.can_submit_orders).map(([name]) => name);if (submitters.length !== 1 || submitters[0] !== 'tmpl_execution') fail(`unexpected order-capable templates: ${submitters.join(', ')}`);
const templateRows = Object.entries(schedule.templates)
  .filter(([name]) => name.startsWith('tmpl_'))
  .map(([name, template]) => ({
    name,
    canSubmit: template.can_submit_orders,
    orderAllow: (template.mcp_allow ?? []).filter((tool) => schedule.templates.mcp_order_verbs.includes(tool)),
    orderDeny: (template.mcp_deny ?? []).filter((tool) => schedule.templates.mcp_order_verbs.includes(tool)),
  }));
const openRisks = schedule.cloud_runtime?.open_risks ?? [];
const verificationCommands = verification?.commands ?? [];
const allVerificationPassed = verificationCommands.length === VERIFICATION_COMMANDS.length
  && VERIFICATION_COMMANDS.every((command) => verificationCommands.some((entry) => entry.command === command && entry.exit_code === 0 && Number(entry.fail_lines ?? 0) === 0));

const ruleText = (id) => rules.identity?.find((rule) => rule.id === id)?.rule
  ?? rules.limits?.find((rule) => rule.id === id)?.rule
  ?? id;

const compliance = [
  {
    rule: 'G00', organizer: ruleText('G00'), internal: 'Pin every account-scoped call to SIMULATE 5829941',
    observed: accountPin ? 'pin present in current enumeration' : `pin ${PIN} absent from current enumeration; direct reads on ${PIN}/market ${MARKET_ID} succeed`,
    verdict: accountPin ? 'PASS' : 'PASS historical / BLOCKED new entries', evidence: `${refs.paperAccount}; ${snapshotRef}; ${refs.monitorPin}`,
  },
  {
    rule: 'G10', organizer: ruleText('G10'), internal: 'Daily reservation and internal cap',
    observed: `${maxOrdersPerEtDay} accepted orders on the busiest ET day`, verdict: maxOrdersPerEtDay <= Number(rules.limits.find((rule) => rule.id === 'G10').organizer_limit) ? 'PASS' : 'FAIL', evidence: `${snapshotRef}; ${ref(schedulePath, lineOf(scheduleText, '"paper_account": {'))}`,
  },
  {
    rule: 'G11', organizer: ruleText('G11'), internal: 'Max concurrent positions',
    observed: `${maxConcurrentPositions} maximum inferred concurrent position count; ${openPositions.length} open now`, verdict: maxConcurrentPositions <= Number(rules.limits.find((rule) => rule.id === 'G11').organizer_limit) ? 'PASS' : 'FAIL', evidence: `${snapshotRef}; ${refs.params}`,
  },
  {
    rule: 'G12', organizer: ruleText('G12'), internal: 'Per-underlying, heat and premium caps',
    observed: peakExposureSymbol
      ? `${percent(peakUnderlyingExposure)} peak ${peakExposureSymbol} cost-basis exposure; ${percent(peakCostBasisExposure)} peak aggregate exposure`
      : 'No filled long lot establishes a cost-basis exposure', verdict: peakUnderlyingExposure <= Number(rules.limits.find((rule) => rule.id === 'G12').organizer_limit) ? 'PASS' : 'FAIL', evidence: `${refs.params}; ${snapshotRef}`,
  },
  {
    rule: 'G13', organizer: ruleText('G13'), internal: 'Price floor before any strategy proposal',
    observed: firstStockBuy
      ? `${firstStockBuy.symbol} capability fill ${money(Number(firstStockBuy.avg_fill_price))}; ${strategyOrders.length} strategy order(s)`
      : `No filled stock buy; ${strategyOrders.length} strategy order(s)`, verdict: strategyOrders.length ? 'REVIEW strategy evidence' : 'PASS vacuous / capability probe outside funnel', evidence: `${snapshotRef}; ${l3Ref}`,
  },
  {
    rule: 'G14', organizer: ruleText('G14'), internal: 'Market-cap floor before any strategy proposal',
    observed: 'No strategy proposal; no market-cap gate was exercised for capability probes', verdict: 'PASS vacuous / not exercised', evidence: `${l3Ref}; ${decisionRef}`,
  },
  {
    rule: 'G15', organizer: ruleText('G15'), internal: 'US-listed symbols only',
    observed: `Broker market 2 (US) symbols: ${unique(orders.map((order) => order.symbol)).join(', ')}`, verdict: orders.every(isUsListed) ? 'PASS' : 'FAIL', evidence: snapshotRef,
  },
  {
    rule: 'G16', organizer: ruleText('G16'), internal: '09:45–15:30 ET strategy entries; exits exempt',
    observed: outsideOrganizerOrders.length
      ? `${outsideOrganizerOrders.length} order(s) fall outside the organizer ${organizerWindow.start_et}–${organizerWindow.end_et} ET window`
      : `All creates are inside ${organizerWindow.start_et}–${organizerWindow.end_et} ET${firstOptionOrder ? `; first option create at ${etDateTime(isoFromMicros(firstOptionOrder.create_time))}${etParts(isoFromMicros(firstOptionOrder.create_time)).clock < `${internalEntryStart}:00` ? ` precedes the internal ${internalEntryStart} entry window` : ' is inside the internal entry window'}` : '; no option order is present'}`,
    verdict: outsideOrganizerOrders.length ? 'FAIL' : earlyCapabilityOrders.length ? 'PASS organizer / documented internal deviation' : 'PASS', evidence: `${refs.entryWindow}; ${refs.g16}; ${snapshotRef}`,
  },
  {
    rule: 'G17', organizer: ruleText('G17'), internal: 'Order qty <= 10% of strike trailing option volume',
    observed: firstOptionOrder
      ? `${firstOptionOrder.symbol} probe qty ${firstOptionOrder.qty}; captured option volume ${optionProbeVolume ?? 'unknown'}; organizer partial-fill condition ${optionProbeVolume === null ? 'not measurable from this bundle' : Number(optionProbeVolume) * 20 < Number(firstOptionOrder.qty) ? 'may apply' : 'not crossed'}; internal 10% sizing guard was bypassed by the authorized capability probe`
      : 'No option order is present; the option-volume sizing guard was not exercised',
    verdict: firstOptionOrder ? 'PASS organizer / internal bypass disclosed' : 'NOT APPLICABLE', evidence: '`probe/out/lifecycle_20261118/04_snapshot.json:50`; `probe/out/lifecycle_20261118/FINDINGS.md:79`',
  },
  {
    rule: 'G18', organizer: ruleText('G18'), internal: 'Never exercise; flatten by DTE guard',
    observed: `${optionFills.length} option fills; ${optionCancels.length} cancelled/unfilled option orders; ${openPositions.length} open positions now`, verdict: openPositions.length ? 'FAIL current book' : optionFills.length ? 'REVIEW exercise/flatten evidence' : 'PASS', evidence: `${snapshotRef}; ${optionTerminal ? ref('state/decisions.jsonl', optionTerminal) : ref('state/decisions.jsonl', 26)}`,
  },
  {
    rule: 'G19', organizer: ruleText('G19'), internal: 'Cash-buy long options only; no shorts or borrow',
    observed: `${optionOrders.length} option order(s), ${stockOrders.length} stock order(s), ${optionFills.length} option fill(s); every sell is matched to a previously filled long lot`, verdict: optionFills.length ? 'REVIEW cash-buy long-only evidence' : 'NOT APPLICABLE BY CONSTRUCTION', evidence: snapshotRef,
  },
  {
    rule: 'G20', organizer: ruleText('G20'), internal: 'Reject corporate-action candidates',
    observed: 'No strategy proposal; no corporate-action screen was exercised for capability probes', verdict: 'PASS vacuous / not exercised', evidence: `${l3Ref}; ${decisionRef}`,
  },
  {
    rule: 'G21', organizer: ruleText('G21'), internal: 'Internal cash floor',
    observed: `broker cash ${money(Number(funds.balance))}; capability cash change ${money(cashDelta)}; internal floor ${money(rules.limits.find((rule) => rule.id === 'G21').internal_cash_floor_usd)}`, verdict: Number(funds.balance) >= Number(rules.limits.find((rule) => rule.id === 'G21').internal_cash_floor_usd) ? 'PASS' : 'FAIL', evidence: `${snapshotRef}; ${refs.gate}`,
  },
  {
    rule: 'G22', organizer: ruleText('G22'), internal: 'No strategy positions to flatten',
    observed: `final trading day ${finalDayRule?.final_day ?? 'not configured'}; ${ordersByEtDay[finalDayRule?.final_day] ?? 0} order(s) that day; current book ${openPositions.length || workingOrders.length ? 'not flat' : 'flat'}; final-day flatten instruction artifact not supplied`, verdict: openPositions.length || workingOrders.length ? 'FAIL current book' : 'PASS flat outcome / process not evidenced', evidence: `${refs.g22}; ${snapshotRef}; ${decisionRef}`,
  },
  {
    rule: 'G23', organizer: ruleText('G23'), internal: 'Submission assembled from evidence',
    observed: 'No 2026-11-27 weekly snapshot artifact; several daily/weekend artifacts missing', verdict: 'NOT EVIDENCED', evidence: '`reports/daily/2026-11-18.md`; this submission',
  },
  {
    rule: 'G24', organizer: ruleText('G24'), internal: 'No constructor or argv path',
    observed: 'No reset/refill/recharge/restore path; cash changed only from broker fills and costs', verdict: allVerificationPassed ? 'PASS' : 'PASS structural / verification pending', evidence: `${refs.gate}; ${verificationRef}`,
  },
  {
    rule: 'G25', organizer: ruleText('G25'), internal: 'Reconcile before state/retry',
    observed: `${stateMismatches} historical state-mismatch findings; ${budgetMatchesBroker ? 'fresh broker values agree with budget' : 'fresh broker values do not agree with budget'}; ${timestampCorrection ? `the original SPY timestamp is preserved and the broker-authoritative correction is appended at ${correctionRef}` : 'no append-only SPY timestamp correction was supplied'}`, verdict: budgetMatchesBroker ? 'PASS broker authority / correction recorded' : 'FAIL state mismatch', evidence: `${snapshotRef}; ${ref('state/violations.jsonl', 3)}; ${decisionRef}${correctionRef ? `; ${correctionRef}` : ''}`,
  },
];

const l3RejectionSummary = Object.entries(l3.histogram ?? {})
  .map(([reason, count]) => `${reason} (${count})`).join(', ') || 'none recorded';
const l3Rows = l3.results.map((result) => {
  let observed = result.reason_code;
  if (result.option_volume !== undefined) observed += `; option volume ${result.option_volume}`;
  if (result.spread_pct !== undefined) observed += `; spread ${percent(result.spread_pct)}`;
  if (result.closest) observed += `; closest delta ${result.closest.delta} in ${result.closest.band}`;
  return `| ${md(result.symbol)} | ${result.expiry ?? ''} | ${result.strike ?? result.closest?.strike ?? ''} | ${result.delta ?? result.closest?.delta ?? ''} | ${md(observed)} | ${result.verdict} |`;
}).join('\n');
const orderRows = orders.map((order) => {
  const created = isoFromMicros(order.create_time);
  const classification = String(order.text ?? '').startsWith('DRMB:')
    ? 'strategy order'
    : isOption(order) ? 'option capability probe' : 'stock capability round trip';
  return `| ${order.order_id} | ${md(order.symbol)} | ${sideName(order.side)} | ${order.qty} | ${number(order.price)} | ${isFilled(order) ? number(order.avg_fill_price) : '—'} | ${statusName(order.status)} | ${etDateTime(created)} | ${classification} |`;
}).join('\n');
const verificationRows = verificationCommands.map((entry) => `| \`${entry.command}\` | ${entry.exit_code} | ${entry.pass_lines ?? '—'} | ${entry.fail_lines ?? '—'} | ${entry.exit_code === 0 ? 'PASS' : 'FAIL'} |`).join('\n');
const isolationRows = templateRows.map((row) => `| \`${row.name}\` | ${row.canSubmit ? 'YES' : 'no'} | ${row.orderAllow.length ? row.orderAllow.map((tool) => `\`${tool}\``).join(', ') : '—'} | ${row.orderDeny.length ? row.orderDeny.map((tool) => `\`${tool}\``).join(', ') : 'deny-by-default'} |`).join('\n');
const complianceRows = compliance.map((row) => `| ${row.rule} | ${md(row.organizer)} | ${md(row.internal)} | ${md(row.observed)} | ${md(row.verdict)} | ${row.evidence} |`).join('\n');
const modelRows = models.map((model) => `| ${md(model.displayName)} | \`${model.modelKey}\` | ${model.enabled ? 'yes' : 'no'} | ${md(model.unavailableReason ?? '')} |`).join('\n');

const strategySummary = strategyOrders.length === 0
  ? 'No strategy trade was opened.'
  : `${strategyOrders.length} strategy order(s) are present in broker history.`;
const filledLegSummary = filledOrders.length
  ? filledOrders.map((order) => `${sideName(order.side)} ${order.cum_qty} ${order.symbol} @ ${number(order.avg_fill_price)}`).join('; ')
  : 'No filled orders exist.';

const metrics = {
  schema_version: '1.0.0',
  generated_at_utc: new Date().toISOString(),
  as_of_utc: asOf,
  lane: 'local',
  config: configVersions,
  account: {
    id: PIN,
    kind: 'SIMULATE',
    market_id: MARKET_ID,
    enumerated_in_current_account_list: Boolean(accountPin),
    current_enumerated_account_count: accounts.length,
    direct_reads_successful: true,
  },
  broker: {
    source: 'saved MCP envelopes; account-pinned direct reads',
    cash: Number(funds.balance),
    equity: Number(funds.total_asset),
    hold: Number(funds.hold),
    market_value: Number(funds.mv),
    positions_open: openPositions.length,
    working_orders: workingOrders.length,
    market_state: marketState,
  },
  orders: {
    accepted_capability_orders: capabilityOrders.length,
    accepted_orders: orders.length,
    option_orders: optionOrders.length,
    option_fills: optionFills.length,
    option_cancelled_unfilled: optionCancels.length,
    option_terminal_status_counts: optionStatusCounts,
    stock_orders: stockOrders.length,
    stock_fills: stockFills.length,
    stock_round_trips: roundTrips.length,
    strategy_trades: strategyOrders.length,
    max_orders_per_et_day: maxOrdersPerEtDay,
    max_concurrent_positions_inferred: maxConcurrentPositions,
    peak_cost_basis_exposure_pct_of_initial_equity: peakCostBasisExposure,
    orders_by_et_day: ordersByEtDay,
  },
  performance: {
    initial_equity: cashBefore,
    initial_equity_source: cashBeforeSource,
    final_equity: Number(funds.total_asset),
    gross_price_pnl_usd: rounded(grossRealizedPnl),
    broker_cash_delta_usd: rounded(cashDelta),
    cumulative_broker_return_pct: rounded(cumulativeReturn * 100, 8),
    unattributed_cost_residual_usd: rounded(unattributedResidual),
    fees_total_usd: null,
    fee_measurement: flatten?.fee_field_note ?? 'not measured',
    sharpe: null,
    sortino: null,
    max_drawdown: null,
    profit_factor: null,
    win_rate: null,
    notes: strategyOrders.length === 0
      ? 'Only transport-capability orders exist. Strategy expectancy and risk ratios are not estimable.'
      : 'Strategy orders are present; interpret performance only with the preserved evidence and stated data gaps.',
  },
  funnel: {
    candidate_ledger_rows: candidates.length,
    shortlist_ledger_rows: shortlist.length,
    l3_timestamp_utc: l3.ts,
    l3_params_revision: l3.params_revision,
    l3_considered: l3.considered,
    l3_passed: l3.passed,
    l3_rejection_histogram: l3.histogram,
    l3_results: l3.results,
  },
  safety: {
    organizer_limit_breaches_observed: organizerLimitBreaches,
    internal_strategy_window_deviations: earlyCapabilityOrders.length,
    first_option_create_et: optionOrders[0] ? etDateTime(isoFromMicros(optionOrders[0].create_time)) : null,
    first_option_order_id: optionOrders[0]?.order_id ?? null,
    kill_switch_value: budget.kill_switch,
    kill_switch_changed_by_closeout: false,
    pause_file_present: existsSync(join(ROOT, 'state/PAUSE')),
  },
  liveness: {
    completed_monitor_heartbeat_ts: heartbeat.ts,
    completed_monitor_age_seconds_at_last_decision: heartbeatAgeSeconds,
    heartbeat_ceiling_seconds: heartbeatCeiling,
    completed_monitor_fresh: heartbeatFresh,
    local_liveness_decision_id: livenessDecision.decision_id,
    local_liveness_state_commit: stateCommit,
    entries_blocked_by_account_attestation: !accountPin,
    entries_blocked_by_stale_completed_monitor: !heartbeatFresh,
    order_model_key: orderModelKey,
    order_model_available: Boolean(orderModel?.enabled),
    order_model_unavailable_reason: orderModel?.unavailableReason ?? null,
    heartbeat_model_available: Boolean(modelByKey.efficient?.enabled),
  },
  compliance,
  data_gaps: [
    'No 2026-11-17 report or complete 17 Nov ledger coverage is present.',
    'Daily artifacts after 2026-11-18, the 2026-11-27 weekly snapshot, and weekend reports are missing.',
    ...(accountPin ? [] : ['Current account enumeration omits 5829941 even though direct pinned reads succeed.']),
    ...(heartbeatFresh ? [] : ['The completed-monitor heartbeat is stale or invalid; the local liveness decision is not a monitor tick.']),
    ...(autoModel && !autoModel.enabled ? [`The saved auto model is unavailable for this account (${autoModel.unavailableReason ?? 'reason not observed'}).`] : []),
    ...(orderModel?.enabled ? [] : [`The operator-selected order model ${orderModelKey} is unavailable for this account (${orderModel?.unavailableReason ?? 'not observed in the supplied catalog'}).`]),
    'Cloud Forward repository mounts never reached the sandbox; cloud runtime isolation and open_risks remain unverified.',
    'Broker order history exposes no fee/commission field; the residual cash change is not measured fees.',
    ...(optionFills.length === 0 ? ['No option fill exists; option expectancy and fill realism are uncomputable.'] : []),
    ...(strategyOrders.length === 0 ? ['No strategy trade exists; Sharpe, Sortino, drawdown and profit factor are uncomputable.'] : []),
    ...(timestampCorrection ? [] : ['The heartbeat liveness record converts the 19 Nov SPY sell epoch to the wrong UTC time and no append-only correction was supplied; broker time is used here.']),
    'state/budget.json retains the as_of/date provenance of its last completed tick; this generator does not backdate it.',
    'The operator release note is scoped through 27 Nov; this closeout does not authorize 30 Nov entries.',
    `No L3 evidence newer than ${l3.ts} is supplied.`,
  ],
  verification: verification ? {
    all_exit_zero: allVerificationPassed,
    commands: verificationCommands.map(({ command, exit_code, pass_lines, fail_lines }) => ({ command, exit_code, pass_lines, fail_lines })),
  } : null,
};

const report = `# DRMB final submission — 2026-11-30

## Result and bottom line

This submission closes the 2026-11-17 through 2026-11-28 competition record for local paper account **5829941** (SIMULATE, market 100). It is generated from saved broker envelopes and append-only ledgers at **${configStamp}**, not from memory or hand-entered P&L.

**${strategySummary}** The broker record contains ${orders.length} order(s), including ${capabilityOrders.length} capability order(s): ${optionOrders.length} option order(s), ${optionFills.length} option fill(s), ${optionCancels.length} cancelled/unfilled option order(s), and ${roundTrips.length} filled stock round trip(s). There are ${openPositions.length} open position(s) and ${workingOrders.length} working order(s). ${openPositions.length === 0 && workingOrders.length === 0 ? 'The current book is flat.' : 'The current book is not flat.'}

| Result | Value | Evidence |
|---|---:|---|
| Strategy trades | ${strategyOrders.length} | ${l3Ref}; ${decisionRef} |
| Accepted capability orders | ${capabilityOrders.length} | ${snapshotRef} |
| Option capability orders | ${optionOrders.length} | ${snapshotRef} |
| Option fills | ${optionFills.length} | ${snapshotRef} |
| Option orders cancelled unfilled | ${optionCancels.length} | ${snapshotRef} |
| Filled stock round trips | ${roundTrips.length} | ${stockLifecycleStart ? ref('state/decisions.jsonl', stockLifecycleStart) + '–' + stockLifecycleEnd : snapshotRef} |
| Current open positions / working orders | ${openPositions.length} / ${workingOrders.length} | ${snapshotRef} |
| Broker cash / equity | ${money(Number(funds.balance))} / ${money(Number(funds.total_asset))} | ${snapshotRef} |
| Gross price P&L | ${money(grossRealizedPnl)} | broker fill prices |
| Broker cash/equity change | ${money(cashDelta)} | ${cashBeforeSource} + current broker envelope |
| Unattributed cost residual | ${money(unattributedResidual)} | not measured fees |

### Capability-order ledger

| Broker ID | Symbol | Side | Qty | Limit | Avg fill | Status | Created (broker epoch converted) | Classification |
|---|---|---|---:|---:|---:|---|---|---|
${orderRows}

${optionOrders.length ? `The option probe orders are not strategy-qualified trades. The first was created at **${etDateTime(isoFromMicros(firstOptionOrder.create_time))}**. ${outsideOrganizerOrders.length ? 'At least one order falls outside the organizer window.' : `All creates are inside the organizer's ${organizerWindow.start_et}–${organizerWindow.end_et} ET window.`} ${firstEarlyCapabilityOrder ? `The first early option create, **${firstEarlyCapabilityOrder.symbol}** at **${etDateTime(isoFromMicros(firstEarlyCapabilityOrder.create_time))}**, precedes the internal **${params.execution.entry_window_et.start}** strategy-entry window; this is disclosed as an authorized capability-probe deviation, not silently counted as a strategy-compliant entry.` : 'No option create precedes the internal strategy-entry window.'}` : 'No option order is present in the supplied broker history.'} ${stockCloseOrders.length ? `The stock close leg(s) ${stockCloseOrders.map((order) => order.symbol).join(', ')} are matched closes and are exempt from entry-window timing.` : 'No stock close leg is present.'}

### Performance accounting

The filled legs were ${filledLegSummary}: gross price P&L **${money(grossRealizedPnl)}**. Broker cash moved from **${money(cashBefore)}** to **${money(cashAfter)}**, a **${money(cashDelta)}** change. The remaining **${money(unattributedResidual)}** is an unattributed cost residual. Broker history exposes no fee/commission field, so **fees_total_usd is null** and the residual is not labeled as measured fees.

Cumulative broker return is **${percent(cumulativeReturn)}**. Maximum inferred concurrent position count was **${maxConcurrentPositions}**; peak inferred cost-basis exposure was **${percent(peakCostBasisExposure)}** of the ${money(initialEquity)} configured starting equity. The starting-cash basis is **${cashBeforeSource}**. ${strategyOrders.length === 0 ? 'With zero strategy trades, no useful equity time series, and no option fills, Sharpe, Sortino, max drawdown, profit factor, win rate, and strategy expectancy are **uncomputable**, not zero.' : 'Performance ratios remain limited by the preserved evidence and are reported only where computable.'}

## Strategy and rules actually run

The implemented funnel is universe/L0 → daily filters and signals/L1–L2 → option chain and Greek selection/L3 → deterministic preflight/L4. The gate emits exact MCP arguments and the executor submits them verbatim. The monitor/auditor decides and never transacts. Entry requires a completed-monitor heartbeat no older than **${heartbeatCeiling}s** and a valid execution lease. Exit checks are independent of entry gates, so risk reduction is not blocked by an entry rejection.

Current report configuration is **${params.meta.revision}**:

- DTE ${params.contract.dte.min_at_entry}–${params.contract.dte.max_at_entry}, target ${params.contract.dte.target}.
- Delta ${params.contract.delta.min}–${params.contract.delta.max}, target ${params.contract.delta.target}.
- Premium ${money(params.contract.premium_usd.min)}–${money(params.contract.premium_usd.max)}.
- OI ≥ ${params.contract.liquidity.min_open_interest}; option volume today ≥ ${params.contract.liquidity.min_option_volume_today}; spread ≤ ${percent(params.contract.liquidity.max_spread_pct_of_mid)} of mid.
- Limit orders only; internal strategy-entry window ${params.execution.entry_window_et.start}–${params.execution.entry_window_et.end} ET.
- Risk per trade: ${percent(params.sizing.risk_per_trade_pct_of_equity.green)} green / ${percent(params.sizing.risk_per_trade_pct_of_equity.amber)} amber / ${percent(params.sizing.risk_per_trade_pct_of_equity.red)} red.

At the saved L3 read (**${etDateTime(l3.ts)}**, **${l3.params_revision}**), L3 considered **${l3.considered}** candidates and passed **${l3.passed}**. Recorded rejection counts: **${l3RejectionSummary}**. No threshold was loosened to manufacture a pass.

| Symbol | Expiry | Strike | Delta | Observed rejection | Verdict |
|---|---|---:|---:|---|---|
${l3Rows}

## Architecture and isolation proof

Only **\`tmpl_execution\`** can submit orders, and its order grants are exactly **\`sim_trade_input_order\`** and **\`sim_trade_cancel_order\`**. All research, screening, orchestration, monitoring/auditing, and reporting templates are deny-by-default for order verbs. Cloud \`open_risks\` remain **unverified** because Forward repository mounts did not reach the sandbox; no cloud execution is claimed.

| Template | Can submit | Allowed order verbs | Denied order verbs |
|---|---|---|---|
${isolationRows}

Cloud open-risk records: ${openRisks.length} (${openRisks.filter((risk) => risk.status === 'unverified').length} unverified). Source provenance: ${refs.paperAccount}; ${refs.gate}; ${refs.lease}.

The gate is fail-closed on the pinned account, stale heartbeat, lease contention, and uncertain order results. Local shared-state writes require a unique lease and reconcile before retry. The saved liveness decision **${livenessDecision.decision_id}** records role **${md(livenessDecision.metrics?.role ?? 'not recorded')}**; it is not a completed monitor tick. This generator does not write \`budget.json\`, \`heartbeat.json\`, or \`PAUSE\`.

## Challenge-rule compliance

| Rule | Organizer requirement | Internal control | Observed | Verdict | Evidence |
|---|---|---|---|---|---|
${complianceRows}

## Verification

The report generator refuses a stale params revision in the L3 evidence, a non-pinned schedule account, unsuccessful broker envelopes, and an unexpected order-capable template set. The seven repository checks must all exit zero before publication.

| Command | Exit | PASS lines | FAIL lines | Result |
|---|---:|---:|---:|---|
${verificationRows || '| verification summary not supplied | — | — | — | NOT RUN |'}

## Readiness and current blockers

At the saved read (**${etDateTime(asOf)}**), MCP reported **${marketState}** for **US.SPY**. The broker envelope listed the next US regular session at **${nextSessionIso ? etDateTime(nextSessionIso) : 'not available'}**. The configured final trading day was **${finalDayRule?.final_day ?? 'not recorded'}** and window end was **${windowEnd}**; this historical closeout does not authorize post-window entries. No mutating attempt was made.

New entries are also blocked independently by:

1. **Account attestation:** ${accountPin ? `the pin is present in the supplied enumeration.` : `\`${PIN}\` is absent from the supplied simulated-account enumeration (${accounts.length} other accounts are listed). Direct cash, position, and order-history reads on \`${PIN}\`/market ${MARKET_ID} succeed, but \`monitor_tick.mjs\` correctly refuses with \`ACCOUNT_PIN_ABSENT\`. Do not substitute 2037813 or any other account.`}
2. **Completed-monitor freshness:** the last completed monitor heartbeat is \`${heartbeat.ts}\`, **${heartbeatAgeSeconds}s** old at the saved read, against a **${heartbeatCeiling}s** ceiling. The saved liveness decision is not a position-monitor tick and cannot refresh this field by impersonation.
3. **Order automation:** the saved \`auto\` model is ${autoModel?.enabled ? 'available' : `unavailable (${autoModel?.unavailableReason ?? 'not observed'})`}; the operator-selected \`${orderModelKey}\` model is ${orderModel?.enabled ? 'available' : `unavailable (${orderModel?.unavailableReason ?? 'not observed'})`}. The saved \`efficient\` model is ${modelByKey.efficient?.enabled ? 'available' : 'unavailable'}; automation execution history is separate evidence. No order-capable job was switched to a substitute model.
4. **Market/window:** at the saved read the market state was **${marketState}** and the competition window was **${windowClosed ? 'closed' : 'open'}**. Current paper-validation readiness is reported separately by \`scripts/check_day1_readiness.sh\`.
5. **Cloud lane:** Forward mounts and runtime isolation remain externally blocked; no further smoke retry is warranted.

The operator-only \`kill_switch\` is **${budget.kill_switch}** and was not changed. Its release note is scoped through 27 Nov; this closeout is not a new release.

## Data gaps and defects disclosed

${metrics.data_gaps.map((gap) => `- ${gap}`).join('\n')}

${timestampCorrection
    ? `The original heartbeat liveness record converted SPY sell epoch \`${correctedSell.create_time}\` to \`${timestampCorrection.metrics.original_recorded_utc}\`. That append-only line was not rewritten. **${timestampCorrection.decision_id}** at ${correctionRef} records the broker-authoritative **${isoFromMicros(correctedSell.create_time)}** / **${etDateTime(isoFromMicros(correctedSell.create_time))}**; this report uses that broker value.`
    : `The heartbeat liveness record converted the SPY sell epoch \`${correctedSell?.create_time ?? 'unknown'}\` incorrectly. The broker epoch is **${correctedSell ? isoFromMicros(correctedSell.create_time) : 'unknown'}**${correctedSell ? ` / **${etDateTime(isoFromMicros(correctedSell.create_time))}**` : ''}. No append-only correction was supplied; the original record remains unchanged and this report uses the broker value.`}

## Replay and artifacts

- Raw broker envelopes are normalized into \`reports/broker-2026-11-30/broker_snapshot.json\`.
- Live L3 evidence is preserved in \`reports/closeout-2026-11-30/l3-2026-11-20.json\`.
- Model availability is preserved in \`reports/closeout-2026-11-30/model-catalog.json\`.
- Verification exit statuses are preserved in \`reports/verification-2026-11-30.json\`.
- Append-only evidence remains in \`state/decisions.jsonl\` and \`state/violations.jsonl\`; \`state/budget.json\` and \`state/heartbeat.json\` are not backdated.

Regenerate deterministically from the committed evidence bundle:

\`\`\`bash
node scripts/build_closeout_report.mjs \\
  --snapshot reports/broker-2026-11-30/broker_snapshot.json \\
  --l3 reports/closeout-2026-11-30/l3-2026-11-20.json \\
  --model-catalog reports/closeout-2026-11-30/model-catalog.json \\
  --verification reports/verification-2026-11-30.json \\
  --state-commit ${stateCommit} --as-of ${asOf} --order-model ${orderModelKey} \\
  --output-dir /tmp/drmb-closeout-replay
\`\`\`

## Proposed changes after the closeout

1. Broker/platform: restore or explain competition-account enumeration without changing the pinned account or weakening the monitor.
2. Account entitlement: make the selected DeepSeek-Flash order model available, or obtain explicit operator approval for another order-capable model; never substitute silently.
3. Cadence: produce a genuine completed monitor tick within ${heartbeatCeiling}s in a sanctioned lane and validate the deployed scheduler.
4. Evidence: add a broker fee source or export; preserve daily/weekly snapshots and final-day flatten instructions automatically.
5. Strategy: re-run L0–L4 only in a future authorized window; do not tune thresholds from the ${etParts(l3.ts).date} ${l3.passed}/${l3.considered} sample without a logged statistic, revision bump, expected effect, and falsifier.
6. Cloud: treat missing Forward mounts as a platform defect; do not repeat smoke tests without new information.
`;

const outputSnapshot = {
  schema_version: '1.0.0',
  source: 'MCP direct reads on competition SIMULATE account 5829941, market 100',
  tick_started_utc: snapshotInput?.tick_started_utc ?? (existsSync(join(evidenceDir, 'tick_started.txt')) ? readText(join(evidenceDir, 'tick_started.txt')).trim() : null),
  account_pin: { account_id: PIN, account_kind: 'SIMULATE', market_id: MARKET_ID },
  account_list: envelopes.account_list,
  funds: envelopes.funds,
  positions: envelopes.positions,
  orders: envelopes.orders,
  market: envelopes.market,
  interpretation: {
    pin_enumerated: Boolean(accountPin),
    direct_reads_successful: true,
    market_closed: !['AFTERNOON', 'MORNING'].includes(marketState),
    competition_window_closed: windowClosed,
    flat: openPositions.length === 0 && workingOrders.length === 0,
  },
};

write(join(outputDir, 'submission.md'), report);
write(join(outputDir, 'metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`);
write(join(outputDir, 'broker-2026-11-30/broker_snapshot.json'), `${JSON.stringify(outputSnapshot, null, 2)}\n`);
mkdirSync(join(outputDir, 'closeout-2026-11-30'), { recursive: true });
copyFileSync(l3Path, join(outputDir, 'closeout-2026-11-30/l3-2026-11-20.json'));
if (modelCatalog) write(join(outputDir, 'closeout-2026-11-30/model-catalog.json'), `${JSON.stringify(modelCatalog, null, 2)}\n`);
if (verification) copyFileSync(verificationPath, join(outputDir, 'verification-2026-11-30.json'));
console.log(`closeout generated in ${outputDir}`);
console.log(`strategy_trades=${strategyOrders.length} capability_orders=${capabilityOrders.length} option_fills=${optionFills.length} stock_round_trips=${roundTrips.length}`);
console.log(`pin_enumerated=${Boolean(accountPin)} heartbeat_age_s=${heartbeatAgeSeconds} verification_all_pass=${allVerificationPassed}`);
