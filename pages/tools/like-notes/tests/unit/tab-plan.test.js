/* 回归测试：标签数量上限裁剪与拖拽排序
   运行：node tests/unit/tab-plan.test.js */
'use strict';
var fs = require('fs');
var vm = require('vm');
var results = [];
function check(name, ok, detail) {
  results.push({ ok: !!ok });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  → ' + detail : ''));
}
var sandbox = { console: console };
sandbox.window = sandbox; vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('js/tab-plan.js', 'utf8'), sandbox, { filename: 'tab-plan.js' });
var P = sandbox.App.TabPlan;

function main() {
  var meta = {
    a: { lastOpened: 100 }, b: { lastOpened: 200 }, c: { lastOpened: 300 },
    d: { lastOpened: 400 }, e: { lastOpened: 500 }
  };
  // 固定上限 2：a/b/c 中淘汰最旧的 a
  var r1 = P.enforceLimits(['a', 'b', 'c', 'd'], ['a', 'b', 'c'], meta, { pinned: 2, unpinned: 10 }, 'c');
  check('固定标签超限淘汰最旧', r1.removed.length === 1 && r1.removed[0] === 'a' && r1.kept.indexOf('a') < 0,
    'removed=' + r1.removed.join(','));
  // 活动标签不被淘汰
  var r2 = P.enforceLimits(['a', 'b', 'c'], ['a', 'b', 'c'], meta, { pinned: 1, unpinned: 10 }, 'a');
  check('活动标签不被淘汰', r2.kept.indexOf('a') >= 0 && r2.removed.length === 2,
    'kept=' + r2.kept.join(','));
  // 非固定上限
  var r3 = P.enforceLimits(['x', 'y', 'z'], [], { x: { lastOpened: 1 }, y: { lastOpened: 2 }, z: { lastOpened: 3 } },
    { pinned: 8, unpinned: 1 }, 'z');
  check('非固定标签超限', r3.removed.length === 2 && r3.kept.join(',') === 'z', 'kept=' + r3.kept.join(','));
  // 未超限不裁剪
  var r4 = P.enforceLimits(['a', 'b'], [], meta, { pinned: 8, unpinned: 20 }, null);
  check('未超限不裁剪', r4.removed.length === 0 && r4.kept.join(',') === 'a,b', 'kept=' + r4.kept.join(','));
  // reorder
  var r5 = P.reorder(['a', 'b', 'c'], 'c', 'b', true);
  check('拖拽插到目标前', r5.join(',') === 'a,c,b', r5.join(','));
  var r6 = P.reorder(['a', 'b', 'c'], 'a', 'c', false);
  check('拖拽插到目标后', r6.join(',') === 'b,c,a', r6.join(','));
  var r7 = P.reorder(['a', 'b'], 'x', 'a', true);
  check('新标签追加', r7.join(',') === 'a,b,x', r7.join(','));
  var failed = results.filter(function (r) { return !r.ok; });
  console.log('\n合计 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + ' 项');
  process.exit(failed.length ? 1 : 0);
}
main();
