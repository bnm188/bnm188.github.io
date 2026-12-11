'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeRow, collect, CELLS, PAIRS } = require('./lib/core');
const { loadDataset, fingerprint } = require('./lib/dataset');
const { Engine, pickPair, MODEL_NAMES, CI } = require('./lib/learn');
const { selectAdaptive, selectCold, priorFrom } = require('./lib/adapt');
const { block, streaks, wilson } = require('./lib/stat');

const ROOT = process.cwd();
const DATA = path.join(ROOT, 'data');
const MODEL_KEYS = ['hist', 'streak', 'reversal', 'cross', 'numform', 'multiwindow', 'transition', 'ensemble', 'adaptive'];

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
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

// 运行状态：每轮都写，失败也写。页面靠它判断"数据过期"，而不是凭猜测
// 失败时保留上一份成功时间与期号，明确标 stale=true，绝不把旧数据说成最新
function statusPath() { return path.join(DATA, 'status.json'); }
function writeStatus(patch) {
  const old = readJson(statusPath(), null) || {};
  const rep = readJson(path.join(DATA, 'report.json'), null);
  const s = Object.assign({
    checkedAt: nowCST(),
    lastOkAt: old.lastOkAt || (rep && rep.generatedAt) || null,
    lastOkQh: old.lastOkQh || (rep && rep.latest && rep.latest.qh) || null,
    stale: false,
  }, patch);
  if (patch.ok) {
    s.lastOkAt = s.checkedAt;
    s.lastOkQh = patch.dataToQh || s.lastOkQh;
  }
  writeJson(statusPath(), s);
  return s;
}
// 账本防篡改：哈希覆盖完整预测记录（组合/概率/模型版本/数据指纹/依据）
// + 开奖结算结果；每条带前一条的 hash 串成链，改任何一条都会断链
function canonicalEntry(e) {
  return JSON.stringify({
    qh: e.qh, cells: e.cells, label: e.label, prob: e.prob, cellProbs: e.cellProbs,
    modelVersion: e.modelVersion, basedOnQh: e.basedOnQh, createdAt: e.createdAt,
    dataVersion: e.dataVersion, models: e.models, basis: e.basis,
    actual: e.actual, hit: e.hit, settled: !!e.settled, settledAt: e.settledAt,
  });
}
function hashEntry(prevHash, e) {
  return sha256(prevHash + '|' + canonicalEntry(e));
}
function rebuildChain(ledger) {
  let prev = 'GENESIS';
  for (const e of ledger.entries) { e.entryHash = hashEntry(prev, e); prev = e.entryHash; }
  ledger.chainVersion = 2;
  return prev;
}
function verifyChain(ledger) {
  let prev = 'GENESIS';
  let checked = 0;
  for (const e of ledger.entries) {
    if (!e.entryHash) return { ok: false, badQh: e.qh, reason: '缺少 entryHash', checked };
    const h = hashEntry(prev, e);
    if (e.entryHash !== h) return { ok: false, badQh: e.qh, reason: '内容与哈希不符', checked };
    prev = h;
    checked++;
  }
  return { ok: true, checked };
}

