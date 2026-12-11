'use strict';
const fs = require('fs');
const path = require('path');
const { normalizeRow, collect, CELLS, PAIRS } = require('./lib/core');
const { Engine, pickPair, MODEL_NAMES, CI } = require('./lib/learn');
const { validate } = require('./validate');
const { block, streaks, wilson } = require('./lib/stat');

const ROOT = process.cwd();
const DATA = path.join(ROOT, 'data');
const MODEL_KEYS = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble'];

function readJson(p, def) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return def; }
}
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 1), 'utf8');
}
function nowCST() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)';
}

(async () => {
  const out = { ok: false };
  let source = 'jnd28';
  let raw = [];
  try {
    const c = await collect(20000);
    raw = c.rows; source = c.source;
  } catch (e) {
    console.error('采集失败：' + e.message);
    process.exit(2);
  }

  // 规整 + 去重 + 正序
  const map = new Map();
  let bad = 0;
  for (const r of raw) {
    const n = normalizeRow(r);
    if (!n.ok) { bad++; continue; }
    const ex = map.get(n.item.qh);
    if (!ex) map.set(n.item.qh, n.item);
  }
  const history = [...map.values()].sort((a, b) => a.qh - b.qh);
  const quality = validate(history);
  quality.source = source;
  quality.badRows = bad;
  writeJson(path.join(DATA, 'quality.json'), quality);

  const ledgerPath = path.join(DATA, 'ledger.json');
  const ledger = readJson(ledgerPath, { version: 1, entries: [] });
  const byQh = new Map(history.map(h => [h.qh, h]));

  // 1) 结算已开奖的预测
  for (const e of ledger.entries) {
    if (e.settled) continue;
    const h = byQh.get(e.qh);
    if (!h) continue;
    e.actual = { nums: h.nums, sum: h.sum, cell: h.cell };
    e.hit = e.cells.indexOf(h.cell) >= 0;
    e.settledAt = nowCST();
    e.settled = true;
  }
  const settledList = ledger.entries.filter(e => e.settled).sort((a, b) => a.qh - b.qh);

  // 2) 生成下一期预测（已存在就冻结不动）
  const lastQh = history.length ? history[history.length - 1].qh : 0;
  const nextQh = lastQh + 1;
  const engine = new Engine(history);
  engine.growTo(history.length - 2); // 只用已完成的转移
  const m = history.length - 1;

  let created = false;
  if (quality.usable && !ledger.entries.some(e => e.qh === nextQh)) {
    const dists = engine.allDists(m);
    const formal = pickPair(dists.ensemble);
    const models = {};
    for (const k of MODEL_KEYS) {
      const p = pickPair(dists[k]);
      models[k] = { label: p.label, cells: p.cells, prob: Math.round(p.prob * 1000) / 1000 };
    }
    const f = engine.F[m];
    // 该判断在历史上出现过多少次
    let sample = 0;
    const key = 'S' + f.p1 + ':' + f.streak;
    for (let k = 1; k < history.length - 1; k++) {
      const kf = engine.F[k];
      if ('S' + kf.p1 + ':' + kf.streak === key) sample++;
    }
    ledger.entries.push({
      qh: nextQh,
      createdAt: nowCST(),
      cells: formal.cells,
      label: formal.label,
      prob: Math.round(formal.prob * 1000) / 1000,
      cellProbs: { 大单: Math.round(formal.cellProbs.大单 * 1000) / 1000, 大双: Math.round(formal.cellProbs.大双 * 1000) / 1000, 小单: Math.round(formal.cellProbs.小单 * 1000) / 1000, 小双: Math.round(formal.cellProbs.小双 * 1000) / 1000 },
      models,
      shape: describeShape(f, history),
      sample,
      modelVersion: 'v1-8model-ensemble',
      basedOnQh: lastQh,
      settled: false,
    });
    created = true;
  }

  // 3) 统计报告
  const report = buildReport({ history, ledger, settledList, engine, nextQh, formal: created ? ledger.entries.find(e => e.qh === nextQh) : ledger.entries.find(e => e.qh === nextQh), quality, source });
  report.backtest = readJson(path.join(DATA, 'backtest.json'), null);

  writeJson(ledgerPath, ledger);
  writeJson(path.join(DATA, 'report.json'), report);
  writeJson(path.join(DATA, 'draws_recent.json'), {
    updatedAt: nowCST(),
    list: history.slice(-200).reverse().map(h => ({
      qh: h.qh, time: h.date + ' ' + h.time, nums: h.nums, sum: h.sum, cell: h.cell,
      form: h.form, span: h.span,
      pos: h.bz || '', lh: h.lh || '',
      extreme: h.sum <= 5 ? '极小' : (h.sum >= 22 ? '极大' : ''),
    })),
  });

  out.ok = true;
  out.source = source;
  out.history = history.length;
  out.range = [history[0].qh, lastQh];
  out.quality = { usable: quality.usable, issues: quality.issues };
  out.predicted = created ? nextQh : '已有预测，冻结未改';
  out.settled = settledList.length;
  console.log(JSON.stringify(out, null, 1));
})();

