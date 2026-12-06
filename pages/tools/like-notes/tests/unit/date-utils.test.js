/* 回归测试：历史版本日期兼容多种格式并统一输出 YYYY-MM-DD HH:mm:ss
   运行：node tests/unit/date-utils.test.js */
'use strict';
var fs = require('fs');
var vm = require('vm');

var results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  → ' + detail : ''));
}

var sandbox = { console: console, Date: Date, isFinite: isFinite, Number: Number, globalThis: null };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('js/date-utils.js', 'utf8'), sandbox, { filename: 'date-utils.js' });
var format = sandbox.App.DateTime.format;

// 用本地时区构造期望值，避免 UTC 环境差异
function local(iso) {
  var d = new Date(iso);
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function main() {
  // ISO 8601（带 Z）
  check('ISO 带 Z', format('2026-01-02T03:04:05Z') === local('2026-01-02T03:04:05Z'),
    format('2026-01-02T03:04:05Z'));
  // ISO 带时区偏移
  var off = format('2026-01-02T03:04:05+08:00');
  check('ISO 带时区偏移', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(off), off);
  // ISO 不带时区（按本地）
  check('ISO 不带时区', format('2026-01-02T03:04:05') === '2026-01-02 03:04:05',
    format('2026-01-02T03:04:05'));
  // 斜杠 + 无秒
  check('斜杠格式无秒', format('2026/1/2 3:04') === '2026-01-02 03:04:00',
    format('2026/1/2 3:04'));
  // 中文格式
  check('中文格式', format('2026年1月2日 03:04:05') === '2026-01-02 03:04:05',
    format('2026年1月2日 03:04:05'));
  // Date 对象
  check('Date 对象', format(new Date(2026, 0, 2, 3, 4, 5)) === '2026-01-02 03:04:05',
    format(new Date(2026, 0, 2, 3, 4, 5)));
  // 秒级时间戳
  var sec = Math.floor(new Date(2026, 0, 2, 3, 4, 5).getTime() / 1000);
  check('秒级时间戳', format(sec) === '2026-01-02 03:04:05', format(sec));
  // 毫秒级时间戳
  var ms = new Date(2026, 0, 2, 3, 4, 5).getTime();
  check('毫秒级时间戳', format(ms) === '2026-01-02 03:04:05', format(ms));
  // 数字字符串时间戳
  check('数字字符串时间戳', format(String(ms)) === '2026-01-02 03:04:05', format(String(ms)));
  // 无法解析时原样返回
  check('非法输入原样返回', format('not-a-date') === 'not-a-date', format('not-a-date'));
  check('空值返回空串', format('') === '' && format(null) === '',
    JSON.stringify([format(''), format(null)]));

  var failed = results.filter(function (r) { return !r.ok; });
  console.log('\n合计 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + ' 项');
  process.exit(failed.length ? 1 : 0);
}

main();
