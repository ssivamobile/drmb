#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const yaml = name => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', `${root}/config/${name}.yaml`], { encoding: 'utf8' }));
const params = yaml('params');
const rules = yaml('challenge_rules');
const pin = JSON.parse(readFileSync(`${root}/config/schedule.json`, 'utf8')).paper_account;
if (pin?.account_id !== '2037813' || pin.account_kind !== 'SIMULATE'
    || Number(pin.account_type) !== 1 || pin.market_id !== 100) {
  throw new Error('paper account policy must pin non-competition SIMULATE 2037813/type 1/market 100');
}
const policy = params.capability_probe.stock_lifecycle;
export const monitorGapLimitMs = params.execution.heartbeat_max_age_seconds * 1000;
const finite = n => typeof n === 'number' && Number.isFinite(n);
const requireThat = (condition, reason) => { if (!condition) throw Error(reason); };
const fresh = (ts, now, seconds) => finite(ts) && ts <= now && now - ts <= seconds * 1000;

export function stockRisk({ shares, entry, stop, target }) {
  requireThat(Number.isInteger(shares) && shares > 0, 'INVALID_SHARES');
  requireThat([entry, stop, target].every(finite) && stop > 0 && entry > stop && target > entry, 'INVALID_STOCK_LEVELS');
  const f = rules.fees.stocks;
  const entryFee = f.commission + f.platform_per_order;
  const exitFee = f.commission + f.platform_per_order + Math.min(shares * f.per_share_sold, f.per_share_sold_cap);
  const fees = entryFee + exitFee;
  const grossRisk = shares * (entry - stop);
  const risk = grossRisk + fees;
  const reward = shares * (target - entry) - fees;
  return { shares, entry, stop, target, notional: shares * entry, gross_risk: grossRisk,
    risk, reward, net_reward_risk: reward / risk, fees_modelled: fees,
    entry_fee_modelled: entryFee, exit_fee_modelled: exitFee };
}

function book(quote, now) {
  requireThat(quote && [quote.bid, quote.ask].every(finite) && quote.bid > 0 && quote.ask >= quote.bid, 'INVALID_BOOK');
  requireThat(fresh(quote.book_at, now, params.data_quality.max_quote_age_seconds), 'STALE_BOOK');
}

