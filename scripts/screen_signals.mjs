#!/usr/bin/env node
/*
 * scripts/screen_signals.mjs — compute the long-side signal set from broker candles, in code.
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

const ROOT = path.resolve(decodeURIComponent(new URL('.', import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const flag = (f, d) => { const i = argv.indexOf(`--${f}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

// ---------------------------------------------------------------- config

function readYaml(file) {
  const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write YAML.load_file(ARGV[0]).to_json', file], { encoding: 'utf8' });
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
  const p = cfg.params, u = p.universe, sg = p.signals.long, fn = p.funnel, st = sg.strength;
  const look = sg.breakout.lookback_days, fast = sg.trend.fast_sma, slow = sg.trend.slow_sma;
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
  metrics.sma_fast_prev = mean(closes.slice(-(fast + fn.trend_min_history_sessions), -(fn.trend_min_history_sessions)));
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
    return fail('NO_TREND', `SMA${fast} slope negative over ${fn.trend_min_history_sessions} sessions`);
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
  const p = cfg.params, u = p.universe, ss = p.signals.short, st = ss.strength, fn = p.funnel;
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
  const slow = fn.trend_min_history_sessions * 10 > 50 ? 50 : 50;     // the slow SMA the trend test is written against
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
  metrics.sma_fast = sma(closes, fn.trend_fast_sma_lookback);
  metrics.sma_slow = sma(closes, slow);
  metrics.sma_fast_prev = mean(closes.slice(-(fn.trend_fast_sma_lookback + fn.trend_min_history_sessions), -fn.trend_min_history_sessions));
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
    return fail('NO_TREND', `SMA${fn.trend_fast_sma_lookback} ${metrics.sma_fast.toFixed(2)} not below SMA${slow} ${metrics.sma_slow.toFixed(2)} — the short book is for risk-off regimes`);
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

// The candidate row is the handoff to the contract selector and the screening agent, so its field names
// are an interface rather than a detail. It is a function because the selftest has to build one from BOTH
// sides: a short PASS row reached the writer with no `score`, and the writer read `breakout_level` where
// the short metrics carry `breakdown_level` -- either one throws, so 17 of the 18 passers on 19 Nov never
// reached state/candidates.jsonl and the short side of the funnel was silently dead.
export function candidateRow(r, o) {
  const p = o.params, m = r.metrics, short = r.side === 'short';
  const level = short ? m.breakdown_level : m.breakout_level;
  return {
    ts: o.ts, run_id: o.run_id, config_version: o.config_version, model_version: o.model_version,
    symbol: r.symbol, setup_type: short ? 'breakdown_20d_low' : 'breakout_20d_high',
    side: short ? 'long_put' : 'long_call',
    score: Number(m.score.toFixed(3)),
    score_breakdown: { technical: 1, liquidity: m.adv20_bars_shares >= 2 * p.universe.min_adv20_shares ? 1 : 0.7,
      flow_confirm: null, news: null, option_attractiveness: null,
      note: 'scripts/screen_signals.mjs measured technical+liquidity from broker candles; flow/news/option factors require their own reads and are null, so the composite weight is renormalized over the two that were measured' },
    trigger: { rule_id: short ? 'signals.short.breakout.lookback_days' : 'signals.long.breakout.lookback_days',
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
    if (side !== 'short') out.push(screenOne(row.symbol, bars, spy, cfg, o));
    if (side !== 'long') out.push(screenShortOne(row.symbol, bars, spy, cfg, o));
    results.push(...out.filter((r) => !(r.reason_code === 'INSUFFICIENT_HISTORY' && side === 'both' && out[0])));
  }

  const passes = results.filter((r) => r.verdict === 'PASS');
  const developing = results.filter((r) => r.verdict === 'DEVELOPING');
  const counts = {};
  for (const r of results) counts[`${r.verdict}:${r.reason_code}`] = (counts[`${r.verdict}:${r.reason_code}`] || 0) + 1;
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
    console.log([r.verdict.padEnd(4), r.symbol.padEnd(10), r.reason_code.padEnd(22),
      mt.close != null ? `c=${mt.close.toFixed(2)}`.padEnd(12) : ''.padEnd(12),
      mt.breakout_level != null ? `lvl=${mt.breakout_level.toFixed(2)}`.padEnd(14) : ''.padEnd(14),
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
      config_version: flag('config-version',
        `params@${String(cfg.params.meta.revision).padStart(7, '0')} rules@0000004 universe@0000004 macro@0000001`),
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
function mkSeries(seed, drift, dir = 1) {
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
  // The last session is the breakout itself: above the prior 20-session high on 3.1x the mean volume.
  // `dir` is -1 for the short side's fixture, which is the same event mirrored: below the prior low, on
  // the same volume pace. The screen's own breakout tests are mirrored too, so a fixture that only ever
  // breaks out leaves the short path with no coverage at all -- and it did.
  const prior = bars.slice(-21, -1);
  const meanVol = prior.reduce((a, b) => a + b.volume, 0) / 20;
  const last = bars[bars.length - 1];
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
