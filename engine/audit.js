'use strict';
// 全面审计（严格口径）：
// 1) 必须拿到 >= 20000 期，取最近 20000 期做审计窗口，去重后必须正好 20000
// 2) 前 2000 期只作训练，后 18000 期测试；tested 用真实数量，不足直接报错退出
// 3) prior（常年占比）用"该期之前的全部历史"，与正式预测完全同口径
// 4) 固定双格基准改为样本外：只用训练段选组合，测试段验证；另列"测试段事后最优"作为对照
// 5) 每个模型与基准做配对统计（同期命中/不命中交叉计数）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { collect, normalizeRow, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI, MODEL_NAMES } = require('./lib/learn');
const { selectAdaptive, selectCold, priorFrom } = require('./lib/adapt');
const { block, streaks, wilson } = require('./lib/stat');

const WARM = Number(process.argv[2] || 2000);
const WINDOW = 20000;
const KEYS = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];

const log = [];
function L(s) { log.push(s); console.log(s); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

(async () => {
  const t0 = Date.now();

  // ---------- 一、采集与完整性 ----------
  const c = await collect(WINDOW, null, true);
  const srcRows = c.rows;
  L('[采集] 来源=' + c.source + ' 条数=' + srcRows.length + ' 重试=' + (c.attempts || 1));
  if (srcRows.length < WINDOW) {
    L('[致命] 采集条数 ' + srcRows.length + ' 少于要求 ' + WINDOW + '，不生成审计结果');
    process.exit(2);
  }

  const seen = new Map();
  let invalidRows = 0, rawDup = 0, dupConflict = 0;
  const invalidSamples = [];
  for (const r of srcRows) {
    const n = normalizeRow(r);
    if (!n.ok) { invalidRows++; if (invalidSamples.length < 5) invalidSamples.push(n.err); continue; }
    const ex = seen.get(n.item.qh);
    if (ex) { rawDup++; if (ex.nums.join(',') !== n.item.nums.join(',')) dupConflict++; continue; }
    seen.set(n.item.qh, n.item);
  }
  let all = [...seen.values()].sort((a, b) => a.qh - b.qh);
  if (all.length < WINDOW) {
    L('[致命] 去重后仅 ' + all.length + ' 期，不足 ' + WINDOW + '，不生成审计结果');
    process.exit(2);
  }
  const dropped = all.length - WINDOW;
  const hist = all.slice(-WINDOW);
  if (dropped) L('[说明] 源给出 ' + all.length + ' 期，审计取最近 ' + WINDOW + ' 期，弃最早 ' + dropped + ' 期');

  const gaps = [];
  for (let i = 1; i < hist.length; i++) {
    const d = hist[i].qh - hist[i - 1].qh;
    if (d !== 1) gaps.push({ from: hist[i - 1].qh, to: hist[i].qh, d });
  }
  let badNum = 0, mismatchSum = 0, mismatchCell = 0, apiMismatch = 0;
  for (const h of hist) {
    if (!Array.isArray(h.nums) || h.nums.length !== 3 || h.nums.some(x => !Number.isInteger(x) || x < 0 || x > 9)) badNum++;
    const s = h.nums.reduce((a, b) => a + b, 0);
    if (s !== h.sum) mismatchSum++;
    const dx = s >= 14 ? '大' : '小', ds = s % 2 === 1 ? '单' : '双';
    if (dx + ds !== h.cell) mismatchCell++;
    if (h.apiSum != null && Number(h.apiSum) !== s) apiMismatch++;
  }
  const timeGaps = [];
  for (let i = 1; i < hist.length; i++) {
    const a = new Date(hist[i - 1].date + 'T' + hist[i - 1].time + '+08:00').getTime();
    const b = new Date(hist[i].date + 'T' + hist[i].time + '+08:00').getTime();
    if (isFinite(a) && isFinite(b)) timeGaps.push(Math.round((b - a) / 1000));
  }
  timeGaps.sort((x, y) => x - y);
  const gapDist = {};
  for (const g of timeGaps) gapDist[g] = (gapDist[g] || 0) + 1;
  const dataHash = sha256(hist.map(h => h.qh + '|' + h.nums.join(',') + '|' + h.sum).join('\n'));
  L('[数据] 有效 ' + hist.length + ' 期 ' + hist[0].qh + '–' + hist[hist.length - 1].qh + ' 缺口=' + gaps.length +
    ' 重复(原始)=' + rawDup + ' 非法行=' + invalidRows + ' 字段不一致=' + (mismatchSum + mismatchCell + apiMismatch) +
    ' 指纹=' + dataHash.slice(0, 16));

  const critical = [];
  if (invalidRows) critical.push('非法数据行 ' + invalidRows);
  if (rawDup) critical.push('原始重复期号 ' + rawDup);
  if (dupConflict) critical.push('重复期号内容冲突 ' + dupConflict);
  if (gaps.length) critical.push('缺失期号 ' + gaps.length + ' 处');
  if (badNum) critical.push('号码非法 ' + badNum);
  if (mismatchSum) critical.push('和值不一致 ' + mismatchSum);
  if (mismatchCell) critical.push('大小单双重算不一致 ' + mismatchCell);
  if (apiMismatch) critical.push('与接口和值不一致 ' + apiMismatch);
  if (hist.length !== WINDOW) critical.push('去重后条数 ' + hist.length + ' ≠ ' + WINDOW);
  if (critical.length) {
    L('[致命] 关键校验未通过，不生成审计结果：' + critical.join('；'));
    process.exit(2);
  }

  // ---------- 二、严格逐期回测 ----------
  const engine = new Engine(hist);
  const series = {};
  const addS = (k, qh, hit) => { (series[k] = series[k] || []).push({ qh, hit }); };
  const acc = {}; KEYS.forEach(k => acc[k] = []);
  const picks = { adaptive: [] };

  // prior（常年占比）：与正式预测同口径——从第 0 期到"该期之前"全部历史
  const cellCounts = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) cellCounts[CI[hist[k].cell]]++;

  const calib = [];
  const coldGrid = [];
  for (const W of [50, 100, 200]) for (const z of [1.0, 1.5, 1.96]) coldGrid.push({ W, z, list: [], picks: [] });

  for (let i = WARM; i < hist.length; i++) {
    if (i > WARM) cellCounts[CI[hist[i - 1].cell]]++;   // 用 i 之前的全部历史
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;
    const prior = priorFrom(cellCounts, i);              // 总样本 = i 期（0..i-1），与正式版一致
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
    for (const p of PAIRS) addS('fix_' + p.join('_'), hist[i].qh, p.indexOf(actual) >= 0);

    const sel = selectAdaptive(models, prior, d.ensemble, picks.adaptive, { margin: 0.06 });
    addS('adaptive', hist[i].qh, sel.cells.indexOf(actual) >= 0);
    picks.adaptive.unshift(sel.cells.join('|'));
    if (picks.adaptive.length > 5) picks.adaptive.pop();

    const pe = pickPair(d.ensemble);
    calib.push({ prob: d.ensemble[CI[pe.cells[0]]] + d.ensemble[CI[pe.cells[1]]], hit: pe.cells.indexOf(actual) >= 0 });

    for (const g of coldGrid) {
      const cnt = [0, 0, 0, 0]; let tot = 0;
      for (let k = Math.max(0, i - g.W); k < i; k++) { cnt[CI[hist[k].cell]]++; tot++; }
      let cidx = -1, cmin = 0;
      for (let k2 = 0; k2 < 4; k2++) {
        const ph = cnt[k2] / tot, p0 = prior[k2];
        const se = Math.sqrt(p0 * (1 - p0) / tot);
        const zz = se > 0 ? (ph - p0) / se : 0;
        if (zz < 0 && -zz > cmin) { cmin = -zz; cidx = k2; }
      }
      const cs = selectCold(d.ensemble, cmin >= g.z ? cidx : -1);
      g.list.push({ qh: hist[i].qh, hit: cs.cells.indexOf(actual) >= 0 });
      g.picks.unshift(cs.cells.join('|'));
      if (g.picks.length > 3) g.picks.pop();
    }

    for (const k of KEYS) acc[k].push(pickPair(d[k]).cells.indexOf(actual) >= 0);
    if (acc[KEYS[0]].length > 400) for (const k of KEYS) acc[k].splice(0, 200);
  }

  const tested = hist.length - WARM;
  const lengthErrors = [];
  if (tested !== 18000) lengthErrors.push('真实测试期数 ' + tested + ' ≠ 18000');
  for (const k of Object.keys(series)) {
    if (series[k].length !== tested) lengthErrors.push('模型 ' + k + ' 期数 ' + series[k].length + ' ≠ ' + tested);
  }
  if (lengthErrors.length) {
    L('[致命] 测试期数不一致，不生成审计结果：' + lengthErrors.join('；'));
    process.exit(2);
  }

  const metricsOf = list => {
    const b = block(list);
    const st = streaks(list);
    return {
      n: b.n, hit: b.hit, miss: b.miss, rate: b.rate, ci: b.ci,
      maxWin: st.maxWin, maxLoss: st.maxLoss,
      last100: block(list.slice(-100)).rate, last500: block(list.slice(-500)).rate, last1000: block(list.slice(-1000)).rate,
      curStreak: { n: st.current, type: st.currentType },
    };
  };

  const modelRows = Object.keys(series).filter(k => !k.startsWith('fix_')).map(k => ({
    key: k, name: k === 'adaptive' ? '形态自适应' : (MODEL_NAMES[k] || k), ...metricsOf(series[k]),
  })).sort((a, b) => (b.rate || 0) - (a.rate || 0));

  // 固定组合：全部列出（标注"测试段事后最优"=事后挑选，不可当预测能力）
  const fixedRows = PAIRS.map(p => {
    const s = series['fix_' + p.join('_')];
    return { pair: p.join('＋'), key: 'fix_' + p.join('_'), ...metricsOf(s) };
  }).sort((a, b) => b.rate - a.rate);

  // 样本外固定基准：只用前 2000 期（训练段）的格子频率选两格，然后测试段照押（直接逐期统计，不依赖组合键）
  const trainCounts = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) trainCounts[CI[hist[k].cell]]++;
  const trainOrder = [0, 1, 2, 3].sort((a, b) => trainCounts[b] - trainCounts[a]);
  const trainTop2 = [CELLS[trainOrder[0]], CELLS[trainOrder[1]]];
  const oosList = [];
  for (let i = WARM; i < hist.length; i++) oosList.push({ qh: hist[i].qh, hit: trainTop2.indexOf(hist[i].cell) >= 0 });
  const oosFixedRow = { pair: trainTop2.join('＋'), selectedFrom: '前 ' + WARM + ' 期训练段频率', ...metricsOf(oosList) };
  L('[样本外] 训练段选出固定组合：' + oosFixedRow.pair + '  测试段 ' + (oosFixedRow.rate * 100).toFixed(2) + '% (' + oosFixedRow.hit + '/' + oosFixedRow.n + ')');

  // 配对统计：每个模型 vs 两个基准（hist / 样本外固定组合）
  function paired(A, B) {
    let n10 = 0, n01 = 0, n11 = 0, n00 = 0;
    for (let i = 0; i < A.length; i++) {
      if (A[i].hit && !B[i].hit) n10++;
      else if (!A[i].hit && B[i].hit) n01++;
      else if (A[i].hit && B[i].hit) n11++;
      else n00++;
    }
    const n = A.length;
    const diff = (n10 - n01) / n;
    const se = Math.sqrt(Math.max(0, n10 + n01)) / n;
    const z = (Math.abs(n10 - n01) - 1) / Math.max(1e-9, Math.sqrt(Math.max(0, n10 + n01)));
    return { n, n10, n01, both: n11, neither: n00, diff, ci: [diff - 1.96 * se, diff + 1.96 * se], mcnemarZ: z, significant: Math.abs(z) >= 1.96 };
  }
  const baseHist = series.hist;
  const baseOos = oosList;
  const pairwise = modelRows.filter(r => r.key !== 'hist').map(r => ({
    model: r.key,
    vs_hist: paired(series[r.key], baseHist),
    vs_oosFixed: paired(series[r.key], baseOos),
  }));

  const windowRows = Object.keys({ 200: 1 }).length ? [] : [];
  // 窗口敏感性（重算，prior 用全量口径）
  const histWin = { 200: [], 500: [], 1000: [], 2000: [] };
  for (let i = WARM; i < hist.length; i++) {
    for (const W of [200, 500, 1000, 2000]) {
      const cnt = [0, 0, 0, 0]; let n = 0;
      for (let k = Math.max(0, i - W); k < i; k++) { cnt[CI[hist[k].cell]]++; n++; }
      const order = [0, 1, 2, 3].sort((a, b) => cnt[b] - cnt[a]);
      histWin[W].push([order[0], order[1]].indexOf(CI[hist[i].cell]) >= 0);
    }
  }
  const windowRowsOut = Object.keys(histWin).map(W => {
    const b = block(histWin[W].map(hit => ({ hit })));
    return { W: Number(W), rate: b.rate, n: b.n, ci: b.ci };
  });

  const split = Math.floor(tested / 2);
  const coldOut = coldGrid.map(g => ({
    W: g.W, z: g.z, all: block(g.list).rate,
    first: block(g.list.slice(0, split)).rate, second: block(g.list.slice(split)).rate,
    ci: block(g.list).ci,
  }));

  const corr = {};
  const keys2 = modelRows.map(r => r.key);
  for (let a = 0; a < keys2.length; a++) {
    for (let b = a + 1; b < keys2.length; b++) {
      const A = series[keys2[a]], B = series[keys2[b]];
      let same = 0;
      for (let i = 0; i < Math.min(A.length, B.length); i++) if (A[i].hit === B[i].hit) same++;
      corr[keys2[a] + '×' + keys2[b]] = Math.round(same / Math.min(A.length, B.length) * 10000) / 10000;
    }
  }

  const buckets = [[0.4, 0.45], [0.45, 0.48], [0.48, 0.5], [0.5, 0.52], [0.52, 0.55], [0.55, 0.6]];
  const calibRows = buckets.map(([lo, hi]) => {
    const sel = calib.filter(x => x.prob >= lo && x.prob < hi);
    const b = block(sel);
    return { range: lo + '~' + hi, n: b.n, actual: b.rate, avgProb: sel.length ? sel.reduce((a, x) => a + x.prob, 0) / sel.length : null };
  });

  const out = {
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)',
    durationSec: Math.round((Date.now() - t0) / 1000),
    strict: {
      window: WINDOW, warm: WARM, tested,
      testedMatchesModels: true,
      modelCount: Object.keys(series).length,
      perModelLengths: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, v.length])),
      dataMeetsRequirement: srcRows.length >= WINDOW && hist.length === WINDOW,
      criticalIssues: [],
    },
    data: {
      source: c.source, required: WINDOW, fetchedRows: srcRows.length, usedRows: hist.length, droppedOldest: dropped,
      invalidRows, rawDup, dupConflict, invalidSamples,
      from: hist[0].qh, to: hist[hist.length - 1].qh,
      fromTime: hist[0].date + ' ' + hist[0].time, toTime: hist[hist.length - 1].date + ' ' + hist[hist.length - 1].time,
      missingGaps: gaps.length, gapSamples: gaps.slice(0, 10),
      recompute: { badNum, mismatchSum, mismatchCell, apiMismatch },
      timeGaps: { min: timeGaps[0], max: timeGaps[timeGaps.length - 1], median: timeGaps[Math.floor(timeGaps.length / 2)],
        abnormal: timeGaps.filter(g => g < 60 || g > 900).length,
        dist: Object.keys(gapDist).map(k => ({ sec: Number(k), n: gapDist[k] })).sort((a, b) => b.n - a.n).slice(0, 8) },
      sha256: dataHash, sha256Short: dataHash.slice(0, 16),
    },
    backtest: { warm: WARM, tested, from: hist[WARM].qh, to: hist[hist.length - 1].qh, models: modelRows, fixed: fixedRows, windows: windowRowsOut },
    oosFixed: oosFixedRow,
    pairwise,
    coldGrid: coldOut,
    corr,
    calibration: calibRows,
    log,
  };

  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(path.join('data', 'audit.json'), JSON.stringify(out, null, 1));
  fs.writeFileSync(path.join('data', 'audit.log'), log.join('\n') + '\n耗时 ' + out.durationSec + ' 秒\n');

  modelRows.forEach(r => L(r.key.padEnd(13) + ' ' + (r.rate * 100).toFixed(2) + '% ' + r.hit + '/' + r.n +
    ' CI=' + (r.ci[0] * 100).toFixed(1) + '-' + (r.ci[1] * 100).toFixed(1) + ' 连中' + r.maxWin + ' 连挂' + r.maxLoss));
  fixedRows.forEach(r => L('固定 ' + r.pair.padEnd(8) + ' ' + (r.rate * 100).toFixed(2) + '%'));
  L('总耗时 ' + out.durationSec + ' 秒');
})();
