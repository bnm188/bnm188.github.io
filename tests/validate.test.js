'use strict';
// 底层校验的单元自测：解析严格性 + 校验拦截面
const { parseNums } = require('../engine/lib/core');
const { validate } = require('../engine/validate');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  得到=' + JSON.stringify(got) + ' 期望=' + JSON.stringify(want)));
}

console.log('--- parseNums 严格解析 ---');
check('正常 5+1+0', parseNums('5+1+0'), [5, 1, 0]);
check('逗号 5,1,0', parseNums('5,1,0'), [5, 1, 0]);
check('掺非法字符 5+x+1+0 必须拒', parseNums('5+x+1+0'), null);
check('只有两段 5+1 必须拒', parseNums('5+1'), null);
check('四段 5+1+0+2 必须拒', parseNums('5+1+0+2'), null);
check('空格分隔 5 1 0 必须拒', parseNums('5 1 0'), null);
check('空串必须拒', parseNums(''), null);
check('null 必须拒', parseNums(null), null);
check('两位数 10+1+0 必须拒', parseNums('10+1+0'), null);

const mk = (q, nums, extra) => {
  const sum = nums.reduce((a, b) => a + b, 0);
  const cell = (sum >= 14 ? '大' : '小') + (sum % 2 ? '单' : '双');
  return Object.assign({ qh: q, nums, sum, cell, date: '2026-12-11', time: '20:00:00' }, extra || {});
};
const base = [mk(2, [1, 1, 1]), mk(3, [2, 2, 2]), mk(4, [3, 3, 3])];

console.log('--- validate 关键校验 ---');
const g = validate([mk(2, [1, 1, 1]), mk(4, [3, 3, 3])], { rawCount: 2, minCount: 2 });
check('缺期必须拦住', g.usable, false);
check('缺期原因', g.critical[0], '缺失期号 1 处（例：2→4）');

const d = validate([mk(2, [1, 1, 1]), mk(2, [1, 1, 1])], { rawCount: 3, rawDup: 1, minCount: 2 });
check('重复必须拦住', d.usable, false);

const sumBad = [mk(2, [1, 1, 1]), mk(3, [2, 2, 2], { apiSum: 99 }), mk(4, [3, 3, 3])];
const sb = validate(sumBad, { rawCount: 3, minCount: 3 });
check('和值与接口不一致必须拦住', sb.usable, false);
check('和值原因', sb.critical[0], '和值不一致 1 条');

const dsBad = [mk(2, [1, 1, 1]), mk(3, [2, 2, 2], { apiDs: '单' }), mk(4, [3, 3, 3])];
check('单双字段不一致必须拦住', validate(dsBad, { rawCount: 3, minCount: 3 }).usable, false);

const numBad = [mk(2, [1, 1, 1]), mk(3, [2, 2, 12]), mk(4, [3, 3, 3])];
check('号码越界必须拦住', validate(numBad, { rawCount: 3, minCount: 3 }).usable, false);

check('数据量不足 20000 必须拦住', validate(base, { rawCount: 3, minCount: 20000 }).usable, false);
check('非法行必须拦住', validate(base, { rawCount: 3, invalidRows: 1, invalidSamples: ['qh=0 pc28=x'], minCount: 3 }).usable, false);
check('干净数据放行', validate(base, { rawCount: 3, minCount: 3 }).usable, true);

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
