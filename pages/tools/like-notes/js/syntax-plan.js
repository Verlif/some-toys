/* 语法高亮分词：把 Markdown 源码切成「区域」与「符号」两类片段。
   纯函数，不碰 DOM，便于单测；编辑器用它的结果渲染背后那层高亮。 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  // 每行最多 3 个空格缩进仍算块级语法
  var FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})([\s\S]*)$/;
  var HEADING_RE = /^(\s{0,3})(#{1,6})(\s+|$)/;
  var HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
  var QUOTE_RE = /^(\s{0,3})(>+ ?)/;
  var LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)/;
  var TASK_RE = /^(\[[ xX]\])(\s+)/;
  var TABLE_RE = /^\s*\|/;
  var HTML_RE = /^\s{0,3}<[a-zA-Z!\/]/;

  function isSpace(ch) { return ch === ' ' || ch === '\t'; }

  // 从 from 起连续重复 run 个 marker 的长度
  function runLength(text, from, end, marker) {
    var n = 0;
    while (from + n < end && text[from + n] === marker) n++;
    return n;
  }

  // 找与开标记等长的闭合标记；找不到返回 -1
  function findRun(text, from, end, marker, len) {
    var i = from;
    while (i < end) {
      if (text[i] === marker) {
        var run = runLength(text, i, end, marker);
        if (run >= len && run < len + 2) return i;
        i += run;
      } else {
        i++;
      }
    }
    return -1;
  }

  function isWordChar(ch) { return ch && /[\w\u4e00-\u9fff]/.test(ch); }

  // 解析 [text](url "title") 这种结构；openAt 指向 '['，返回 {close, textEnd, urlEnd, end} 或 null
  function parseLink(text, openAt, end) {
    var depth = 0;
    var i = openAt;
    var textEnd = -1;
    while (i < end) {
      var ch = text[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) { textEnd = i; break; }
      }
      i++;
    }
    if (textEnd < 0) return null;
    var j = textEnd + 1;
    if (text[j] !== '(') return null;
    var paren = 0;
    var urlEnd = -1;
    while (j < end) {
      var c = text[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '(') paren++;
      else if (c === ')') {
        paren--;
        if (paren === 0) { urlEnd = j; break; }
      }
      j++;
    }
    if (urlEnd < 0) return null;
    return { textStart: openAt + 1, textEnd: textEnd, urlStart: textEnd + 2, urlEnd: urlEnd, end: urlEnd + 1 };
  }

  function inline(text, start, end, ctxCls, out) {
    var i = start;
    var plain = start;

    function push(s, e, cls) {
      if (e > s) out.push({ start: s, end: e, cls: cls || null });
    }
    function flush(upto) {
      if (upto > plain) out.push({ start: plain, end: upto, cls: ctxCls || null });
    }

    while (i < end) {
      var ch = text[i];

      // 反斜杠转义：整段作为一个符号 token
      if (ch === '\\' && i + 1 < end) {
        flush(i);
        out.push({ start: i, end: i + 2, cls: 'hl-escape' });
        i += 2;
        plain = i;
        continue;
      }

      // 行内代码：`code`，反引号个数必须配对
      if (ch === '`') {
        var tickLen = runLength(text, i, end, '`');
        var closeTick = -1;
        var k = i + tickLen;
        while (k < end) {
          if (text[k] === '`') {
            var r = runLength(text, k, end, '`');
            if (r === tickLen) { closeTick = k; break; }
            k += r;
          } else {
            k++;
          }
        }
        if (closeTick >= 0) {
          flush(i);
          out.push({ start: i, end: i + tickLen, cls: 'hl-code-mark' });
          out.push({ start: i + tickLen, end: closeTick, cls: 'hl-code' });
          out.push({ start: closeTick, end: closeTick + tickLen, cls: 'hl-code-mark' });
          i = closeTick + tickLen;
          plain = i;
        } else {
          i += tickLen;
        }
        continue;
      }

      // 图片 ![alt](src) 与链接 [text](href)
      if (ch === '!' && text[i + 1] === '[') {
        var img = parseLink(text, i + 1, end);
        if (img) {
          flush(i);
          out.push({ start: i, end: i + 2, cls: 'hl-image-mark' });
          inline(text, img.textStart, img.textEnd, 'hl-image', out);
          out.push({ start: img.textEnd, end: img.textEnd + 1, cls: 'hl-image-mark' });
          out.push({ start: img.urlStart - 1, end: img.urlStart, cls: 'hl-link-mark' });
          out.push({ start: img.urlStart, end: img.urlEnd, cls: 'hl-link-url' });
          out.push({ start: img.urlEnd, end: img.urlEnd + 1, cls: 'hl-link-mark' });
          i = img.end;
          plain = i;
          continue;
        }
        i++;
        continue;
      }
      if (ch === '[') {
        var link = parseLink(text, i, end);
        if (link) {
          flush(i);
          out.push({ start: i, end: i + 1, cls: 'hl-link-mark' });
          inline(text, link.textStart, link.textEnd, 'hl-link-text', out);
          out.push({ start: link.textEnd, end: link.textEnd + 1, cls: 'hl-link-mark' });
          out.push({ start: link.urlStart - 1, end: link.urlStart, cls: 'hl-link-mark' });
          out.push({ start: link.urlStart, end: link.urlEnd, cls: 'hl-link-url' });
          out.push({ start: link.urlEnd, end: link.urlEnd + 1, cls: 'hl-link-mark' });
          i = link.end;
          plain = i;
          continue;
        }
        i++;
        continue;
      }

      // 尖括号：自动链接给地址色，其它当 HTML 标签
      if (ch === '<') {
        var gt = text.indexOf('>', i);
        if (gt > i && gt < end) {
          var inner = text.slice(i + 1, gt);
          flush(i);
          if (/^(?:[a-z][a-z0-9+.-]*:|mailto:)/i.test(inner)) {
            out.push({ start: i, end: gt + 1, cls: 'hl-link-url' });
          } else if (/^\/?[a-zA-Z][\w-]*(?:\s[^>]*)?\/?$/.test(inner) || /^!--/.test(inner) || /^!/.test(inner)) {
            out.push({ start: i, end: gt + 1, cls: 'hl-html' });
          }
          if (out.length && out[out.length - 1].start === i) {
            i = gt + 1;
            plain = i;
            continue;
          }
          plain = i; // 没被识别，保持普通文字
        }
        i++;
        continue;
      }

      // 强调：**加粗**、*斜体*、~~删除线~~、__加粗__、_斜体_
      if (ch === '*' || ch === '_' || ch === '~') {
        var marker = ch;
        var len = runLength(text, i, end, marker);
        var kind = '';
        var use = 0;
        if (marker === '~' && len >= 2) { kind = 'strike'; use = 2; }
        else if (marker === '*' && len >= 2) { kind = 'bold'; use = 2; }
        else if (marker === '_' && len >= 2) { kind = 'bold'; use = 2; }
        else if (len === 1) {
          if (marker === '_' && isWordChar(text[i - 1])) { i++; continue; }
          kind = 'italic'; use = 1;
        }
        if (kind) {
          var close = findRun(text, i + use, end, marker, use);
          // 斜体闭合后紧跟字母时不视为闭合（避免 my_var_name 被误判）
          if (close >= 0 && kind === 'italic' && marker === '_' && isWordChar(text[close + use])) close = -1;
          if (close >= 0) {
            flush(i);
            out.push({ start: i, end: i + use, cls: 'hl-' + kind + '-mark' });
            inline(text, i + use, close, 'hl-' + kind, out);
            out.push({ start: close, end: close + use, cls: 'hl-' + kind + '-mark' });
            i = close + use;
            plain = i;
            continue;
          }
        }
        i += len;
        continue;
      }

      i++;
    }
    flush(end);
  }

  function scanLine(text, offset, out, inFence) {
    var lineEnd = offset;
    while (lineEnd < text.length && text[lineEnd] !== '\n') lineEnd++;
    var raw = text.slice(offset, lineEnd);
    var body = raw.replace(/\r$/, '');
    var end = offset + body.length;
    var m;

    if (inFence) {
      m = FENCE_RE.exec(body);
      if (m) {
        // 闭合围栏：前面的缩进仍是代码，围栏符号单独上色
        out.push({ start: offset, end: offset + m[1].length + m[2].length, cls: 'hl-fence' });
        if (m[3]) out.push({ start: offset + m[1].length + m[2].length, end: end, cls: 'hl-code' });
        return false;
      }
      if (end > offset) out.push({ start: offset, end: end, cls: 'hl-code' });
      return true;
    }

    m = FENCE_RE.exec(body);
    if (m) {
      out.push({ start: offset, end: offset + m[1].length, cls: 'hl-code' });
      out.push({ start: offset + m[1].length, end: offset + m[1].length + m[2].length, cls: 'hl-fence' });
      if (m[3]) out.push({ start: offset + m[1].length + m[2].length, end: end, cls: 'hl-code' });
      return true;
    }

    if (HR_RE.test(body)) {
      if (end > offset) out.push({ start: offset, end: end, cls: 'hl-hr' });
      return false;
    }

    m = HEADING_RE.exec(body);
    if (m) {
      out.push({ start: offset, end: offset + m[1].length + m[2].length, cls: 'hl-heading-mark' });
      var hStart = offset + m[1].length + m[2].length;
      if (m[3]) out.push({ start: hStart, end: hStart + m[3].length, cls: null });
      inline(text, hStart + m[3].length, end, 'hl-heading', out);
      return false;
    }

    m = QUOTE_RE.exec(body);
    if (m) {
      out.push({ start: offset, end: offset + m[1].length + m[2].length, cls: 'hl-quote-mark' });
      inline(text, offset + m[1].length + m[2].length, end, 'hl-quote', out);
      return false;
    }

    m = LIST_RE.exec(body);
    if (m) {
      var markEnd = offset + m[1].length + m[2].length;
      out.push({ start: offset, end: markEnd, cls: 'hl-list-mark' });
      var rest = offset + m[1].length + m[2].length + m[3].length;
      var task = TASK_RE.exec(body.slice(m[1].length + m[2].length + m[3].length));
      if (task) {
        out.push({ start: rest, end: rest + task[1].length, cls: 'hl-task-mark' });
        rest += task[1].length + task[2].length;
      }
      inline(text, rest, end, null, out);
      return false;
    }

    if (TABLE_RE.test(body)) {
      if (end > offset) out.push({ start: offset, end: end, cls: 'hl-table' });
      return false;
    }

    if (HTML_RE.test(body)) {
      // 整行只有一个标签时才当作块级 HTML；行首标签后面还有 Markdown 时交给行内扫描
      var trimmed = body.replace(/\s+$/, '');
      if (/^\s{0,3}(?:<\/?[a-zA-Z][\w-]*(?:\s[^>]*)?\/?>|<!--[\s\S]*-->)$/.test(trimmed)) {
        if (end > offset) out.push({ start: offset, end: end, cls: 'hl-html' });
        return false;
      }
    }

    inline(text, offset, end, null, out);
    return false;
  }

  function tokenize(text) {
    text = String(text == null ? '' : text);
    var out = [];
    var offset = 0;
    var inFence = false;
    while (offset <= text.length) {
      if (offset === text.length) break;
      inFence = scanLine(text, offset, out, inFence);
      var nl = text.indexOf('\n', offset);
      if (nl === -1) break;
      offset = nl + 1;
    }
    return out;
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function render(text, tokens) {
    text = String(text == null ? '' : text);
    tokens = tokens || [];
    var html = '';
    var pos = 0;
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i];
      if (!token || token.end <= token.start) continue;
      var start = Math.max(pos, Math.min(token.start, text.length));
      var end = Math.max(start, Math.min(token.end, text.length));
      if (start > pos) html += escapeHtml(text.slice(pos, start));
      var content = escapeHtml(text.slice(start, end));
      html += token.cls ? '<span class="' + token.cls + '">' + content + '</span>' : content;
      pos = end;
    }
    html += escapeHtml(text.slice(pos));
    return html;
  }

  App.SyntaxPlan = { tokenize: tokenize, render: render, escapeHtml: escapeHtml };
})(window);
