'use strict';
// 多重比较单测：McNemar 与 Holm 校正
const { phi, mcnemarP, pairedTest, holm } = require('../engine/lib/multicmp');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function near(a, b, tol, msg) { if (Math.abs(a - b) > tol) throw new Error((msg || '') + ' a=' + a + ' b=' + b); }
function ok(v, msg) { if (!v) throw new Error(msg || '断言失败'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' 期望=' + b + ' 实际=' + a); }

function hits(arr) { return arr.map(h => ({ hit: !!h })); }

console.log('\n[multicmp]');

t('正态 CDF 在 0 处 = 0.5，1.96 处 ≈ 0.975', () => {
  near(phi(0), 0.5, 1e-7);
  near(phi(1.959964), 0.975, 2e-4);
});

t('McNemar：100 对 50 → z≈4，p<0.0001', () => {
  const p = mcnemarP(100, 50);
  ok(p < 0.0001, 'p 应很小，实际 ' + p);
});

t('McNemar：n10=n01 → p=1（无差异）', () => {
  eq(mcnemarP(60, 60), 1, 'p');
});

t('McNemar：无配对 → p=1', () => {
  eq(mcnemarP(0, 0), 1, 'p');
});

t('pairedTest：差值与 n10/n01 一致', () => {
  const A = hits([1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
  const B = hits([1, 0, 0, 1, 1, 0, 0, 0, 0, 0]);
  const r = pairedTest(A, B);
  eq(r.n10, 2, 'A中B不中');
  eq(r.n01, 2, 'B中A不中');
  eq(r.n, 10, 'n');
  near(r.diff, 0, 1e-12, '差值');
  ok(r.ci[0] <= r.diff && r.diff <= r.ci[1], 'CI 应包含差值');
});

t('Holm：p=[0.01,0.02,0.03,0.04], m=4 → Holm pAdj=[0.04,0.06,0.06,0.06]（单调不减约束）', () => {
  const rows = [{ key: 'd', p: 0.04 }, { key: 'b', p: 0.02 }, { key: 'a', p: 0.01 }, { key: 'c', p: 0.03 }];
  holm(rows);
  const m = Object.fromEntries(rows.map(r => [r.key, r]));
  near(m.a.pAdj, 0.04, 1e-9, 'a');
  near(m.b.pAdj, 0.06, 1e-9, 'b');
  near(m.c.pAdj, 0.06, 1e-9, 'c');
  near(m.d.pAdj, 0.06, 1e-9, 'd');
});

t('Holm：单调不减、上限 1', () => {
  const rows = [{ key: 'x', p: 0.9 }, { key: 'y', p: 0.5 }, { key: 'z', p: 0.2 }];
  holm(rows);
  const seq = rows.map(r => r.pAdj).sort((a, b) => a - b);
  for (let i = 1; i < seq.length; i++) ok(seq[i] >= seq[i - 1] - 1e-12, '应单调不减');
  ok(rows.every(r => r.pAdj <= 1), '不得超过 1');
});

t('Holm：全部不显著时 reject 全为 false', () => {
  const rows = [{ key: 'a', p: 0.2 }, { key: 'b', p: 0.4 }];
  holm(rows, 0.05);
  ok(rows.every(r => r.reject === false), '应全部不拒绝');
});

t('Holm：最小 p 显著、后续不显著 → 只拒第一个（闭检验）', () => {
  const rows = [{ key: 'a', p: 0.001 }, { key: 'b', p: 0.03 }, { key: 'c', p: 0.04 }];
  holm(rows, 0.05);
  const m = Object.fromEntries(rows.map(r => [r.key, r]));
  eq(m.a.reject, true, 'a');
  eq(m.b.reject, false, 'b（0.06 未过）');
  eq(m.c.reject, false, 'c');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
if (fail) process.exit(1);

