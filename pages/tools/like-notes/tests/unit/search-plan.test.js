/* search-plan.js：正文命中摘要的纯函数测试 */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
sandbox.self = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/search-plan.js'), 'utf8'), sandbox);
var makeSnippet = sandbox.window.App.SearchPlan.makeSnippet;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

var body = [
  '# 标题',
  '',
  '第一段内容，没有关键字。',
  '这一行提到了 Service Worker 的注册时机，是我们想找的地方。',
  '最后一段。'
].join('\n');

check(makeSnippet(body, 'service worker') === '这一行提到了 Service Worker 的注册时机，是我们想找的地方。', '多行正文只取命中所在的行');
check(makeSnippet(body, 'SERVICE WORKER').indexOf('Service Worker') >= 0, '大小写不敏感');
check(makeSnippet(body, '第一段') === '第一段内容，没有关键字。', '命中第一段时取第一段');
check(makeSnippet(body, '不存在的词') === '', '没有命中返回空串');
check(makeSnippet('', 'x') === '' && makeSnippet(body, '') === '' && makeSnippet(null, 'x') === '', '空正文/空关键字/null 返回空串');

var longLine = new Array(120).join('前缀文字 ') + '目标词' + new Array(120).join(' 后缀文字');
var snippet = makeSnippet(longLine, '目标词', 60);
check(snippet.length <= 62, '超长行按 maxLength 截断', '实际长度 ' + snippet.length);
check(snippet.indexOf('目标词') >= 0, '截断后仍包含命中词');
check(snippet.charAt(0) === '…' && snippet.charAt(snippet.length - 1) === '…', '命中在中间时两侧都有省略号');

var headSnippet = makeSnippet('目标词' + new Array(200).join('填充内容'), '目标词', 40);
check(headSnippet.indexOf('目标词') === 0 && headSnippet.charAt(headSnippet.length - 1) === '…', '命中在行首时只在右侧省略');

check(makeSnippet('  多   个\t空格\n第二行', '空格') === '多 个 空格', '行内空白折叠成单个空格');

console.log('==== ' + passed + ' passed, ' + failed + ' failed ====');
process.exit(failed ? 1 : 0);
