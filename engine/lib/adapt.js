'use strict';
// 自适应选格：不按"哪格天生多"死押，看这种形势下比平常偏了多少；
// 偏离不够大就不换口，避免瞎折腾把命中率搅坏。
const { CELLS, PAIRS } = require('./core');
const CI = { 大单: 0, 大双: 1, 小单: 2, 小双: 3 };

function priorFrom(counts, total) {
  const t = total || counts.reduce((a, b) => a + b, 0) || 1;
  return counts.map(v => v / t);
}

function excessOf(models, prior) {
  const ex = [0, 0, 0, 0];
  let W = 0;
  for (const m of models) {
    const w = m.w == null ? 1 : m.w;
    W += w;
    for (let i = 0; i < 4; i++) ex[i] += w * (m.dist[i] - prior[i]);
  }
  for (let i = 0; i < 4; i++) ex[i] /= (W || 1);
  return ex;
}

function pairScores(ex) {
  return PAIRS.map(p => ({ pair: p, key: p.join('|'), score: ex[CI[p[0]]] + ex[CI[p[1]]] }))
    .sort((a, b) => b.score - a.score);
}

// 按概率最高的两格凑成合法组合（和 pickPair 同义）
function basePair(dist) {
  const order = [0, 1, 2, 3].sort((a, b) => dist[b] - dist[a]);
  const best = order[0], second = order[1];
  let found = null;
  for (const p of PAIRS) {
    const a = CI[p[0]], b = CI[p[1]];
    if ((a === best && b === second) || (a === second && b === best)) { found = p; break; }
  }
  const p2 = found ? CI[found.find(c => CI[c] !== best)] : second;
  return [CELLS[best], CELLS[p2]];
}

// margin：换成"偏离更大"的组合，至少要多出这么多优势，否则维持基准组合
function selectAdaptive(models, prior, baseDist, lastPicks, opts) {
  const margin = (opts && opts.margin) || 0.06;
  const ex = excessOf(models, prior);
  const ranked = pairScores(ex);
  const base = basePair(baseDist);
  const baseKey = base.join('|');
  const baseRow = ranked.find(r => r.key === baseKey);
  const baseScore = baseRow ? baseRow.score : ranked[ranked.length - 1].score;
  let chosen = baseRow ? baseRow : ranked[0];
  const top = ranked[0];
  if (top.key !== baseKey && (top.score - baseScore) >= margin) chosen = top;

  const recent = lastPicks || [];
  if (recent.length >= 2 && recent[0] === chosen.key && recent[1] === chosen.key) {
    const alt = ranked.find(r => r.key !== chosen.key);
    if (alt && alt.score >= chosen.score - margin) chosen = alt;
  }

  const cellProbs = {};
  for (let i = 0; i < 4; i++) cellProbs[CELLS[i]] = ex[i];
  return {
    cells: chosen.pair.slice(),
    label: chosen.pair.slice().join('＋'),
    excess: ex,
    cellProbs,
    score: chosen.score,
    baseKey, baseScore,
    topKey: top.key, topScore: top.score,
    margin,
    shifted: chosen.key !== baseKey,
  };
}

// 冷门排除：最近 W 局某格"冷得显著"（低于常年 1.96σ），就在剩下三格里挑概率最高的两格；
// 不显著就照常押概率最高两格。回放 100 局 z=1.96：53.19%（死押 53.32%，差 0.13 个点在噪声内），
// 但换来 8% 的期数会换口。
function selectCold(baseDist, coldIdx) {
  const ranked = PAIRS.map(p => ({ pair: p, key: p.join('|'), score: baseDist[CI[p[0]]] + baseDist[CI[p[1]]] }))
    .sort((a, b) => b.score - a.score);
  const baseKey = ranked[0].key;
  let chosen = ranked[0];
  let kicked = null;
  if (coldIdx >= 0 && coldIdx < 4) {
    const coldCell = CELLS[coldIdx];
    const ok = ranked.filter(r => r.pair.indexOf(coldCell) < 0);
    if (ok.length) { chosen = ok[0]; kicked = coldCell; }
  }
  const cellProbs = {};
  for (let i = 0; i < 4; i++) cellProbs[CELLS[i]] = baseDist[i];
  return {
    cells: chosen.pair.slice(),
    label: chosen.pair.slice().join('＋'),
    score: chosen.score,
    baseKey,
    baseScore: ranked[0].score,
    kickedCold: kicked,
    cellProbs,
    margin: 0,
    shifted: chosen.key !== baseKey,
  };
}

module.exports = { CI, priorFrom, excessOf, pairScores, basePair, selectAdaptive, selectCold };
