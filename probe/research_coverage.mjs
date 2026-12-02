#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const params = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate((YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])))', join(root, 'config/params.yaml')], { encoding: 'utf8' }));
const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const finite = v => typeof v === 'number' && Number.isFinite(v);

export function historyFeatures(rows, sessionDate) {
  const cutoff = Number(sessionDate.replaceAll('-', ''));
  const bars = rows.filter(r => r.date < cutoff).sort((a, b) => a.date - b.date);
  if (new Set(bars.map(r => r.date)).size !== bars.length) throw Error('DUPLICATE_HISTORY_DATE');
  const trend = params.signals.long.trend;
  const required = trend.slow_sma + trend.slow_slope_lookback;
  if (bars.length < required || bars.some(r => ![r.close_price, r.high_price, r.low_price, r.volume].every(finite)
      || r.close_price <= 0 || r.low_price <= 0 || r.high_price < r.low_price || r.volume < 0)) throw Error('INVALID_HISTORY');
  const closes = bars.map(r => r.close_price);
  const avg = (count, offset = 0) => mean(closes.slice(-count - offset, offset ? -offset : undefined));
  const n = params.signals.long.breakout.lookback_days;
  const recent = bars.slice(-n);
  const fast = avg(trend.fast_sma), slow = avg(trend.slow_sma);
  const slowPrior = avg(trend.slow_sma, trend.slow_slope_lookback);
  return {
    completed_bars: bars.length, through_date: bars.at(-1).date,
    sma_fast: fast, sma_slow: slow, sma_slow_prior: slowPrior,
    trend_long: fast > slow && slow > slowPrior,
    trend_short: fast < slow && slow < slowPrior,
    return_20d: closes.at(-1) / closes.at(-1 - n) - 1,
    adv20: mean(recent.map(r => r.volume)),
    breakout_high: Math.max(...recent.map(r => r.high_price)),
    breakout_low: Math.min(...recent.map(r => r.low_price)),
  };
}

export function selectHistoryQueue(symbols, histories, limit) {
  if (!Number.isInteger(limit) || limit <= 0) throw Error('INVALID_QUEUE_LIMIT');
  return [...new Set(symbols)].filter(s => !histories[s]).sort().slice(0, limit);
}

