#!/usr/bin/env node
/*
 * scripts/screen_signals.mjs — compute the L1/L2 signal set from broker candles, in code.
 *
 * Why this file exists. Through 19 Nov the L1/L2 screening math lived only in prompt prose, so every
 * run hand-wrote a scratch calculation over the four or five names it happened to have fetched. Two
 * consequences, both observed: coverage was 2.7% of the universe (a judge's phrase, task #26), and a
 * `NO_BREAKOUT` decision carried numbers nobody could reproduce — `state/candidates.jsonl` holds two
 * rows, both `entry_eligible: false`, and `state/shortlist.jsonl` has been empty all day. Today's 48
 * NO_BREAKOUT and 28 NO_TREND lines are therefore evidence about the *search*, not about the market.
 *
 * What is different here is not the strategy — the thresholds are read from `config/params.yaml`, never
 * restated — it is that one run of this file costs the same broker reads as one name did before, and
 * prints the arithmetic (level, close, volume multiple, RSI, ADX, relative strength) for every symbol it
 * considered, pass or fail. A rejected name with its numbers is auditable; "it did not break out" is not.
 *
 * Two patterns, both sides, one pass over the candles. `screenOne` / `screenShortOne` test the 20-session
 * pole being escaped; `screenPullback` tests the fast mean being retested and reclaimed (params@0000009,
 * `signals.long.pullback` / `signals.short.pullback`). The pullback is screened only where the breakout did
 * not already fire on the same name and side, so the two sources cannot both claim one event, and its
 * reason codes are pattern-qualified in the printed histogram so a judge can count them separately.
 *
 * Inputs are broker payloads written by the calling run (the local lane is MCP-only; the CLI is allowed
 * for the operator's scoped reads). Envelopes are accepted as the broker actually returns them, which is
 * the lesson of `scripts/refresh_universe.sh` — that script cited three real commands and still produced
 * an empty universe because every key its parser looked for was invented.
 *
 * Exit codes: 0 = considered the cohort; 2 = a required input was missing or unreadable (fail closed — an
 * empty cohort is never silently a "no candidates" answer); 3 = selftest.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { configVersion } from './monitor_tick.mjs';

const ROOT = path.resolve(decodeURIComponent(new URL('.', import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const flag = (f, d) => { const i = argv.indexOf(`--${f}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

// ---------------------------------------------------------------- config

function readYaml(file) {
  const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`params unreadable: ${String(r.stderr).split('\n')[0] || file}`);
  return JSON.parse(r.stdout);
}

// The factor codes the broker's screener answers on. Kept next to the reader that uses them because a
// wrong code silently returns an empty item list, which looks exactly like "no names qualify".
const F = { symbol: 1101, last: 2201, mktcap: 2301, chgRate: 3102, avgVol: 3104 };
const SCALE = { last: 1e3, mktcap: 1e3, chgRate: 1e3, avgVol: 1 };

// ---------------------------------------------------------------- candles

function barsFrom(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  for (const container of [
    (p) => p.kline_list, (p) => p.data && p.data.kline_list, (p) => p.history_kline,
    (p) => p.data && p.history_kline, (p) => p.candlesticks, (p) => p.data && p.candlesticks,
  ]) {
    const rows = container(payload);
    if (Array.isArray(rows)) return rows;
  }
  return [];
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

// Bars oldest-first, and a bar that cannot be priced is dropped rather than zero-filled: a zero close
// would move every mean and make the candidate look cheaper than it is.
function normalize(rows) {
  const out = [];
  for (const b of rows) {
    const close = num(b.close_price ?? b.close);
    const high = num(b.high_price ?? b.high);
    const low = num(b.low_price ?? b.low);
    const open = num(b.open_price ?? b.open);
    const volume = num(b.volume ?? b.avg_volume);
    const time = num(b.time_key ?? b.timestamp) ?? 0;
    const day = b.date ?? b.time ?? null;
    if (close === null || high === null || low === null || volume === null) continue;
    if (close <= 0 || high <= 0 || low <= 0 || volume < 0) continue;
    out.push({ close, high, low, open, volume, time, day });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sma = (closes, n) => (closes.length >= n ? mean(closes.slice(-n)) : null);

// A test whose threshold is missing from params is not a test, and `undefined` does not fail — it coerces.
// Both sides of this screener were reading funnel trend_min_history_sessions and funnel trend_fast_sma_lookback
// under their own names, keys that exist in no config file, so `sma_fast_prev` came back null and
// `20 >= null` is true, and `sma(closes, undefined)` came back null and `null < 50` is true. Two published
// NO_TREND gates never fired, on either side, and every suite stayed green. Read params through this and a
// dropped key is a crash at the top of a run instead of a funnel that quietly stops screening.
function paramNeed(obj, key, where) {
  const v = obj?.[key];
  if (!Number.isFinite(v)) {
    throw new Error(`PARAM_MISSING: ${where}.${key} is absent or not a number in config/params.yaml — `
      + 'scripts/screen_signals.mjs takes no default for a threshold it is supposed to enforce');
  }
  return v;
}

// Wilder's RSI, the smoothing the params key names. The simple-average variant reads ~10 points high on
// the same series, which would pass a candidate the 55..75 band was written to exclude.
function rsiWilder(closes, period = 14) {
  if (closes.length < period + 1) return null;
  const d = [];
  for (let i = 1; i < closes.length; i++) d.push(closes[i] - closes[i - 1]);
  let gain = 0, loss = 0;
  for (let i = 0; i < period; i++) { const x = d[i]; gain += Math.max(x, 0); loss += Math.max(-x, 0); }
  gain /= period; loss /= period;
  for (let i = period; i < d.length; i++) {
    const x = d[i];
    gain = (gain * (period - 1) + Math.max(x, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-x, 0)) / period;
  }
  if (gain > 0 && loss === 0) return 100;
  if (loss === 0) return 50;
  return 100 - 100 / (1 + gain / loss);
}

function adxWilder(bars, period = 14) {
  if (bars.length < period * 2) return null;
  const tr = [], plus = [], minus = [];
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i], b = bars[i - 1];
    tr.push(Math.max(a.high - a.low, Math.abs(a.high - b.close), Math.abs(a.low - b.close)));
    const up = a.high - b.high, dn = b.low - a.low;
    plus.push(up > dn && up > 0 ? up : 0);
    minus.push(dn > up && dn > 0 ? dn : 0);
  }
  let sTR = 0, sP = 0, sM = 0;
  for (let i = 0; i < period; i++) { sTR += tr[i]; sP += plus[i]; sM += minus[i]; }
  const dx = [];
  const di = (s, t) => (t > 0 ? (100 * s) / t : 0);
  dx.push((() => { const p = di(sP, sTR), m = di(sM, sTR); return p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0; })());
  for (let i = period; i < tr.length; i++) {
    sTR = sTR - sTR / period + tr[i];
    sP = sP - sP / period + plus[i];
    sM = sM - sM / period + minus[i];
    const p = di(sP, sTR), m = di(sM, sTR);
    dx.push(p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0);
  }
  if (dx.length < period) return null;
  let adx = mean(dx.slice(0, period));
  for (let i = period; i < dx.length; i++) adx = (adx * (period - 1) + dx[i]) / period;
  return adx;
}

// ---------------------------------------------------------------- cohort

function cohortSymbols(payload) {
  // The L0 eligibility artifact is `{names:[{symbol, price, market_cap, adv20}]}`; the live screener
  // payload is `data.items[].results[]`. Both describe the same cohort, and the funnel hands this file the
  // first one, so accepting only the screener shape would make the `--cohort state/universe.json` citation
  // in prompts/research_agent.md a fiction and push the run back to hand-building a list.
  if (Array.isArray(payload?.names)) {
    return payload.names.filter((n) => n && n.symbol).map((n) => ({
      symbol: n.symbol, last: n.price ?? null, mktcap: n.market_cap ?? null, adv20: n.adv20 ?? null, chgRate20: null,
    }));
  }
  const items = payload?.data?.items ?? payload?.items ?? (Array.isArray(payload) ? payload : []);
  const rows = [];
  for (const it of items) {
    const out = { symbol: it.code ?? null, last: null, mktcap: null, adv20: null, chgRate20: null };
    for (const r of it.results || []) {
      const r0 = Object.values(r)[0] || {};
      const prop = r0.property || {};
      const raw = r0.res?.ival ?? r0.value;
      if (prop.name === F.symbol) out.symbol = out.symbol || String(r0.res?.sval ?? raw ?? '');
      if (prop.name === F.last) out.last = num(raw) === null ? null : num(raw) / SCALE.last;
      if (prop.name === F.mktcap) out.mktcap = num(raw) === null ? null : num(raw) / SCALE.mktcap;
      if (prop.name === F.avgVol && prop.days === 20) out.adv20 = num(raw);
      if (prop.name === F.chgRate && prop.days === 20) out.chgRate20 = num(raw) === null ? null : num(raw) / SCALE.chgRate;
    }
    if (out.symbol) rows.push(out);
  }
  return rows;
}

function loadJson(p) {
  if (!p || !fs.existsSync(p)) throw new Error(`missing input file: ${p}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------------------------------------------------------------- the screen

// One symbol, every published test, in the order the handbook lists them. The first failure names the
// code; the metrics are printed either way, because the statistic that justifies a parameter bump has to
// come from the rejects as much as the passes.
export function screenOne(sym, bars, spyBars, cfg, opts = {}) {
  const p = cfg.params, u = p.universe, sg = p.signals.long, st = sg.strength;
  const look = sg.breakout.lookback_days, fast = sg.trend.fast_sma, slow = sg.trend.slow_sma;
  const slopeBack = paramNeed(sg.trend, 'slow_slope_lookback', 'signals.long.trend');
  const m = { symbol: sym };
  const metrics = {};
  const fail = (code, why) => ({ ...m, verdict: 'FAIL', reason_code: code, reason: why, metrics });

  const part = partialLastBar(bars, opts.now || new Date().toISOString());
  const live = part.partial ? bars.slice(0, -1) : bars;         // the series the published tests run on
  const partialBar = part.partial ? bars[bars.length - 1] : null;
  metrics.partial_session_bar = !!partialBar;
  metrics.signal_session_day = live.length ? live[live.length - 1].day : null;
  if (part.partial) {
    const priorMeanVol = mean(live.slice(-look).map((b) => b.volume)) || 1;
    metrics.partial_close_above_level = partialBar.close > Math.max(...live.slice(-look).map((b) => b.high));
    metrics.partial_vol_pace_multiple = partialBar.volume / priorMeanVol;
    metrics.partial_close = partialBar.close;
  }
  bars = live;
  spyBars = part.partial ? spyBars.slice(0, -1) : spyBars;

  if (bars.length < slow + look + 1) {
    return fail('INSUFFICIENT_HISTORY', `${bars.length} completed bars; ${slow}+${look}+1 required`);
  }
  const last = bars[bars.length - 1];
  const prior = bars.slice(-(look + 1), -1);                 // the `look` completed sessions before this bar
  const closes = bars.map((b) => b.close);

  metrics.close = last.close;
  metrics.breakout_level = Math.max(...prior.map((b) => b.high));
  // See the note in screenShortOne: the pole belongs to the pattern, not to the option's price, so the
  // expected-move gate has a denominator that cannot be derived from the thing it is screening.
  metrics.structural_move_pct = (Math.max(...prior.map((b) => b.high)) - Math.min(...prior.map((b) => b.low))) / last.close;
  // The floor is measured on the twenty daily candles this test already holds. The screener's cumulative
  // avgVol factor is deliberately NOT used as the gate: on 19 Nov it returned 88,551,120 for a name whose
  // twenty-session candle mean is 4,518,214, i.e. roughly nineteen times the share count, and gating on it
  // would have waved through Quanta at 1.7M average shares against a published 3M floor. It is printed as
  // a diagnostic with its units unexplained, which is what the evidence supports.
  metrics.adv20_bars_shares = mean(bars.slice(-20).map((b) => b.volume));
  if (opts.brokerAvgVolFactor != null) {
    metrics.screener_cumulative_avgvol_factor = opts.brokerAvgVolFactor;
    metrics.screener_factor_ratio_to_candles = opts.brokerAvgVolFactor / (metrics.adv20_bars_shares || 1);
  }
  const adv20 = metrics.adv20_bars_shares;
  if (opts.mktcap != null) metrics.market_cap_usd = opts.mktcap;

  if (last.close < u.min_price_usd) return fail('MCAP_FLOOR', `price ${last.close} below the ${u.min_price_usd} share floor`);
  if (opts.mktcap != null && opts.mktcap < u.min_market_cap_usd) {
    return fail('MCAP_FLOOR', `${(opts.mktcap / 1e9).toFixed(2)}B below ${u.min_market_cap_usd / 1e9}B`);
  }
  if (adv20 < u.min_adv20_shares) {
    return fail('ADV_TOO_LOW', `${Math.round(adv20).toLocaleString()} 20-day average shares vs floor ${u.min_adv20_shares.toLocaleString()}`);
  }
  if (opts.lastSessionDay != null && last.day != null && String(last.day) !== String(opts.lastSessionDay)) {
    return fail('DATA_STALE', `last candle ${last.day} is not the last completed session ${opts.lastSessionDay}`);
  }

  metrics.vol_multiple = last.volume / (mean(prior.map((b) => b.volume)) || 1);
  metrics.sma_fast = sma(closes, fast);
  metrics.sma_slow = sma(closes, slow);
  metrics.sma_fast_prev = mean(closes.slice(-(fast + slopeBack), -slopeBack));
  metrics.rsi14 = rsiWilder(closes, 14);
  metrics.adx14 = adxWilder(bars, 14);
  metrics.ret20 = last.close / closes[closes.length - 1 - look] - 1;

  if (spyBars && spyBars.length > look) {
    const sc = spyBars.map((b) => b.close);
    metrics.spy_ret20 = sc[sc.length - 1] / sc[sc.length - 1 - look] - 1;
    metrics.rs_vs_spy_20d = metrics.ret20 - metrics.spy_ret20;
  }

  if (!(metrics.sma_fast > metrics.sma_slow)) {
    return fail('NO_TREND', `SMA${fast} ${metrics.sma_fast.toFixed(2)} not above SMA${slow} ${metrics.sma_slow.toFixed(2)}`);
  }
  if (!(metrics.sma_fast >= metrics.sma_fast_prev)) {
    return fail('NO_TREND', `SMA${fast} slope negative over ${slopeBack} sessions`);
  }
  if (!(metrics.adx14 >= st.adx_min)) return fail('ADX_TOO_LOW', `ADX14 ${metrics.adx14.toFixed(1)} < ${st.adx_min}`);
  if (!(metrics.rsi14 >= st.rsi_min && metrics.rsi14 <= st.rsi_max)) {
    return fail('RSI_OUT_OF_RANGE', `RSI14 ${metrics.rsi14.toFixed(1)} outside ${st.rsi_min}..${st.rsi_max}`);
  }
  // A name whose in-progress bar is already above the level on confirming pace is recorded as developing,
  // which the candidate schema carries but the entry path does not: params mark it `entry_eligible: false`
  // until the session prints. Trading an unfinished breakout is trading a number that can still move.
  const developing = () => metrics.partial_close_above_level
    && metrics.partial_vol_pace_multiple >= sg.volume.breakout_multiple;
  if (!(last.close > metrics.breakout_level)) {
    if (developing()) {
      return { ...m, verdict: 'DEVELOPING', reason_code: 'NO_BREAKOUT',
        reason: `last completed session closed inside the level; the unfinished bar is above ${metrics.breakout_level.toFixed(2)} on ${metrics.partial_vol_pace_multiple.toFixed(2)}x pace`,
        metrics };
    }
    return fail('NO_BREAKOUT', `close ${last.close.toFixed(2)} not above the ${look}-session high ${metrics.breakout_level.toFixed(2)}`);
  }
  if (!(metrics.vol_multiple >= sg.volume.breakout_multiple)) {
    if (developing()) {
      return { ...m, verdict: 'DEVELOPING', reason_code: 'NO_VOLUME_CONFIRMATION',
        reason: `last completed session printed ${metrics.vol_multiple.toFixed(2)}x; the unfinished bar is above the level on ${metrics.partial_vol_pace_multiple.toFixed(2)}x pace`,
        metrics };
    }
    return fail('NO_VOLUME_CONFIRMATION', `${metrics.vol_multiple.toFixed(2)}x the ${look}-session mean vs ${sg.volume.breakout_multiple}x required`);
  }
  if (metrics.rs_vs_spy_20d != null && !(metrics.rs_vs_spy_20d >= st.rs_vs_spy_20d_min)) {
    return fail('RELATIVE_STRENGTH_FAIL', `${(metrics.rs_vs_spy_20d * 100).toFixed(1)}% vs SPY over ${look}d, floor ${st.rs_vs_spy_20d_min * 100}%`);
  }

  // Score exactly as the composite weights describe: factors that have no broker source this run are
  // null and their weight is renormalized over the factors that were measured. Inventing a flow or news
  // score is how a 0.62 threshold gets met by prose.
  const w = p.composite_score.weights;
  const measured = { technical: 1, liquidity: adv20 / u.min_adv20_shares >= 2 ? 1 : 0.7 };
  const present = Object.entries(measured).filter(([k]) => typeof w[k] === 'number');
  const wsum = present.reduce((a, [, wg]) => a + wg, 0);
  metrics.score = wsum > 0 ? present.reduce((a, [k, wg]) => a + (measured[k] * wg) / wsum, 0) : 0;
  metrics.score_factors_measured = present.map(([k]) => k);
  metrics.score_factors_null = Object.keys(w).filter((k) => measured[k] === undefined);
  if (!(metrics.score >= p.composite_score.research_keep_min)) {
    return fail('NO_BREAKOUT', `composite ${metrics.score.toFixed(2)} below research_keep_min ${p.composite_score.research_keep_min}`);
  }

  return { ...m, verdict: 'PASS', reason_code: 'CANDIDATE_PASS', side: 'long', developing: false, metrics };
}


// ---------------------------------------------------------------- the short side

// AMBER and RED are the short side's regime, and today is AMBER, so a long-only screen is half the book.
// The published short setup is deliberately thinner than the long one: `signals.short` defines a lookback,
// a strength band and a relative-strength floor, and NO volume multiple and NO slope test. Inventing the
// long side's volume confirmation here would reject candidates the parameters did not ask about, so the
// volume multiple is reported as a metric and is not a gate.
export function screenShortOne(sym, bars, spyBars, cfg, opts = {}) {
  const p = cfg.params, u = p.universe, ss = p.signals.short, st = ss.strength;
  const look = ss.breakout.lookback_days;
  const metrics = {};
  const fail = (code, why) => ({ symbol: sym, verdict: 'FAIL', reason_code: code, reason: why, metrics });

  const part = partialLastBar(bars, opts.now || new Date().toISOString());
  const live = part.partial ? bars.slice(0, -1) : bars;
  const partialBar = part.partial ? bars[bars.length - 1] : null;
  metrics.side = 'short';
  metrics.partial_session_bar = !!partialBar;
  metrics.signal_session_day = live.length ? live[live.length - 1].day : null;
  if (partialBar) {
    metrics.partial_close_below_level = partialBar.close < Math.min(...live.slice(-look).map((b) => b.low));
    metrics.partial_vol_pace_multiple = partialBar.volume / (mean(live.slice(-look).map((b) => b.volume)) || 1);
  }
  const b = live, spy = part.partial ? spyBars.slice(0, -1) : spyBars;
  // The trend definition is shared by both sides — `signals.short` is documented as a mirror of long, and
  // copying 20/50 into a second block is the duplication AGENTS.md "Where numbers live" refuses. These two
  // reads used to point at funnel keys that do not exist, which made the short NO_TREND gate vacuous:
  // `sma(closes, undefined)` is null and `null < 50` is true, so every short passed on trend.
  const fast = paramNeed(p.signals.long.trend, 'fast_sma', 'signals.long.trend');
  const slow = paramNeed(p.signals.long.trend, 'slow_sma', 'signals.long.trend');
  if (b.length < slow + look + 1) return fail('INSUFFICIENT_HISTORY', `${b.length} completed bars; ${slow}+${look}+1 required`);

  const last = b[b.length - 1];
  const closes = b.map((x) => x.close);
  const prior = b.slice(-(look + 1), -1);
  metrics.close = last.close;
  metrics.breakdown_level = Math.min(...prior.map((x) => x.low));
  // The pattern's own pole: the high-to-low span of the breakout window as a fraction of the close.
  // `contract.expected_move` compares this with what the option prices, so it must come from the candles
  // and never from the premium -- deriving the needed move from the premium is circular, because every ATM
  // leg implies a bigger move than the one its own price needs, and the gate would reject everything.
  metrics.structural_move_pct = Math.max(...prior.map((x) => x.high)) - metrics.breakdown_level;
  metrics.structural_move_pct = metrics.structural_move_pct / last.close;
  metrics.adv20_bars_shares = mean(b.slice(-20).map((x) => x.volume));
  const adv20 = metrics.adv20_bars_shares;
  metrics.vol_multiple = last.volume / (mean(prior.map((x) => x.volume)) || 1);
  metrics.sma_fast = sma(closes, fast);
  metrics.sma_slow = sma(closes, slow);
  metrics.rsi14 = rsiWilder(closes, 14);
  metrics.adx14 = adxWilder(b, 14);
  metrics.ret20 = last.close / closes[closes.length - 1 - look] - 1;
  if (spy && spy.length > look) {
    const sc = spy.map((x) => x.close);
    metrics.rs_vs_spy_20d = metrics.ret20 - (sc[sc.length - 1] / sc[sc.length - 1 - look] - 1);
  }

  if (last.close < u.min_price_usd) return fail('MCAP_FLOOR', `price ${last.close} below the ${u.min_price_usd} share floor`);
  if (opts.mktcap != null && opts.mktcap < u.min_market_cap_usd) return fail('MCAP_FLOOR', `${(opts.mktcap / 1e9).toFixed(2)}B below ${u.min_market_cap_usd / 1e9}B`);
  if (adv20 < u.min_adv20_shares) return fail('ADV_TOO_LOW', `${Math.round(adv20).toLocaleString()} 20-session candle average vs floor ${u.min_adv20_shares.toLocaleString()}`);
  if (opts.lastSessionDay != null && last.day != null && String(last.day) !== String(opts.lastSessionDay)) {
    return fail('DATA_STALE', `last candle ${last.day} is not the last completed session ${opts.lastSessionDay}`);
  }

  if (!(metrics.sma_fast < metrics.sma_slow)) {
    return fail('NO_TREND', `SMA${fast} ${metrics.sma_fast.toFixed(2)} not below SMA${slow} ${metrics.sma_slow.toFixed(2)} — the short book is for risk-off regimes`);
  }
  if (!(metrics.adx14 >= st.adx_min)) return fail('ADX_TOO_LOW', `ADX14 ${metrics.adx14.toFixed(1)} < ${st.adx_min}`);
  if (!(metrics.rsi14 >= st.rsi_min && metrics.rsi14 <= st.rsi_max)) {
    return fail('RSI_OUT_OF_RANGE', `RSI14 ${metrics.rsi14.toFixed(1)} outside the short band ${st.rsi_min}..${st.rsi_max}`);
  }
  if (!(last.close < metrics.breakdown_level)) {
    if (metrics.partial_close_below_level) {
      return { symbol: sym, verdict: 'DEVELOPING', reason_code: 'NO_BREAKOUT', side: 'short',
        reason: `last completed session held the ${look}-session low ${metrics.breakdown_level.toFixed(2)}; the unfinished bar is below it`, metrics };
    }
    return fail('NO_BREAKOUT', `close ${last.close.toFixed(2)} not below the ${look}-session low ${metrics.breakdown_level.toFixed(2)}`);
  }
  if (metrics.rs_vs_spy_20d != null && !(metrics.rs_vs_spy_20d <= st.rs_vs_spy_20d_max)) {
    return fail('RELATIVE_STRENGTH_FAIL', `${(metrics.rs_vs_spy_20d * 100).toFixed(1)}% vs SPY over ${look}s; the short side requires at most ${st.rs_vs_spy_20d_max * 100}%`);
  }
  // The composite is computed on the short side exactly as on the long side, because the candidate row
  // carries it and the shortlist schema requires it. It was missing here, which is what threw in
  // `--emit-candidates` for every short passer on 19 Nov.
  const w = p.composite_score.weights;
  const measured = { technical: 1, liquidity: adv20 / u.min_adv20_shares >= 2 ? 1 : 0.7 };
  const present = Object.entries(measured).filter(([k]) => typeof w[k] === 'number');
  const wsum = present.reduce((a, [, wg]) => a + wg, 0);
  metrics.score = wsum > 0 ? present.reduce((a, [k, wg]) => a + (measured[k] * wg) / wsum, 0) : 0;
  metrics.score_factors_measured = present.map(([k]) => k);
  metrics.score_factors_null = Object.keys(w).filter((k) => measured[k] === undefined);
  if (!(metrics.score >= p.composite_score.research_keep_min)) {
    return fail('SCORE_BELOW_CUT', `composite ${metrics.score.toFixed(2)} below research_keep_min ${p.composite_score.research_keep_min}`);
  }

  return { symbol: sym, verdict: 'PASS', reason_code: 'CANDIDATE_PASS', side: 'short', developing: false, metrics };
}

// ---------------------------------------------------------------- the second pattern

// The pullback is the same trend read at a different moment: the fast mean is retested rather than the
// 20-session pole escaped. It exists because of a measurement, not a preference (the params@0000009
// record): on 19 Nov L2 passed 19 of 520 and every one of them died at L3 on spread or option volume,
// while two liquid large caps that were never L2 passers cleared the same caps from their own books.
//
// What this path deliberately does NOT have, and why saying so is part of shipping it:
//   - no relative-strength gate. `strength.rs_vs_spy_20d_min` measures a 20-session impulse, and a retest
//     is the absence of one; carrying the breakout floor here would reject the pattern by construction.
//   - no `developing` state. The trigger is a completed reversal bar, so an unfinished session cannot
//     print one. The run that sees it is the next one, which is the correct latency for a continuation.
//   - no slope gate. A retest flattens the fast mean by definition; only the SMA20/SMA50 level relation is
//     required, which is what makes the trend "still intact" rather than "still accelerating".
// Everything downstream is untouched: same eligibility floors, same composite cut, same L3 caps.
export function pullbackConfig(params, side) {
  const pb = params?.signals?.[side === 'short' ? 'short' : 'long']?.pullback;
  return pb && pb.enabled === true ? pb : null;   // absent, or anything but exactly true, is never screened
}

// One symbol, one side, the retest pattern. Mirrored rather than duplicated: `short` flips which extreme is
// the invalidation, which way the depth is measured and what counts as a reversal bar.
export function screenPullback(sym, bars, spyBars, cfg, opts = {}, side = 'long') {
  const short = side === 'short';
  const p = cfg.params, u = p.universe;
  const pb = pullbackConfig(p, side);
  if (!pb) throw new Error(`BUG: screenPullback called with signals.${side}.pullback disabled — main() gates on pullbackConfig()`);
  const sg = short ? p.signals.short : p.signals.long;
  // The trend definition is shared with the breakout path; 20/50 is not copied into a second block.
  const fast = paramNeed(p.signals.long.trend, 'fast_sma', 'signals.long.trend');
  const slow = paramNeed(p.signals.long.trend, 'slow_sma', 'signals.long.trend');
  // The leg the retest is retracing is measured over the pattern's own published lookback, so the funnel
  // has one trend-length number rather than two that can drift apart.
  const look = paramNeed(sg.breakout, 'lookback_days', `signals.${side}.breakout`);
  const winN = paramNeed(pb, 'retest_lookback_days', `signals.${side}.pullback`);
  const touch = paramNeed(pb, 'touch_within_pct', `signals.${side}.pullback`);
  const depthMax = paramNeed(pb, 'max_depth_pct', `signals.${side}.pullback`);
  const legVolMax = paramNeed(pb.volume, 'pullback_max_multiple_of_trend_leg', `signals.${side}.pullback.volume`);
  const trigVolMin = paramNeed(pb.volume, 'trigger_min_multiple', `signals.${side}.pullback.volume`);
  const rsiMin = paramNeed(pb.strength, 'rsi_min', `signals.${side}.pullback.strength`);
  const rsiMax = paramNeed(pb.strength, 'rsi_max', `signals.${side}.pullback.strength`);
  const adxMin = paramNeed(pb.strength, 'adx_min', `signals.${side}.pullback.strength`);
  if (pb.invalidation !== 'retest_window_extreme') {
    throw new Error(`PARAM_UNKNOWN: signals.${side}.pullback.invalidation is ${JSON.stringify(pb.invalidation)}; `
      + 'scripts/screen_signals.mjs implements only retest_window_extreme, and inventing the other would put a '
      + 'stop level nobody computed into state/candidates.jsonl');
  }

  const metrics = { side, pattern: 'pullback' };
  const fail = (code, why) => ({ symbol: sym, verdict: 'FAIL', reason_code: code, reason: why, side, pattern: 'pullback', metrics });

  const part = partialLastBar(bars, opts.now || new Date().toISOString());
  const b = part.partial ? bars.slice(0, -1) : bars;      // same rule as the breakout paths: finished bars only
  metrics.partial_session_bar = !!part.partial;
  metrics.signal_session_day = b.length ? b[b.length - 1].day : null;
  // fast + slow means, the lookback leg and the retest window, plus the trigger bar. Stated rather than
  // guessed because a too-short fetch reads as "no pullbacks in the market" otherwise.
  const needBars = slow + look + winN + 1;
  if (b.length < needBars) return fail('INSUFFICIENT_HISTORY', `${b.length} completed bars; ${needBars} required for the pullback pattern`);

  const last = b[b.length - 1];
  const closes = b.map((x) => x.close);
  const win = b.slice(-(winN + 1), -1);                    // the retest: `winN` completed sessions before the trigger
  const leg = b.slice(-(winN + 1 + look), -(winN + 1));    // the trend those sessions gave back
  const invalidation = short ? Math.max(...win.map((x) => x.high)) : Math.min(...win.map((x) => x.low));
  const legExtreme = short ? Math.min(...leg.map((x) => x.low)) : Math.max(...leg.map((x) => x.high));
  const winMeanVol = mean(win.map((x) => x.volume)) || 1;
  const legMeanVol = mean(leg.map((x) => x.volume)) || 1;

  metrics.close = last.close;
  metrics.invalidation_level = invalidation;
  metrics.sma_fast = sma(closes, fast);
  metrics.sma_slow = sma(closes, slow);
  metrics.rsi14 = rsiWilder(closes, 14);
  metrics.adx14 = adxWilder(b, 14);
  metrics.adv20_bars_shares = mean(b.slice(-20).map((x) => x.volume));
  metrics.ret20 = last.close / closes[closes.length - 1 - look] - 1;
  if (spyBars && spyBars.length > look) {
    const sc = (part.partial ? spyBars.slice(0, -1) : spyBars).map((x) => x.close);
    metrics.spy_ret20 = sc[sc.length - 1] / sc[sc.length - 1 - look] - 1;
    metrics.rs_vs_spy_20d = metrics.ret20 - metrics.spy_ret20;
  }
  // How far the mean was reached, and how far the retest went past it. Signed in the pullback direction so
  // one formula serves both sides: positive means "the window traded back to the mean".
  metrics.touch_pct = short ? (invalidation - metrics.sma_fast) / metrics.sma_fast
    : (metrics.sma_fast - invalidation) / metrics.sma_fast;
  // The pole of THIS pattern is the retracement it has to undo. The close-to-invalidation distance would be
  // the risk rather than the requirement, and the leg's full range would flatter the gate by making the
  // required move large; the retracement is the smaller, stricter number of the three, which is the one to
  // publish when the reason this pattern exists is that the other one over-priced its candidates.
  metrics.structural_move_pct = short ? (invalidation - legExtreme) / last.close : (legExtreme - invalidation) / last.close;
  metrics.vol_multiple = last.volume / winMeanVol;          // trigger bar against the retest, the writer's key
  metrics.pullback_volume_multiple = winMeanVol / legMeanVol; // distribution into the mean, not away from it

  const adv20 = metrics.adv20_bars_shares;
  if (last.close < u.min_price_usd) return fail('MCAP_FLOOR', `price ${last.close} below the ${u.min_price_usd} share floor`);
  if (opts.mktcap != null && opts.mktcap < u.min_market_cap_usd) {
    return fail('MCAP_FLOOR', `${(opts.mktcap / 1e9).toFixed(2)}B below ${u.min_market_cap_usd / 1e9}B`);
  }
  if (adv20 < u.min_adv20_shares) {
    return fail('ADV_TOO_LOW', `${Math.round(adv20).toLocaleString()} 20-day average shares vs floor ${u.min_adv20_shares.toLocaleString()}`);
  }
  if (opts.lastSessionDay != null && last.day != null && String(last.day) !== String(opts.lastSessionDay)) {
    return fail('DATA_STALE', `last candle ${last.day} is not the last completed session ${opts.lastSessionDay}`);
  }

  if (!(short ? metrics.sma_fast < metrics.sma_slow : metrics.sma_fast > metrics.sma_slow)) {
    return fail('NO_TREND', `SMA${fast} ${metrics.sma_fast.toFixed(2)} not ${short ? 'below' : 'above'} SMA${slow} ${metrics.sma_slow.toFixed(2)} — a pullback continues a trend, it does not create one`);
  }
  if (!(metrics.touch_pct >= -touch)) {
    return fail('NO_PULLBACK', `the ${winN}-session retest reached ${(metrics.touch_pct * 100).toFixed(1)}% from SMA${fast}, which is not within ${touch * 100}% of it`);
  }
  if (!(metrics.touch_pct <= depthMax)) {
    return fail('PULLBACK_TOO_DEEP', `the retest ran ${(metrics.touch_pct * 100).toFixed(1)}% past SMA${fast}, beyond the ${depthMax * 100}% that still counts as a trend`);
  }
  if (!(metrics.pullback_volume_multiple <= legVolMax)) {
    return fail('PULLBACK_VOLUME_RISES', `retest volume ${metrics.pullback_volume_multiple.toFixed(2)}x the trend leg's; a mean reached on rising volume is distribution, not a pullback`);
  }
  const reversal = short ? (last.close < last.open && last.close < metrics.sma_fast)
    : (last.close > last.open && last.close > metrics.sma_fast);
  if (!reversal) {
    return fail('NO_REVERSAL_BAR', `the trigger bar closed ${last.close} (${short ? 'above' : 'below'} its ${last.open} open, ${short ? 'below' : 'above'} SMA${fast} ${metrics.sma_fast.toFixed(2)}); the retest has not been taken`);
  }
  if (!(metrics.vol_multiple >= trigVolMin)) {
    return fail('PULLBACK_TRIGGER_WEAK', `${metrics.vol_multiple.toFixed(2)}x the retest mean volume vs ${trigVolMin}x required`);
  }
  if (!(metrics.adx14 >= adxMin)) return fail('ADX_TOO_LOW', `ADX14 ${metrics.adx14.toFixed(1)} < ${adxMin} (pullback band)`);
  if (!(metrics.rsi14 >= rsiMin && metrics.rsi14 <= rsiMax)) {
    return fail('RSI_OUT_OF_RANGE', `RSI14 ${metrics.rsi14.toFixed(1)} outside the pullback band ${rsiMin}..${rsiMax}`);
  }

  // Same composite, same renormalisation over what was actually measured, same cut. A pattern is not a
  // licence to score differently.
  const w = p.composite_score.weights;
  const measured = { technical: 1, liquidity: adv20 / u.min_adv20_shares >= 2 ? 1 : 0.7 };
  const present = Object.entries(measured).filter(([k]) => typeof w[k] === 'number');
  const wsum = present.reduce((a, [, wg]) => a + wg, 0);
  metrics.score = wsum > 0 ? present.reduce((a, [k, wg]) => a + (measured[k] * wg) / wsum, 0) : 0;
  metrics.score_factors_measured = present.map(([k]) => k);
  metrics.score_factors_null = Object.keys(w).filter((k) => measured[k] === undefined);
  if (!(metrics.score >= p.composite_score.research_keep_min)) {
    return fail('SCORE_BELOW_CUT', `composite ${metrics.score.toFixed(2)} below research_keep_min ${p.composite_score.research_keep_min}`);
  }

  return { symbol: sym, verdict: 'PASS', reason_code: 'CANDIDATE_PASS', side, pattern: 'pullback', developing: false, metrics };
}


// are an interface rather than a detail. It is a function because the selftest has to build one from BOTH
// sides: a short PASS row reached the writer with no `score`, and the writer read `breakout_level` where
// the short metrics carry `breakdown_level` -- either one throws, so 17 of the 18 passers on 19 Nov never
// reached state/candidates.jsonl and the short side of the funnel was silently dead.
export function candidateRow(r, o) {
  const p = o.params, m = r.metrics, short = r.side === 'short';
  const pull = r.pattern === 'pullback';
  // The level X5 is written against belongs to the pattern, and the two patterns do not share one: a
  // breakout is dead when the 20-session pole is retaken from above, a pullback is dead when its retest
  // extreme is. Reading `breakout_level` for a pullback row would put a price the trade has already left
  // behind into the exit reference.
  const level = pull ? m.invalidation_level : (short ? m.breakdown_level : m.breakout_level);
  return {
    ts: o.ts, run_id: o.run_id, config_version: o.config_version, model_version: o.model_version,
    symbol: r.symbol, setup_type: pull ? 'trend_continuation' : (short ? 'breakdown_20d_low' : 'breakout_20d_high'),
    side: short ? 'long_put' : 'long_call',
    score: Number(m.score.toFixed(3)),
    score_breakdown: { technical: 1, liquidity: m.adv20_bars_shares >= 2 * p.universe.min_adv20_shares ? 1 : 0.7,
      flow_confirm: null, news: null, option_attractiveness: null,
      note: 'scripts/screen_signals.mjs measured technical+liquidity from broker candles; flow/news/option factors require their own reads and are null, so the composite weight is renormalized over the two that were measured' },
    trigger: { rule_id: pull ? `signals.${short ? 'short' : 'long'}.pullback.retest_lookback_days`
      : `signals.${short ? 'short' : 'long'}.breakout.lookback_days`,
      level: Number(level.toFixed(4)), close: Number(m.close.toFixed(4)), vol_multiple: Number(m.vol_multiple.toFixed(4)),
      rs_vs_spy_20d: Number((m.rs_vs_spy_20d ?? 0).toFixed(4)), rsi14: Number(m.rsi14.toFixed(2)),
      adx14: Number(m.adx14.toFixed(2)) },
    developing: r.developing === true, entry_eligible: true,
  };
}

// ---------------------------------------------------------------- output

// A daily candle stamped with today's ET date is an unfinished session, and the breakout tests are
// written against completed ones. Measured on 19 Nov at ~10:15 ET: SPY's partial bar carried 9.5M shares
// against a 20-day mean of roughly 70M, so every name in the cohort printed 0.05x-0.25x volume and the
// screen could only ever answer NO_VOLUME_CONFIRMATION. That is a clock artifact, not a market answer,
// and reporting it as the second would be worse than reporting nothing. So during the session the signal
// set runs on bars through the last completed session, and the partial bar is measured separately for the
// `developing` flag the candidate schema already carries.
// The New York wall clock, read the way scripts/preflight_order.mjs and the shared state scripts read it:
// a fixed UTC-5 is an hour wrong for three quarters of the year, and "is this bar finished?" is exactly
// the kind of question an hour decides.
function etDate(iso) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).reduce((a, x) => ({ ...a, [x.type]: x.value }), {});
  return { ymd: `${parts.year}${parts.month}${parts.day}`, hhmm: `${parts.hour}:${parts.minute}` };
}

function partialLastBar(bars, nowIso) {
  if (!bars.length || !nowIso) return { partial: false };
  const last = bars[bars.length - 1];
  if (last.day == null) return { partial: false };
  const { ymd, hhmm } = etDate(nowIso);
  const inSession = hhmm >= '09:30' && hhmm < '16:00';
  return { partial: inSession && String(last.day) === ymd, lastSessionDay: ymd, inSession };
}

function main() {
  if (has('selftest')) return selftest();
  const cfg = { params: readYaml(flag('params', path.join(ROOT, 'config/params.yaml'))) };
  const cohortFile = flag('cohort');
  const klDir = flag('kl-dir');
  if (!cohortFile || !klDir) {
    console.log('usage: --cohort <screener.json> --kl-dir <dir of SYMBOL.json> [--spy SYMBOL.json] [--last-session YYYYMMDD] [--emit-candidates] [--out f] [--selftest]');
    process.exit(2);
  }
  const side = flag('side', 'long');
  let cohort;
  try { cohort = cohortSymbols(loadJson(cohortFile)); } catch (e) { console.log(`COHORT_UNREADABLE ${e.message}`); process.exit(2); }
  if (!cohort.length) { console.log('COHORT_EMPTY — a zero-row screener answer is a data failure, not a market answer'); process.exit(2); }
  let spy = null;
  try { spy = normalize(barsFrom(loadJson(flag('spy', path.join(klDir, 'US.SPY.json'))))); } catch (e) { spy = null; }
  if (!spy || spy.length < 60) { console.log('SPY_UNREADABLE — relative strength cannot be computed without the benchmark candles'); process.exit(2); }

  const results = [];
  for (const row of cohort) {
    let bars = [];
    const f = path.join(klDir, `${row.symbol}.json`);
    if (fs.existsSync(f)) { try { bars = normalize(barsFrom(loadJson(f))); } catch { bars = []; } }
    if (!bars.length) { results.push({ symbol: row.symbol, verdict: 'FAIL', reason_code: 'KLINES_MISSING', metrics: {} }); continue; }
    const o = { brokerAvgVolFactor: row.adv20, mktcap: row.mktcap, lastSessionDay: flag('last-session'), now: flag('now') };
    const out = [];
    // Two patterns, one pass over the candles. The pullback is screened only where the breakout did not
    // already fire: a name that printed a 20-session extreme this session is not simultaneously resting
    // against its mean, and letting both emit would put two candidate rows for one event into
    // state/candidates.jsonl and make the pattern split in the histogram a counting artifact.
    const brk = [];
    if (side !== 'short') brk.push({ row: screenOne(row.symbol, bars, spy, cfg, o), pbSide: 'long' });
    if (side !== 'long') brk.push({ row: screenShortOne(row.symbol, bars, spy, cfg, o), pbSide: 'short' });
    out.push(...brk.map((x) => x.row));
    for (const { row: r, pbSide } of brk) {
      if (r.verdict === 'PASS' || r.verdict === 'DEVELOPING') continue;
      if (!pullbackConfig(cfg.params, pbSide)) continue;
      out.push(screenPullback(row.symbol, bars, spy, cfg, o, pbSide));
    }
    results.push(...out.filter((r) => !(r.reason_code === 'INSUFFICIENT_HISTORY' && side === 'both' && out[0])));
  }

  const passes = results.filter((r) => r.verdict === 'PASS');
  const developing = results.filter((r) => r.verdict === 'DEVELOPING');
  const counts = {};
  // The pattern is part of the key only when there is more than one source, so a single-pattern run prints
  // the histogram the prompts have already been read against.
  const multiPattern = results.some((r) => r.pattern);
  for (const r of results) {
    const k = `${r.verdict}:${r.reason_code}${multiPattern && r.pattern ? `:${r.pattern}` : ''}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  console.log(`side=${side} considered=${results.length} of cohort=${cohort.length} pass=${passes.length} developing=${developing.length}`);
  console.log(Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join('  '));
  // A cohort that fails 520 for 520 on history is a fetch-count problem, not a market answer, and the
  // histogram alone does not say what to ask for. On 19 Nov a 70-bar cohort fetch cost a full cycle to
  // discover it was one bar short of the requirement; the number belongs in the output, not in a comment.
  const histFails = results.filter((r) => r.reason_code === 'INSUFFICIENT_HISTORY').length;
  if (results.length && histFails === results.length) {
    const sg = cfg.params.signals.long;
    console.log(`NOTE every name failed INSUFFICIENT_HISTORY — the candles in ${klDir} are shorter than `
      + `${sg.trend.slow_sma}+${sg.breakout.lookback_days}+1 completed sessions plus the one in progress. `
      + 'Re-fetch the cohort with that many bars; this is not a market verdict.');
  }
  for (const r of results.sort((a, b) => (b.metrics.score ?? -1) - (a.metrics.score ?? -1)).slice(0, 15)) {
    const mt = r.metrics;
    console.log([r.verdict.padEnd(4), r.symbol.padEnd(10), (r.pattern ? `pat=${r.pattern}` : '').padEnd(16),
      r.reason_code.padEnd(22),
      mt.close != null ? `c=${mt.close.toFixed(2)}`.padEnd(12) : ''.padEnd(12),
      mt.breakout_level != null ? `lvl=${mt.breakout_level.toFixed(2)}`.padEnd(14)
        : mt.invalidation_level != null ? `inv=${mt.invalidation_level.toFixed(2)}`.padEnd(14) : ''.padEnd(14),
      mt.vol_multiple != null ? `vol=${mt.vol_multiple.toFixed(2)}x`.padEnd(11) : ''.padEnd(11),
      mt.rsi14 != null ? `rsi=${mt.rsi14.toFixed(1)}`.padEnd(10) : ''.padEnd(10),
      mt.adx14 != null ? `adx=${mt.adx14.toFixed(1)}`.padEnd(10) : ''.padEnd(10),
      mt.rs_vs_spy_20d != null ? `rs=${(mt.rs_vs_spy_20d * 100).toFixed(1)}%`.padEnd(10) : ''.padEnd(10),
      mt.partial_close != null ? `partial c=${mt.partial_close} @${(mt.partial_vol_pace_multiple ?? 0).toFixed(2)}x${mt.partial_close_above_level ? '>lvl' : ''}` : ''].join(' ').replace(/\s+$/, ''));
  }

  const out = { ts: flag('now') || new Date().toISOString(), params_revision: cfg.params.meta.revision,
    cohort_source: cohortFile, considered: results.length, passed: passes.length, results };
  if (flag('out')) fs.writeFileSync(flag('out'), JSON.stringify(out, null, 2));

  if (has('emit-candidates')) {
    const file = flag('candidates', path.join(ROOT, 'state/candidates.jsonl'));
    const rowOpts = { params: cfg.params, ts: out.ts, run_id: flag('run-id', 'local'),
      // Read the four revisions from their files; `params@` was prefixed twice here while meta.revision
      // carried its own prefix, and rules/universe/macro were literals that would have gone on saying
      // 0000004 after any of them moved. scripts/monitor_tick.mjs already reads them correctly.
      config_version: flag('config-version', configVersion(ROOT)),
      model_version: flag('model-version', 'qoder-desktop-local') };
    const lines = passes.map((r) => JSON.stringify(candidateRow(r, rowOpts)));
    if (lines.length) fs.appendFileSync(file, lines.join('\n') + '\n');
    console.log(`candidates_appended=${lines.length} -> ${file}`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- selftest

function selftest() {
  const fails = [];
  const ok = (name, cond, detail = '') => {
    console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
    if (!cond) fails.push(name);
  };
  const params = readYaml(flag('params', path.join(ROOT, 'config/params.yaml')));
  const cfg = { params };
  const u = params.universe, sg = params.signals.long;
  const spy = mkSeries('spybench', 0.0012);

  // The fixture is a noisy uptrend from a seeded generator, not a hand-tuned series. It matters: the
  // published RSI band is 55..75 and a smooth compound rise prints RSI ~100, so a naive fixture "passes"
  // every threshold by being unrealistic and then cannot tell a working gate from a broken one.
  const up = mkSeries('drmb', 0.0035);
  const base = screenOne('UP', up, spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: up[up.length - 1].day });
  const measured = base.verdict === 'PASS'
    ? `rsi=${base.metrics.rsi14.toFixed(1)} adx=${base.metrics.adx14.toFixed(1)} vol=${base.metrics.vol_multiple.toFixed(2)}x rs=${(base.metrics.rs_vs_spy_20d * 100).toFixed(1)}%`
    : base.reason;
  ok('a rising, breakout, volume-confirmed name passes', base.verdict === 'PASS', measured);
  // L3 has to know which option type to quote. A PASS row with no side was read as a put, so a long
  // candidate was screened against calls it never received and reported NO_GREEKS (19 Nov).
  ok('a long PASS row labels its side for the contract selector', base.side === 'long', `side=${base.side}`);

  // The short path had no fixture at all until 20 Nov. That is how its PASS rows reached the candidate
  // writer with no `score` and with `breakdown_level` where the writer read `breakout_level`: the writer
  // threw on every short passer, so on 19 Nov 17 of the 18 L2 candidates never reached
  // state/candidates.jsonl and the short side of the funnel was dead without a single log line.
  const down = mkSeries('drmbdown', -0.0016, -1);
  const shortBase = screenShortOne('DOWN', down, spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: down[down.length - 1].day });
  const shortMeasured = shortBase.verdict === 'PASS'
    ? `rsi=${shortBase.metrics.rsi14.toFixed(1)} adx=${shortBase.metrics.adx14.toFixed(1)} vol=${shortBase.metrics.vol_multiple.toFixed(2)}x rs=${(shortBase.metrics.rs_vs_spy_20d * 100).toFixed(1)}%`
    : shortBase.reason;
  ok('a falling, breakdown, volume-confirmed name passes the short side', shortBase.verdict === 'PASS', shortMeasured);
  ok('a short PASS row labels its side for the contract selector', shortBase.side === 'short', `side=${shortBase.side}`);
  ok('a short PASS row carries the composite score the candidate writer reads',
    Number.isFinite(shortBase.metrics.score), `score=${shortBase.metrics.score}`);
  const rowShort = candidateRow(shortBase, { params, ts: '2026-11-20T00:00:00Z', run_id: 'selftest', config_version: 'selftest', model_version: 'selftest' });
  ok('the candidate row for a short reads the short side\'s own level field',
    rowShort.side === 'long_put' && rowShort.trigger.level === Number(shortBase.metrics.breakdown_level.toFixed(4)),
    `level=${rowShort.trigger.level} breakdown=${shortBase.metrics.breakdown_level}`);
  ok('the fixture lands inside the published strength band, not above it',
    base.metrics.rsi14 >= sg.strength.rsi_min && base.metrics.rsi14 <= sg.strength.rsi_max, `rsi ${base.metrics.rsi14?.toFixed?.(1)}`);

  const mut = (f) => { const b = JSON.parse(JSON.stringify(up)); f(b); return b; };
  const r1 = r2;
  const belowLevel = screenOne('X', mut((b) => { b[b.length - 1].close = b[b.length - 1].high = r1(Math.max(...b.slice(-21, -1).map((x) => x.high)) - 0.5); }), spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: up[up.length - 1].day });
  ok('close below the 20-session high fails NO_BREAKOUT', belowLevel.reason_code === 'NO_BREAKOUT', belowLevel.reason);

  const quiet = screenOne('X', mut((b) => { b[b.length - 1].volume = 1.0e7; }), spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: up[up.length - 1].day });
  ok('volume below the breakout multiple fails NO_VOLUME_CONFIRMATION', quiet.reason_code === 'NO_VOLUME_CONFIRMATION', quiet.reason);

  const falling = screenOne('X', mkSeries('down', -0.004), spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10 });
  ok('a declining series fails before the breakout test', /NO_TREND|ADX_TOO_LOW|RSI_OUT_OF_RANGE/.test(falling.reason_code || ''), falling.reason_code);

  const thinBars = JSON.parse(JSON.stringify(up)).map((b) => ({ ...b, volume: 1e5 }));
  const thin = screenOne('X', thinBars, spy, cfg, { brokerAvgVolFactor: 40e6, mktcap: 4.5e10, lastSessionDay: thinBars[thinBars.length - 1].day });
  ok('the twenty-candle mean decides the ADV floor: a factor 400x the real volume cannot rescue a thin name',
    thin.reason_code === 'ADV_TOO_LOW', thin.reason);
  const wideBars = JSON.parse(JSON.stringify(up)).map((b) => ({ ...b, volume: 6e6 }));
  const wide = screenOne('X', wideBars, spy, cfg, { brokerAvgVolFactor: 1e5, mktcap: 4.5e10, lastSessionDay: wideBars[wideBars.length - 1].day });
  ok('and a factor far below the true volume cannot reject a liquid name',
    wide.reason_code !== 'ADV_TOO_LOW', `${wide.reason_code} at ${wide.metrics.adv20_bars_shares} mean shares`);

  const small = screenOne('X', up, spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: u.min_market_cap_usd - 1, lastSessionDay: up[up.length - 1].day });
  ok('market cap below the floor fails MCAP_FLOOR', small.reason_code === 'MCAP_FLOOR', small.reason);

  const stale = screenOne('X', up, spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: 20200101 });
  ok('a candle older than the last completed session fails DATA_STALE — the 18 Nov six-day-old case', stale.reason_code === 'DATA_STALE', stale.reason);

  const short = screenOne('X', up.slice(0, 60), spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10 });
  ok('fewer bars than slow_sma+lookback+1 fails INSUFFICIENT_HISTORY', short.reason_code === 'INSUFFICIENT_HISTORY', short.reason);

  const noSpy = screenOne('X', up, [], cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: up[up.length - 1].day });
  ok('relative strength stays null rather than invented', noSpy.metrics.rs_vs_spy_20d === undefined && noSpy.verdict === 'PASS', String(noSpy.verdict));

  // The two trend gates are asserted by their REASON text, not merely by a failure. Until 20 Nov both
  // branches read funnel trend_min_history_sessions / trend_fast_sma_lookback under their own names, keys that
  // exist in no config file: `20 >= null` and `null < 50` are both true, so every candidate on either side passed
  // on trend and the histogram could not tell. A case that only demanded "not PASS" would also have been
  // satisfied by the broken code, which is the failure mode selftest_gate.sh was rewritten to avoid.
  const choppy = screenShortOne('X', mkSeries('drmbchop', 0.002, -1), spy, cfg,
    { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10 });
  ok('a breakdown inside a rising 20/50 mean structure fails the short NO_TREND gate by name',
    choppy.reason_code === 'NO_TREND' && /not below SMA/.test(choppy.reason || ''), choppy.reason || choppy.reason_code);

  // The shape has to separate the two trend branches. A whole-series tilt makes SMA20 fall below SMA50, so
  // it fails the LEVEL test and would keep failing whatever the slope test does -- that is not a regression
  // test for the slope. This one rises for 170 sessions, plateaus, and gives back ~2% over the last five:
  // measured SMA20 273.77 is above SMA50 268.72 (level branch satisfied, so the reason cannot be that) and
  // below the 20-session mean taken five sessions earlier, 276.48 (slope branch, and only it).
  const matured = mkPlain(200, (i) => (i < 170 ? 100 * Math.pow(1.006, i)
    : i < 195 ? 100 * Math.pow(1.006, 170) : 100 * Math.pow(1.006, 170) * Math.pow(0.98, i - 195)));
  const flattened = screenOne('X', matured, spy, cfg, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: matured[matured.length - 1].day });
  ok('a declining 20-session mean fails the long slope gate by name',
    flattened.reason_code === 'NO_TREND' && /slope negative over \d+ sessions/.test(flattened.reason || ''),
    flattened.reason || flattened.reason_code);

  // A threshold missing from params must be a crash at the top of the run, not a gate that quietly stops
  // gating. `funnel.trend_*` did exactly that for a day, so this is the regression for the class.
  const noTrendKey = (() => {
    const broken = JSON.parse(JSON.stringify(params));
    delete broken.signals.long.trend.slow_slope_lookback;
    try { screenOne('X', up, spy, { params: broken }, { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10 }); return 'RETURNED NORMALLY'; }
    catch (e) { return e.message; }
  })();
  ok('a threshold missing from params is PARAM_MISSING, never a vacuous test',
    /PARAM_MISSING/.test(noTrendKey), noTrendKey.slice(0, 96));

  // ---- the pullback pattern (params@0000009)
  // Each negative control below flips exactly one clause of the pattern and asserts the clause's NAME.
  // That is the standard this file holds itself to after the 19 Nov short-side outage: a case that only
  // demands "not PASS" is satisfied by any bug, including the one it was written to catch.
  const pbBars = mkSeries('drmbpb2', 0.005, 1, 'pullback');
  const pbOpts = { brokerAvgVolFactor: 2.1e7, mktcap: 4.5e10, lastSessionDay: pbBars[pbBars.length - 1].day };
  // The arithmetic below runs against an explicitly enabled copy. `enabled: false` is the operator's
  // falsifier for the experiment, and a pattern that stopped being tested because it stopped being traded
  // is the 19 Nov silent-control failure again — the gate would have gone on reporting a screening answer
  // nobody computed. What the switch itself does is tested end to end against the real entry point below.
  const pbCfg = { params: (() => { const c = JSON.parse(JSON.stringify(params));
    c.signals.long.pullback.enabled = true; c.signals.short.pullback.enabled = true; return c; })() };
  const pb = (b, side, opts = pbOpts) => screenPullback('PB', b, spy, pbCfg, opts, side);
  const pbBase = pb(pbBars, 'long');
  const pbDetail = (r) => {
    const mt = r.metrics;
    return r.verdict === 'PASS'
      ? `touch ${(mt.touch_pct * 100).toFixed(2)}% rsi ${mt.rsi14.toFixed(1)} adx ${mt.adx14.toFixed(1)} pvol ${mt.pullback_volume_multiple.toFixed(2)}x trig ${mt.vol_multiple.toFixed(2)}x`
      : `${r.reason_code} ${String(r.reason || '').slice(0, 70)}`;
  };
  ok('a retest of the mean inside a rising trend passes the pullback pattern', pbBase.verdict === 'PASS', pbDetail(pbBase));
  ok('a pullback PASS row carries its pattern and its side', pbBase.pattern === 'pullback' && pbBase.side === 'long',
    `pattern=${pbBase.pattern} side=${pbBase.side}`);

  // Mirrored rather than separately tuned: 1/price turns a rise into a fall and swaps high with low, so
  // the short gates are tested against the same shape the long gates were, with the volume profile — which
  // is the pattern's premise — carried over unchanged.
  const mirror = (bs) => { const k = bs[0].close * 100; return bs.map((x) => ({ close: r2(k / x.close), high: r2(k / x.low), low: r2(k / x.high), open: r2(k / x.open), volume: x.volume, time: x.time, day: x.day })); };
  const pbShort = pb(mirror(pbBars), 'short', { ...pbOpts });
  ok('the same shape inverted passes the mirrored short pullback', pbShort.verdict === 'PASS', pbDetail(pbShort));

  const pbmut = (f) => { const b = JSON.parse(JSON.stringify(pbBars)); f(b); return b; };
  const winIdx = () => { const from = pbBars.length - 11, to = pbBars.length - 2; return [from, to]; };
  // The window has to miss the mean from ABOVE, which is why this lifts all ten sessions rather than
  // tilting them: a tilt moves SMA20 with it. Lifting the window 8% moves SMA20 about 4% and leaves the
  // retest high above the mean, which is the only shape `NO_PULLBACK` is for.
  const noTouch = pb(pbmut((b) => { const [from, to] = winIdx(); for (let i = from; i <= to; i++) { for (const k of ['close', 'high', 'low', 'open']) b[i][k] = r2(b[i][k] * 1.08); } }), 'long');
  ok('a fade that never reaches the mean is NO_PULLBACK, not a shallower pullback',
    noTouch.reason_code === 'NO_PULLBACK' && /not within/.test(String(noTouch.reason)), pbDetail(noTouch));
  const tooDeep = pb(pbmut((b) => { const [from, to] = winIdx(); for (let i = from; i <= to; i++) { const f = 1 - 0.006 * (i - from + 1); for (const k of ['close', 'high', 'low', 'open']) b[i][k] = r2(b[i][k] * f); } }), 'long');
  ok('a retest through the mean is PULLBACK_TOO_DEEP — a broken trend is not a pullback',
    tooDeep.reason_code === 'PULLBACK_TOO_DEEP' && /past SMA/.test(String(tooDeep.reason)), pbDetail(tooDeep));
  const heavyRetest = pb(pbmut((b) => { const [from, to] = winIdx(); for (let i = from; i <= to; i++) b[i].volume = Math.round(b[i].volume * 2.2); }), 'long');
  ok('a mean reached on rising volume is PULLBACK_VOLUME_RISES, the distribution clause by name',
    heavyRetest.reason_code === 'PULLBACK_VOLUME_RISES' && /distribution/.test(String(heavyRetest.reason)), pbDetail(heavyRetest));
  const noReversal = pb(pbmut((b) => { const l = b[b.length - 1]; l.close = r2(l.open * 0.99); l.high = r2(l.open * 1.002); l.low = r2(l.close * 0.996); }), 'long');
  ok('a trigger bar that does not reclaim the mean is NO_REVERSAL_BAR',
    noReversal.reason_code === 'NO_REVERSAL_BAR' && /has not been taken/.test(String(noReversal.reason)), pbDetail(noReversal));
  const weakTrigger = pb(pbmut((b) => { b[b.length - 1].volume = Math.round(b[b.length - 1].volume * 0.3); }), 'long');
  ok('a reclaim on thin volume is PULLBACK_TRIGGER_WEAK',
    weakTrigger.reason_code === 'PULLBACK_TRIGGER_WEAK' && /the retest mean volume/.test(String(weakTrigger.reason)), pbDetail(weakTrigger));
  const againstTrend = pb(mkSeries('drmbdown', -0.0016, -1, 'breakout'), 'long');
  ok('a pullback against the wrong-side trend is NO_TREND, the level clause not the slope',
    againstTrend.reason_code === 'NO_TREND' && /continues a trend/.test(String(againstTrend.reason)), pbDetail(againstTrend));

  // The handoff is the interface: L3 and the screening agent read `trigger.level`, and for this pattern
  // the price that invalidates the trade is the retest extreme, not a flagpole the trade left behind.
  const rowPb = candidateRow(pbBase, { params, ts: '2026-11-20T00:00:00Z', run_id: 'selftest', config_version: 'selftest', model_version: 'selftest' });
  ok('the pullback candidate row carries the retest extreme as its exit reference',
    rowPb.setup_type === 'trend_continuation' && rowPb.side === 'long_call'
    && rowPb.trigger.level === Number(pbBase.metrics.invalidation_level.toFixed(4))
    && rowPb.trigger.rule_id === 'signals.long.pullback.retest_lookback_days',
    `setup=${rowPb.setup_type} level=${rowPb.trigger.level} rule=${rowPb.trigger.rule_id}`);
  const rowPbShort = candidateRow(pbShort, { params, ts: '2026-11-20T00:00:00Z', run_id: 'selftest', config_version: 'selftest', model_version: 'selftest' });
  ok('and the mirrored row is a put against its own invalidation',
    rowPbShort.setup_type === 'trend_continuation' && rowPbShort.side === 'long_put'
    && rowPbShort.trigger.level === Number(pbShort.metrics.invalidation_level.toFixed(4))
    && rowPbShort.trigger.rule_id === 'signals.short.pullback.retest_lookback_days',
    `side=${rowPbShort.side} level=${rowPbShort.trigger.level}`);
  ok('a pullback PASS row carries every number the candidate writer reads',
    ['close', 'vol_multiple', 'rsi14', 'adx14', 'score', 'invalidation_level', 'structural_move_pct']
      .every((k) => Number.isFinite(pbBase.metrics[k])),
    ['close', 'vol_multiple', 'rsi14', 'adx14', 'score', 'invalidation_level', 'structural_move_pct']
      .filter((k) => !Number.isFinite(pbBase.metrics[k])).join('+') || 'complete');
  ok('the pullback pole is the retracement, so the expected-move gate keeps a strict denominator',
    pbBase.metrics.structural_move_pct > 0 && pbBase.metrics.structural_move_pct < 0.15,
    `${(pbBase.metrics.structural_move_pct * 100).toFixed(2)}% from a $${pbBase.metrics.close.toFixed(2)} close`);

  // Fail closed on the switch itself: an absent or false `enabled` must produce no rows at all, because a
  // pattern that defaults to on when its config is missing is a pattern nobody approved.
  const offCfg = JSON.parse(JSON.stringify(params));
  delete offCfg.signals.long.pullback.enabled;
  const falseCfg = JSON.parse(JSON.stringify(params));
  falseCfg.signals.short.pullback.enabled = false;
  ok('a missing or false pullback `enabled` is never screened',
    pullbackConfig(offCfg, 'long') === null && pullbackConfig(falseCfg, 'short') === null
    && pullbackConfig(pbCfg.params, 'long') !== null, String(pullbackConfig(offCfg, 'long')));
  const unknownInvalidation = (() => {
    const broken = JSON.parse(JSON.stringify(pbCfg.params));
    broken.signals.long.pullback.invalidation = 'atr_multiple';
    try { screenPullback('PB', pbBars, spy, { params: broken }, pbOpts, 'long'); return 'RETURNED NORMALLY'; }
    catch (e) { return e.message; }
  })();
  ok('an invalidation style this file cannot compute is refused, not improvised',
    /PARAM_UNKNOWN/.test(unknownInvalidation), unknownInvalidation.slice(0, 90));

  // End to end through the real entry point, because the two claims above are about this file's functions
  // and the claim in config/params.yaml is about the run: that one event produces one candidate row, and
  // that `enabled: false` is what ends the experiment. Neither is visible from a unit case, and the second
  // is the falsifier — a switch the funnel ignores would leave the record claiming an experiment that never
  // stopped. The fixture is written to a temp tree and the script is spawned the way the funnel spawns it.
  const e2eDir = fs.mkdtempSync(path.join('/tmp/', 'screen-e2e-'));
  const klDir = path.join(e2eDir, 'kl');
  fs.mkdirSync(klDir);
  const wKl = (name, bars) => fs.writeFileSync(path.join(klDir, `${name}.json`),
    JSON.stringify({ kline_list: bars.map((b) => ({ close: b.close, high: b.high, low: b.low, open: b.open,
      volume: b.volume, time: b.time, date: b.day })) }));
  const brkBars = mkSeries('drmb', 0.0035);                       // prints a new 20-session high
  wKl('US.SPY', spy); wKl('US.BRK', brkBars); wKl('US.PB', pbBars);
  const e2eCohort = path.join(e2eDir, 'cohort.json');
  fs.writeFileSync(e2eCohort, JSON.stringify({ names: [
    { symbol: 'US.BRK', price: brkBars[brkBars.length - 1].close, market_cap: 4.5e10, adv20: 2.1e7 },
    { symbol: 'US.PB', price: pbBars[pbBars.length - 1].close, market_cap: 4.5e10, adv20: 2.1e7 }] }));
  const e2eRun = (tag, paramsObj) => {
    const pfile = path.join(e2eDir, `${tag}.json`);
    fs.writeFileSync(pfile, JSON.stringify(paramsObj));
    const cfile = path.join(e2eDir, `${tag}.candidates.jsonl`);
    fs.writeFileSync(cfile, '');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/screen_signals.mjs'),
      '--params', pfile, '--cohort', e2eCohort, '--kl-dir', klDir, '--side', 'both',
      '--emit-candidates', '--candidates', cfile, '--out', path.join(e2eDir, `${tag}.out.json`)],
      { encoding: 'utf8' });
    if (r.status !== 0) return { err: `exit=${r.status} ${String(r.stderr || r.stdout).split('\n')[0]}`, rows: [] };
    return { err: '', rows: fs.readFileSync(cfile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
  };
  const ruleOf = (row) => String(row.trigger && row.trigger.rule_id);
  const shape = (res) => res.err || res.rows.map((r) => `${r.symbol}:${ruleOf(r)}`).join(' ') || 'no rows';
  const on = e2eRun('enabled', pbCfg.params);
  ok('the real run emits exactly one candidate row per name, so an event is not counted twice',
    on.rows.length === 2 && on.rows.every((r) => on.rows.filter((x) => x.symbol === r.symbol).length === 1),
    shape(on));
  ok('and each row is labelled by the pattern that actually fired on it',
    ruleOf(on.rows.find((r) => r.symbol === 'US.BRK')) === 'signals.long.breakout.lookback_days'
    && ruleOf(on.rows.find((r) => r.symbol === 'US.PB')) === 'signals.long.pullback.retest_lookback_days',
    shape(on));
  const pbOff = JSON.parse(JSON.stringify(pbCfg.params));
  pbOff.signals.long.pullback.enabled = false;
  pbOff.signals.short.pullback.enabled = false;
  const off = e2eRun('pboff', pbOff);
  ok('signals.*.pullback.enabled false removes the pullback rows from the run, not just from the comment',
    off.rows.length === 1 && off.rows.every((r) => !ruleOf(r).includes('pullback')), shape(off));

  // The provenance string every candidate and decision line carries. `meta.revision` gained its own
  // `params@` prefix at some point in 2026 while these writers still prepended one, and state/candidates.jsonl
  // holds the row that proves it: `params@params@0000008`. A judge reading that cannot attribute the trade,
  // which is the claim README.md makes about the stamp.
  const stamp = configVersion(ROOT);
  ok('the provenance stamp is four revisions, unprefixed twice, from the files themselves',
    /^params@\d{7} rules@\d{7} universe@\d{7} macro@\d{7}$/.test(stamp) && stamp.split(' ')[0] === params.meta.revision,
    stamp);

  // Indicator values are asserted against a closed-form series, not against the code's own output.
  const straight = mkPlain(20, (i) => 100 + i);               // every session higher than the last
  ok('RSI of a monotonic rise is 100', Math.abs(rsiWilder(straight.map((b) => b.close), 14) - 100) < 1e-9);
  const flat = mkPlain(20, () => 100);
  ok('RSI of an unchanged series is 50', Math.abs(rsiWilder(flat.map((b) => b.close), 14) - 50) < 1e-9);
  const zig = mkPlain(40, (i) => 100 + (i % 2 ? 2 : -2));
  ok('RSI of an alternating rise/fall series sits within 5 of the midpoint', Math.abs(rsiWilder(zig.map((b) => b.close), 14) - 50) < 5, rsiWilder(zig.map((b) => b.close), 14).toFixed(2));
  ok('ADX of an unchanged series is 0 or undefined rather than a passed value', (() => { const v = adxWilder(flat, 14); return v === null || v < 5; })(), String(adxWilder(flat, 14)));
  ok('ADX of a strong trend clears the published minimum', adxWilder(up, 14) >= sg.strength.adx_min, adxWilder(up, 14)?.toFixed(1));

  // Screener envelope parsing is asserted against the payload shape, because an empty item list reads as
  // "the market has nothing" and would be believed.
  const sample = { data: { items: [{ code: 'US.TEST', results: [
    { simple_property_result: { property: { name: F.last }, res: { ival: '1433480' } } },
    { cumulative_property_result: { property: { name: F.avgVol, days: 20, period_average: 1 }, res: { ival: '33927386' } } },
  ] }] }, pagination: { total: 58, has_more: true } };
  const cs = cohortSymbols(sample);
  ok('screener rows decode last price and 20-day average volume', cs[0].last === 1433.48 && cs[0].adv20 === 33927386, JSON.stringify(cs[0]));
  ok('an empty screener payload yields an empty list the caller refuses', cohortSymbols({ data: { items: [] } }).length === 0);
  // The L0 artifact is a `{names:[…]}` eligibility record, not a screener page. It is what the research
  // prompt hands this file, so the citation and the reader have to agree or the run improvises again.
  const uni = cohortSymbols({ fetched_at: '2026-11-19T12:00:00Z', names: [
    { symbol: 'US.AAPL', sector: 'Consumer Electronics', price: 352.46, market_cap: 5.12e12, adv20: null },
    { symbol: 'US.NOW', sector: 'Software', price: 816.75, market_cap: 9.9e11 },
    { symbol: null, price: 1 },
  ] });
  ok('the eligibility artifact is a cohort: symbols, price and market cap come through, a null row is dropped',
    uni.length === 2 && uni[0].symbol === 'US.AAPL' && uni[0].last === 352.46 && uni[1].mktcap === 9.9e11, JSON.stringify(uni));
  ok('a universe artifact with no names is still the empty cohort the caller refuses',
    cohortSymbols({ names: [] }).length === 0);

  const kenv = normalize(barsFrom({ kline_list: [
    { time_key: 2, date: 20260102, close_price: '10', high_price: '11', low_price: '9', open_price: '9.5', volume: '1000' },
    { time_key: 1, date: 20260101, close_price: '9', high_price: '9.5', low_price: '8.5', open_price: '9', volume: '1000' },
  ] }));
  ok('candles sort oldest-first and parse string fields', kenv.length === 2 && kenv[0].day === 20260101 && kenv[1].close === 10);
  ok('a zero-priced candle is dropped, not averaged in', normalize(barsFrom({ kline_list: [{ time_key: 3, close_price: 0, high_price: 0, low_price: 0, volume: 0 }, ...[{ time_key: 1, close_price: 9, high_price: 9.5, low_price: 8.5, volume: 10 }, { time_key: 2, close_price: 10, high_price: 11, low_price: 9, volume: 10 }]] })).length === 2);

  const t = path.join(fs.mkdtempSync(path.join('/tmp/', 'screen-')), 'c.jsonl');
  fs.writeFileSync(t, '');
  const passes2 = [base, shortBase].filter((r) => r.verdict === 'PASS');
  // Asserted on both sides, which the long-only version of this line never did: it read `breakout_level`
  // for every row, so it could not see that a short PASS carries `breakdown_level` and no score at all --
  // the two things that threw in the writer.
  const writerKeys = (r) => ['close', 'vol_multiple', 'rsi14', 'adx14', 'score',
    r.side === 'short' ? 'breakdown_level' : 'breakout_level'];
  ok('every PASS row, long or short, carries the numbers the candidate writer reads',
    passes2.length === 2 && passes2.every((r) => writerKeys(r).every((k) => Number.isFinite(r.metrics[k]))),
    passes2.map((r) => `${r.side}: ${writerKeys(r).filter((k) => !Number.isFinite(r.metrics[k])).join('+') || 'complete'}`).join(' | '));

  console.log(fails.length ? `\nselftest: ${fails.length} FAIL — ${fails.join(', ')}` : '\nselftest: all cases pass');
  process.exit(fails.length ? 3 : 0);
}

// A seeded walk so the fixtures are reproducible and are not tuned to whatever the code returns.
function mkSeries(seed, drift, dir = 1, shape = 'breakout') {
  let s = 0;
  for (const ch of seed) s = (s * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const bars = mkPlain(200, () => 0);
  let c = 100;
  for (let i = 0; i < 200; i++) {
    c = c * (1 + drift + (rnd() - 0.5) * 0.035);
    const cl = r2(c);
    bars[i] = { close: cl, high: r2(cl * (1 + 0.004 + rnd() * 0.006)), low: r2(cl * (1 - (0.004 + rnd() * 0.006))),
      open: cl, volume: Math.round(1.2e7 + rnd() * 6e6), time: 1700000000000 + i * 86400000, day: dayCode(i) };
  }
  // The trend has to be built into the fixture, not hoped for from the seed. The noise here is ~1% a bar,
  // which dominates a 0.16%/day drift when it is averaged over the 20 and 50 sessions the trend test
  // compares -- so `sma_fast` landed above `sma_slow` on the "downtrend" fixture and the short side failed
  // its own pattern. It only looks like a new failure: the short NO_TREND gate was reading a funnel key
  // that exists in no config file (`null < 50` is true), so the fixture never had to be in a downtrend.
  // The taper is applied to the bars BEFORE the trigger window on purpose. Tilting the recent bars also
  // tilts RSI and ADX, which the published strength bands are tuned against (a whole-series tilt put the
  // short fixture at rsi 22.8 against a 25 floor), and an ordering device that breaks the test it is
  // feeding is not a fixture. Scaling the older 50 bars by up to 5% moves the 50-session mean by ~2% and
  // leaves the 20-session mean, the breakout bar and every tuned metric exactly where they were.
  const taperEnd = bars.length - 21, taperSpan = 50, taperPct = -0.03 * dir;
  for (let i = taperEnd - taperSpan; i < taperEnd; i++) {
    if (i < 0) continue;
    const f = 1 + taperPct * ((taperEnd - i) / taperSpan);
    for (const k of ['close', 'high', 'low', 'open']) bars[i][k] = r2(bars[i][k] * f);
  }
  // The last session is the breakout itself: above the prior 20-session high on 3.1x the mean volume.
  // `dir` is -1 for the short side's fixture, which is the same event mirrored: below the prior low, on
  // the same volume pace. The screen's own breakout tests are mirrored too, so a fixture that only ever
  // breaks out leaves the short path with no coverage at all -- and it did.
  const prior = bars.slice(-21, -1);
  const meanVol = prior.reduce((a, b) => a + b.volume, 0) / 20;
  const last = bars[bars.length - 1];
  if (shape === 'pullback') {
    // The same trend read after it rested: ten sessions back toward the fast mean, then one bar that
    // reclaims it on expanding volume and shrinking volume into the mean. Two things here are deliberate
    // rather than tuned:
    //   - the fade per session is tied to the drift (1.4x it), because a retest only reads as a retest when
    //     it beats the trend it is resting from. At 1.0x the two cancel and the series goes sideways, which
    //     leaves RSI wherever the trend left it and tests nothing.
    //   - `dir` mirrors the whole construction. A fixture that only ever breaks out leaves the mirrored
    //     gates untested, which is the hole that killed the short-side writer on 19 Nov.
    const fadeN = 10, fadeEach = Math.abs(drift) * 1.4, volFade = 0.55;
    for (let k = 1; k <= fadeN; k++) {
      const i = bars.length - 1 - fadeN + k - 1;
      const f = 1 - fadeEach * k * dir;
      for (const key of ['close', 'high', 'low', 'open']) bars[i][key] = r2(bars[i][key] * f);
      bars[i].volume = Math.round(bars[i].volume * (1 - volFade * (k / fadeN)));
    }
    const win = bars.slice(-(fadeN + 1), -1);
    const winMeanVol = win.reduce((a, b) => a + b.volume, 0) / win.length;
    const prev = bars[bars.length - 2];
    last.open = r2(prev.close * (1 - 0.002 * dir));
    last.close = r2(prev.close * (1 + 0.03 * dir));
    last.high = r2(Math.max(last.close, last.open) * 1.004);
    last.low = r2(Math.min(last.close, last.open) * 0.996);
    last.volume = Math.round(1.6 * winMeanVol);
    return bars;
  }
  if (dir === 1) {
    const level = Math.max(...prior.map((b) => b.high));
    last.close = r2(level * 1.012);
    last.high = r2(last.close * 1.003);
    last.low = bars[bars.length - 2].close;
  } else {
    const level = Math.min(...prior.map((b) => b.low));
    last.close = r2(level * 0.988);
    last.low = r2(last.close * 0.997);
    last.high = bars[bars.length - 2].close;
  }
  last.volume = Math.round(3.1 * meanVol);
  return bars;
}

function mkPlain(count, fn) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = r2(fn(i, count));
    out.push({ close: c, high: r2(c * 1.004), low: r2(c * 0.996), open: r2(c * 0.999), volume: 1.5e7,
      time: 1700000000000 + i * 86400000, day: dayCode(i) });
  }
  return out;
}
const r2 = (x) => Math.round(x * 100) / 100;
function dayCode(i) {
  const d = new Date(Date.UTC(2026, 3, 1 + i));
  return Number(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
