/* 本地桩验证：存储写满时能被识别出来（err.quota），而不是静默失败 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/idb.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function quotaError() {
  const e = new Error('The quota has been exceeded.');
  e.name = 'QuotaExceededError';
  Object.defineProperty(e, 'code', { value: 22, enumerable: true });
  return e;
}

function emptyLocalStorage() {
  const map = new Map();
  return {
    __set: (k, v) => map.set(k, String(v)),
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] || null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

/* 假 IndexedDB：open 正常，但任何写事务都因配额不足中止 */
function fakeQuotaIdb() {
  const stores = ['docs', 'docBodies', 'pending', 'folders', 'kv', 'apiCache',
    'assets', 'assetBlobs', 'assetPending', 'assetDeletes'];
  function makeRequest(result) {
    const req = { result: result, onsuccess: null, onerror: null, error: null };
    setTimeout(function () { if (req.onsuccess) req.onsuccess(); }, 0);
    return req;
  }
  function makeTransaction(storeName) {
    const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
    tx.objectStore = function () {
      return {
        put: function () {
          setTimeout(function () {
            // 只让 docs 仓库写不进去：init 阶段的迁移标记仍要能写，否则测不到目标分支
            if (storeName === 'docs') {
              tx.error = quotaError();
              if (tx.onerror) tx.onerror();
            } else if (tx.oncomplete) {
              tx.oncomplete();
            }
          }, 0);
          return { onsuccess: null, onerror: null };
        },
        get: function () { return makeRequest(undefined); },
        getAll: function () { return makeRequest([]); },
        delete: function () { setTimeout(function () { if (tx.oncomplete) tx.oncomplete(); }, 0); return {}; },
        openCursor: function () { return makeRequest(null); }
      };
    };
    return tx;
  }
  const db = {
    objectStoreNames: { contains: name => stores.indexOf(name) >= 0 },
    transaction: function (name) { return makeTransaction(name); },
    close: function () {}
  };
  return {
    open: function () {
      const req = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      setTimeout(function () { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    }
  };
}

function sandboxWith(overrides) {
  const sb = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Map: Map,
    Promise: Promise,
    JSON: JSON,
    Object: Object,
    Array: Array,
    Number: Number,
    String: String,
    Error: Error,
    isFinite: isFinite,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent
  };
  Object.assign(sb, overrides);
  sb.window = sb;
  sb.global = sb;
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(SRC, sb, { filename: 'js/idb.js' });
  return sb;
}

(async function main() {
  console.log('\n[1] IndexedDB 写事务因配额中止 → err.quota 为真');
  {
    const sb = sandboxWith({
      indexedDB: fakeQuotaIdb(),
      localStorage: emptyLocalStorage()
    });
    await sb.App.Storage.init();
    check(sb.App.Storage.backend() === 'indexeddb', '后端仍是 indexeddb');
    let caught = null;
    try {
      await sb.App.Storage.put('docs', 'big.md', { path: 'big.md', body: 'x' });
    } catch (e) { caught = e; }
    check(!!caught, '写入会 reject，而不是假装成功');
    check(caught && caught.quota === true, 'err.quota 标记为真');
    check(caught && caught.name === 'QuotaExceededError', '原始错误类型保留给上层判断');
  }

  console.log('\n[2] 批量写入同样识别配额错误');
  {
    const sb = sandboxWith({
      indexedDB: fakeQuotaIdb(),
      localStorage: emptyLocalStorage()
    });
    await sb.App.Storage.init();
    let caught = null;
    try {
      await sb.App.Storage.putMany('docs', [
        { key: 'a.md', value: { path: 'a.md' } },
        { key: 'b.md', value: { path: 'b.md' } }
      ]);
    } catch (e) { caught = e; }
    check(caught && caught.quota === true, 'putMany 的拒绝也带 quota 标记');
  }

  console.log('\n[3] 降级到 localStorage 且容量不足 → 整体 reject');
  {
    const storage = emptyLocalStorage();
    // 只让 docs 仓库的键写不进去，init 阶段的迁移标记仍可写
    storage.setItem = function (k, v) {
      if (String(k).indexOf(':docs:') >= 0) throw quotaError();
      this.__set(k, v);
    };
    const sb = sandboxWith({ indexedDB: undefined, localStorage: storage });
    await sb.App.Storage.init();
    check(sb.App.Storage.backend() === 'localstorage', '没有 IndexedDB 时降级为 localstorage');
    let caught = null;
    try {
      await sb.App.Storage.putMany('docs', [
        { key: 'a.md', value: { path: 'a.md' } },
        { key: 'b.md', value: { path: 'b.md' } }
      ]);
    } catch (e) { caught = e; }
    check(!!caught, 'localStorage 写不进去时不返回成功');
    check(caught && caught.quota === true, '降级后端也标记 quota');
    check(caught && /容量不足/.test(caught.message), '错误信息说明了原因');
  }

  console.log('\n[4] 正常写入不受影响');
  {
    const storage = emptyLocalStorage();
    const sb = sandboxWith({ indexedDB: undefined, localStorage: storage });
    await sb.App.Storage.init();
    await sb.App.Storage.put('docs', 'ok.md', { path: 'ok.md', body: 'hi' });
    const back = await sb.App.Storage.get('docs', 'ok.md');
    check(back && back.path === 'ok.md', '写入后能读回同一条记录');
  }

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('测试自身异常：', e);
  process.exit(1);
});
