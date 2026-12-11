'use strict';
// 数据集的唯一入口：拉取 → 规整 → 校验 → 指纹。
// audit / backtest / run 都走这里，保证三处口径完全一致。
// 指纹 fp-v2：覆盖完整标准化记录的固定字段序列，任何一条被改都会变。
const crypto = require('crypto');
const { normalizeRow } = require('./core');

const FP_VERSION = 'fp-v2';
const FP_FIELDS = ['qh', 'date', 'time', 'nums', 'sum', 'dx', 'ds', 'cell', 'form', 'span', 'bz', 'lh', 'xt', 'apiSum', 'apiDx', 'apiDs'];

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

// 一条记录 → 固定字段顺序的字符串
function rowCanon(h) {
  return FP_FIELDS.map(f => {
    const v = h[f];
    if (f === 'nums') return (v || []).join('+');
    return v === undefined || v === null ? '' : String(v);
  }).join('|');
}

// 指纹：算法版本 + 逐行规范化内容
function fingerprint(items) {
  const body = FP_VERSION + '\n' + items.map(rowCanon).join('\n');
  return { fpVersion: FP_VERSION, sha256: sha256(body), rows: items.length };
}

// 规整 + 去重（原始层的非法/重复都如实统计，不吞）
function normalizeAll(rows) {
  const map = new Map();
  let invalidRows = 0, rawDup = 0, dupConflict = 0;
  const invalidSamples = [], conflictSamples = [];
  for (const r of rows) {
    const n = normalizeRow(r);
    if (!n.ok) {
      invalidRows++;
      if (invalidSamples.length < 5) invalidSamples.push(n.err);
      continue;
    }
    const ex = map.get(n.item.qh);
    if (ex) {
      rawDup++;
      if (ex.nums.join('+') !== n.item.nums.join('+')) {
        dupConflict++;
        if (conflictSamples.length < 5) conflictSamples.push({ qh: n.item.qh, first: ex.nums.join('+'), dup: n.item.nums.join('+') });
      }
      continue;
    }
    map.set(n.item.qh, n.item);
  }
  const items = [...map.values()].sort((a, b) => a.qh - b.qh);
  return { items, stats: { rawCount: rows.length, invalidRows, rawDup, dupConflict, unique: items.length, invalidSamples, conflictSamples } };
}

// 序列级校验：重复、缺期、乱序、号码合法、和值/大小/单双/重算一致、数量
function checkSeries(items, opts) {
  opts = opts || {};
  const reasons = [], stats = {};
  let dup = 0, notAscending = 0, badNum = 0, mismatchSum = 0, mismatchCell = 0, apiMismatch = 0;
  const seen = new Set(), gaps = [];
  for (let i = 0; i < items.length; i++) {
    const h = items[i];
    if (seen.has(h.qh)) dup++;
    seen.add(h.qh);
    if (i > 0 && h.qh <= items[i - 1].qh) notAscending++;
    if (i > 0 && h.qh - items[i - 1].qh !== 1) gaps.push({ after: items[i - 1].qh, before: h.qh, missing: h.qh - items[i - 1].qh - 1 });
    if (!Array.isArray(h.nums) || h.nums.length !== 3 || h.nums.some(x => !Number.isInteger(x) || x < 0 || x > 9)) badNum++;
    const s = h.nums.reduce((a, b) => a + b, 0);
    if (s !== h.sum) mismatchSum++;
    if (h.apiSum !== undefined && h.apiSum !== null && h.apiSum !== '' && Number(h.apiSum) !== s) apiMismatch++;
    const dx = s >= 14 ? '大' : '小', ds = s % 2 === 1 ? '单' : '双';
    if (dx + ds !== h.cell) mismatchCell++;
    if (h.apiDx && h.apiDx !== h.dx) apiMismatch++;
    if (h.apiDs && h.apiDs !== h.ds) apiMismatch++;
  }
  if (opts.minCount && items.length < opts.minCount) reasons.push('数据量不足：' + items.length + ' 期 < 要求 ' + opts.minCount + ' 期');
  if (dup) reasons.push('重复期号 ' + dup + ' 个（例：' + [...seen].filter((x, i, a) => a.indexOf(x) !== i).slice(0, 5).join(',') + '）');
  if (notAscending) reasons.push('期号未严格递增 ' + notAscending + ' 处');
  if (gaps.length) reasons.push('缺失期号 ' + gaps.length + ' 处（例：' + gaps.slice(0, 3).map(g => g.after + '→' + g.before).join('，') + '）');
  if (badNum) reasons.push('号码非法 ' + badNum + ' 条');
  if (mismatchSum) reasons.push('和值不一致 ' + mismatchSum + ' 条');
  if (apiMismatch) reasons.push('与接口原值不一致 ' + apiMismatch + ' 条');
  if (mismatchCell) reasons.push('大小单双重算不一致 ' + mismatchCell + ' 条');

  Object.assign(stats, {
    count: items.length, dup, notAscending, gapCount: gaps.length, gaps: gaps.slice(0, 20),
    badNum, mismatchSum, apiMismatch, mismatchCell,
    from: items.length ? items[0].qh : null, to: items.length ? items[items.length - 1].qh : null,
    fromTime: items.length ? items[0].date + ' ' + items[0].time : '',
    toTime: items.length ? items[items.length - 1].date + ' ' + items[items.length - 1].time : '',
  });
  return { ok: reasons.length === 0, reasons, stats };
}

// 统一装载：给 audit/backtest/run 用。
// 返回 {ok, reasons, items, stats, check, dataVersion}
function loadDataset(rows, opts) {
  opts = opts || {};
  const window = opts.window || 0;
  const norm = normalizeAll(rows);
  let items = norm.items;

  if (window && items.length > window) {
    const dropped = items.length - window;
    items = items.slice(-window);
    norm.stats.droppedOldest = dropped;
  }

  const check = checkSeries(items, opts);
  const reasons = check.reasons.slice();

  if (norm.stats.invalidRows) reasons.push('非法数据行 ' + norm.stats.invalidRows + ' 条（例：' + norm.stats.invalidSamples.join('；') + '）');
  // 原始层重复但内容一致 = 分页拼接重复，去重即可，不阻断；内容冲突才阻断
  if (norm.stats.dupConflict) reasons.push('重复期号内容冲突 ' + norm.stats.dupConflict + ' 条（例：' + JSON.stringify(norm.stats.conflictSamples.slice(0, 3)) + '）');

  const fp = fingerprint(items);
  const dataVersion = {
    fpVersion: fp.fpVersion, algo: 'sha256(FP_VERSION + "\\n" + 逐行固定字段规范化)',
    window, count: items.length, from: check.stats.from, to: check.stats.to,
    fromTime: check.stats.fromTime, toTime: check.stats.toTime, sha256: fp.sha256,
  };

  return { ok: reasons.length === 0, reasons, items, stats: norm.stats, check, dataVersion };
}

module.exports = { FP_VERSION, FP_FIELDS, rowCanon, fingerprint, normalizeAll, checkSeries, loadDataset, sha256 };
