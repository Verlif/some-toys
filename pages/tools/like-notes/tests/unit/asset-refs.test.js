/* asset-refs.js：资源引用的解析与统计 */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/asset-refs.js'), 'utf8'), sandbox);
var AssetRefs = sandbox.window.App.AssetRefs;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

// 地址解析
check(AssetRefs.resolveTarget('a/b.md', '../assets/x.png') === 'assets/x.png', '子目录文档的 ../ 解析');
check(AssetRefs.resolveTarget('b.md', 'assets/x.png') === 'assets/x.png', '根目录文档直接写 assets/');
check(AssetRefs.resolveTarget('a/b.md', './assets/x.png') === 'a/assets/x.png', './ 只去掉当前段，不走上级');
check(AssetRefs.resolveTarget('a/b.md', '/assets/x.png') === 'assets/x.png', '以 / 开头按仓库根算');
check(AssetRefs.resolveTarget('a/b.md', 'assets/x.png?v=2#top') === 'a/assets/x.png', '去掉查询串与锚点');
check(AssetRefs.resolveTarget('a/b.md', 'assets/%E5%9B%BE.png') === 'a/assets/图.png', '百分号编码会被解码');
check(AssetRefs.resolveTarget('a/b.md', 'https://example.com/a.png') === '', '外链返回空');
check(AssetRefs.resolveTarget('a/b.md', 'data:image/png;base64,AAAA') === '', 'data URL 返回空');
check(AssetRefs.resolveTarget('a/b.md', '//cdn.example.com/a.png') === '', '协议相对地址返回空');
check(AssetRefs.resolveTarget('a/b.md', 'mailto:a@b.c') === '', 'mailto 返回空');
check(AssetRefs.resolveTarget('a/b.md', '') === '' && AssetRefs.resolveTarget('a/b.md', null) === '', '空值返回空');

// 正文提取
var body = [
  '# 标题',
  '![示意](../assets/a.png)',
  '[下载](./assets/b.pdf "标题")',
  '<img src="../assets/c.jpg" alt="c">',
  '<a href="assets/d.zip">d</a>',
  '外链 ![x](https://example.com/e.png)'
].join('\n');
var targets = AssetRefs.extractTargets(body);
check(targets.indexOf('https://example.com/e.png') >= 0, '提取 markdown 图片地址（含外链，交给解析阶段过滤）');
check(targets.indexOf('./assets/b.pdf') >= 0, '提取 markdown 链接地址并去掉标题');
check(targets.indexOf('../assets/c.jpg') >= 0, '提取 HTML img src');
check(targets.indexOf('assets/d.zip') >= 0, '提取 HTML a href');
check(AssetRefs.extractTargets('').length === 0 && AssetRefs.extractTargets(null).length === 0, '空正文返回空数组');

// 统计
var usage = AssetRefs.collect([
  { path: 'a/one.md', body: '![a](../assets/a.png)\n![a2](../assets/a.png)' },
  { path: 'two.md', body: '<img src="assets/a.png"><img src="assets/b.png">' },
  { path: 'a/three.md', body: '![c](../assets/c.png) 外链 ![x](https://e.com/assets/a.png)' }
], ['assets/a.png', 'assets/b.png', 'assets/c.png', 'assets/d.png']);

check(usage['assets/a.png'].count === 3, '同一资产被多处引用累计计数', String(usage['assets/a.png'].count));
check(usage['assets/a.png'].docs['a/one.md'] === 2 && usage['assets/a.png'].docs['two.md'] === 1, '按文档分别记录次数');
check(usage['assets/b.png'].count === 1 && usage['assets/b.png'].docs['two.md'] === 1, '根目录文档引用正常统计');
check(usage['assets/c.png'].count === 1, '子目录文档引用正常统计');
check(usage['assets/d.png'].count === 0 && Object.keys(usage['assets/d.png'].docs).length === 0, '未被引用的资产计数为 0');
check(usage['assets/a.png'].count === 3, '外链里出现的同名路径不计入', String(usage['assets/a.png'].count));

check(AssetRefs.formatBytes(0) === '0 B' && AssetRefs.formatBytes(1023) === '1023 B', '小尺寸按字节显示');
check(AssetRefs.formatBytes(2048) === '2.0 KB' && AssetRefs.formatBytes(3 * 1024 * 1024) === '3.0 MB', '大尺寸换算');

console.log('==== ' + passed + ' passed, ' + failed + ' failed ====');
process.exit(failed ? 1 : 0);
