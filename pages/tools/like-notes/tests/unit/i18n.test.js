/* 本地桩验证：三语字典对齐、占位符一致，且代码里用到的键都存在 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const I18N = path.join(ROOT, 'js/i18n.js');

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

/** 从 startIndex 处的 `{` 起，按括号配对切出完整对象字面量 */
function sliceObject(text, startIndex) {
  let depth = 0, started = false, quote = null;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

/** 解析出 { 'zh-CN': { key: value }, ... } */
function parseDictionaries(source) {
  const at = source.indexOf('var dictionaries');
  if (at < 0) throw new Error('未找到 dictionaries 定义');
  const braceAt = source.indexOf('{', at);
  const literal = sliceObject(source, braceAt);
  if (!literal) throw new Error('dictionaries 括号不配对');

  const result = {};
  // 语言键有的带引号（'zh-CN'）有的不带（en），两种都要认
  // 语言块顶格写在新的一行（4 空格缩进），避免把文案里的「error: {msg}」当成语言块
  const langRe = /^ {4}(?:'([\w-]+)'|([A-Za-z][\w-]*))\s*:\s*\{\s*$/gm;
  let m;
  while ((m = langRe.exec(literal))) {
    const open = literal.indexOf('{', m.index);
    const block = sliceObject(literal, open);
    const dict = {};
    const pairRe = /'([A-Za-z][\w.]*)'\s*:\s*'((?:[^'\\]|\\.)*)'/g;
    let p;
    while ((p = pairRe.exec(block))) {
      dict[p[1]] = p[2].replace(/\\'/g, "'");
    }
    result[m[1] || m[2]] = dict;
  }
  return result;
}

function placeholders(value) {
  return (String(value).match(/\{([A-Za-z_$][\w$]*)\}/g) || []).sort();
}

function walk(dir, out) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.js$/.test(entry.name)) out.push(full);
  });
  return out;
}

const source = fs.readFileSync(I18N, 'utf8');
const dicts = parseDictionaries(source);
const locales = Object.keys(dicts);

console.log('\n[1] 三种语言都在，且键集合一致');
check(locales.length === 3, '解析出 3 个语言块', locales.join(','));
const base = locales[0] || 'zh-CN';
const baseKeys = Object.keys(dicts[base] || {});
check(baseKeys.length > 300, '基础语言键数合理（' + baseKeys.length + '）');
locales.slice(1).forEach(code => {
  const keys = Object.keys(dicts[code] || {});
  const missing = baseKeys.filter(k => !(k in dicts[code]));
  const extra = keys.filter(k => !(k in dicts[base]));
  check(missing.length === 0, code + ' 不缺键', missing.slice(0, 5).join(','));
  check(extra.length === 0, code + ' 没有多余键', extra.slice(0, 5).join(','));
});

console.log('\n[2] 同一个键的占位符在各语言里一致');
let placeholderIssues = [];
baseKeys.forEach(key => {
  const want = placeholders(dicts[base][key]).join(',');
  locales.slice(1).forEach(code => {
    if (!(key in dicts[code])) return;
    const got = placeholders(dicts[code][key]).join(',');
    if (got !== want) placeholderIssues.push(code + ':' + key + ' 期望[' + want + '] 实际[' + got + ']');
  });
});
check(placeholderIssues.length === 0, '占位符没有错位', placeholderIssues.slice(0, 5).join(' | '));

console.log('\n[3] index.html 里 data-i18n 引用的键都存在');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const htmlKeys = new Set();
(html.match(/data-i18n(?:-placeholder|-title)?="([^"]+)"/g) || []).forEach(attr => {
  const value = attr.replace(/^data-i18n(?:-placeholder|-title)?="/, '').replace(/"$/, '');
  htmlKeys.add(value);
});
const missingHtml = Array.from(htmlKeys).filter(k => !(k in dicts[base]));
check(htmlKeys.size > 0, 'index.html 中找出 ' + htmlKeys.size + ' 个文案键');
check(missingHtml.length === 0, '没有指向不存在键的 data-i18n', missingHtml.slice(0, 5).join(','));

console.log('\n[4] JS 里 t(\'key\') 用到的键都存在');
const usedKeys = new Set();
walk(path.join(ROOT, 'js'), []).forEach(file => {
  if (file.endsWith('i18n.js')) return;
  const src = fs.readFileSync(file, 'utf8');
  const re = /\bt\(\s*'([a-z][\w.]+)'/g;
  let m;
  while ((m = re.exec(src))) {
    // 形如 t('doc.status.' + x) 的是动态拼接，只校验固定部分之外的完整键
    if (!/\.$/.test(m[1])) usedKeys.add(m[1]);
  }
});
const missingUsed = Array.from(usedKeys).filter(k => !(k in dicts[base]));
check(usedKeys.size > 100, '静态引用到 ' + usedKeys.size + ' 个键');
check(missingUsed.length === 0, '没有引用不存在的键', missingUsed.slice(0, 8).join(','));

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);