function describeShape(f, hist) {
  const names = { repeat: '重复', reverse: '对角反转', sizeOnly: '只变大小', parityOnly: '只变单双', na: '无' };
  return {
    lastCell: f.cell, streak: f.streakRaw, streakCap: f.streak,
    shapeCat: f.shapeCat, shapeName: names[f.shapeCat] || f.shapeCat,
    alt: f.alt, form: f.form, band: f.band, sum: f.sum,
  };
}

function buildReport(ctx) {
  const { history, ledger, settledList, nextQh, quality, source } = ctx;
  const last = history[history.length - 1];
  const next = ledger.entries.find(e => e.qh === nextQh);
  const W = [20, 50, 100, 300, 500];
  const windows = {};
  for (const w of W) windows['w' + w] = block(settledList.slice(-w));
  windows.all = block(settledList);

  const st = streaks(settledList);

  // 六种双格组合：正式实盘里选它的次数与命中
  const pairs = PAIRS.map(p => {
    const label = p[0] + '＋' + p[1];
    const used = settledList.filter(e => e.cells.join('|') === p.join('|'));
    const b = block(used);
    return { label, picked: used.length, hit: b.hit, rate: b.rate, ci: b.ci };
  });

  // 模型竞技场（按实盘账本）
  const models = MODEL_KEYS.map(k => {
    const rows = settledList.filter(e => e.models && e.models[k]);
    const hit = rows.filter(e => e.actual && e.models[k].cells.indexOf(e.actual.cell) >= 0).length;
    const b = block(rows.map(e => ({ hit: e.actual && e.models[k].cells.indexOf(e.actual.cell) >= 0 })));
    const last20 = block(rows.slice(-20).map(e => ({ hit: e.actual && e.models[k].cells.indexOf(e.actual.cell) >= 0 })));
    return { key: k, name: MODEL_NAMES[k] || k, n: rows.length, hit, rate: b.rate, last20: last20.rate, ci: b.ci };
  });

  // 按形态分组成绩
  const shapeGroups = {};
  for (const e of settledList) {
    const g = e.shape ? e.shape.shapeName : '未知';
    (shapeGroups[g] = shapeGroups[g] || []).push(e);
  }
  const shapes = Object.keys(shapeGroups).map(g => {
    const b = block(shapeGroups[g]);
    return { name: g, n: b.n, hit: b.hit, rate: b.rate, small: b.n < 30 };
  });

  // 历史分布（给页面看底子）
  const dist = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
  for (const h of history) dist[h.cell]++;
  const distPct = {};
  for (const c of CELLS) distPct[c] = Math.round(dist[c] / history.length * 1000) / 10;

  return {
    generatedAt: nowCST(),
    engineVersion: 'v1-8model-ensemble',
    source, dataQuality: { usable: quality.usable, issues: quality.issues, from: quality.from, to: quality.to, total: quality.total, dup: quality.dupCount, gaps: quality.gapCount },
    latest: { qh: last.qh, time: last.date + ' ' + last.time, nums: last.nums, sum: last.sum, cell: last.cell, form: last.form, span: last.span },
    next: next ? {
      qh: next.qh, cells: next.cells, label: next.label, prob: next.prob, cellProbs: next.cellProbs,
      shape: next.shape, sample: next.sample, createdAt: next.createdAt, models: next.models, frozen: true,
    } : null,
    settled: settledList.length,
    windows, streaks: st,
    pairs, models, shapes, distPct,
    ledgerRecent: settledList.slice(-30).reverse().map(e => ({ qh: e.qh, label: e.label, actual: e.actual, hit: e.hit, prob: e.prob })),
    pending: ledger.entries.filter(e => !e.settled).map(e => ({ qh: e.qh, label: e.label, createdAt: e.createdAt })),
  };
}
