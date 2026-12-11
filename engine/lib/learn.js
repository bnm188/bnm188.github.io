'use strict';
const { CELLS, PAIRS } = require('./core');
const CI = { 大单: 0, 大双: 1, 小单: 2, 小双: 3 };

function sumBand(s) {
  if (s <= 6) return 'S6';
  if (s <= 9) return 'S9';
  if (s <= 13) return 'S13';
  if (s <= 17) return 'S17';
  if (s <= 20) return 'S20';
  return 'S27';
}

// 一次性把每期的特征算出来，避免回测时反复扫描
function buildFeatures(hist) {
  const F = [];
  for (let k = 0; k < hist.length; k++) {
    const h = hist[k];
    const prev = k > 0 ? hist[k - 1] : null;
    let streak = 1;
    for (let j = k - 1; j >= 0 && hist[j].cell === h.cell; j--) streak++;
    let alt = 0; // 两格交替长度
    if (k >= 1) {
      const a = hist[k].cell, b = hist[k - 1].cell;
      if (a !== b) {
        alt = 1;
        for (let j = k - 1; j >= 1; j--) {
          // 期望 hist[j] === hist[j-2]
          if (hist[j].cell === hist[j - 1].cell) break;
          if (hist[j - 2] && hist[j].cell === hist[j - 2].cell) alt++;
          else break;
        }
      }
    }
    const sizeChanged = prev ? (h.dx !== prev.dx ? 1 : 0) : 0;
    const parityChanged = prev ? (h.ds !== prev.ds ? 1 : 0) : 0;
    const same = prev ? (h.cell === prev.cell ? 1 : 0) : 0;
    let shapeCat = 'na';
    if (prev) {
      if (same) shapeCat = 'repeat';
      else if (sizeChanged && parityChanged) shapeCat = 'reverse'; // 对角（大单↔小双）
      else if (sizeChanged) shapeCat = 'sizeOnly';
      else shapeCat = 'parityOnly';
    }
    const prevShapeCat = k >= 2 ? F[k - 1].shapeCat : 'na';
    F.push({
      cell: h.cell, idx: CI[h.cell],
      streak: Math.min(streak, 8), streakRaw: streak,
      p1: prev ? prev.cell : null, p2: k >= 2 ? hist[k - 2].cell : null,
      p3: k >= 3 ? hist[k - 3].cell : null, p4: k >= 4 ? hist[k - 4].cell : null,
      sizeChanged, parityChanged, same, shapeCat, prevShapeCat,
      form: h.form, band: sumBand(h.sum), span: h.span,
      alt: alt > 0 ? Math.min(alt, 5) : 0,
      sum: h.sum,
    });
  }
  return F;
}

// 收缩：样本少就往全局分布拉
function shrink(counts, global, k) {
  const n = counts.reduce((a, b) => a + b, 0);
  if (!n) return global.slice();
  const out = [];
  for (let i = 0; i < 4; i++) out.push((counts[i] + k * global[i]) / (n + k));
  return out;
}

function pickPair(dist) {
  const order = [0, 1, 2, 3].sort((a, b) => dist[b] - dist[a]);
  const best = order[0], second = order[1];
  let found = null;
  for (const p of PAIRS) {
    const a = CI[p[0]], b = CI[p[1]];
    if ((a === best && b === second) || (a === second && b === best)) { found = p; break; }
  }
  const p1 = best, p2 = found ? CI[found.find(c => CI[c] !== best)] : second;
  return {
    cells: [CELLS[p1], CELLS[p2]],
    label: CELLS[p1] + '＋' + CELLS[p2],
    prob: dist[p1] + dist[p2],
    cellProbs: { 大单: dist[0], 大双: dist[1], 小单: dist[2], 小双: dist[3] },
  };
}

const KEYFNS = {
  hist: () => 'ALL',
  streak: f => 'S' + f.p1 + ':' + f.streak,
  reversal: f => 'R' + f.p1 + f.p2 + ':' + Math.min(f.alt, 4),
  cross: f => 'C' + f.p1 + ':' + f.sizeChanged + f.parityChanged,
  numform: f => 'N' + f.form + ':' + f.band,
  transition: f => 'T' + f.prevShapeCat + '>' + f.shapeCat,
  // 多窗口用另外的实现
  multiwindow: f => 'MW',
  ensemble: () => 'ENS',
};

