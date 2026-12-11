'use strict';
// 历史回放：严格只往前看，逐期重算，不偷跑
const fs = require('fs');
const path = require('path');
const { collect, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI } = require('./lib/learn');
const { selectAdaptive, selectCold, priorFrom } = require('./lib/adapt');
const { block } = require('./lib/stat');
const { loadDataset } = require('./lib/dataset');

const WARM = Number(process.argv[2] || 2000);

(async () => {
  const c = await collect(20000, null, true);
  const ds = loadDataset(c.rows, { window: 20000, minCount: 20000 });
  if (!ds.ok) {
    console.error('[致命] 数据集校验不通过，阻止回放：');
    for (const r of ds.reasons) console.error('  - ' + r);
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync(path.join('data', 'dataset_check.json'), JSON.stringify({ checkedAt: new Date().toISOString(), ok: false, reasons: ds.reasons, stats: ds.stats, check: ds.check }, null, 1));
    process.exit(2);
  }
  const hist = ds.items;
  const invalidRows = ds.stats.invalidRows, rawDup = ds.stats.rawDup;
  const engine = new Engine(hist);
  const keys = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];
  const res = {}; keys.forEach(k => res[k] = []);
  res.adaptive = [];
  res.cold = [];
  for (const p of PAIRS) res['fix_' + p.join('_')] = [];

  const acc = {}; keys.forEach(k => acc[k] = []);      // 每个模型最近命中记录
  // 常年占比：从第 0 期到"该期之前"的全部历史（与正式预测同口径）
  const cellCounts = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) cellCounts[CI[hist[k].cell]]++;
  const picks = [];                                     // 最近用过的组合（新的在前）
  const usedPairs = {};

  for (let i = WARM; i < hist.length; i++) {
    if (i > WARM) cellCounts[CI[hist[i - 1].cell]]++;
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;

    for (const k of keys) {
      const pick = pickPair(d[k]);
      res[k].push({ hit: pick.cells.indexOf(actual) >= 0 });
    }
    for (const p of PAIRS) res['fix_' + p.join('_')].push({ hit: p.indexOf(actual) >= 0 });

    // 自适应：模型按近 200 期表现加权 + 只押"偏离常年"的两格
    const prior = priorFrom(cellCounts, i);
    const models = keys.map(k => {
      const rec = acc[k].slice(-200);
      const n = rec.length, h = rec.filter(Boolean).length;
      const rate = (h + 10 * 0.5) / (n + 10);           // 收缩到 50%
      const w = Math.max(0.05, Math.min(2, 0.5 + (rate - 0.5) * 3));
      return { dist: d[k], w };
    });
    const sel = selectAdaptive(models, prior, d.ensemble, picks, { margin: 0.06 });
    res.adaptive.push({ hit: sel.cells.indexOf(actual) >= 0 });

    // 冷门排除：最近 100 局显著偏冷的格子踢掉
    const cc = [0, 0, 0, 0]; let ct = 0;
    for (let j = Math.max(0, i - 100); j < i; j++) { cc[CI[hist[j].cell]]++; ct++; }
    let cidx = -1, cmin = 0;
    for (let k2 = 0; k2 < 4; k2++) {
      const ph = cc[k2] / ct, p0 = prior[k2];
      const se = Math.sqrt(p0 * (1 - p0) / ct);
      const z = se > 0 ? (ph - p0) / se : 0;
      if (z < 0 && -z > cmin) { cmin = -z; cidx = k2; }
    }
    const coldSel = selectCold(d.ensemble, cmin >= 1.96 ? cidx : -1);
    res.cold.push({ hit: coldSel.cells.indexOf(actual) >= 0 });
    picks.unshift(sel.cells.join('|'));
    if (picks.length > 5) picks.pop();
    usedPairs[sel.cells.join('＋')] = (usedPairs[sel.cells.join('＋')] || 0) + 1;
    for (const k of keys) acc[k].push(pickPair(d[k]).cells.indexOf(actual) >= 0);
    if (acc[keys[0]].length > 400) for (const k of keys) acc[k].splice(0, 200);
  }

  const summary = {};
  for (const k of Object.keys(res)) {
    const list = res[k];
    const all = block(list);
    summary[k] = {
      n: all.n, hit: all.hit, rate: all.rate, ci: all.ci,
      w20: block(list.slice(-20)).rate, w100: block(list.slice(-100)).rate,
      w300: block(list.slice(-300)).rate, w500: block(list.slice(-500)).rate,
    };
  }
  const pairsUsed = Object.keys(usedPairs).sort((a, b) => usedPairs[b] - usedPairs[a])
    .map(k => ({ label: k, n: usedPairs[k], share: Math.round(usedPairs[k] / res.adaptive.length * 1000) / 10 }));

  const tested = hist.length - WARM;
  if (res.adaptive.length !== tested) { console.error('回放期数 ' + res.adaptive.length + ' ≠ ' + tested); process.exit(2); }

  // 样本外固定基准：只用训练段（前 WARM 期）频率选两格，测试段逐期统计
  const tc = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) tc[CI[hist[k].cell]]++;
  const order = [0, 1, 2, 3].sort((a, b) => tc[b] - tc[a]);
  const oosPair = [CELLS[order[0]], CELLS[order[1]]];
  const oosList = [];
  for (let i = WARM; i < hist.length; i++) oosList.push({ hit: oosPair.indexOf(hist[i].cell) >= 0 });
  const ob = block(oosList);
  const oosRow = { pair: oosPair.join('＋'), n: ob.n, hit: ob.hit, rate: ob.rate, ci: ob.ci };

  const out = {
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)',
    testedPeriods: [hist[WARM].qh, hist[hist.length - 1].qh],
    testedCount: res.adaptive.length,
    testedExpected: tested,
    dataCheck: { required: 20000, fetchedRows: c.rows.length, usedRows: hist.length, invalidRows, rawDup },
    oosFixed: oosRow,
    summary,
    adaptivePairs: pairsUsed,
  };
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(path.join('data', 'backtest.json'), JSON.stringify(out, null, 1));
  console.log('回放完成', out.testedCount, '期');
  console.log('自适应', summary.adaptive.rate, summary.adaptive.hit + '/' + summary.adaptive.n, '近300', summary.adaptive.w300);
  console.log('综合', summary.ensemble.rate, '死押大双+小单', summary['fix_大双_小单'].rate);
  console.log('自适应用到的组合分布', JSON.stringify(pairsUsed));
})();


