'use strict';
// 试验：把"最近 N 局的短期规律"掺进选格，看命中率会不会涨
const { collect, normalizeRow, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI } = require('./lib/learn');
const { selectAdaptive, priorFrom, pairScores, basePair } = require('./lib/adapt');
const { block } = require('./lib/stat');

const WARM = 2000;
const MARGIN = 0.06;

const CFG = [];
for (const W of [15, 30, 50]) {
  for (const beta of [0.25, 0.5, 0.8]) {
    CFG.push({ W, beta, sign: 1 });   // 跟着热走
    CFG.push({ W, beta, sign: -1 });  // 反着热走（均值回归）
  }
}
CFG.push({ W: 0, beta: 0, sign: 1 }); // 对照：现在的版本

(async () => {
  const c = await collect(20000);
  const map = new Map();
  for (const r of c.rows) { const n = normalizeRow(r); if (n.ok && !map.has(n.item.qh)) map.set(n.item.qh, n.item); }
  const hist = [...map.values()].sort((a, b) => a.qh - b.qh);
  const engine = new Engine(hist);
  const keys = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];

  const res = CFG.map(() => []);
  const picks = CFG.map(() => []);
  const acc = {}; keys.forEach(k => acc[k] = []);
  const cellCounts = [0, 0, 0, 0];

  for (let i = WARM; i < hist.length; i++) {
    if (i > WARM) cellCounts[CI[hist[i - 1].cell]]++;
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;

    const prior = priorFrom(cellCounts, i - WARM);
    const models = keys.map(k => {
      const rec = acc[k].slice(-200);
      const n = rec.length, h = rec.filter(Boolean).length;
      const rate = (h + 10 * 0.5) / (n + 10);
      return { dist: d[k], w: Math.max(0.05, Math.min(2, 0.5 + (rate - 0.5) * 3)) };
    });

    // 逐个配置：把短期占比折进去
    for (let ci = 0; ci < CFG.length; ci++) {
      const cf = CFG[ci];
      let mm = models, base = d.ensemble;
      if (cf.W) {
        const cnt = [0, 0, 0, 0];
        let tot = 0;
        for (let j = Math.max(0, i - cf.W); j < i; j++) { cnt[CI[hist[j].cell]]++; tot++; }
        const sp = cnt.map(v => (tot ? v / tot : 0));
        const Wsum = models.reduce((a, x) => a + x.w, 0);
        const extra = { dist: sp.map((v, k2) => prior[k2] + cf.sign * cf.beta * (v - prior[k2])), w: 1 };
        mm = models.concat([extra]);
        base = d.ensemble.map((v, k2) => (v * (Wsum + 1) + prior[k2] + cf.sign * cf.beta * (sp[k2] - prior[k2])) / (Wsum + 1));
      }
      const sel = selectAdaptive(mm, prior, base, picks[ci], { margin: MARGIN });
      res[ci].push({ hit: sel.cells.indexOf(actual) >= 0 });
      picks[ci].unshift(sel.cells.join('|'));
      if (picks[ci].length > 5) picks[ci].pop();
    }

    for (const k of keys) acc[k].push(pickPair(d[k]).cells.indexOf(actual) >= 0);
    if (acc[keys[0]].length > 400) for (const k of keys) acc[k].splice(0, 200);
  }

  const rows = CFG.map((cf, idx) => {
    const b = block(res[idx]);
    return {
      tag: cf.W ? ('短窗' + cf.W + '局 ' + (cf.sign > 0 ? '跟着热' : '反着热') + ' β=' + cf.beta) : '现在这版（对照）',
      n: b.n, hit: b.hit, rate: Math.round(b.rate * 10000) / 10000,
      w300: Math.round(block(res[idx].slice(-300)).rate * 10000) / 10000,
    };
  });
  rows.sort((a, b) => b.rate - a.rate);
  console.log(JSON.stringify(rows, null, 1));
})();