(async () => {
  const out = { ok: false };
  let source = 'jnd28';
  let raw = [];
  try {
    const c = await collect(20000, null, true);
    raw = c.rows; source = c.source;
  } catch (e) {
    console.error('采集失败：' + e.message);
    writeStatus({ ok: false, stage: 'collect', stale: true, reason: '开奖源采集失败：' + e.message, source });
    process.exit(2);
  }

  // 规整 + 去重 + 校验 + 指纹：与审计/回放同一套口径（lib/dataset, fp-v2）
  const ds = loadDataset(raw, { window: 20000, minCount: 20000 });
  const history = ds.items;
  const dataVersion = ds.dataVersion;
  const quality = {
    ok: ds.ok, usable: ds.ok, issues: ds.reasons, critical: ds.reasons,
    checkedAt: new Date().toISOString(),
    total: history.length, rawCount: ds.stats.rawCount,
    invalidRows: ds.stats.invalidRows, dupConflict: ds.stats.dupConflict, badRows: ds.stats.invalidRows,
    dupCount: ds.check.stats.dup, gapCount: ds.check.stats.gapCount, gaps: ds.check.stats.gaps,
    notAscending: ds.check.stats.notAscending,
    wrongNum: ds.check.stats.badNum, wrongSum: ds.check.stats.mismatchSum,
    wrongCell: ds.check.stats.mismatchCell, wrongApi: ds.check.stats.apiMismatch,
    from: ds.check.stats.from, to: ds.check.stats.to,
    firstTime: ds.check.stats.fromTime, lastTime: ds.check.stats.toTime,
    source, dataVersion, datasetCheck: 'shared lib/dataset (' + dataVersion.fpVersion + ')',
  };
  writeJson(path.join(DATA, 'quality.json'), quality);

  // 数据不合格（含数量不足）时：不出新预测、不覆盖 report / 开奖列表
  // 只留 quality + status 说明原因，页面读上一份有效数据并明确标"过期"
  if (!ds.ok || history.length < 5000) {
    const reason = ds.ok
      ? ('历史数据不足：' + history.length + ' 期（至少 5000）')
      : ds.reasons.join('；');
    console.error('数据不合格，本轮不出新预测、不改报告：' + reason);
    writeStatus({ ok: false, stage: 'validate', stale: true, reason, source, dataToQh: quality.to, count: history.length });
    process.exit(2);
  }

  // 每日归档：完整历史落 CSV + 清单（版本、条数、首末期、SHA256）
  (function archiveHistory() {
    const manifestPath = path.join(DATA, 'history_manifest.json');
    const mf = readJson(manifestPath, null);
    const today = nowCST().slice(0, 10);
    if (mf && String(mf.updatedAt || '').slice(0, 10) === today) return;
    const csv = ['qh,date,time,nums,sum,cell,form,span,bz,lh,xt']
      .concat(history.map(h => [h.qh, h.date, h.time, h.nums.join('+'), h.sum, h.cell, h.form, h.span,
        String(h.bz || '').replace(/,/g, ''), String(h.lh || ''), String(h.xt || '').replace(/,/g, '')].join(',')))
      .join('\n');
    fs.writeFileSync(path.join(DATA, 'history.csv'), csv, 'utf8');
    writeJson(manifestPath, {
      updatedAt: nowCST(), count: history.length, from: history[0].qh, to: history[history.length - 1].qh,
      sha256: dataVersion.sha256, source,
      fields: ['qh', 'date', 'time', 'nums', 'sum', 'cell', 'form', 'span', 'bz', 'lh', 'xt'],
      note: '每日全量刷新一次；实时预测直接用现采数据，不依赖本文件',
    });
  })();

  const ledgerPath = path.join(DATA, 'ledger.json');
  const ledger = readJson(ledgerPath, { version: 1, entries: [] });

  // 账本完整性：读盘后立刻验链，验不过就隔离退出，绝不覆盖原记录
  let chainInfo = { chainOk: true, checked: 0, migrated: false };
  if ((ledger.chainVersion || 1) < 2) {
    rebuildChain(ledger);
    chainInfo = { chainOk: true, checked: ledger.entries.length, migrated: true, note: '哈希算法升级到 v2：覆盖完整预测记录 + 数据指纹 + 结算结果' };
  } else {
    const chk = verifyChain(ledger);
    if (!chk.ok) {
      writeJson(path.join(DATA, 'ledger_quarantine.json'), {
        detectedAt: nowCST(), reason: chk.reason, badQh: chk.badQh, checked: chk.checked, ledger,
      });
      console.error('账本链校验失败：' + chk.reason + '（期号 ' + chk.badQh + '），已隔离，本轮不预测不改账本');
      writeStatus({ ok: false, stage: 'ledger', stale: true, reason: '账本链校验失败：' + chk.reason + '（期号 ' + chk.badQh + '）', source });
      process.exit(3);
    }
    chainInfo = { chainOk: true, checked: chk.checked };
  }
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
    // 模型权重：按最近 200 笔实盘表现给分（打平时给 0.5）
    const settledForW = ledger.entries.filter(e => e.settled && e.models).slice(-200);
    const wOf = k => {
      const n = settledForW.length;
      if (!n) return 1;
      const h = settledForW.filter(e => e.models[k] && e.actual && e.models[k].cells.indexOf(e.actual.cell) >= 0).length;
      const rate = (h + 5) / (n + 10);            // 收缩到 50%
      return Math.max(0.05, Math.min(2, 0.5 + (rate - 0.5) * 3));
    };
    const wModels = Object.keys(dists).map(k => ({ dist: dists[k], w: wOf(k) }));
    // 常年占比（用开奖前的全部历史，不掺未来）
    const cellCounts = [0, 0, 0, 0];
    for (let k = 0; k <= m; k++) cellCounts[CI[history[k].cell]]++;
    const prior = priorFrom(cellCounts, m + 1);
    const recentPicks = ledger.entries.filter(e => e.settled)
      .sort((a, b) => b.qh - a.qh).slice(0, 4).map(e => e.cells.join('|'));
    const adaptivePick = selectAdaptive(wModels, prior, dists.ensemble, recentPicks, { margin: 0.06 });

    // 冷门排除：最近 100 局，哪格冷得显著（低于常年 1.96σ）就踢掉
    const COLD_W = 100;
    const cold = (() => {
      const cnt = [0, 0, 0, 0];
      let tot = 0;
      for (let k = Math.max(0, m + 1 - COLD_W); k <= m; k++) { cnt[CI[history[k].cell]]++; tot++; }
      let idx = -1, zMin = 0, share = 0;
      for (let i = 0; i < 4; i++) {
        const ph = tot ? cnt[i] / tot : prior[i];
        const se = Math.sqrt(prior[i] * (1 - prior[i]) / (tot || 1));
        const z = se > 0 ? (ph - prior[i]) / se : 0;
        if (z < 0 && -z > zMin) { zMin = -z; idx = i; share = ph; }
      }
      return { idx: zMin >= 1.96 ? idx : -1, z: zMin, n: cnt[idx >= 0 ? idx : 0], share, W: tot, cell: idx >= 0 ? CELLS[idx] : null };
    })();
    const formal = selectCold(dists.ensemble, cold.idx);

    const models = {};
    for (const k of MODEL_KEYS) {
      const p = k === 'adaptive' ? adaptivePick : pickPair(dists[k]);
      models[k] = { label: p.label, cells: p.cells };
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
      prob: Math.round((dists.ensemble[CI[formal.cells[0]]] + dists.ensemble[CI[formal.cells[1]]]) * 1000) / 1000,
      cellProbs: { 大单: Math.round(formal.cellProbs.大单 * 1000) / 1000, 大双: Math.round(formal.cellProbs.大双 * 1000) / 1000, 小单: Math.round(formal.cellProbs.小单 * 1000) / 1000, 小双: Math.round(formal.cellProbs.小双 * 1000) / 1000 },
      models,
      shape: describeShape(f, history),
      sample,
      basis: {
        basePair: formal.baseKey.replace('|', '＋'),
        baseScore: Math.round(formal.baseScore * 1000) / 1000,
        shifted: formal.shifted,
        kickedCold: formal.kickedCold || null,
        cold: { cell: cold.cell, z: Math.round(cold.z * 100) / 100, n: cold.n, W: cold.W, share: Math.round(cold.share * 1000) / 1000 },
        probPair: { 大单: Math.round(dists.ensemble[0] * 1000) / 1000, 大双: Math.round(dists.ensemble[1] * 1000) / 1000, 小单: Math.round(dists.ensemble[2] * 1000) / 1000, 小双: Math.round(dists.ensemble[3] * 1000) / 1000 },
        excess: formal.cellProbs,
      },
      modelVersion: 'v3-cold',
      dataVersion: { toQh: lastQh, count: history.length, sha256: dataVersion.sha256 },
      basedOnQh: lastQh,
      settled: false,
    });
    created = true;
  }

  // 3) 统计报告
  const report = buildReport({ history, ledger, settledList, engine, nextQh, formal: created ? ledger.entries.find(e => e.qh === nextQh) : ledger.entries.find(e => e.qh === nextQh), quality, source });
  report.backtest = readJson(path.join(DATA, 'backtest.json'), null);
  report.audit = readJson(path.join(DATA, 'audit.json'), null) ? { available: true } : { available: false };
  const chainCheck = { ok: true };
  rebuildChain(ledger);                         // 结算/追加后重算（前面已验证通过）
  report.ledgerIntegrity = chainInfo;

  writeJson(ledgerPath, ledger);
  const st = writeStatus({
    ok: true, stage: 'ok', stale: false, reason: '',
    source, dataToQh: lastQh, count: history.length, sha256: dataVersion.sha256,
  });
  report.status = { stale: false, checkedAt: st.checkedAt, lastOkAt: st.lastOkAt, lastOkQh: st.lastOkQh };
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

  // 最近 30 局 vs 全历史：短期规律到底有没有"超常波动"
  const recent30 = (() => {
    const n = Math.min(30, history.length);
    const rows = history.slice(-n);
    const cnt = { 大单: 0, 大双: 0, 小单: 0, 小双: 0 };
    rows.forEach(r => cnt[r.cell]++);
    const cellsList = CELLS.map(c => {
      const p0 = dist[c] / history.length;
      const ph = cnt[c] / n;
      const se = Math.sqrt(p0 * (1 - p0) / n);
      const z = se > 0 ? (ph - p0) / se : 0;
      return {
        cell: c, n: cnt[c], rate: ph, prior: p0, dev: ph - p0, z,
        band: 1.96 * se, sig: Math.abs(z) >= 1.96,
      };
    });
    const forms = {};
    rows.forEach(r => { forms[r.form] = (forms[r.form] || 0) + 1; });
    const hForms = {};
    for (const h of history) hForms[h.form] = (hForms[h.form] || 0) + 1;
    const formList = ['杂六', '对子', '顺子', '豹子'].map(f => ({
      name: f, n: forms[f] || 0, rate: (forms[f] || 0) / n, prior: (hForms[f] || 0) / history.length,
      dev: (forms[f] || 0) / n - (hForms[f] || 0) / history.length,
    }));
    // 连续情况：重复 / 换边 / 对角反转
    let repeat = 0, sizeOnly = 0, parityOnly = 0, reverse = 0;
    for (let k = 1; k < rows.length; k++) {
      const a = rows[k - 1].cell, b = rows[k].cell;
      if (a === b) repeat++;
      else if (a[0] === b[0]) parityOnly++;
      else if (a[1] === b[1]) sizeOnly++;
      else reverse++;
    }
    const hCount = { repeat: 0, sizeOnly: 0, parityOnly: 0, reverse: 0 };
    for (let k = 1; k < history.length; k++) {
      const a = history[k - 1].cell, b = history[k].cell;
      if (a === b) hCount.repeat++;
      else if (a[0] === b[0]) hCount.parityOnly++;
      else if (a[1] === b[1]) hCount.sizeOnly++;
      else hCount.reverse++;
    }
    const tot = n - 1 || 1, hTot = history.length - 1 || 1;
    const patterns = [
      { name: '重复（同一格）', n: repeat, rate: repeat / tot, prior: hCount.repeat / hTot },
      { name: '只变大小', n: sizeOnly, rate: sizeOnly / tot, prior: hCount.sizeOnly / hTot },
      { name: '只变单双', n: parityOnly, rate: parityOnly / tot, prior: hCount.parityOnly / hTot },
      { name: '对角反转', n: reverse, rate: reverse / tot, prior: hCount.reverse / hTot },
    ].map(r => Object.assign(r, { dev: r.rate - r.prior }));

    const hot = cellsList.slice().sort((a, b) => b.dev - a.dev)[0];
    const anySig = cellsList.some(c => c.sig);
    return { n, from: rows[0].qh, to: rows[n - 1].qh, cells: cellsList, forms: formList, patterns, hot: hot.cell, hotDev: hot.dev, anySig };
  })();

  return {
    generatedAt: nowCST(),
    engineVersion: 'v3-cold',
    dataVersion: quality && quality.dataVersion ? quality.dataVersion : null,
    source, dataQuality: { usable: quality.usable, issues: quality.issues, from: quality.from, to: quality.to, total: quality.total, dup: quality.dupCount, gaps: quality.gapCount },
    latest: { qh: last.qh, time: last.date + ' ' + last.time, nums: last.nums, sum: last.sum, cell: last.cell, form: last.form, span: last.span },
    next: next ? {
      qh: next.qh, cells: next.cells, label: next.label, prob: next.prob, cellProbs: next.cellProbs,
      shape: next.shape, sample: next.sample, createdAt: next.createdAt, models: next.models, basis: next.basis, frozen: true,
    } : null,
    settled: settledList.length,
    windows, streaks: st,
    pairs, models, shapes, distPct, recent30,
    ledgerRecent: settledList.slice(-30).reverse().map(e => ({ qh: e.qh, label: e.label, actual: e.actual, hit: e.hit, prob: e.prob })),
    pending: ledger.entries.filter(e => !e.settled).map(e => ({ qh: e.qh, label: e.label, createdAt: e.createdAt })),
  };
}


