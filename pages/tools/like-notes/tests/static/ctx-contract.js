/* 静态检查：app.js 里 ctx 对象导出的能力，是否覆盖 features 用到的每一个 ctx.xxx */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const APP = path.join(ROOT, 'js/app.js');

/** 用大括号配对从 startLine 起切出 `xxx = { ... }` 的完整字面量 */
function sliceObjectLiteral(text, startIndex) {
  let depth = 0;
  let started = false;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

function walk(dir, out) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.js$/.test(entry.name)) out.push(full);
  });
  return out;
}

function main() {
  const appSrc = fs.readFileSync(APP, 'utf8');
  const match = /(^|\n)\s*ctx\s*=\s*\{/.exec(appSrc);
  if (!match) {
    console.error('未找到 ctx 对象字面量（js/app.js）');
    process.exit(1);
  }
  const startIndex = match.index + match[0].length - 1;
  const literal = sliceObjectLiteral(appSrc, startIndex);
  if (!literal) {
    console.error('ctx 对象括号不配对');
    process.exit(1);
  }
  const keys = new Set();
  literal.replace(/(?:^|[\s{,])([A-Za-z_$][\w$]*)\s*:/g, (all, name) => {
    keys.add(name);
    return all;
  });

  const used = new Map();
  walk(path.join(ROOT, 'js'), []).forEach(file => {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    if (rel === 'js/app.js') return;
    const src = fs.readFileSync(file, 'utf8');
    (src.match(/ctx\.([A-Za-z_$][\w$]*)/g) || []).forEach(hit => {
      const name = hit.slice(4);
      if (!used.has(name)) used.set(name, new Set());
      used.get(name).add(rel);
    });
  });

  // 这些是后面通过 Object.defineProperty 或其他方式挂上去的，不在字面量里
  const dynamic = new Set(['store', 'client', 'folders', 'editor', 'images', 'explorer', 'settingsPanel', 'binding']);
  // 局部变量恰好也叫 ctx 的地方（例如 canvas 2d context），不是契约问题
  const localNames = new Set(['drawImage', 'fillRect', 'fillStyle', 'getImageData', 'canvas', 'clearRect',
    'strokeStyle', 'font', 'fillText', 'measureText', 'lineWidth', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'arc', 'save', 'restore', 'translate', 'rotate', 'scale']);

  const missing = [];
  used.forEach((files, name) => {
    if (keys.has(name) || dynamic.has(name) || localNames.has(name)) return;
    missing.push({ name, files: Array.from(files).sort() });
  });

  console.log('  ctx 静态导出 ' + keys.size + ' 项，features 引用 ' + used.size + ' 项');
  if (missing.length) {
    missing.forEach(item => console.log('  缺失: ctx.' + item.name + ' ← ' + item.files.join(', ')));
    process.exit(1);
  }
  console.log('  PASS ctx 契约完整');
  process.exit(0);
}

main();
