'use strict';
// 全面审计脚本：数据完整性 + 逐模型严格回测 + 基准对比 + 相关性 + 窗口/参数样本外 + 概率校准
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { collect, normalizeRow, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI, MODEL_NAMES } = require('./lib/learn');
const { selectAdaptive, selectCold, priorFrom } = require('./lib/adapt');
const { block, streaks, wilson } = require('./lib/stat');

const WARM = Number(process.argv[2] || 2000);
const KEYS = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

(async () => {
  const t0 = Date.now();
  const c = await collect(20000);
  const srcRows = c.rows;

  // ---------- 一、数据完整性 ----------
  const seen = new Map();
  const bad = [];
  let dup = 0;
  for (const r of srcRows) {
    const n = normalizeRow(r);
    if (!n.ok) { bad.push(n.err); continue; }
    if (seen.has(n.item.qh)) { dup++; continue; }
    seen.set(n.item.qh, n.item);
  }
  const hist = [...seen.values()].sort((a, b) => a.qh - b.qh);
  const gaps = [];
  for (let i = 1; i < hist.length; i++) {
    const d = hist[i].qh - hist[i - 1].qh;
    if (d !== 1) gaps.push({ from: hist[i - 1].qh, to: hist[i].qh, d });
  }
  // 重算校验（号码、和值、大小单双）
  let mismatchSum = 0, mismatchCell = 0, badNum = 0;
  for (const h of hist) {
    if (!Array.isArray(h.nums) || h.nums.length !== 3 || h.nums.some(x => x < 0 || x > 9)) badNum++;
    const s = h.nums.reduce((a, b) => a + b, 0);
    if (s !== h.sum) mismatchSum++;
    const dx = s >= 14 ? '大' : '小', ds = s % 2 ? '单' : '双';
    if (dx + ds !== h.cell) mismatchCell++;
  }
  // 与接口原始字段对照
  let apiMismatch = 0;
  for (const r of srcRows) {
    const n = normalizeRow(r);
    if (!n.ok) continue;
    if ((r.he != null && Number(r.he) !== n.item.sum) || (r.dx && r.dx !== n.item.dx) || (r.ds && r.ds !== n.item.ds)) apiMismatch++;
  }
  // 时间间隔
  const gapsTime = [];
  for (let i = 1; i < hist.length; i++) {
    const a = new Date(hist[i - 1].date + 'T' + hist[i - 1].time + '+08:00').getTime();
    const b = new Date(hist[i].date + 'T' + hist[i].time + '+08:00').getTime();
    if (isFinite(a) && isFinite(b)) gapsTime.push(Math.round((b - a) / 1000));
  }
  gapsTime.sort((x, y) => x - y);
  const gapDist = {};
  for (const g of gapsTime) gapDist[g] = (gapDist[g] || 0) + 1;
  const dataHash = sha256(hist.map(h => h.qh + '|' + h.nums.join(',') + '|' + h.sum).join('\n'));

  const dataAudit = {
    source: c.source, fetchedRows: srcRows.length, validUnique: hist.length,
    dup, badRows: bad.length, badSamples: bad.slice(0, 5),
    from: hist[0].qh, to: hist[hist.length - 1].qh,
    fromTime: hist[0].date + ' ' + hist[0].time, toTime: hist[hist.length - 1].date + ' ' + hist[hist.length - 1].time,
    missingGaps: gaps.length, gapSamples: gaps.slice(0, 10),
    recompute: { badNum, mismatchSum, mismatchCell, apiMismatch },
    timeGaps: {
      min: gapsTime[0], max: gapsTime[gapsTime.length - 1],
      median: gapsTime[Math.floor(gapsTime.length / 2)],
      abnormal: gapsTime.filter(g => g < 60 || g > 900).length,
      dist: Object.keys(gapDist).map(k => ({ sec: Number(k), n: gapDist[k] })).sort((a, b) => b.n - a.n).slice(0, 8),
    },
    sha256: dataHash,
    sha256Short: dataHash.slice(0, 16),
  };

  // ---------- 二/三、严格逐期回测 ----------
  const engine = new Engine(hist);
  const series = {};
  const addS = (k, qh, hit) => { (series[k] = series[k] || []).push({ qh, hit }); };
  const calib = [];      // 概率分桶
  const acc = {}; KEYS.forEach(k => acc[k] = []);
  const cellCounts = [0, 0, 0, 0];
  const picks = { adaptive: [] };
  const coldGrid = [];   // [W, z] 参数样本外
  for (const W of [50, 100, 200]) for (const z of [1.0, 1.5, 1.96]) coldGrid.push({ W, z, list: [], picks: [] });
  const histWin = { 200: [], 500: [], 1000: [], 2000: [] };

  for (let i = WARM; i < hist.length; i++) {
    if (i > WARM) cellCounts[CI[hist[i - 1].cell]]++;
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;
    const prior = priorFrom(cellCounts, i - WARM);
    const models = KEYS.map(k => {
      const rec = acc[k].slice(-200);
      const n = rec.length, h = rec.filter(Boolean).length;
      const rate = (h + 10 * 0.5) / (n + 10);
      return { dist: d[k], w: Math.max(0.05, Math.min(2, 0.5 + (rate - 0.5) * 3)) };
    });

    for (const k of KEYS) {
      const p = pickPair(d[k]);
      addS(k, hist[i].qh, p.cells.indexOf(actual) >= 0);
    }
    // 六个固定组合
    for (const p of PAIRS) addS('fix_' + p.join('_'), hist[i].qh, p.indexOf(actual) >= 0);

    // 历史频率（窗口版）
    for (const W of [200, 500, 1000, 2000]) {
      const cnt = [0, 0, 0, 0]; let n = 0;
      for (let k = Math.max(0, i - W); k < i; k++) { cnt[CI[hist[k].cell]]++; n++; }
      const order = [0, 1, 2, 3].sort((a, b) => cnt[b] - cnt[a]);
      const top2 = [order[0], order[1]];
      histWin[W].push(top2.indexOf(CI[actual]) >= 0);
    }

    // 形态自适应（margin 0.06）
    const sel = selectAdaptive(models, prior, d.ensemble, picks.adaptive, { margin: 0.06 });
    addS('adaptive', hist[i].qh, sel.cells.indexOf(actual) >= 0);
    picks.adaptive.unshift(sel.cells.join('|'));
    if (picks.adaptive.length > 5) picks.adaptive.pop();

    // 概率校准：ensemble 两格概率 vs 实际命中
    const pe = pickPair(d.ensemble);
    calib.push({ prob: pe.cells.reduce((a, cc) => a + d.ensemble[CI[cc]], 0), hit: pe.cells.indexOf(actual) >= 0 });

    // 冷门排除：参数网格
    for (const g of coldGrid) {
      const cnt = [0, 0, 0, 0]; let tot = 0;
      for (let k = Math.max(0, i - g.W); k < i; k++) { cnt[CI[hist[k].cell]]++; tot++; }
      let cidx = -1, cmin = 0;
      for (let k2 = 0; k2 < 4; k2++) {
        const ph = cnt[k2] / tot, p0 = prior[k2];
        const se = Math.sqrt(p0 * (1 - p0) / tot);
        const z = se > 0 ? (ph - p0) / se : 0;
        if (z < 0 && -z > cmin) { cmin = -z; cidx = k2; }
      }
      const cs = selectCold(d.ensemble, cmin >= g.z ? cidx : -1);
      g.list.push({ qh: hist[i].qh, hit: cs.cells.indexOf(actual) >= 0 });
      g.picks.unshift(cs.cells.join('|'));
      if (g.picks.length > 3) g.picks.pop();
    }

    for (const k of KEYS) acc[k].push(pickPair(d[k]).cells.indexOf(actual) >= 0);
    if (acc[KEYS[0]].length > 400) for (const k of KEYS) acc[k].splice(0, 200);
  }

  // 指标
  const metricsOf = list => {
    const b = block(list);
    const st = streaks(list);
    return {
      n: b.n, hit: b.hit, miss: b.miss, rate: b.rate,
      ci: b.ci,
      maxWin: st.maxWin, maxLoss: st.maxLoss,
      last100: block(list.slice(-100)).rate, last500: block(list.slice(-500)).rate, last1000: block(list.slice(-1000)).rate,
      curStreak: { n: st.current, type: st.currentType },
    };
  };
  const modelRows = Object.keys(series).filter(k => !k.startsWith('fix_')).map(k => ({
    key: k, name: k === 'adaptive' ? '形态自适应' : (MODEL_NAMES[k] || k),
    ...metricsOf(series[k]),
  })).sort((a, b) => (b.rate || 0) - (a.rate || 0));

  const fixedRows = PAIRS.map(p => {
    const s = series['fix_' + p.join('_')];
    const b = block(s);
    return { pair: p.join('＋'), ...metricsOf(s) };
  }).sort((a, b) => b.rate - a.rate);

  const windowRows = Object.keys(histWin).map(W => {
    const b = block(histWin[W].map(hit => ({ hit })));
    return { W: Number(W), rate: b.rate, n: b.n, ci: b.ci };
  });

  // 参数样本外：前 9000 / 后 9000
  const split = Math.floor(18000 / 2);
  const coldOut = coldGrid.map(g => ({
    W: g.W, z: g.z,
    all: block(g.list).rate,
    first: block(g.list.slice(0, split)).rate,
    second: block(g.list.slice(split)).rate,
    ci: block(g.list).ci,
  }));

  // 模型相关性：命一致率
  const corr = {};
  const keys2 = modelRows.map(r => r.key);
  for (let a = 0; a < keys2.length; a++) {
    for (let b = a + 1; b < keys2.length; b++) {
      const A = series[keys2[a]], B = series[keys2[b]];
      let same = 0;
      const n = Math.min(A.length, B.length);
      for (let i = 0; i < n; i++) if (A[i].hit === B[i].hit) same++;
      corr[keys2[a] + '×' + keys2[b]] = Math.round(same / n * 10000) / 10000;
    }
  }

  // 概率校准分桶
  const buckets = [[0.4, 0.45], [0.45, 0.48], [0.48, 0.5], [0.5, 0.52], [0.52, 0.55], [0.55, 0.6]];
  const calibRows = buckets.map(([lo, hi]) => {
    const sel = calib.filter(x => x.prob >= lo && x.prob < hi);
    const b = block(sel);
    return { range: lo + '~' + hi, n: b.n, actual: b.rate, avgProb: sel.length ? sel.reduce((a, x) => a + x.prob, 0) / sel.length : null };
  });

  const out = {
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)',
    durationSec: Math.round((Date.now() - t0) / 1000),
    data: dataAudit,
    backtest: {
      warm: WARM, tested: 18000, from: hist[WARM].qh, to: hist[hist.length - 1].qh,
      models: modelRows, fixed: fixedRows, windows: windowRows,
      randomBenchmark: { expected: 0.5, note: '四格等概率，任押两格期望 50%' },
    },
    coldGrid: coldOut,
    corr,
    calibration: calibRows,
  };
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(path.join('data', 'audit.json'), JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out.data, null, 1));
  console.log('耗时', out.durationSec, '秒');
  modelRows.forEach(r => console.log(r.key.padEnd(14), (r.rate * 100).toFixed(2) + '%', r.hit + '/' + r.n, 'CI ' + (r.ci[0] * 100).toFixed(1) + '-' + (r.ci[1] * 100).toFixed(1), '连中' + r.maxWin, '连挂' + r.maxLoss));
  fixedRows.forEach(r => console.log('固定 ' + r.pair.padEnd(8), (r.rate * 100).toFixed(2) + '%'));
})();
