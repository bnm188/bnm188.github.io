'use strict';
// 数据校验：重复、缺期、号码与和值复核
function validate(items) {
  const report = { ok: true, issues: [], checkedAt: new Date().toISOString() };
  const seen = new Set();
  const dups = [];
  for (const it of items) {
    if (seen.has(it.qh)) dups.push(it.qh);
    seen.add(it.qh);
  }
  report.total = items.length;
  report.dupCount = dups.length;
  if (dups.length) report.issues.push('重复期号 ' + dups.length + ' 个，例：' + dups.slice(0, 5).join(','));

  const gaps = [];
  for (let i = 1; i < items.length; i++) {
    const d = items[i].qh - items[i - 1].qh;
    if (d !== 1) gaps.push({ after: items[i - 1].qh, before: items[i].qh, missing: d - 1 });
  }
  report.gapCount = gaps.length;
  report.gaps = gaps.slice(0, 20);
  if (gaps.length) report.issues.push('缺期 ' + gaps.length + ' 处');

  let wrongSum = 0, wrongDx = 0, wrongDs = 0;
  for (const it of items) {
    const s = it.nums.reduce((a, b) => a + b, 0);
    if (s !== it.sum) wrongSum++;
    if (it.apiSum !== undefined && Number(it.apiSum) !== s) wrongSum++;
    if (it.apiDx && it.apiDx !== it.dx) wrongDx++;
    if (it.apiDs && it.apiDs !== it.ds) wrongDs++;
  }
  report.wrongSum = wrongSum; report.wrongDx = wrongDx; report.wrongDs = wrongDs;
  if (wrongSum || wrongDx || wrongDs) report.issues.push(`字段不一致 和值${wrongSum} 大小${wrongDx} 单双${wrongDs}`);

  report.from = items.length ? items[0].qh : null;
  report.to = items.length ? items[items.length - 1].qh : null;
  report.firstTime = items.length ? items[0].date + ' ' + items[0].time : '';
  report.lastTime = items.length ? items[items.length - 1].date + ' ' + items[items.length - 1].time : '';
  report.ok = report.issues.length === 0;
  // 只要不是大面积缺期（>0.5%），当前预测仍可用
  report.usable = items.length >= 300 && dups.length === 0 && wrongSum === 0 && gaps.length < items.length * 0.005;
  return report;
}
module.exports = { validate };