export function evaluateStockEntry(plan, context, now) {
  requireThat(plan && context && finite(now), 'INVALID_INPUT');
  requireThat(plan.account_id === pin.account_id && context.account_id === pin.account_id
    && context.account_kind === pin.account_kind && context.market === pin.market_id, 'NOT_SIMULATE_ACCOUNT');
  requireThat(plan.instrument_type === 'STOCK' && /^US\.[A-Z]{1,6}(\.[A-Z])?$/.test(plan.symbol), 'NOT_STOCK');
  requireThat(context.kill_switch === false && context.pause === false, 'KILL_SWITCH_ACTIVE');
  requireThat(context.trading_day === true && context.regular_session === true, 'OUT_OF_SESSION');
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(now));
  requireThat(time >= params.execution.entry_window_et.start && time < params.execution.entry_window_et.end, 'OUT_OF_SESSION');
  requireThat(plan.setup_confirmed === true && plan.auditor_approved === true, 'SETUP_OR_AUDIT_MISSING');
  requireThat(fresh(Date.parse(plan.evaluated_at), now, params.data_quality.max_quote_age_seconds), 'STALE_PLAN');
  const h = context.heartbeat;
  requireThat(h?.source === 'monitor_tick' && h.health === 'ok' && h.account_id === pin.account_id
    && h.positions_checked === 0 && fresh(Date.parse(h.ts), now, params.execution.heartbeat_max_age_seconds), 'MONITOR_NOT_READY');
  requireThat(context.positions_open === 0 && context.working_orders === 0, 'BOOK_NOT_FLAT');
  requireThat(context.regime === 'GREEN' || context.regime === 'AMBER', 'REGIME_RED');
  requireThat(finite(context.equity) && context.equity > 0 && finite(context.cash), 'FUNDS_UNREADABLE');
  requireThat(finite(plan.market_cap) && plan.market_cap >= params.universe.min_market_cap_usd, 'MCAP_FLOOR');
  requireThat(finite(plan.adv20) && plan.adv20 >= params.universe.min_adv20_shares, 'ADV_TOO_LOW');
  requireThat(plan.earnings_clear === true && plan.corporate_actions_clear === true && plan.macro_clear === true, 'EVENT_RISK_UNCLEARED');
  const q = context.quote;
  requireThat(q?.symbol === plan.symbol, 'QUOTE_SYMBOL_MISMATCH');
  book(q, now);
  requireThat(fresh(q.quote_at, now, params.data_quality.max_quote_age_seconds), 'STALE_QUOTE');
  requireThat(finite(q.last) && q.last >= q.bid && q.last < q.ask, 'NO_QUEUE_PRICE');
  requireThat(q.ask >= params.universe.min_price_usd, 'PRICE_FLOOR');
  requireThat(finite(plan.reference_mid) && plan.reference_mid > 0
    && q.ask <= plan.reference_mid * (1 + params.execution.max_slippage_pct_of_recorded_mid), 'SLIPPAGE_LIMIT');
  const risk = stockRisk({ shares: plan.shares, entry: q.ask, stop: plan.stop, target: plan.target });
  requireThat(risk.net_reward_risk >= policy.min_net_reward_risk, 'NET_REWARD_RISK');
  requireThat(risk.fees_modelled / risk.gross_risk * 100 <= params.sizing.max_fee_drag_pct_of_R, 'FEE_DRAG');
  const riskFraction = params.sizing.risk_per_trade_pct_of_equity[context.regime.toLowerCase()];
  requireThat(risk.risk <= context.equity * riskFraction, 'RISK_BUDGET');
  requireThat(risk.notional <= context.equity * params.sizing.max_position_notional_pct_of_equity, 'EXPOSURE_CAP');
  const cashFloor = rules.limits.find(r => r.id === 'G21').internal_cash_floor_usd;
  requireThat(context.cash - risk.notional - risk.entry_fee_modelled >= cashFloor, 'CASH_FLOOR');
  const deadline = Date.parse(plan.session_exit_deadline);
  requireThat(finite(deadline) && deadline > now, 'SESSION_EXIT_DEADLINE');
  return { phase: 'evaluated', executable: false, symbol: plan.symbol, account_id: pin.account_id,
    evaluated_at: now, session_exit_deadline: deadline, requested_shares: plan.shares,
    risk, accepted_limit: q.ask, events: [], fee_evidence: 'modelled', evidence_type: 'offline_replay' };
}

