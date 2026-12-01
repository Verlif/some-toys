/* Markdown 智能键：回车续写列表/引用/代码围栏/表格、整行缩进、成对符号
 *
 * 本模块只做纯文本变换，不接触 DOM，便于在 Node 中直接断言。
 * 所有方法返回统一的编辑描述：
 *   { from, to, insert, selStart, selEnd }
 * 语义为“把 value.slice(from, to) 替换成 insert，然后把选区设为 selStart..selEnd”。
 * 返回 null 表示“不处理，交回浏览器默认行为”。
 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var Features = App.Features = App.Features || {};

  var PAIRS = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
  var CLOSERS = { ')': '(', ']': '[', '}': '{' };

  function indentUnit(size) {
    var n = Number(size);
    if (!isFinite(n) || n < 1) n = 2;
    return new Array(Math.min(8, Math.round(n)) + 1).join(' ');
  }

  function repeat(str, count) {
    var out = '';
    for (var i = 0; i < count; i++) out += str;
    return out;
  }

  function lineStartOf(text, pos) {
    return text.lastIndexOf('\n', pos - 1) + 1;
  }

  function lineEndOf(text, pos) {
    var index = text.indexOf('\n', pos);
    return index < 0 ? text.length : index;
  }

  // 围栏行：``` / ~~~（允许缩进与 info string）
  function fenceLine(line) {
    var m = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    return { indent: m[1], marker: m[2], info: (m[3] || '').trim() };
  }

  // 当前行之前的围栏状态；null 表示不在代码块内
  function fenceStateBefore(text, lineStart) {
    var head = text.slice(0, lineStart);
    if (!head) return null;
    var lines = head.split('\n');
    lines.pop(); // slice 以换行结尾，split 后的末项是空串
    var open = null;
    for (var i = 0; i < lines.length; i++) {
      var fence = fenceLine(lines[i]);
      if (!fence) continue;
      if (!open) { open = fence; continue; }
      if (fence.info === '' && fence.marker.charAt(0) === open.marker.charAt(0) &&
          fence.marker.length >= open.marker.length) {
        open = null;
      }
    }
    return open;
  }

  // 当前行之后是否已有同类型的结束围栏（避免重复补 ```
  function hasClosingFenceAfter(text, fromLineEnd, openMarker) {
    var pos = fromLineEnd + 1;
    while (pos <= text.length) {
      var end = lineEndOf(text, pos);
      var fence = fenceLine(text.slice(pos, end));
      if (fence && fence.info === '' && fence.marker.charAt(0) === openMarker.charAt(0) &&
          fence.marker.length >= openMarker.length) {
        return true;
      }
      if (end >= text.length) break;
      pos = end + 1;
    }
    return false;
  }

  // 解析列表/任务/有序/引用行；不是这些结构时返回 null
  function lineInfo(line) {
    // 分隔线（--- / * * *）不是列表
    if (/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/.test(line)) return null;
    var m = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)(.*)$/.exec(line);
    if (m) {
      return {
        kind: 'task', indent: m[1], bullet: m[2], body: m[6],
        prefixLen: m[0].length - m[6].length,
        emptyMarker: m[2] + ' [ ] '
      };
    }
    m = /^([ \t]*)([-*+])([ \t]+)(.*)$/.exec(line);
    if (m) {
      return {
        kind: 'bullet', indent: m[1], bullet: m[2], body: m[4],
        prefixLen: m[0].length - m[4].length,
        emptyMarker: m[2] + ' '
      };
    }
    m = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(.*)$/.exec(line);
    if (m) {
      return {
        kind: 'ordered', indent: m[1], number: Number(m[2]), delimiter: m[3], body: m[5],
        prefixLen: m[0].length - m[5].length,
        emptyMarker: m[2] + m[3] + ' '
      };
    }
    m = /^([ \t]*)((?:>[ \t]?)+)(.*)$/.exec(line);
    if (m) {
      var depth = (m[2].match(/>/g) || []).length;
      return {
        kind: 'quote', indent: m[1], chain: depth, body: m[3],
        prefixLen: m[0].length - m[3].length,
        emptyMarker: repeat('> ', depth)
      };
    }
    return null;
  }

  // 解析表格行；返回列数与是否为分隔行
  function tableInfo(line) {
    var trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed.charAt(0) !== '|') return null;
    var cells = trimmed.split('|');
    cells.shift();
    if (trimmed.charAt(trimmed.length - 1) === '|') cells.pop();
    if (cells.length < 1) return null;
    var separator = true;
    for (var i = 0; i < cells.length; i++) {
      if (!/^[ \t]*:?-{1,}:?[ \t]*$/.test(cells[i])) { separator = false; break; }
    }
    return { columns: cells.length, separator: separator };
  }

  function tableRow(columns) {
    return '|' + repeat('  |', columns);
  }

  // 回车：智能续写；返回编辑描述或 null（默认换行）
  function enter(text, start, end, options) {
    options = options || {};
    if (start !== end) return null; // 有选区时交回默认行为（删除选区并换行）
    var pos = start;
    var unit = indentUnit(options.tabSize);
    var lineStart = lineStartOf(text, pos);
    var lineEnd = lineEndOf(text, pos);
    var line = text.slice(lineStart, lineEnd);
    var before = text.slice(lineStart, pos);
    var after = text.slice(pos, lineEnd);
    var indent = (/^[ \t]*/.exec(before) || [''])[0];

    // 1) 成对符号中间回车：展开成两行（IDEA/VS Code 行为）
    if (options.expandPairs) {
      var openChar = pos > 0 ? text.charAt(pos - 1) : '';
      var closeChar = pos < text.length ? text.charAt(pos) : '';
      if (openChar && PAIRS[openChar] === closeChar) {
        var pad = indent + unit;
        return {
          from: pos, to: pos,
          insert: '\n' + pad + '\n' + indent,
          selStart: pos + 1 + pad.length,
          selEnd: pos + 1 + pad.length
        };
      }
    }

    // 2) 代码围栏内部：只继承缩进，不当作列表内容
    var openFence = fenceStateBefore(text, lineStart);
    if (openFence) {
      var closing = fenceLine(line);
      // 光标在结束围栏行：普通换行即可离开代码块
      if (closing && closing.info === '' && pos >= lineStart + closing.indent.length) return null;
      return {
        from: pos, to: pos,
        insert: '\n' + indent,
        selStart: pos + 1 + indent.length,
        selEnd: pos + 1 + indent.length
      };
    }

    // 3) 在开场围栏行回车：自动补齐结束围栏，光标停在中间空行
    var opening = fenceLine(line);
    if (opening && after.replace(/[ \t]+$/, '') === '' &&
        !hasClosingFenceAfter(text, lineEnd, opening.marker)) {
      return {
        from: pos, to: pos,
        insert: '\n' + opening.indent + '\n' + opening.indent + opening.marker,
        selStart: pos + 1 + opening.indent.length,
        selEnd: pos + 1 + opening.indent.length
      };
    }

    // 4) 列表 / 任务 / 有序 / 引用
    var info = lineInfo(line);
    if (info) {
      if (pos === lineStart) return null;
      if (info.body.replace(/[ \t]+$/, '') === '') {
        // 空项回车：退出列表；嵌套项先降一级
        var replacement = '';
        if (info.kind === 'quote') {
          if (info.chain > 1) replacement = info.indent + repeat('> ', info.chain - 1);
        } else if (info.indent.length >= unit.length) {
          replacement = info.indent.slice(0, info.indent.length - unit.length) + info.emptyMarker;
        }
        return {
          from: lineStart, to: lineEnd, insert: replacement,
          selStart: lineStart + replacement.length,
          selEnd: lineStart + replacement.length
        };
      }
      if (pos < lineStart + info.prefixLen) return null;
      var nextPrefix;
      if (info.kind === 'task') nextPrefix = info.indent + info.bullet + ' [ ] ';
      else if (info.kind === 'bullet') nextPrefix = info.indent + info.bullet + ' ';
      else if (info.kind === 'ordered') nextPrefix = info.indent + (info.number + 1) + info.delimiter + ' ';
      else nextPrefix = info.indent + repeat('> ', info.chain);
      return {
        from: pos, to: pos,
        insert: '\n' + nextPrefix,
        selStart: pos + 1 + nextPrefix.length,
        selEnd: pos + 1 + nextPrefix.length
      };
    }

    // 5) 表格：行尾回车补一行空单元格
    var table = tableInfo(line);
    if (table && after.replace(/[ \t]+$/, '') === '') {
      var insertAt = pos;
      if (table.separator) {
        // 分隔行回车：新行插在分隔行之后
        insertAt = lineEnd;
      } else {
        // 表头行回车：跳过下一行的分隔行，避免把新行插进表头与分隔行之间
        var nextStart = lineEnd + 1;
        if (nextStart <= text.length) {
          var nextLine = text.slice(nextStart, lineEndOf(text, nextStart));
          var nextInfo = tableInfo(nextLine);
          if (nextInfo && nextInfo.separator) insertAt = lineEndOf(text, nextStart);
        }
      }
      return {
        from: insertAt, to: insertAt,
        insert: '\n' + tableRow(table.columns),
        selStart: insertAt + 3,
        selEnd: insertAt + 3
      };
    }

    return null;
  }

  function isWordChar(ch) {
    return !!ch && /[A-Za-z0-9_$\u4e00-\u9fa5]/.test(ch);
  }

  // 输入成对符号：包裹选区、跳过已存在的闭合符号、按需自动补全
  function typePair(text, start, end, ch, options) {
    options = options || {};
    var pair = PAIRS[ch];
    if (CLOSERS[ch]) {
      if (start === end && text.charAt(start) === ch) {
        return { from: start, to: start, insert: '', selStart: start + 1, selEnd: start + 1 };
      }
      return null;
    }
    if (!pair) return null;
    if (start !== end) {
      var selected = text.slice(start, end);
      return {
        from: start, to: end,
        insert: ch + selected + pair,
        selStart: start + 1, selEnd: start + 1 + selected.length
      };
    }
    var before = start > 0 ? text.charAt(start - 1) : '';
    var after = start < text.length ? text.charAt(start) : '';
    if (after === pair) {
      // 已经是闭合符号：光标跳过，不重复插入
      return { from: start, to: start, insert: '', selStart: start + 1, selEnd: start + 1 };
    }
    if (ch === '`' && before === '`') return null; // 连续反引号（代码围栏）不补全
    if ((ch === '"' || ch === "'") && (isWordChar(before) || isWordChar(after))) return null;
    if (before === '\\') return null; // 转义
    if (after && /[)\]}'"]/.test(after)) return null; // 后面已有闭合符号
    return {
      from: start, to: start,
      insert: ch + pair,
      selStart: start + 1, selEnd: start + 1
    };
  }

  // 退格：光标夹在成对符号中间时成对删除
  function backspacePair(text, start, end) {
    if (start !== end || start <= 0 || start >= text.length) return null;
    var openChar = text.charAt(start - 1);
    var closeChar = text.charAt(start);
    if (!PAIRS[openChar] || PAIRS[openChar] !== closeChar) return null;
    return {
      from: start - 1, to: start + 1,
      insert: '',
      selStart: start - 1, selEnd: start - 1
    };
  }

  // Tab 是否需要走“整行缩进”
  function shouldIndent(text, start, end) {
    if (end > start && text.slice(start, end).indexOf('\n') >= 0) return true;
    var line = text.slice(lineStartOf(text, start), lineEndOf(text, start));
    return !!(lineInfo(line) || fenceLine(line));
  }

  function lineSpanFor(text, start, end) {
    var lastPos = end > start ? end - 1 : start;
    return { start: lineStartOf(text, start), end: lineEndOf(text, lastPos) };
  }

  function buildEdit(text, span, out, start, end, firstDelta, totalDelta) {
    var insert = out.join('\n');
    if (insert === text.slice(span.start, span.end)) return null;
    var selStart = Math.max(span.start, start + firstDelta);
    var selEnd = end > start ? Math.max(selStart, end + totalDelta) : selStart;
    return { from: span.start, to: span.end, insert: insert, selStart: selStart, selEnd: selEnd };
  }

  // Tab：整行缩进（列表/引用/围栏行，或多行选区）
  function indent(text, start, end, options) {
    var unit = indentUnit(options && options.tabSize);
    var span = lineSpanFor(text, start, end);
    var lines = text.slice(span.start, span.end).split('\n');
    var firstDelta = 0;
    var totalDelta = 0;
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var delta = 0;
      var next = line;
      if (line.trim()) {
        next = unit + line;
        delta = unit.length;
      }
      if (i === 0) firstDelta = delta;
      totalDelta += delta;
      out.push(next);
    }
    return buildEdit(text, span, out, start, end, firstDelta, totalDelta);
  }

  // Shift+Tab：整行反缩进
  function outdent(text, start, end, options) {
    var unit = indentUnit(options && options.tabSize);
    var span = lineSpanFor(text, start, end);
    var lines = text.slice(span.start, span.end).split('\n');
    var firstDelta = 0;
    var totalDelta = 0;
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var removed = 0;
      var next = line;
      var lead = line.trim() ? /^[ \t]+/.exec(line) : null;
      if (lead) {
        if (lead[0].charAt(0) === '\t') removed = 1;
        else removed = Math.min(lead[0].length, unit.length);
        next = line.slice(removed);
      }
      if (i === 0) firstDelta = -removed;
      totalDelta -= removed;
      out.push(next);
    }
    return buildEdit(text, span, out, start, end, firstDelta, totalDelta);
  }

  Features.SmartKeys = {
    enter: enter,
    typePair: typePair,
    backspacePair: backspacePair,
    shouldIndent: shouldIndent,
    indent: indent,
    outdent: outdent,
    lineInfo: lineInfo,
    fenceLine: fenceLine,
    tableInfo: tableInfo,
    indentUnit: indentUnit
  };
})(window);
