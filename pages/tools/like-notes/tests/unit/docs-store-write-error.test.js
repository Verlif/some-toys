/* 本地桩验证：写盘失败时 DocsStore 会通知上层（onWriteError），而不是只打一行日志 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const STORE = fs.readFileSync(path.join(ROOT, 'js/docs-store.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function quotaError() {
  const e = new Error('storage full');
  e.name = 'QuotaExceededError';
  e.quota = true;
  return e;
}

function sandboxWith(storage) {
  const sb = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Promise: Promise,
    Map: Map,
    Date: Date,
    JSON: JSON,
    Object: Object,
    Array: Array,
    Number: Number,
    String: String,
    Error: Error,
    isFinite: isFinite
  };
  sb.window = sb;
  sb.global = sb;
  sb.self = sb;
  sb.App = { Storage: storage };
  vm.createContext(sb);
  vm.runInContext(STORE, sb, { filename: 'js/docs-store.js' });
  return sb;
}

const memory = new Map();
function memoryStorage(overrides) {
  const base = {
    init: () => Promise.resolve(true),
    getAll: name => Promise.resolve(Array.from(memory.entries())
      .filter(([key]) => key.startsWith(name + '/'))
      .map(([, value]) => value)),
    get: (name, key) => Promise.resolve(memory.get(name + '/' + key) || null),
    put: (name, key, value) => { memory.set(name + '/' + key, value); return Promise.resolve(); },
    putMany: entries => Promise.resolve(),
    del: (name, key) => { memory.delete(name + '/' + key); return Promise.resolve(); },
    scan: () => Promise.resolve(0),
    kvGet: () => Promise.resolve(null),
    kvPut: () => Promise.resolve(),
    backend: () => 'indexeddb'
  };
  return Object.assign(base, overrides);
}

(async function main() {
  const store = sandboxWith(memoryStorage());
  const dataset = new store.DocsStore({ onChange: function () {} });
  await dataset.ready;

  console.log('\n[1] 正常保存不会触发错误回调');
  let errors = [];
  dataset.onWriteError = function (err) { errors.push(err); };
  dataset.upsert('ok.md', { title: 'ok', body: '正确内容' });
  await new Promise(r => setTimeout(r, 20));
  check(errors.length === 0, '成功写入时不打扰用户');
  const body = await dataset.getBody('ok.md');
  check(body === '正确内容', '正文能读回');

  console.log('\n[2] 写入失败 → onWriteError 收到原始错误');
  const failing = sandboxWith(memoryStorage({
    putMany: () => Promise.reject(quotaError()),
    put: () => Promise.reject(quotaError())
  }));
  const dataset2 = new failing.DocsStore({ onChange: function () {} });
  await dataset2.ready;
  let caught = [];
  dataset2.onWriteError = function (err) { caught.push(err); };
  dataset2.upsert('full.md', { title: 'full', body: '写不进去' });
  await new Promise(r => setTimeout(r, 30));
  check(caught.length >= 1, '上层收到了失败通知');
  check(caught[0] && caught[0].quota === true, '错误对象带着 quota 标记，便于区分是空间满了');

  console.log('\n[3] 回调自己抛错不会拖垮写队列');
  const sb3 = sandboxWith(memoryStorage());
  const dataset3 = new sb3.DocsStore({ onChange: function () {} });
  await dataset3.ready;
  dataset3.onWriteError = function () { throw new Error('提示失败'); };
  dataset3.upsert('x.md', { title: 'x', body: 'body' });
  await new Promise(r => setTimeout(r, 20));
  const list3 = dataset3.list();
  check(list3.some(d => d.path === 'x.md'), '回调抛错之后仍然能继续写入并列出');

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('测试自身异常：', e);
  process.exit(1);
});
