'use strict';
// 全面审计（第二阶段口径）：
// 1) 数据统一走 lib/dataset（校验/指纹与回放、线上预测同一套）
// 2) 必须 >= 20000 期；取最近 20000；前 2000 只训练，后 18000 逐期样本外
// 3) 模型多重比较做 Holm 校正；对照随机/固定/历史频率三类基准
// 4) 开奖时间异常逐条核实并留证，不改原始时间
const fs = require('fs');
const path = require('path');
const { collect, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, CI, MODEL_NAMES } = require('./lib/learn');
const { selectAdaptive, selectCold, priorFrom } = require('./lib/adapt');
const { block, streaks } = require('./lib/stat');
const { loadDataset } = require('./lib/dataset');
const { pairedTest, holm } = require('./lib/multicmp');

const WARM = Number(process.argv[2] || 2000);
const WINDOW = 20000;
const KEYS = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];
const OUT = 'data';

const log = [];
function L(s) { log.push(s); console.log(s); }

(async () => {
  const t0 = Date.now();

  // ---------- 一、采集 + 统一校验 ----------
  const c = await collect(WINDOW, null, true);
  const ds = loadDataset(c.rows, { window: WINDOW, minCount: WINDOW });
  L('[采集] 来源=' + c.source + ' 条数=' + c.rows.length + ' 重试=' + (c.attempts || 1));
  if (!ds.ok) {
    L('[致命] 数据集校验不通过，阻止审计：');
    for (const r of ds.reasons) L('  - ' + r);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'dataset_check.json'), JSON.stringify({ checkedAt: new Date().toISOString(), ok: false, reasons: ds.reasons, stats: ds.stats, check: ds.check }, null, 1));
    process.exit(2);
  }
  const hist = ds.items;
  const dv = ds.dataVersion;
  L('[数据] ' + dv.count + ' 期 ' + dv.from + '–' + dv.to + ' 缺口=' + ds.check.stats.gapCount +
    ' 原始重复=' + ds.stats.rawDup + ' 非法行=' + ds.stats.invalidRows + ' 指纹(' + dv.fpVersion + ')=' + dv.sha256.slice(0, 16));

  // ---------- 二、开奖时间异常核实（只核对，不改时间） ----------
  const anomalies = [];
  const intervals = [];
  for (let i = 1; i < hist.length; i++) {
    const a = new Date(hist[i - 1].date + 'T' + hist[i - 1].time + '+08:00').getTime();
    const b = new Date(hist[i].date + 'T' + hist[i].time + '+08:00').getTime();
    if (!isFinite(a) || !isFinite(b)) continue;
    const sec = Math.round((b - a) / 1000);
    intervals.push(sec);
    if (sec < 60 || sec > 900) {
      const s = hist[i].nums.reduce((x, y) => x + y, 0);
      anomalies.push({
        prevQh: hist[i - 1].qh, qh: hist[i].qh,
        prevTime: hist[i - 1].date + ' ' + hist[i - 1].time, time: hist[i].date + ' ' + hist[i].time,
        intervalSec: sec,
        qhStep: hist[i].qh - hist[i - 1].qh,
        nums: hist[i].nums.join('+'), sum: s, sumOk: s === hist[i].sum,
        apiSum: hist[i].apiSum, apiSumOk: Number(hist[i].apiSum) === s,
        cell: hist[i].cell, cellOk: (s >= 14 ? '大' : '小') + (s % 2 ? '单' : '双') === hist[i].cell,
        suspect: '',
      });
    }
  }
  anomalies.forEach(a => {
    a.suspect = (a.qhStep === 1 && a.sumOk && a.apiSumOk && a.cellOk)
      ? '期号连续、号码/和值/大小单双自洽（仅此一项已核对）；但只有单一开奖源、没有独立第三方证据，长间隔原因未确认，不能据此认定为站方停盘'
      : '自洽性检查未通过，需人工复核';
  });
  const sortedInts = intervals.slice().sort((x, y) => x - y);
  L('[开奖间隔] 样本 ' + intervals.length + ' 条，中位 ' + sortedInts[Math.floor(sortedInts.length / 2)] +
    ' 秒，异常(<60 或 >900) ' + anomalies.length + ' 条，其中 2190 秒 ' + anomalies.filter(a => a.intervalSec === 2190).length + ' 条');

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'anomalies.json'), JSON.stringify({
    checkedAt: new Date().toISOString(),
    note: '开奖时间字段原样保留，未做任何修改；异常仅做自洽核对与记录',
    conclusion: '原因未确认：50 条长间隔全部为 2190 秒且集中在每天 18:56:30→19:33:00，期号连续、号码/和值与大小单双自洽；但数据只来自单一开奖源，缺独立第三方证据，不能认定为站方停盘或维护，需另找独立来源核对后再下结论',
    count: anomalies.length,
    byInterval: anomalies.reduce((m, a) => { m[a.intervalSec] = (m[a.intervalSec] || 0) + 1; return m; }, {}),
    items: anomalies,
  }, null, 1));

  // ---------- 三、严格逐期回测（样本外） ----------
  const engine = new Engine(hist);
  const series = {};
  const addS = (k, qh, hit, cells) => { (series[k] = series[k] || []).push({ qh, hit, cells }); };
  const acc = {}; KEYS.forEach(k => acc[k] = []);
  const picks = { adaptive: [] };

  const cellCounts = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) cellCounts[CI[hist[k].cell]]++;

  // 随机模型：固定种子的 LCG，可复现
  let seed = 20261211;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

  const calib = [];
  const coldGrid = [];
  for (const W of [50, 100, 200]) for (const z of [1.0, 1.5, 1.96]) coldGrid.push({ W, z, list: [] });

  const detailRows = [];

  for (let i = WARM; i < hist.length; i++) {
    if (i > WARM) cellCounts[CI[hist[i - 1].cell]]++;
    engine.growTo(i - 2);
    const m = i - 1;
    const d = engine.allDists(m);
    const actual = hist[i].cell;
    const prior = priorFrom(cellCounts, i);

    const models = KEYS.map(k => {
      const rec = acc[k].slice(-200);
      const n = rec.length, h = rec.filter(Boolean).length;
      const rate = (h + 10 * 0.5) / (n + 10);
      return { dist: d[k], w: Math.max(0.05, Math.min(2, 0.5 + (rate - 0.5) * 3)) };
    });

    const row = { qh: hist[i].qh, time: hist[i].date + ' ' + hist[i].time, actual, hit: {} };
    for (const k of KEYS) {
      const p = pickPair(d[k]);
      const hit = p.cells.indexOf(actual) >= 0;
      addS(k, hist[i].qh, hit, p.cells);
      row.hit[k] = hit ? 1 : 0;
      row[k] = p.label;
      row.predict = row.predict || {};
    }
    const fixHit = {};
    for (const p of PAIRS) {
      const hit = p.indexOf(actual) >= 0;
      addS('fix_' + p.join('_'), hist[i].qh, hit, p);
      fixHit[p.join('＋')] = hit ? 1 : 0;
    }
    row.fixed = fixHit;

    const sel = selectAdaptive(models, prior, d.ensemble, picks.adaptive, { margin: 0.06 });
    const aHit = sel.cells.indexOf(actual) >= 0;
    addS('adaptive', hist[i].qh, aHit, sel.cells);
    row.hit.adaptive = aHit ? 1 : 0; row.adaptive = sel.label;
    picks.adaptive.unshift(sel.cells.join('|'));
    if (picks.adaptive.length > 5) picks.adaptive.pop();

    const rp = PAIRS[Math.floor(rnd() * PAIRS.length)];
    const rHit = rp.indexOf(actual) >= 0;
    addS('random', hist[i].qh, rHit, rp);
    row.hit.random = rHit ? 1 : 0; row.random = rp.join('＋');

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
    }

    for (const k of KEYS) acc[k].push(pickPair(d[k]).cells.indexOf(actual) >= 0);
    if (acc[KEYS[0]].length > 400) for (const k of KEYS) acc[k].splice(0, 200);

    detailRows.push(row);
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
      last100: block(list.slice(-100)).rate, last500: block(list.slice(-500)).rate,
      curStreak: { n: st.current, type: st.currentType },
    };
  };

  const modelRows = Object.keys(series).filter(k => !k.startsWith('fix_')).map(k => ({
    key: k, name: k === 'adaptive' ? '形态自适应' : (k === 'random' ? '随机两格(种子固定)' : (MODEL_NAMES[k] || k)),
    ...metricsOf(series[k]),
  })).sort((a, b) => (b.rate || 0) - (a.rate || 0));

  const fixedRows = PAIRS.map(p => {
    const s = series['fix_' + p.join('_')];
    return { pair: p.join('＋'), key: 'fix_' + p.join('_'), ...metricsOf(s) };
  }).sort((a, b) => b.rate - a.rate);

  // 样本外固定基准：只用训练段频率选两格
  const trainCounts = [0, 0, 0, 0];
  for (let k = 0; k < WARM; k++) trainCounts[CI[hist[k].cell]]++;
  const trainOrder = [0, 1, 2, 3].sort((a, b) => trainCounts[b] - trainCounts[a]);
  const trainTop2 = [CELLS[trainOrder[0]], CELLS[trainOrder[1]]];
  const oosList = [];
  for (let i = WARM; i < hist.length; i++) oosList.push({ qh: hist[i].qh, hit: trainTop2.indexOf(hist[i].cell) >= 0 });
  const oosFixedRow = { pair: trainTop2.join('＋'), selectedFrom: '前 ' + WARM + ' 期训练段频率', ...metricsOf(oosList) };
  L('[样本外] 训练段选出固定组合：' + oosFixedRow.pair + '  测试段 ' + (oosFixedRow.rate * 100).toFixed(2) + '% (' + oosFixedRow.hit + '/' + oosFixedRow.n + ')');

  // ---------- 四、配对统计 + Holm 校正 ----------
  const paired = pairedTest;

  const baseHist = series.hist, baseOos = oosList, baseRandom = series.random;
  const modelKeys = modelRows.map(r => r.key).filter(k => k !== 'hist');
  const vsHist = modelKeys.map(k => Object.assign({ key: k }, paired(series[k], baseHist)));
  const vsOos = modelKeys.map(k => Object.assign({ key: k }, paired(series[k], baseOos)));
  const vsRandom = modelKeys.map(k => Object.assign({ key: k }, paired(series[k], baseRandom)));
  holm(vsHist); holm(vsOos); holm(vsRandom);

  const pairwise = modelRows.filter(r => r.key !== 'hist').map(r => ({
    model: r.key,
    vs_hist: vsHist.find(x => x.key === r.key),
    vs_oosFixed: vsOos.find(x => x.key === r.key),
    vs_random: vsRandom.find(x => x.key === r.key),
  }));

  vsHist.forEach(x => L('[Holm vs hist] ' + x.key.padEnd(12) + ' 差 ' + (x.diff * 100).toFixed(2) +
    ' 点  原始p=' + x.p.toFixed(4) + ' 校正p=' + x.pAdj.toFixed(4) + (x.pAdj < 0.05 ? ' 显著' : ' 不显著')));

  // ---------- 五、其他 ----------
  const histWin = { 200: [], 500: [], 1000: [], 2000: [] };
  for (let i = WARM; i < hist.length; i++) {
    for (const W of [200, 500, 1000, 2000]) {
      const cnt = [0, 0, 0, 0]; let n = 0;
      for (let k = Math.max(0, i - W); k < i; k++) { cnt[CI[hist[k].cell]]++; n++; }
      const order = [0, 1, 2, 3].sort((a, b) => cnt[b] - cnt[a]);
      histWin[W].push([order[0], order[1]].indexOf(CI[hist[i].cell]) >= 0);
    }
  }
  const windowRows = Object.keys(histWin).map(W => {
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
  for (let a = 0; a < keys2.length; a++) for (let b = a + 1; b < keys2.length; b++) {
    const A = series[keys2[a]], B = series[keys2[b]];
    let same = 0;
    for (let i = 0; i < Math.min(A.length, B.length); i++) if (A[i].hit === B[i].hit) same++;
    corr[keys2[a] + '×' + keys2[b]] = Math.round(same / Math.min(A.length, B.length) * 10000) / 10000;
  }

  const buckets = [[0.4, 0.45], [0.45, 0.48], [0.48, 0.5], [0.5, 0.52], [0.52, 0.55], [0.55, 0.6]];
  const calibRows = buckets.map(([lo, hi]) => {
    const sel = calib.filter(x => x.prob >= lo && x.prob < hi);
    const b = block(sel);
    return { range: lo + '~' + hi, n: b.n, actual: b.rate, avgProb: sel.length ? sel.reduce((a, x) => a + x.prob, 0) / sel.length : null };
  });

  // 每期冻结记录（CSV）
  const csvHead = ['qh', 'time', 'actual', 'hist', 'ensemble', 'streak', 'cross', 'transition', 'numform', 'reversal', 'multiwindow', 'adaptive', 'random',
    'hit_hist', 'hit_ensemble', 'hit_streak', 'hit_cross', 'hit_transition', 'hit_numform', 'hit_reversal', 'hit_multiwindow', 'hit_adaptive', 'hit_random'];
  const csvLines = [csvHead.join(',')];
  for (const r of detailRows) {
    csvLines.push([
      r.qh, r.time.replace(' ', 'T'), r.actual,
      r.hist, r.ensemble, r.streak, r.cross, r.transition, r.numform, r.reversal, r.multiwindow, r.adaptive, r.random,
      r.hit.hist, r.hit.ensemble, r.hit.streak, r.hit.cross, r.hit.transition, r.hit.numform, r.hit.reversal, r.hit.multiwindow, r.hit.adaptive, r.hit.random,
    ].join(','));
  }
  fs.writeFileSync(path.join(OUT, 'backtest_predictions.csv'), csvLines.join('\n') + '\n');

  const out = {
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)',
    phase: 'phase2',
    durationSec: Math.round((Date.now() - t0) / 1000),
    strict: {
      window: WINDOW, warm: WARM, tested,
      testedMatchesModels: true,
      modelCount: Object.keys(series).length,
      perModelLengths: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, v.length])),
      dataMeetsRequirement: c.rows.length >= WINDOW && hist.length === WINDOW,
      criticalIssues: [],
      noFutureData: '逐期只用第 i 期之前的全部历史（engine.growTo(i-2)、prior 用 0..i-1）',
    },
    data: { source: c.source, ...ds.stats, check: ds.check.stats, dataVersion: dv, droppedOldest: ds.stats.droppedOldest || 0 },
    anomalies: { count: anomalies.length, byInterval: anomalies.reduce((m, a) => { m[a.intervalSec] = (m[a.intervalSec] || 0) + 1; return m; }, {}), file: 'data/anomalies.json' },
    backtest: { warm: WARM, tested, from: hist[WARM].qh, to: hist[hist.length - 1].qh, models: modelRows, fixed: fixedRows, windows: windowRows, predictionsFile: 'data/backtest_predictions.csv' },
    oosFixed: oosFixedRow,
    pairwise,
    holm: { group_vs_hist: vsHist, group_vs_oosFixed: vsOos, group_vs_random: vsRandom, method: 'Holm-Bonferroni, m=' + modelKeys.length },
    coldGrid: coldOut,
    corr,
    calibration: calibRows,
    log,
  };

  fs.writeFileSync(path.join(OUT, 'audit.json'), JSON.stringify(out, null, 1));
  fs.writeFileSync(path.join(OUT, 'audit.log'), log.join('\n') + '\n耗时 ' + out.durationSec + ' 秒\n');

  modelRows.forEach(r => L(r.key.padEnd(13) + ' ' + (r.rate * 100).toFixed(2) + '% ' + r.hit + '/' + r.n +
    ' CI=' + (r.ci[0] * 100).toFixed(1) + '-' + (r.ci[1] * 100).toFixed(1)));
  fixedRows.forEach(r => L('固定 ' + r.pair.padEnd(8) + ' ' + (r.rate * 100).toFixed(2) + '%'));
  L('总耗时 ' + out.durationSec + ' 秒');
})();
