'use strict';
// 数据集层单测：指纹、去重、缺期、非法行、数量门槛
const { loadDataset, fingerprint, rowCanon, normalizeAll, checkSeries } = require('../engine/lib/dataset');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' 期望=' + b + ' 实际=' + a); }
function ok(v, msg) { if (!v) throw new Error(msg || '断言失败'); }

function makeRaw(n, start) {
  const rows = [];
  let s = 20261211;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < n; i++) {
    const a = Math.floor(rnd() * 10), b = Math.floor(rnd() * 10), c = Math.floor(rnd() * 10);
    const sum = a + b + c;
    rows.push({
      qh: String((start || 100000) + i), pc28: a + '+' + b + '+' + c,
      date: '2026-01-01', time: '00:00:00', he: String(sum),
      dx: sum >= 14 ? '大' : '小', ds: sum % 2 ? '单' : '双',
      zh: String(sum),
    });
  }
  return rows;
}

console.log('\n[dataset 20000 期]');
const big = makeRaw(20000);
const dsBig = null;
t('20000 期合法数据通过', () => {
  const d = loadDataset(makeRaw(20000), { minCount: 20000 });
  ok(d.ok, '应通过：' + d.reasons.join('；'));
  eq(d.items.length, 20000, '条数');
  eq(d.dataVersion.count, 20000, 'dataVersion.count');
  eq(d.dataVersion.fpVersion, 'fp-v2', '指纹算法版本');
  ok(/^[0-9a-f]{64}$/.test(d.dataVersion.sha256), 'sha256 应为 64 位十六进制');
  eq(d.check.stats.gapCount, 0, '缺口');
});

t('同一份数据指纹稳定', () => {
  const a = fingerprint(loadDataset(makeRaw(20000), { minCount: 20000 }).items).sha256;
  const b = fingerprint(loadDataset(makeRaw(20000), { minCount: 20000 }).items).sha256;
  eq(a, b, '两次应一致');
});

t('改任意一条号码 → 指纹必变', () => {
  const rows = makeRaw(20000);
  rows[19990].pc28 = '1+2+9';
  const x = loadDataset(rows, { minCount: 20000 });
  const y = loadDataset(makeRaw(20000), { minCount: 20000 });
  ok(x.dataVersion.sha256 !== y.dataVersion.sha256, '指纹应变化');
});

t('只改开奖时间 → 指纹也变（时间在指纹字段内）', () => {
  const rows = makeRaw(20000);
  rows[5].time = '00:00:07';
  const x = loadDataset(rows, { minCount: 20000 });
  const y = loadDataset(makeRaw(20000), { minCount: 20000 });
  ok(x.dataVersion.sha256 !== y.dataVersion.sha256, '时间改动应体现在指纹');
});

t('缺一期 → 阻止并报告缺失期号', () => {
  const rows = makeRaw(20000);
  rows.splice(15000, 1);
  const d = loadDataset(rows, { minCount: 19999 });
  ok(!d.ok, '应被阻止');
  ok(d.reasons.some(r => r.indexOf('缺失期号') >= 0), '应报缺失期号：' + d.reasons.join('；'));
  eq(d.check.stats.gapCount, 1, '缺口数');
});

t('同一期号两条内容冲突 → 阻止', () => {
  const rows = makeRaw(20000);
  rows[19999].qh = rows[19998].qh;
  rows[19999].pc28 = '9+9+9';
  const d = loadDataset(rows, { minCount: 19999 });
  ok(!d.ok, '应被阻止');
  ok(d.reasons.some(r => r.indexOf('内容冲突') >= 0), '应报内容冲突');
});

t('同一期号完全重复 → 去重放行但如实计数', () => {
  const rows = makeRaw(20000);
  rows.push(JSON.parse(JSON.stringify(rows[19999])));
  const d = loadDataset(rows, { minCount: 20000 });
  ok(d.ok, '重复同值应放行：' + d.reasons.join('；'));
  eq(d.items.length, 20000, '去重后仍是 20000');
  eq(d.stats.rawDup, 1, '原始重复计数');
});

t('非法号码（两位数 / 空段 / 乱码）→ 阻止', () => {
  ['10+2+3', '1++3', 'abc', '', '1+2', '1+2+3+4', '+2+3'].forEach(bad => {
    const rows = makeRaw(100);
    rows[50].pc28 = bad;
    const d = loadDataset(rows, { minCount: 99 });
    ok(!d.ok, '应拒绝 ' + JSON.stringify(bad));
    eq(d.stats.invalidRows, 1, '非法行计数 ' + bad);
  });
});

t('数量不足 → 阻止（19999 < 20000）', () => {
  const d = loadDataset(makeRaw(19999), { minCount: 20000 });
  ok(!d.ok, '应被阻止');
  ok(d.reasons.some(r => r.indexOf('数据量不足') >= 0), '应报数据量不足');
});

t('checkSeries：和值不一致被识别', () => {
  const items = normalizeAll(makeRaw(10)).items;
  items[3].sum = items[3].sum + 1;
  const c = checkSeries(items, {});
  ok(!c.ok, '应识别和值不一致');
  eq(c.stats.mismatchSum, 1, '和值不一致计数');
});

t('checkSeries：大小单双重算不一致被识别', () => {
  const items = normalizeAll(makeRaw(10)).items;
  items[4].cell = items[4].cell === '大单' ? '小单' : '大单';
  const c = checkSeries(items, {});
  ok(!c.ok, '应识别大小单双错误');
  eq(c.stats.mismatchCell, 1, '大小单双不一致计数');
});

t('checkSeries：乱序被识别', () => {
  const items = normalizeAll(makeRaw(10)).items;
  const tmp = items[3]; items[3] = items[4]; items[4] = tmp;
  const c = checkSeries(items, {});
  ok(!c.ok, '应识别乱序');
  ok(c.stats.notAscending >= 1, '乱序计数');
});

t('rowCanon 字段序固定，不依赖对象键顺序', () => {
  const items = normalizeAll(makeRaw(3)).items;
  const a = rowCanon(items[0]);
  const b = rowCanon(JSON.parse(JSON.stringify(items[0])));
  eq(a, b, '规范化应一致');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
if (fail) process.exit(1);
