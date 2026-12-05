/* syntax-plan.js：Markdown 语法高亮分词与转义渲染 */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/syntax-plan.js'), 'utf8'), sandbox);
var SP = sandbox.window.App.SyntaxPlan;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function tokens(source) { return SP.tokenize(source); }
function clsOf(source, needle) {
  var list = tokens(source);
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (source.slice(t.start, t.end) === needle) return t.cls;
  }
  return null;
}
function has(source, needle, cls) {
  var list = tokens(source);
  return list.some(function (t) { return source.slice(t.start, t.end) === needle && t.cls === cls; });
}
function textOf(source, cls) {
  return tokens(source).filter(function (t) { return t.cls === cls; })
    .map(function (t) { return source.slice(t.start, t.end); }).join('');
}

// 标题
var h = '## 二级标题';
check(has(h, '##', 'hl-heading-mark'), '标题井号标记为符号', clsOf(h, '##'));
check(textOf(h, 'hl-heading') === '二级标题', '标题正文作为标题区域', textOf(h, 'hl-heading'));

// 围栏代码块：内部不解析行内语法
var fence = '```js\nvar x = **not bold**;\n```';
check(textOf(fence, 'hl-fence').slice(0, 3) === '```', '开围栏整段标记', textOf(fence, 'hl-fence'));
check(textOf(fence, 'hl-code').slice(0, 2) === 'js', '围栏语言标记作为代码区域');
check(textOf(fence, 'hl-bold-mark') === '', '围栏内不解析加粗');
check(textOf(fence, 'hl-code').indexOf('var x') >= 0, '围栏内正文作为代码区域');

// 行内代码
var code = '前 `a**b**` 后';
check(textOf(code, 'hl-code') === 'a**b**', '行内代码整体作为一个 token', textOf(code, 'hl-code'));
check(textOf(code, 'hl-code-mark') === '``', '行内代码反引号标记为符号', textOf(code, 'hl-code-mark'));
check(textOf(code, 'hl-bold-mark') === '', '行内代码内不解析加粗');

// 加粗 / 斜体 / 删除线
check(textOf('**加粗**', 'hl-bold-mark') === '****', '加粗标记成对', textOf('**加粗**', 'hl-bold-mark'));
check(textOf('**加粗**', 'hl-bold') === '加粗', '加粗正文作为区域');
check(textOf('*斜体*', 'hl-italic') === '斜体', '星号斜体');
check(textOf('_斜体_', 'hl-italic') === '斜体', '下划线斜体');
check(textOf('~~删除~~', 'hl-strike') === '删除', '删除线');
check(textOf('**没有闭合', 'hl-bold-mark') === '', '未闭合的加粗不标记');

// 链接与图片
var link = '见 [文档](https://example.com/a?b=1)';
check(has(link, '文档', 'hl-link-text'), '链接文字区域', JSON.stringify(tokens(link)));
check(has(link, 'https://example.com/a?b=1', 'hl-link-url'), '链接地址区域');
check(has(link, '](', 'hl-link-mark') || tokens(link).filter(function (t) { return t.cls === 'hl-link-mark'; }).length >= 3, '链接括号符号');
var img = '![图片](docs/assets/a.png)';
check(textOf(img, 'hl-image') === '图片', '图片替代文字', textOf(img, 'hl-image'));
check(textOf(img, 'hl-link-url') === 'docs/assets/a.png', '图片地址');

// 转义
check(textOf('\\*不是斜体\\*', 'hl-escape') === '\\*\\*', '反斜杠转义成符号', textOf('\\*不是斜体\\*', 'hl-escape'));
check(textOf('\\*不是斜体\\*', 'hl-italic-mark') === '', '转义后不触发斜体');

// 引用 / 列表 / 任务 / 分隔线 / 表格 / HTML
check(textOf('> 引用一行', 'hl-quote') === '引用一行', '引用区域');
check(textOf('- 列表项', 'hl-list-mark') === '-', '列表符号');
check(textOf('1. 有序项', 'hl-list-mark') === '1.', '有序列表符号');
check(textOf('- [x] 已完成', 'hl-task-mark') === '[x]', '任务框符号');
check(textOf('---', 'hl-hr') === '---', '分隔线');
check(textOf('| a | b |', 'hl-table') === '| a | b |', '表格行');
check(textOf('<div class="x">', 'hl-html') === '<div class="x">', 'HTML 标签行');
check(textOf('正文里有 <span> 标签', 'hl-html') === '<span>', '行内 HTML 标签');

// 渲染：转义 + 包裹
var html = SP.render('<b>粗</b> **加粗**', tokens('<b>粗</b> **加粗**'));
check(html.indexOf('&lt;b&gt;') >= 0 && html.indexOf('<b>') < 0, 'HTML 被转义', html);
check(html.indexOf('<span class="hl-bold">加粗</span>') >= 0, '加粗包进 span', html);
check(SP.render('', []) === '', '空内容渲染为空串');
check(SP.tokenize(null).length === 0, 'null 输入返回空 token');

// token 顺序与不重叠
var mixed = '# 标题\n\n- 项 `code` 与 **粗**\n\n| a |\n> 引用 [x](y.md)';
var list = tokens(mixed);
var ordered = list.every(function (t, i) {
  if (t.end <= t.start) return false;
  return i === 0 ? true : list[i - 1].end <= t.start;
});
check(ordered, 'token 按出现顺序且互不重叠', JSON.stringify(list.map(function (t) { return [t.start, t.end]; })));
check(list.every(function (t) { return t.end <= mixed.length; }), 'token 不越界');

// CRLF
check(textOf('## 标题\r\n', 'hl-heading') === '标题', 'CRLF 行尾不影响标题正文', JSON.stringify(textOf('## 标题\r\n', 'hl-heading')));

// 普通正文
check(textOf('一段普通文字，没有语法。', 'hl-heading') === '', '普通正文不被误标');

console.log('\n  ' + passed + ' 项通过，' + failed + ' 项失败');
process.exit(failed ? 1 : 0);
