'use strict';
// 统计工具
function wilson(hit, n) {
  if (!n) return [0, 0];
  const p = hit / n, z = 1.96;
  const d = 1 + z * z / n;
  const c = p + z * z / (2 * n);
  const r = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (c - r) / d), Math.min(1, (c + r) / d)];
}

function block(list) {
  const n = list.length;
  const hit = list.filter(x => x.hit).length;
  const ci = wilson(hit, n);
  return {
    n, hit, miss: n - hit,
    rate: n ? hit / n : null,
    ci: [round4(ci[0]), round4(ci[1])],
  };
}

function round4(v) { return Math.round(v * 10000) / 10000; }

function streaks(list) {
  let cur = 0, curType = null, maxWin = 0, maxLoss = 0;
  let maxWinRange = null, maxLossRange = null;
  let runStart = 0;
  for (let i = 0; i < list.length; i++) {
    const hit = list[i].hit;
    if (i === 0 || list[i - 1].hit !== hit) runStart = i;
    const runLen = i - runStart + 1;
    if (hit) { if (runLen > maxWin) { maxWin = runLen; maxWinRange = [list[runStart].qh, list[i].qh]; } }
    else { if (runLen > maxLoss) { maxLoss = runLen; maxLossRange = [list[runStart].qh, list[i].qh]; } }
  }
  if (list.length) {
    curType = list[list.length - 1].hit ? 'win' : 'loss';
    cur = 0;
    for (let i = list.length - 1; i >= 0 && list[i].hit === list[list.length - 1].hit; i--) cur++;
  }
  return { current: cur, currentType: curType, maxWin, maxLoss, maxWinRange, maxLossRange };
}

module.exports = { wilson, block, streaks, round4 };
