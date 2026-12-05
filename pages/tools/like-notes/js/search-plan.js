/* 搜索辅助：纯函数，便于单测（正文命中摘要） */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  var DEFAULT_MAX = 90;

  // 从正文里截一段命中上下文：取命中词所在的行，围绕命中词前后各留一些字，
  // 超长时用省略号收尾。找不到命中词时返回空串。
  function makeSnippet(body, query, maxLength) {
    var text = String(body == null ? '' : body);
    var q = String(query == null ? '' : query).toLowerCase();
    if (!text || !q) return '';
    var at = text.toLowerCase().indexOf(q);
    if (at < 0) return '';
    var lineStart = text.lastIndexOf('\n', at - 1) + 1;
    var lineEnd = text.indexOf('\n', at);
    if (lineEnd < 0) lineEnd = text.length;
    var line = text.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim();
    if (!line) return '';
    var max = maxLength > 0 ? Math.floor(maxLength) : DEFAULT_MAX;
    if (line.length <= max) return line;
    var hit = line.toLowerCase().indexOf(q);
    if (hit < 0) return line.slice(0, max) + '…'; // 命中词跨行了，退化成行首截断
    var start = Math.max(0, hit - Math.floor((max - q.length) / 2));
    if (start + max > line.length) start = line.length - max;
    var out = line.slice(start, start + max).trim();
    return (start > 0 ? '…' : '') + out + (start + max < line.length ? '…' : '');
  }

  App.SearchPlan = { makeSnippet: makeSnippet };
})(window);