export function observeStockLifecycle(state, event) {
  requireThat(event && finite(event.at) && event.at >= (state.events.at(-1)?.at ?? state.evaluated_at), 'EVENT_TIME_ORDER');
  requireThat(event.account_id === pin.account_id && event.symbol === state.symbol, 'OBSERVATION_SCOPE');
  const s = structuredClone(state);
  s.events.push(event);
  if (event.type === 'entry_submitted') {
    requireThat(s.phase === 'evaluated' && typeof event.order_id === 'string' && event.order_id && event.order_id !== '0', 'DUPLICATE_OR_INVALID_SUBMIT');
    s.phase = 'entry_pending'; s.entry_order_id = event.order_id;
  } else if (event.type === 'entry_observed') {
    requireThat(s.phase === 'entry_pending' && event.order_id === s.entry_order_id, 'ENTRY_ORDER_MISMATCH');
    requireThat(Number.isInteger(event.filled) && event.filled >= 0 && event.filled <= s.requested_shares && typeof event.terminal === 'boolean', 'FILL_UNREADABLE');
    if (!event.terminal) { s.next_action = 'reconcile_entry'; return s; }
    requireThat(event.held === event.filled && finite(event.sellable) && event.sellable >= event.filled, 'HOLDING_MISMATCH');
    if (!event.filled) { s.phase = 'cancelled_unfilled'; return s; }
    requireThat(finite(event.price) && event.price > 0 && event.price <= s.accepted_limit, 'FILL_OUTSIDE_LIMIT');
    s.risk = stockRisk({ ...s.risk, shares: event.filled, entry: event.price });
    s.filled_at = event.at;
    s.exit_by = Math.min(s.session_exit_deadline, event.at + policy.max_hold_seconds * 1000);
    s.phase = 'holding'; s.next_action = 'monitor'; s.mae_R = 0; s.mfe_R = 0;
    if (s.risk.net_reward_risk < policy.min_net_reward_risk) {
      s.phase = 'exit_required'; s.exit_reason = 'POST_FILL_REWARD_RISK'; s.next_action = 'gated_close';
    }
  } else if (event.type === 'mark') {
    requireThat(s.phase === 'holding' || s.phase === 'exit_required', 'NO_CONFIRMED_HOLDING');
    book(event, event.at);
    const net = s.risk.shares * (event.bid - s.risk.entry) - s.risk.fees_modelled;
    s.marked_net_R = net / s.risk.risk;
    s.mae_R = Math.min(s.mae_R, s.marked_net_R); s.mfe_R = Math.max(s.mfe_R, s.marked_net_R);
    const previousTick = [...state.events].reverse().find(e => e.type === 'mark')?.at ?? s.filled_at;
    s.monitor_gap_ms = event.at - previousTick;
    const reason = event.bid <= s.risk.stop ? 'STOCK_STOP'
      : event.at >= s.exit_by ? 'TIME_OR_SESSION_EXIT'
      : s.monitor_gap_ms > monitorGapLimitMs ? 'MONITOR_GAP'
      : event.bid >= s.risk.target ? 'STOCK_TARGET' : null;
    if (reason) { s.phase = 'exit_required'; s.exit_reason = reason; s.next_action = 'gated_close'; }
  } else if (event.type === 'exit_submitted') {
    requireThat(s.phase === 'exit_required' && typeof event.order_id === 'string' && event.order_id && event.order_id !== '0'
      && event.shares === s.risk.shares && event.held === s.risk.shares && event.sellable >= event.shares, 'UNCONFIRMED_OR_DUPLICATE_EXIT');
    s.phase = 'exit_pending'; s.exit_order_id = event.order_id;
  } else if (event.type === 'exit_observed') {
    requireThat(s.phase === 'exit_pending' && event.order_id === s.exit_order_id, 'EXIT_ORDER_MISMATCH');
    requireThat(Number.isInteger(event.filled) && event.filled >= 0 && event.filled <= s.risk.shares, 'FILL_UNREADABLE');
    if (event.filled !== s.risk.shares || event.held !== 0 || event.working_orders !== 0) {
      s.next_action = 'reconcile_exit'; return s;
    }
    requireThat(finite(event.price) && event.price > 0, 'EXIT_PRICE_UNREADABLE');
    s.phase = 'flat'; s.next_action = 'none';
    s.realized_net_modelled = s.risk.shares * (event.price - s.risk.entry) - s.risk.fees_modelled;
    s.realized_R_modelled = s.realized_net_modelled / s.risk.risk;
    if (event.round_trip_fees !== undefined) {
      requireThat(finite(event.round_trip_fees) && event.round_trip_fees >= 0, 'FEES_UNREADABLE');
      s.fee_evidence = 'supplied_observation';
      s.realized_net_observed = s.risk.shares * (event.price - s.risk.entry) - event.round_trip_fees;
      s.fee_difference = event.round_trip_fees - s.risk.fees_modelled;
    }
  } else throw Error('UNKNOWN_LIFECYCLE_EVENT');
  return s;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireThat(process.argv.length === 4 && process.argv[2] === '--replay', 'usage: node probe/stock_lifecycle.mjs --replay <observations.json>');
    const input = JSON.parse(readFileSync(process.argv[3], 'utf8'));
    let result = evaluateStockEntry(input.plan, input.context, input.at);
    for (const event of input.events) result = observeStockLifecycle(result, event);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
