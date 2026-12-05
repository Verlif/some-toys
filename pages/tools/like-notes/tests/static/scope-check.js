/* 简易作用域检查：找出「引用了外层不存在标识符」这类运行时错误（如 fetched is not defined）。
   只做词法级分析，宁可漏报也不要误报太多。 */
'use strict';
var fs = require('fs');
var path = require('path');

var GLOBALS = new Set(('window document console setTimeout clearTimeout setInterval clearInterval ' +
  'requestAnimationFrame cancelAnimationFrame Promise Date Math JSON Object Array String Number Boolean ' +
  'RegExp Error TypeError RangeError Uint8Array Uint16Array Uint32Array Int8Array ArrayBuffer DataView ' +
  'TextEncoder TextDecoder atob btoa Blob FileReader URL URLSearchParams fetch navigator location localStorage ' +
  'sessionStorage indexedDB IDBKeyRange globalThis self top parent frames isFinite isNaN parseInt parseFloat ' +
  'encodeURIComponent decodeURIComponent encodeURI escape unescape Function Symbol Map Set WeakMap WeakSet Intl ' +
  'Infinity NaN undefined arguments AbortController AbortSignal CustomEvent Event EventTarget Element Node ' +
  'crypto structuredClone queueMicrotask alert confirm prompt performance screen matchMedia IntersectionObserver ' +
  'MutationObserver ResizeObserver File FileList DataTransfer Image HTMLElement DOMParser XMLSerializer ' +
  'WebSocket caches serviceWorker ClipboardItem CompressionStream DecompressionStream BigInt Proxy Reflect').split(/\s+/));

var KEYWORDS = new Set(('var let const function return if else for while do switch case break continue new delete typeof ' +
  'instanceof in of void this try catch finally throw class extends super yield await async default with debugger').split(/\s+/));

function tokenize(src) {
  var tokens = [];
  var i = 0, line = 1, n = src.length;
  var prev = null;
  function push(type, value, ln) { var t = { type: type, value: value, line: ln }; tokens.push(t); prev = t; return t; }
  var REGEX_PREV_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
  var REGEX_PREV_KW = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else']);
  while (i < n) {
    var c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; } i += 2; continue; }
    if (c === '"' || c === "'") {
      var q = c, start = line; i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '\n') { line++; i++; continue; }
        if (src[i] === q) { i++; break; }
        i++;
      }
      push('str', '"str"', start); continue;
    }
    if (c === '`') {
      var tl = line; i++;
      var depth = 0;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '\n') { line++; }
        if (src[i] === '`' && depth === 0) { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') { depth++; i += 2; continue; }
        if (depth > 0) {
          if (src[i] === '}') { depth--; i++; continue; }
          if (src[i] === '{') { depth++; i++; continue; }
        }
        i++;
      }
      push('str', '"str"', tl); continue;
    }
    if (c === '/') {
      var isRegex = false;
      if (!prev) isRegex = true;
      else if (prev.type === 'punct' && REGEX_PREV_PUNCT.has(prev.value)) isRegex = true;
      else if (prev.type === 'id' && REGEX_PREV_KW.has(prev.value)) isRegex = true;
      if (isRegex) {
        var rl = line; i++;
        var inClass = false;
        while (i < n) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '\n') { line++; i++; continue; }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) { i++; break; }
          i++;
        }
        while (i < n && /[gimsuy]/.test(src[i])) i++;
        push('regex', '"re"', rl); continue;
      }
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1]))) {
      var nl = line;
      while (i < n && /[0-9a-fA-FxXoObBeE._]/.test(src[i])) {
        if ((src[i] === 'e' || src[i] === 'E') && (src[i + 1] === '+' || src[i + 1] === '-')) { i++; continue; }
        i++;
      }
      push('num', '"num"', nl); continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      var il = line, s = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      push('id', src.slice(s, i), il); continue;
    }
    var three = src.substr(i, 3), two = src.substr(i, 2);
    if (three === '===' || three === '!==' || three === '...' || three === '**=' || three === '>>>') { push('punct', three, line); i += 3; continue; }
    if (two === '=>' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' ||
      two === '++' || two === '--' || two === '+=' || two === '-=' || two === '*=' || two === '/=' || two === '%=' ||
      two === '?.' || two === '**' || two === '<<' || two === '>>' || two === '|=' || two === '&=' || two === '^=') {
      push('punct', two, line); i += 2; continue;
    }
    push('punct', c, line); i++;
  }
  return tokens;
}