const MODEL_NAMES = {
  hist: '历史统计模型',
  streak: '连续重复模型',
  reversal: '两组反转模型',
  cross: '四组交叉模型',
  numform: '数字形态模型',
  multiwindow: '多窗口融合模型',
  transition: '形态转换模型',
  ensemble: '动态双格综合模型',
  adaptive: '形态自适应模型',
};

// 一个模型的状态：按 key 记 next-cell 计数
class Model {
  constructor(name, keyFn, opts) {
    this.name = name;
    this.keyFn = keyFn || KEYFNS[name];
    this.opts = opts || {};
    this.global = [0, 0, 0, 0];
    this.total = 0;
    this.map = new Map();
  }
  add(F, k, hist) {
    const next = hist[k + 1].cell;
    const ni = CI[next];
    this.global[ni]++; this.total++;
    const key = this.keyFn(F[k]);
    let c = this.map.get(key);
    if (!c) { c = [0, 0, 0, 0]; this.map.set(key, c); }
    c[ni]++;
  }
  baseGlobal(F, k, hist) {
    const g = this.total ? this.global.map(v => v / this.total) : [0.25, 0.25, 0.25, 0.25];
    return g;
  }
  dist(F, m) {
    const g = this.baseGlobal(F, m, null);
    const key = this.keyFn(F[m]);
    const c = this.map.get(key);
    return shrink(c || [0, 0, 0, 0], g, this.opts.k || 40);
  }
}

// 多窗口：按 last cell 条件，在 50/100/300/500 窗口里各算一次再平均
class MultiWindow {
  constructor() { this.name = 'multiwindow'; this.win = [50, 100, 300, 500, 2000]; }
  add(hist, k) {
    // 落地：直接按索引惰性计算
  }
  dist(hist, m) {
    const g = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
    const cur = m >= 0 ? hist[m].cell : null;
    let totalW = 0;
    for (const w of this.win) {
      const from = m - w + 1;
      const acc = [0, 0, 0, 0]; let n = 0;
      for (let k = Math.max(0, from); k <= m - 1; k++) {
        if (cur && hist[k].cell !== cur) continue;
        acc[CI[hist[k + 1].cell]]++; n++;
      }
      if (n < 20) continue;
      const weight = Math.log(w) + 1;
      for (let i = 0; i < 4; i++) g[CELLS[i]] += (acc[i] / n) * weight;
      totalW += weight;
    }
    const out = [];
    for (let i = 0; i < 4; i++) {
      let v = totalW ? g[CELLS[i]] / totalW : 0.25;
      if (!v) v = 0.25;
      out.push(v);
    }
    const s = out.reduce((a, b) => a + b, 0);
    return out.map(v => v / s);
  }
}

class Engine {
  constructor(hist) {
    this.hist = hist;
    this.F = buildFeatures(hist);
    this.models = {};
    for (const n of ['hist', 'streak', 'reversal', 'cross', 'numform', 'transition']) {
      this.models[n] = new Model(n, KEYFNS[n], { k: n === 'hist' ? 1 : 40 });
    }
    this.mw = new MultiWindow();
    this.trained = 0;
  }
  // 增量喂数据：把 k→k+1 这一条转移学进去
  growTo(k) {
    while (this.trained <= k && this.trained + 1 < this.hist.length) {
      for (const n in this.models) this.models[n].add(this.F, this.trained, this.hist);
      this.trained++;
    }
  }
  distOf(name, m) {
    if (name === 'multiwindow') return this.mw.dist(this.hist, m);
    return this.models[name].dist(this.F, m);
  }
  allDists(m) {
    const d = {};
    for (const n in this.models) d[n] = this.models[n].dist(this.F, m);
    d.multiwindow = this.mw.dist(this.hist, m);
    const ens = [0, 0, 0, 0];
    const keys = Object.keys(d);
    for (const n of keys) for (let i = 0; i < 4; i++) ens[i] += d[n][i] / keys.length;
    d.ensemble = ens;
    return d;
  }
}

module.exports = { CI, buildFeatures, pickPair, Engine, MODEL_NAMES, KEYFNS, shrink };

