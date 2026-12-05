/* markdown.js：轻量大纲提取（大文档源码模式用它替代整篇渲染） */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/markdown.js'), 'utf8'), sandbox);
var MD = sandbox.window.Markdown;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}
function ids(toc) { return toc.map(function (item) { return item.id; }); }

// 基本提取
var toc = MD.outline('# 一级\n正文\n## 二级\n### 三级\n');
check(toc.length === 3, '提取全部标题', JSON.stringify(toc));
check(toc[0].level === 1 && toc[0].text === '一级', '等级与文字正确');
check(toc[2].level === 3 && toc[2].text === '三级', '多级标题顺序正确');

// 与完整渲染的 toc 保持一致（源码模式点大纲跳转要用同一套 id）
var source = '# 标题 A\n段落\n## 标题 B\n### 标题 A\n> 引用\n';
var full = MD.render(source).toc;
var lite = MD.outline(source);
check(JSON.stringify(full) === JSON.stringify(lite), '与 render 的 toc 完全一致', JSON.stringify({ full: full, lite: lite }));

// 重复标题的 id 去重序号
var dup = MD.outline('# 重复\n# 重复\n# 重复\n');
check(JSON.stringify(ids(dup)) === JSON.stringify(['重复', '重复-2', '重复-3']), '重复标题按顺序加序号', JSON.stringify(ids(dup)));

// 围栏代码块里的 # 不算标题
var fenced = '```md\n# 代码里的井号\n```\n# 真正的标题\n';
var ftoc = MD.outline(fenced);
check(ftoc.length === 1 && ftoc[0].text === '真正的标题', '跳过围栏代码块内的伪标题', JSON.stringify(ftoc));

// 未闭合围栏后的标题也不算（与 render 行为一致）
var broken = '```\n# 在围栏里\n';
check(MD.outline(broken).length === 0, '未闭合围栏内的行不提取', JSON.stringify(MD.outline(broken)));

// 行内标记会从标题文字里剔除，id 也按剔除后的文字生成
var styled = '## **加粗** 与 `代码` 与 ~~删除~~\n';
var stoc = MD.outline(styled);
check(stoc[0].text === '加粗 与 代码 与 删除', '剔除行内标记后的标题文字', JSON.stringify(stoc));

// CRLF 与空输入
check(MD.outline('# 标题\r\n').length === 1, 'CRLF 行尾正常');
check(MD.outline('').length === 0 && MD.outline(null).length === 0, '空输入返回空数组');

// 井号后必须有空格；超过 6 级不算标题
check(MD.outline('#没有空格\n').length === 0, '井号后无空格不当作标题');
check(MD.outline('####### 七级\n').length === 0, '七级井号不算标题');

console.log('\n  ' + passed + ' 项通过，' + failed + ' 项失败');
process.exit(failed ? 1 : 0);
