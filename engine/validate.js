'use strict';
// 数据校验：非法行、重复期号、缺失期号、和值/大小/单双复核、数据量
// 任一关键项不通过 → usable=false，正式预测必须停（结算可以继续）

function validate(items, ctx) {
  ctx = ctx || {};
  const report = { ok: true, issues: [], critical: [], checkedAt: new Date().toISOString() };
  const rawCount = ctx.rawCount == null ? items.length : ctx.rawCount;
  const invalidRows = ctx.invalidRows || 0;
  const rawDup = ctx.rawDup || 0;
  const minCount = ctx.minCount || 0;

  // 1) 非法行（号码/期号解析失败）
  if (invalidRows > 0) {
    report.critical.push('非法数据行 ' + invalidRows + ' 条（号码或期号无法解析）');
    if (ctx.invalidSamples && ctx.invalidSamples.length) report.invalidSamples = ctx.invalidSamples.slice(0, 5);
  }
  // 2) 原始重复期号（拉取层就重复）
  if (rawDup > 0) report.critical.push('原始数据重复期号 ' + rawDup + ' 条');

  // 3) 去重后仍重复（理论上应为 0）
  const seen = new Set();
  const dups = [];
  for (const it of items) {
    if (seen.has(it.qh)) dups.push(it.qh);
    seen.add(it.qh);
  }
  if (dups.length) report.critical.push('重复期号 ' + dups.length + ' 个，例：' + dups.slice(0, 5).join(','));

  // 4) 缺失期号
  const gaps = [];
  for (let i = 1; i < items.length; i++) {
    const d = items[i].qh - items[i - 1].qh;
    if (d !== 1) gaps.push({ after: items[i - 1].qh, before: items[i].qh, missing: d - 1 });
  }
  if (gaps.length) report.critical.push('缺失期号 ' + gaps.length + ' 处（例：' + gaps.slice(0, 3).map(g => g.after + '→' + g.before).join('，') + '）');

  // 5) 期号必须严格递增（防乱序/回退）
  let notAscending = 0;
  for (let i = 1; i < items.length; i++) if (items[i].qh <= items[i - 1].qh) notAscending++;
  if (notAscending) report.critical.push('期号未严格递增 ' + notAscending + ' 处');

  // 6) 字段复核：本地重算 vs 接口原始值
  let wrongNum = 0, wrongSum = 0, wrongDx = 0, wrongDs = 0, wrongCell = 0;
  for (const it of items) {
    if (!Array.isArray(it.nums) || it.nums.length !== 3 || it.nums.some(x => !Number.isInteger(x) || x < 0 || x > 9)) wrongNum++;
    const s = it.nums.reduce((a, b) => a + b, 0);
    if (s !== it.sum) wrongSum++;
    if (it.apiSum !== undefined && it.apiSum !== null && it.apiSum !== '' && Number(it.apiSum) !== s) wrongSum++;
    if (it.apiDx && it.apiDx !== it.dx) wrongDx++;
    if (it.apiDs && it.apiDs !== it.ds) wrongDs++;
    const dx = s >= 14 ? '大' : '小', ds = s % 2 === 1 ? '单' : '双';
    if (dx + ds !== it.cell) wrongCell++;
  }
  if (wrongNum) report.critical.push('号码非法 ' + wrongNum + ' 条');
  if (wrongSum) report.critical.push('和值不一致 ' + wrongSum + ' 条');
  if (wrongDx) report.critical.push('大小字段不一致 ' + wrongDx + ' 条');
  if (wrongDs) report.critical.push('单双字段不一致 ' + wrongDs + ' 条');
  if (wrongCell) report.critical.push('大小单双重算不一致 ' + wrongCell + ' 条');

  // 7) 数据量
  if (minCount && items.length < minCount) {
    report.critical.push('数据量不足：' + items.length + ' 期 < 要求 ' + minCount + ' 期');
  }

  report.total = items.length;
  report.rawCount = rawCount;
  report.invalidRows = invalidRows;
  report.rawDup = rawDup;
  report.dupCount = dups.length;
  report.gapCount = gaps.length;
  report.gaps = gaps.slice(0, 20);
  report.notAscending = notAscending;
  report.wrongNum = wrongNum;
  report.wrongSum = wrongSum;
  report.wrongDx = wrongDx;
  report.wrongDs = wrongDs;
  report.wrongCell = wrongCell;
  report.minCount = minCount;
  report.from = items.length ? items[0].qh : null;
  report.to = items.length ? items[items.length - 1].qh : null;
  report.firstTime = items.length ? items[0].date + ' ' + items[0].time : '';
  report.lastTime = items.length ? items[items.length - 1].date + ' ' + items[items.length - 1].time : '';

  report.issues = report.critical.slice();
  report.ok = report.critical.length === 0;
  report.usable = report.ok;
  return report;
}
module.exports = { validate };
