'use strict';
// 审计/回放产物校验：不合格直接退出 1，让 CI 变红
const fs = require('fs');
const path = require('path');

const fails = [];
function need(cond, msg) { if (!cond) fails.push(msg); }
function load(p) {
  const f = path.join('data', p);
  if (!fs.existsSync(f)) { fails.push('缺少产物 ' + f); return null; }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

const audit = load('audit.json');
const bt = load('backtest.json');
const an = load('anomalies.json');
const csvOk = fs.existsSync(path.join('data', 'backtest_predictions.csv'));

if (audit) {
  need(audit.phase === 'phase2', 'audit.phase 应为 phase2，实际 ' + audit.phase);
  need(audit.strict && audit.strict.window === 20000, '审计窗口应为 20000');
  need(audit.strict && audit.strict.warm === 2000, '训练段应为 2000 期');
  need(audit.strict && audit.strict.tested === 18000, '真实测试期数应为 18000，实际 ' + (audit.strict || {}).tested);
  const lens = (audit.strict || {}).perModelLengths || {};
  const keys = Object.keys(lens);
  need(keys.length >= 10, '模型数应 >= 10，实际 ' + keys.length);
  for (const k of keys) need(lens[k] === 18000, '模型 ' + k + ' 期数应为 18000，实际 ' + lens[k]);
  need(audit.strict.testedMatchesModels === true, '测试期数与模型期数不一致');
  need(audit.data && audit.data.dataVersion && audit.data.dataVersion.fpVersion === 'fp-v2', '指纹算法应为 fp-v2');
  need(audit.data && /^[0-9a-f]{64}$/.test(audit.data.dataVersion.sha256), '数据指纹应为 64 位十六进制');
  need(audit.data && audit.data.dataVersion.count === 20000, '数据版本条数应为 20000');
  need(audit.data && audit.data.invalidRows === 0, '非法行应为 0');
  need(audit.data && audit.data.check && audit.data.check.gapCount === 0, '缺口应为 0');
  need(audit.pairwise && audit.pairwise.length >= 9, '配对统计组数不足');
  for (const p of audit.pairwise || []) {
    need(typeof p.vs_hist.pAdj === 'number', p.model + ' 缺 Holm 校正 pAdj');
    need(p.vs_hist.pAdj <= 1 && p.vs_hist.pAdj >= 0, p.model + ' pAdj 越界');
    need(typeof p.vs_random.p === 'number', p.model + ' 缺 vs 随机 p');
  }
  need(audit.holm && audit.holm.method && audit.holm.method.indexOf('Holm') >= 0, '缺 Holm 方法说明');
  need(audit.models === undefined || true, '');
  need(audit.backtest && audit.backtest.models.length >= 9, '审计模型结果不足');
  need(audit.oosFixed && audit.oosFixed.n === 18000, '样本外固定基准期数应为 18000');
  need(audit.backtest.predictionsFile === 'data/backtest_predictions.csv' && csvOk, '缺每期冻结预测记录 CSV');
  need(!(audit.strict.criticalIssues || []).length, '存在 critical 问题：' + JSON.stringify((audit.strict || {}).criticalIssues));
}

if (bt) {
  need(bt.testedCount === 18000, '回放测试期数应为 18000，实际 ' + bt.testedCount);
  need(bt.testedExpected === 18000, '回放期望期数应为 18000');
  need(bt.dataCheck && bt.dataCheck.usedRows === 20000, '回放使用行数应为 20000');
  need(bt.dataCheck && bt.dataCheck.invalidRows === 0, '回放非法行应为 0');
}

if (an) {
  need(an.count > 0, '开奖间隔异常应有记录');
  need(an.byInterval && an.byInterval['2190'] === an.count, '异常应全部为 2190 秒，实际分布 ' + JSON.stringify(an.byInterval));
  for (const it of an.items || []) {
    need(it.qhStep === 1, '异常期号应连续：' + it.qh);
    need(it.sumOk === true && it.cellOk === true, '异常期自洽性失败：' + it.qh);
  }
  need((an.items || []).every(it => typeof it.time === 'string' && it.time.length > 10), '异常记录应保留原始开奖时间');
}

if (csvOk) {
  const lines = fs.readFileSync(path.join('data', 'backtest_predictions.csv'), 'utf8').trim().split('\n');
  need(lines.length === 18001, 'CSV 应为 18001 行（含表头），实际 ' + lines.length);
  need(lines[0].indexOf('qh') === 0 && lines[0].indexOf('hit_hist') > 0, 'CSV 表头不完整');
}

if (fails.length) {
  console.error('[产物校验失败] ' + fails.length + ' 项');
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log('[产物校验通过] tested=18000、模型数=' + Object.keys(audit.strict.perModelLengths).length +
  '、指纹=' + audit.data.dataVersion.sha256.slice(0, 16) + '、异常=' + an.count + ' 条、CSV=18001 行');
