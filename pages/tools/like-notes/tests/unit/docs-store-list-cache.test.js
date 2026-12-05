/* 回归：构造函数加载数据后必须让 list() 缓存失效 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/docs-store.js'), 'utf8');

let pass = 0, fail = 0;
const check = (cond, label, extra) => {
  if (cond) { pass++; console.log('  PASS ' + label + (extra ? ' → ' + extra : '')); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
};

const docs = [
  { path: 'README.md', title: 'README', tags: [], updatedAt: 1, deviceId: 'd', sha: 'a1', deleted: false },
  { path: '有用的/可以的.md', title: '可以的', tags: [], updatedAt: 2, deviceId: 'd', sha: 'a2', deleted: false },
  { path: '有用的/备份/可以的.md', title: '备份', tags: [], updatedAt: 3, deviceId: 'd', sha: 'a3', deleted: false }
];

const Storage = {
  init: () => Promise.resolve(),
  getAll: (store) => Promise.resolve(store === 'docs' ? docs.map((d) => Object.assign({}, d)) : []),
  kvGet: () => Promise.resolve(null),
  kvPut: () => Promise.resolve(),
  putMany: () => Promise.resolve(),
  del: () => Promise.resolve(),
  scan: () => Promise.resolve()
};

const sandbox = {
  console, Promise, Math, Date, JSON, Object, Array, String, Number, Uint8Array,
  setTimeout, clearTimeout,
  App: { Storage: Storage }
};
sandbox.window = sandbox; sandbox.self = sandbox; sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'js/docs-store.js' });

(async () => {
  const store = new sandbox.DocsStore({});
  // 模拟真实时序：数据还没加载完，界面已经渲染过一次列表
  const before = store.list();
  check(before.length === 0, '加载前 list() 为空（模拟首帧渲染）');

  await store.ready;

  const after = store.list();
  check(after.length === 3, '加载后 list() 返回全部文档', '实际 ' + after.length + ' 篇');
  check(after.map((d) => d.path).sort().join(',') === docs.map((d) => d.path).sort().join(','), '路径完整且顺序无关');
  check(Object.keys(store.docs).length === 3, 'store.docs 内存表已填充');

  // 再渲染一次也不该回退
  check(store.list().length === 3, '重复调用 list() 结果稳定');

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})();