function checkFile(file) {
  var src = fs.readFileSync(file, 'utf8');
  var tokens = tokenize(src);
  var n = tokens.length;
  var matchOf = new Array(n).fill(-1);
  var stack = [];
  var OP = { '(': ')', '[': ']', '{': '}' };
  for (var i = 0; i < n; i++) {
    var t = tokens[i];
    if (t.type !== 'punct') continue;
    if (OP[t.value]) { stack.push(i); continue; }
    if (t.value === ')' || t.value === ']' || t.value === '}') {
      // 忽略不配对的（正则误判等）
      for (var s = stack.length - 1; s >= 0; s--) {
        var o = tokens[stack[s]];
        if (OP[o.value] === t.value) {
          matchOf[stack[s]] = i; matchOf[i] = stack[s];
          stack.length = s;
          break;
        }
      }
    }
  }

  // 建立作用域：函数体与块
  var scopes = [];
  var root = { start: 0, end: n - 1, parent: null, params: new Set(), vars: new Set(), fn: true };
  scopes.push(root);

  var declIdx = new Set();
  function paramsBetween(a, b) {
    var set = new Set();
    for (var k = a + 1; k < b; k++) {
      if (tokens[k].type === 'id' && tokens[k - 1] && tokens[k - 1].value !== '.') {
        set.add(tokens[k].value);
        declIdx.add(k);
      }
    }
    return set;
  }

  for (var i2 = 0; i2 < n; i2++) {
    var tk = tokens[i2];
    if (tk.type === 'id' && tk.value === 'function') {
      var pOpen = -1, pClose = -1;
      for (var k = i2 + 1; k < n; k++) {
        if (tokens[k].type === 'punct' && tokens[k].value === '(') { pOpen = k; break; }
        if (tokens[k].type === 'punct' && tokens[k].value === '{') { pOpen = -1; break; }
      }
      var bodyOpen = -1;
      if (pOpen >= 0) { pClose = matchOf[pOpen]; bodyOpen = pClose >= 0 ? pClose + 1 : -1; }
      else { bodyOpen = pOpen === -1 ? k : -1; }
      if (bodyOpen >= 0 && tokens[bodyOpen] && tokens[bodyOpen].value === '{') {
        var close = matchOf[bodyOpen];
        if (close > bodyOpen) {
          scopes.push({
            start: bodyOpen, end: close, parent: null, fn: true,
            params: pOpen >= 0 ? paramsBetween(pOpen, pClose) : new Set(), vars: new Set()
          });
        }
      }
    }
  }

  // 分配父作用域
  scopes.sort(function (a, b) { return (a.start - b.start) || (b.end - a.end); });
  for (var x = 0; x < scopes.length; x++) {
    var sc = scopes[x];
    sc.children = [];
    if (sc !== root) {
      var parent = root;
      for (var y = 0; y < x; y++) {
        var cand = scopes[y];
        if (cand === root) continue;
        if (cand.start < sc.start && cand.end > sc.end) {
          if (parent === root || (cand.start > parent.start && cand.end <= parent.end)) parent = cand;
        }
      }
      sc.parent = parent;
      parent.children.push(sc);
    }
  }

  function scopeAt(idx) {
    var best = root;
    for (var i3 = 0; i3 < scopes.length; i3++) {
      var sc = scopes[i3];
      if (idx > sc.start && idx < sc.end) {
        if (best === root || (sc.start > best.start && sc.end <= best.end)) best = sc;
      }
    }
    return best;
  }

  // 收集声明
  for (var i4 = 0; i4 < n; i4++) {
    var t4 = tokens[i4];
    if (t4.type !== 'id') continue;
    if (t4.value === 'var' || t4.value === 'let' || t4.value === 'const') {
      var sc4 = scopeAt(i4);
      var target = sc4;
      if (t4.value === 'var') { while (target.parent) target = target.parent; }
      // 一条 var 可能声明多个名字：var a = f(x), b = y —— 逗号后面的名字也要算声明，
      // 否则 a 被当成参数名、b 被当成未声明，全是误报
      var depth4 = 0;
      var expectName = true;
      for (var k4 = i4 + 1; k4 < n; k4++) {
        var tk4 = tokens[k4];
        if (tk4.type === 'punct') {
          if (tk4.value === '(' || tk4.value === '[' || tk4.value === '{') { depth4++; continue; }
          if (tk4.value === ')' || tk4.value === ']' || tk4.value === '}') {
            if (depth4 === 0) break;
            depth4--;
            continue;
          }
          if (depth4 === 0) {
            if (tk4.value === ',') { expectName = true; continue; }
            if (tk4.value === ';') break;
            if (tk4.value === '=') { expectName = false; continue; }
          }
          continue;
        }
        if (expectName && tk4.type === 'id') {
          target.vars.add(tk4.value);
          declIdx.add(k4);
          expectName = false;
        }
      }
    }
    if (t4.value === 'function' && tokens[i4 + 1] && tokens[i4 + 1].type === 'id') {
      scopeAt(i4).vars.add(tokens[i4 + 1].value);
      declIdx.add(i4 + 1);
    }
    if (t4.value === 'catch' && tokens[i4 + 1] && tokens[i4 + 1].value === '(') {
      var cp = paramsBetween(i4 + 1, matchOf[i4 + 1]);
      var cscope = scopeAt(i4);
      cp.forEach(function (p) { cscope.vars.add(p); });
    }
  }

  function isDeclared(scope, name) {
    var s = scope;
    while (s) {
      if (s.params.has(name) || s.vars.has(name)) return true;
      s = s.parent;
    }
    return false;
  }

  function isProperty(i5) {
    var p = tokens[i5 - 1];
    if (p && p.type === 'punct' && (p.value === '.' || p.value === '?.')) return true;
    return false;
  }
  function isKey(i5) {
    var nx = tokens[i5 + 1], pv = tokens[i5 - 1];
    if (nx && nx.value === ':' && pv && (pv.value === '{' || pv.value === ',')) return true;
    return false;
  }

  // 只关心「只作为某个函数参数出现过」的名字：这类名字在别的回调里被误用时最难发现，
  // 也正是 fetched is not defined 的成因。普通 var/function 名不参与，避免误报。
  var paramOnly = new Set();
  var otherDecl = new Set();
  scopes.forEach(function (sc) {
    sc.params.forEach(function (p) { paramOnly.add(p); });
    sc.vars.forEach(function (v) { otherDecl.add(v); });
  });
  paramOnly.forEach(function (p) { if (otherDecl.has(p)) paramOnly.delete(p); });

  var problems = [];
  for (var i6 = 0; i6 < n; i6++) {
    var t6 = tokens[i6];
    if (t6.type !== 'id') continue;
    if (KEYWORDS.has(t6.value)) continue;
    if (GLOBALS.has(t6.value)) continue;
    if (isProperty(i6) || isKey(i6) || declIdx.has(i6)) continue;
    if (!paramOnly.has(t6.value)) continue;
    var sc6 = scopeAt(i6);
    if (isDeclared(sc6, t6.value)) continue;
    problems.push({ line: t6.line, name: t6.value });
  }
  return problems;
}

var ROOT = path.resolve(__dirname, '../..');

/** 不传参数时扫描全部前端脚本，传了参数就只查指定的几个文件 */
function collectSources() {
  var files = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
      var full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.js$/.test(entry.name)) files.push(full);
    });
  })(path.join(ROOT, 'js'));
  if (fs.existsSync(path.join(ROOT, 'sw.js'))) files.push(path.join(ROOT, 'sw.js'));
  return files;
}

var files = process.argv.slice(2);
if (!files.length) files = collectSources();

var total = 0;
files.forEach(function (f) {
  var problems = checkFile(f);
  if (problems.length) {
    console.log('  --- ' + path.relative(ROOT, f).replace(/\\/g, '/'));
    problems.forEach(function (p) { console.log('    ' + p.line + ': ' + p.name); total++; });
  }
});
if (total) {
  console.log('  疑似未声明标识符 ' + total + ' 处');
  process.exit(1);
}
console.log('  PASS 未发现未声明标识符（' + files.length + ' 个文件）');
process.exit(0);
