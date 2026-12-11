'use strict';
// 多重比较与配对显著性：正态近似 McNemar + Holm-Bonferroni 校正

// 互补误差函数 erfc（Numerical Recipes 有理逼近，精度约 1e-7）
function erfc(x) {
  const z = Math.abs(x), t = 2 / (2 + z), ty = 4 * t - 2;
  const coef = [-1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3,
    -9.46595344482036e-4, 3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5,
    -1.624290004647e-6, 1.30365583558e-6, 1.5626441722e-8, -8.5238095915e-8,
    6.529054439e-9, 5.059343495e-9, -9.91364156e-10, -2.27365122e-10,
    9.6467911e-11, 2.394038e-12, -6.886027e-12, 8.94487e-13,
    3.13092e-13, -1.12708e-13, 3.81e-16, 7.106e-15];
  let d = 0, dd = 0;
  for (let j = coef.length - 1; j > 0; j--) { const tmp = d; d = ty * d - dd + coef[j]; dd = tmp; }
  const ans = t * Math.exp(-z * z + 0.5 * (coef[0] + ty * d) - dd);
  return x >= 0 ? ans : 2 - ans;
}

// 标准正态 CDF
function phi(z) { return 0.5 * erfc(-z / Math.sqrt(2)); }

// 配对 2x2：A 对 B，返回 n10(A中B不中)/n01/n11/n00、差、95%CI、McNemar 双侧 p
function pairedTest(A, B) {
  let n10 = 0, n01 = 0, n11 = 0, n00 = 0;
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const a = A[i].hit, b = B[i].hit;
    if (a && !b) n10++;
    else if (!a && b) n01++;
    else if (a && b) n11++;
    else n00++;
  }
  const diff = (n10 - n01) / n;
  const se = Math.sqrt(Math.max(0, n10 + n01)) / n;
  return { n, n10, n01, both: n11, neither: n00, diff, ci: [diff - 1.96 * se, diff + 1.96 * se], p: mcnemarP(n10, n01) };
}

// McNemar 连续性校正 + 正态近似双侧 p
function mcnemarP(n10, n01) {
  const n = n10 + n01;
  if (n === 0) return 1;
  if (n10 === n01) return 1;              // 完全对称，无法拒绝
  const z = (Math.abs(n10 - n01) - 1) / Math.sqrt(n);
  return Math.min(1, 2 * (1 - phi(Math.abs(z))));
}

// Holm-Bonferroni：输入 [{key,p}]，输出同数组带上 pAdj / reject（alpha 默认 0.05）
function holm(rows, alpha) {
  alpha = alpha === undefined ? 0.05 : alpha;
  const m = rows.length;
  const sorted = rows.slice().sort((a, b) => a.p - b.p);
  let prev = 0, rejectAll = true;
  for (let i = 0; i < m; i++) {
    const adj = Math.min(1, Math.max(prev, sorted[i].p * (m - i)));
    sorted[i].pAdj = adj;
    prev = adj;
    rejectAll = rejectAll && adj < alpha;
    sorted[i].reject = rejectAll;
  }
  for (const r of rows) {
    const s = sorted.find(x => x.key === r.key);
    r.pAdj = s.pAdj;
    r.reject = s.reject;
  }
  return rows;
}

module.exports = { phi, mcnemarP, pairedTest, holm };
