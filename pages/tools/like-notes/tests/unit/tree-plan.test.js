/* tree-plan.js：目录树拍平与虚拟滚动窗口 */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/tree-plan.js'), 'utf8'), sandbox);
var TreePlan = sandbox.window.App.TreePlan;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function folder(name, children, files) {
  return { name: name, path: name, children: children || {}, files: files || [] };
}

// 树：a/{a1/, x.md}, b/, 根下的 readme.md
var a1 = { name: 'a1', path: 'a/a1', children: {}, files: [{ path: 'a/a1/deep.md' }] };
var a = { name: 'a', path: 'a', children: { a1: a1 }, files: [{ path: 'a/x.md' }] };
var b = { name: 'b', path: 'b', children: {}, files: [] };
var tree = { name: '', path: '', children: { b: b, a: a }, files: [{ path: 'readme.md' }] };

var rows = TreePlan.flatten(tree, {});
check(rows.map(function (r) { return r.key; }).join(',') === 'f:a,f:a/a1,d:a/a1/deep.md,d:a/x.md,f:b,d:readme.md',
  '文件夹按名排序，子文件夹及其文件在父文件夹文件之前', rows.map(function (r) { return r.key; }).join(','));
check(rows.map(function (r) { return r.depth; }).join(',') === '0,1,2,1,0,0', '深度值逐层递增', rows.map(function (r) { return r.depth; }).join(','));
check(rows[3].kind === 'doc' && rows[3].file.path === 'a/x.md', '文件行带原始 file 对象');

var folded = TreePlan.flatten(tree, { 'a': true });
check(folded.map(function (r) { return r.key; }).join(',') === 'f:a,f:b,d:readme.md', '折叠的文件夹保留自身行但跳过子树');

var deepFolded = TreePlan.flatten(tree, { 'a/a1': true });
check(deepFolded.map(function (r) { return r.key; }).indexOf('d:a/a1/deep.md') < 0, '折叠深层文件夹同样跳过其文件');
check(deepFolded.length === 5, '折叠深层文件夹只少一行');

check(TreePlan.flatten(null, {}).length === 0 && TreePlan.flatten({ children: {}, files: [] }, {}).length === 0, '空树返回空数组');

var assetRows = TreePlan.rowsFromFiles([{ path: 'img/a.png', asset: true }, { path: 'x.md' }]);
check(assetRows[0].key === 'a:img/a.png' && assetRows[0].kind === 'asset' && assetRows[0].depth === 0, '搜索结果里资产行用 a: 前缀且深度为 0');
check(assetRows[1].key === 'd:x.md' && assetRows[1].kind === 'doc', '搜索结果里文档行用 d: 前缀');

var top = TreePlan.visibleRange(0, 600, 30, 1000, 2);
check(top.start === 0, '滚动到顶部时从第 0 行开始');
check(top.end === 23, '视口 600/行高 30 = 20 行 + 1 缓冲 + 2 预渲染', String(top.end));

var mid = TreePlan.visibleRange(3000, 600, 30, 1000, 2);
check(mid.start === 98 && mid.end === 123, '中间位置按滚动偏移算窗口', mid.start + '-' + mid.end);

var bottom = TreePlan.visibleRange(3000, 600, 30, 110, 2);
check(bottom.end === 110, '窗口末尾不越界');

check(JSON.stringify(TreePlan.visibleRange(0, 600, 30, 0, 2)) === JSON.stringify({ start: 0, end: 0 }), '没有行时窗口为空');
var tiny = TreePlan.visibleRange(0, 0, 30, 10, 0);
check(tiny.start === 0 && tiny.end >= 1, '视口高度为 0 时至少渲染一行');
var clamped = TreePlan.visibleRange(100000, 600, 30, 40, 2);
check(clamped.start <= 39 && clamped.end === 40 && clamped.end > clamped.start, '滚动超出末尾时窗口被钳到有效范围');

console.log('==== ' + passed + ' passed, ' + failed + ' failed ====');
process.exit(failed ? 1 : 0);
