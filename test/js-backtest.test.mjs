import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BacktestConfig, gradeRecommendation, renderBacktest, runBacktest,
} from '../lib/js/backtest.js';
import { run as runBacktestWithPool, runBacktestTool } from '../lib/js/backtest-tool.js';

function mk(seed) {
  return Array.from({ length: 200 }, (_, i) => {
    const base = 10 + seed + i * 0.01 + Math.sin((i + seed) / 5) * 0.7;
    return {
      date: `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      open: base - 0.05,
      close: base,
      high: base + 0.2,
      low: base - 0.2,
      volume_lot: 1000 + i * 5 + seed * 20,
    };
  });
}

function fixture() {
  return {
    universe: [
      { code: '600000', name: 'A', bars: mk(0) },
      { code: '300001', name: 'B', bars: mk(2) },
      { code: '688001', name: 'C', bars: mk(4) },
    ],
    bench: mk(1).map((b) => ({ ...b, close: b.close + 100, open: b.open + 100 })),
  };
}

test('回测：期数 / 推荐率 / 超额 / 最大回撤', () => {
  const { universe, bench } = fixture();
  const bt = runBacktest('momentum', universe, bench, new BacktestConfig());
  assert.equal(bt.period_count, 13);
  assert.equal(bt.win_rate, 53.8);
  assert.equal(bt.avg_return_pct, 1.25);
  assert.equal(bt.avg_excess_pct, 1.09);
  assert.equal(bt.total_return_pct, 15.06);
  assert.equal(bt.benchmark_return_pct, 2.14);
  assert.equal(bt.max_drawdown_pct, -6.94);
  assert.equal(bt.best_period_pct, 8.96);
  assert.equal(bt.worst_period_pct, -6.94);
  assert.equal(bt.start_date, '2025-03-06');
  assert.equal(bt.end_date, '2025-07-13');

  const rec = gradeRecommendation(bt);
  assert.equal(rec.grade, 'B');
  assert.equal(rec.label, '可考虑');
  assert.equal(rec.confidence, '一般');
  assert.match(rec.reason, /历史 13 期中 7 期跑赢基准/);
});

test('回测：样本不足降 D / 未知策略报错', () => {
  const bt = runBacktest('momentum', fixture().universe, fixture().bench);
  bt.periods = bt.periods.slice(0, 3);
  const rec = gradeRecommendation(bt);
  assert.equal(rec.grade, 'D');
  assert.equal(rec.label, '样本不足');
  assert.throws(() => runBacktest('nope', fixture().universe, fixture().bench), /未知策略/);
});

test('回测报告：结论 / 指标 / 前提 / 逐期明细', () => {
  const { universe, bench } = fixture();
  const bt = runBacktest('momentum', universe, bench);
  const rec = gradeRecommendation(bt);
  const md = renderBacktest(bt, rec, 2);
  assert.match(md, /^## 🔵 回测结论：趋势动量 → \*\*可考虑（B 档）\*\*/);
  assert.match(md, /推荐率（跑赢基准的期数占比）/);
  assert.match(md, /\*\*53\.8%\*\*（7\/13 期）/);
  assert.match(md, /样本可信度 \| 一般（13 期）/);
  assert.match(md, /必须知道的前提/);
  assert.match(md, /逐期明细/);
  assert.match(md, /历史不代表未来，回测不构成投资建议/);
});

test('astock_backtest：参数校验 / 渲染取数失败脚注', async () => {
  const { universe, bench } = fixture();
  const bt = runBacktest('momentum', universe, bench);
  const rec = gradeRecommendation(bt);
  const out = await runBacktestTool({ strategy: 'momentum', detail_periods: 1 }, {
    config: {},
    run: async () => ({ result: bt, recommendation: rec, fetch_failed: 2 }),
  });
  assert.match(out, /回测结论：趋势动量/);
  assert.match(out, /2 只标的因取数失败未纳入回测/);

  const bad = await runBacktestTool({ strategy: 'nope' });
  assert.match(bad, /^\[Error\] 未知策略 nope/);
});

test('回测：按日期对齐——次新股截断全池 / 日期错位不再发生', () => {
  const { universe, bench } = fixture();
  // 只有最近 100 根的次新股：旧实现 commonLen=min 会截断全池（3 期）
  const late = { code: '688999', name: 'LATE', bars: mk(3).slice(100) };
  // 日期整体错位一年的股票：旧实现按下标对齐会混用不同日期的 K 线
  const shifted = {
    code: '688998',
    name: 'OFF',
    bars: mk(5).map((b) => ({ ...b, date: b.date.replace('2025-', '2026-') })),
  };
  const bt = runBacktest('momentum', [...universe, late, shifted], bench);
  assert.equal(bt.period_count, 13);
  assert.equal(bt.start_date, '2025-03-06');
  assert.ok(bt.periods.every((p) => !p.names.includes('OFF')));
});

test('回测：每期按当时流动性取前 N（universe_cap），不看未来成交额', () => {
  const { universe, bench } = fixture();
  // 未来才放量的股票：按「今天成交额榜」选样它会全程入选；按日期截断则不会。
  const futureHot = {
    code: '688997',
    name: 'FUTURE',
    bars: universe[0].bars.map((b, i) => (i >= 150 ? { ...b, volume_lot: b.volume_lot * 1000 } : b)),
  };
  const cfg = new BacktestConfig({ top_k: 1, universe_cap: 1, liquidity_days: 20 });
  const bt = runBacktest('momentum', [...universe, futureHot], bench, cfg);
  assert.equal(bt.period_count, 13);
  assert.equal(bt.periods[0].names[0], 'C');
  assert.match(bt.note, /按当时过去 20 个交易日的日均成交额取前 1 只入池/);
});

test('回测：默认样本池优先取存档（不拉当天热门榜、不强制联网取 K）', async () => {
  const { bench } = fixture();
  const codes = Array.from({ length: 21 }, (_, i) => `6000${String(i).padStart(2, '0')}`)
    .concat(['510300', '159915', '000300']);
  let onlineCalls = 0;
  const fakeArchive = {
    listCodes: ({ minBars = 0 } = {}) => codes
      .map((code) => ({ code, bar_count: 200 }))
      .filter((r) => r.bar_count >= minBars),
    loadBars: (code) => mk(Number(code.slice(-2)) % 7),
  };
  const res = await runBacktestWithPool('momentum', {
    poolSize: 5,
    cfg: new BacktestConfig({ rebalance_days: 10, top_k: 3, hold_days: 10 }),
    useCache: false,
    ledger: null,
    archive: fakeArchive,
    bench,
    fetchKlines: async () => {
      onlineCalls += 1;
      throw new Error('should not fetch online K');
    },
    fetchScreen: async () => ({ rows: [] }),
  });
  assert.equal(onlineCalls, 0);
  // ETF / 指数被过滤，只留 21 只个股
  assert.equal(res.result.universe_size, 21);
  assert.equal(res.result.period_count, 13);
  assert.equal(res.result.config.universe_cap, 5);
  assert.equal(res.cached, false);
});
