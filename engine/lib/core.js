'use strict';
// 数据核心：分类、拉取、整理、统计基础

const CELLS = ['大单', '大双', '小单', '小双'];
const PAIRS = [
  ['大单', '大双'], ['大单', '小单'], ['大单', '小双'],
  ['大双', '小单'], ['大双', '小双'], ['小单', '小双'],
];

function classifySum(sum) {
  const dx = sum >= 14 ? '大' : '小';
  const ds = sum % 2 === 1 ? '单' : '双';
  return { dx, ds, cell: dx + ds };
}

// 形态：对子 / 顺子 / 杂六
function formOf(nums) {
  const s = [...nums].sort((a, b) => a - b);
  if (s[0] === s[1] && s[1] === s[2]) return '豹子';
  if (s[0] === s[1] || s[1] === s[2]) return '对子';
  // 顺子：三数连续或 0,1,2 / 8,9,0 这类循环
  if ((s[1] === s[0] + 1 && s[2] === s[1] + 1) || (s[0] === 0 && s[1] === 8 && s[2] === 9) || (s[0] === 0 && s[1] === 1 && s[2] === 9)) return '顺子';
  return '杂六';
}

function parseNums(pc28) {
  if (!pc28) return null;
  const arr = String(pc28).split(/[+,]/).map(x => Number(x)).filter(x => x >= 0 && x <= 9);
  return arr.length === 3 ? arr : null;
}

// 把接口一条记录规整成标准条目；返回 {ok, item, err}
function normalizeRow(raw) {
  const nums = parseNums(raw.pc28);
  if (!nums) return { ok: false, err: '号码字段异常:' + raw.qh };
  const qh = Number(raw.qh);
  if (!Number.isFinite(qh)) return { ok: false, err: '期号异常:' + raw.qh };
  const sum = nums.reduce((a, c) => a + c, 0);
  const c = classifySum(sum);
  return {
    ok: true,
    item: {
      qh, date: raw.date || '', time: raw.time || '',
      nums, sum, dx: c.dx, ds: c.ds, cell: c.cell,
      form: formOf(nums), span: Math.max(...nums) - Math.min(...nums),
      bz: raw.bz || '', lh: raw.lh || '', xt: raw.xt || '',
      apiSum: raw.he, apiDx: raw.dx, apiDs: raw.ds, apiZh: raw.zh,
    },
  };
}

// 拉取历史。优先 jnd28（一次可给 2 万期），失败退回 super 备用源
function fetchJnd28(limit) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.get('https://jnd28.pw/api/kj?limit=' + limit,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, timeout: 60000 }, r => {
        let b = '';
        r.setEncoding('utf8');
        r.on('data', c => (b += c));
        r.on('end', () => {
          try {
            const j = JSON.parse(b);
            resolve(Array.isArray(j.data) ? j.data : []);
          } catch (e) { reject(new Error('jnd28 返回解析失败 len=' + b.length)); }
        });
      });
    req.on('timeout', () => { req.destroy(); reject(new Error('jnd28 timeout')); });
    req.on('error', reject);
  });
}

function fetchSuper60() {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const req = http.get('http://super.pc28998.com/history/JND28',
      { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 30000 }, r => {
        let b = '';
        r.setEncoding('utf8');
        r.on('data', c => (b += c));
        r.on('end', () => {
          try {
            const j = JSON.parse(b);
            const rows = j.data || (j.result && j.result.data);
            resolve(Array.isArray(rows) ? rows.map(x => ({ qh: x.expect, pc28: x.opencode, date: x.opentime || '', time: '' })) : []);
          } catch (e) { reject(new Error('备用源解析失败')); }
        });
      });
    req.on('timeout', () => { req.destroy(); reject(new Error('super timeout')); });
    req.on('error', reject);
  });
}

// 主要采集：返回 {rows, source}。带 3 次重试；备用源只给 60 期，仅作应急，
// 数据量不够时宁可不写盘，也不让残缺数据覆盖正确历史。
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function collect(limit) {
  const want = limit || 20000;
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      const d = await fetchJnd28(want);
      if (d.length > Math.min(5000, want * 0.9)) return { rows: d, source: 'jnd28', attempts: i + 1 };
      lastErr = new Error('jnd28 条数不足 ' + d.length);
    } catch (e) { lastErr = e; }
    if (i < 2) await sleep(3000);
  }
  // 备用源：只给最近 60 期
  try {
    const d2 = await fetchSuper60();
    if (d2.length >= 40) return { rows: d2, source: 'super', warn: lastErr ? lastErr.message : '', attempts: 3, partial: true };
  } catch (e2) { lastErr = lastErr || e2; }
  throw lastErr || new Error('采集失败');
}

async function collectFromUrl(url) {
  // Actions 里允许改源，保留统一入口
  return collect(20000);
}

module.exports = { CELLS, PAIRS, classifySum, formOf, normalizeRow, collect, collectFromUrl };
