'use strict';
// 历史回放：严格只往前看，逐期重算，不偷跑
const fs = require('fs');
const path = require('path');
const { collect, normalizeRow, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI } = require('./lib/learn');
const { block } = require('./lib/stat');

const WARM = Number(process.argv[2] || 2000);

(async () => {
  const c = await collect(20000);
  const map = new Map();
  for (const r of c.rows) { const n = normalizeRow(r); if (n.ok && !map.has(n.item.qh)) map.set(n.item.qh, n.item); }
  const hist = [...map.values()].sort((a, b) => a.qh - b.qh);
  const engine = new Engine(hist);
  const keys = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];
  const res = {}; keys.forEach(k => res[k] = []);
  for (const p of PAIRS) res['fix_' + p.join('_')] = [];

  for (let i = WARM; i < hist.length; i++) {
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;
    for (const k of keys) {
      const pick = pickPair(d[k]);
      res[k].push({ hit: pick.cells.indexOf(actual) >= 0 });
    }
    for (const p of PAIRS) {
      res['fix_' + p.join('_')].push({ hit: p.indexOf(actual) >= 0 });
    }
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
  const out = {
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)',
    testedPeriods: [hist[WARM].qh, hist[hist.length - 1].qh],
    testedCount: res.hist.length,
    baseline: 0.53,
    summary,
  };
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(path.join('data', 'backtest.json'), JSON.stringify(out, null, 1));
  console.log('回放完成', out.testedCount, '期');
  console.log('综合模型', summary.ensemble.rate, summary.ensemble.hit + '/' + summary.ensemble.n);
  console.log('死押大双+小单', summary['fix_大双_小单'].rate);
})();