async function run() {
  const cli = process.argv[2];
  if (!cli || !cli.startsWith('/') || process.argv.length !== 3) throw Error('usage: node probe/research_coverage.mjs /absolute/path/to/moomoo');
  const out = join(root, 'probe/out/research');
  mkdirSync(out, { recursive: true });
  const cachePath = join(out, 'cache.json');
  const sessionDate = day();
  let cache = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : null;
  if (!cache || cache.session_date !== sessionDate) cache = { session_date: sessionDate, membership: {}, snapshots: {}, histories: {}, passes: [] };
  let lastCall = 0;
  const call = async args => {
    if (!['valuation', 'snapshot', 'kline'].includes(args[0])) throw Error('READ_ONLY_BOUNDARY');
    const wait = params.funnel.request_min_interval_ms - (Date.now() - lastCall);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastCall = Date.now();
    const data = JSON.parse(execFileSync(cli, [...args, '--format', 'json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
    if (data.ret_code != null && data.ret_code !== 0) throw Error(`BROKER_ERROR:${data.ret_code}`);
    return data;
  };
  const save = () => {
    writeFileSync(`${cachePath}.tmp`, JSON.stringify(cache));
    renameSync(`${cachePath}.tmp`, cachePath);
  };
  for (const [name, symbol] of [['sp500', 'US..SPX'], ['nasdaq100', 'US..NDX']]) {
    if (cache.membership[name]) continue;
    const rows = [], cursors = new Set();
    let cursor = '', total;
    while (true) {
      if (cursors.has(cursor)) throw Error('MEMBERSHIP_CURSOR_LOOP');
      cursors.add(cursor);
      const page = await call(['valuation', symbol, '--view', 'index-stocks', '--limit', '50', '--sort-type', '1', ...(cursor ? ['--next-key', cursor] : [])]);
      if (!Array.isArray(page.data?.stock_list) || typeof page.pagination?.has_more !== 'boolean') throw Error('MEMBERSHIP_SHAPE');
      if (total != null && total !== page.pagination.total) throw Error('MEMBERSHIP_TOTAL_CHANGED');
      total = page.pagination.total;
      rows.push(...page.data.stock_list);
      if (!page.pagination.has_more) break;
      cursor = page.pagination.next_key;
      if (typeof cursor !== 'string' || !cursor) throw Error('MEMBERSHIP_CURSOR_MISSING');
    }
    if (rows.length !== total || new Set(rows.map(r => r.symbol)).size !== total || rows.some(r => !/^US\.[A-Z0-9.-]+$/.test(r.symbol))) throw Error('MEMBERSHIP_INCOMPLETE');
    cache.membership[name] = { source: 'broker valuation index-stocks', index: symbol, fetched_at: new Date().toISOString(), total, symbols: rows.map(r => r.symbol).sort() };
    save();
  }
  const symbols = [...new Set([...Object.values(cache.membership).flatMap(m => m.symbols), ...params.universe.include_etfs.map(s => `US.${s}`)])].sort();
  const snapshotQueue = symbols.filter(s => !cache.snapshots[s]).slice(0, Math.min(params.funnel.tier0_snapshot_batch, params.universe.max_names_per_run));
  for (let i = 0; i < snapshotQueue.length; i += 400) {
    const batch = snapshotQueue.slice(i, i + 400);
    const data = await call(['snapshot', ...batch]);
    if (!Array.isArray(data.snapshot_list)) throw Error('SNAPSHOT_SHAPE');
    for (const row of data.snapshot_list) {
      if (!batch.includes(row.code) || !finite(row.last_price) || !finite(row.update_time)) throw Error('SNAPSHOT_ROW');
      cache.snapshots[row.code] = { code: row.code, price: row.last_price, market_cap: row.total_market_val ?? null,
        volume: row.volume, update_time: row.update_time, fetched_at: new Date().toISOString() };
    }
    save();
  }
  const pending = selectHistoryQueue(symbols, cache.histories, symbols.length);
  const queue = [...pending.filter(s => s === 'US.SPY'), ...pending.filter(s => s !== 'US.SPY')].slice(0, params.funnel.tier1_kline_max);
  const pass = { started_at: new Date().toISOString(), revision: params.meta.revision, planned: queue.length, completed: 0, failed: [] };
  cache.passes.push(pass);
  for (const symbol of queue) {
    // A denied transport stops the whole pass; missing data never authorizes another route.
    let data;
    try { data = await call(['kline', symbol, '--ktype', '2', '--num', '250']); }
    catch (e) {
      pass.transport_error = { symbol, reason: String(e.stderr || e.message).split('\n')[0] };
      process.exitCode = 1;
      break;
    }
    try {
      if (!Array.isArray(data.kline_list) || data.kline_list.some(r => r.code !== symbol)) throw Error('HISTORY_SYMBOL_OR_SHAPE');
      cache.histories[symbol] = { ...historyFeatures(data.kline_list, sessionDate), fetched_at: new Date().toISOString(), bars: data.kline_list };
      pass.completed++;
    } catch (e) { pass.failed.push({ symbol, reason: e.message }); }
    save();
  }
  pass.finished_at = new Date().toISOString();
  const evaluated = symbols.filter(s => cache.histories[s]);
  const snapshotCount = symbols.filter(s => cache.snapshots[s]).length;
  const watch = evaluated.map(symbol => {
    const h = cache.histories[symbol], q = cache.snapshots[symbol];
    const spy = cache.histories['US.SPY'];
    const rs = spy ? h.return_20d - spy.return_20d : null;
    return { symbol, trend_long: h.trend_long, trend_short: h.trend_short, adv20: h.adv20,
      rs_vs_spy: rs, breakout_high: h.breakout_high, breakout_low: h.breakout_low,
      price: q?.price ?? null, distance_to_high: q ? h.breakout_high / q.price - 1 : null,
      entry_eligible: false, pending: ['fresh_quotes', 'impulse_flag', 'actual_breakout_volume', 'RSI_ADX', 'news_earnings', 'audit'] };
  }).filter(r => (r.trend_long || r.trend_short) && r.adv20 >= params.universe.min_adv20_shares);
  const summary = { session_date: sessionDate, source: 'local read-only CLI capability research; not an MCP scheduled run',
    revision: params.meta.revision, membership: Object.fromEntries(Object.entries(cache.membership).map(([k,v]) => [k,v.total])),
    universe_count: symbols.length, snapshot_count: snapshotCount, snapshot_coverage: snapshotCount / symbols.length,
    daily_history_count: evaluated.length, daily_history_coverage: evaluated.length / symbols.length,
    this_pass: pass, history_queue_remaining: symbols.length - evaluated.length,
    fully_screened_trade_candidates: 0, watchlist_count: watch.length, watchlist: watch };
  save();
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ...summary, watchlist: watch.slice(0, 8) }, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run().catch(e => { console.error(e.message); process.exitCode = 1; });
