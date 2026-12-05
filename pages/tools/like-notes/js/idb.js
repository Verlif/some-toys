/**
 * Storage - IndexedDB 存储层（零依赖）
 *
 * 数据库 docs-kb，版本 4，对象仓库：
 *   docs         keyPath=path   文档元数据（标题/标签/时间/sha/冲突，不含正文）
 *   docBodies    keyPath=path   文档正文（按需读取，避免启动时全量进内存）
 *   pending      keyPath=path   待同步队列
 *   folders      keyPath=path   文件夹占位
 *   kv           keyPath=key    设置、绑定、tree、deviceId 等单值
 *   apiCache     keyPath=key    GitHub GET 响应缓存
 *   assets       keyPath=path   本地资源元数据（mime/size，不含二进制）
 *   assetBlobs   keyPath=path   本地资源二进制
 *   assetPending keyPath=path   待上传到 GitHub 的资源路径队列
 *   assetDeletes keyPath=path   待删除的远端资源路径队列
 *
 * v3 → v4 升级会把 docs.body 搬到 docBodies、assets.bytes 搬到 assetBlobs，
 * 让「列目录 / 启动」只读元数据，万级文档时内存占用与首屏时间都可控。
 *
 * 首次启动会把旧版 localStorage 数据迁移到 IndexedDB 并清除旧键。
 * 若浏览器禁用 IndexedDB（例如某些 file:// 环境），自动降级为
 * localStorage 的异步兼容层，功能不受影响。
 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  var DB_NAME = 'docs-kb';
  var DB_VERSION = 4;
  var STORES = {
    docs: 'path',
    docBodies: 'path',
    pending: 'path',
    folders: 'path',
    kv: 'key',
    apiCache: 'key',
    assets: 'path',
    assetBlobs: 'path',
    assetPending: 'path',
    assetDeletes: 'path'
  };
  var LEGACY = {
    docs: 'docs-kb:docs',
    pending: 'docs-kb:pending',
    tree: 'docs-kb:tree',
    settings: 'docs-kb:settings',
    binding: 'docs-kb:binding',
    lastSync: 'docs-kb:lastSync',
    pinned: 'docs-kb:pinnedTabs',
    device: 'docs-kb:device',
    locale: 'docs-kb:locale',
    apiCache: 'docs-kb:api-cache'
  };
  var FALLBACK_PREFIX = 'docs-kb:idb:';
  var LEGACY_BINDING = 'config-sync:github-binding';

  var db = null;
  var backend = 'indexeddb';
  var initPromise = null;

  function ls() {
    try { return global.localStorage || null; } catch (e) { return null; }
  }

  function idbAvailable() {
    try { return !!(global.indexedDB && global.indexedDB.open); } catch (e) { return false; }
  }

  function openDatabase() {
    return new Promise(function (resolve, reject) {
      if (!idbAvailable()) { reject(new Error('IndexedDB unavailable')); return; }
      var request;
      try { request = global.indexedDB.open(DB_NAME, DB_VERSION); }
      catch (e) { reject(e); return; }
      request.onupgradeneeded = function (event) {
        var database = request.result;
        var transaction = request.transaction;
        var from = event.oldVersion || 0;
        Object.keys(STORES).forEach(function (name) {
          if (!database.objectStoreNames.contains(name)) {
            database.createObjectStore(name, { keyPath: STORES[name] });
          }
        });
        // v3 → v4：把正文与二进制从元数据记录里拆出去，老用户升级后不丢内容
        if (from > 0 && from < 4 && transaction) {
          splitBodiesAndBlobs(transaction);
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB open failed')); };
      request.onblocked = function () { reject(new Error('IndexedDB blocked')); };
    });
  }

  /**
   * 把 data: URL 解成 Uint8Array；解不出来返回 null。
   * 只用于 v4 迁移，迁移后存储里不再保留 dataUrl。
   */
  function decodeDataUrl(dataUrl) {
    try {
      if (typeof dataUrl !== 'string') return null;
      var comma = dataUrl.indexOf(',');
      if (comma < 0 || dataUrl.indexOf('base64') < 0) return null;
      var binary = global.atob(dataUrl.slice(comma + 1));
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch (e) {
      return null;
    }
  }

  /**
   * 在升级事务里完成 docs.body → docBodies、assets.bytes → assetBlobs 的搬迁。
   * 迁移完成后元数据记录不再带正文，读取侧据此可以只加载元数据。
   */
  function splitBodiesAndBlobs(transaction) {
    try {
      var docsStore = transaction.objectStore('docs');
      var bodiesStore = transaction.objectStore('docBodies');
      var docsCursor = docsStore.openCursor();
      docsCursor.onsuccess = function () {
        var cursor = docsCursor.result;
        if (!cursor) return;
        var record = cursor.value;
        if (record && typeof record === 'object' && Object.prototype.hasOwnProperty.call(record, 'body')) {
          var path = record.path;
          var body = record.body;
          if (path) {
            bodiesStore.put({ path: path, body: body == null ? '' : String(body), updatedAt: record.updatedAt || 0 });
          }
          delete record.body;
          cursor.update(record);
        }
        cursor.continue();
      };

      var assetsStore = transaction.objectStore('assets');
      var blobsStore = transaction.objectStore('assetBlobs');
      var assetsCursor = assetsStore.openCursor();
      assetsCursor.onsuccess = function () {
        var cursor = assetsCursor.result;
        if (!cursor) return;
        var record = cursor.value;
        if (record && typeof record === 'object' &&
            (record.bytes || record.dataUrl)) {
          var path = record.path;
          // 老记录多数同时存了 bytes 与 dataUrl；万一只有 dataUrl（历史导入路径），
          // 这里就地解码成 bytes，避免迁移后把唯一的一份二进制删掉
          var bytes = record.bytes || decodeDataUrl(record.dataUrl);
          if (path && bytes) blobsStore.put({ path: path, bytes: bytes });
          if (record.dataUrl) delete record.dataUrl;
          if (record.bytes) delete record.bytes;
          record.hasBlob = !!(path && bytes);
          cursor.update(record);
        }
        cursor.continue();
      };
    } catch (e) {
      // 升级期间任何异常都不应让整个数据库打不开：老记录仍在，读取侧做了兼容回退
      if (global.console) console.warn('[Storage] v4 迁移失败，保留旧结构:', e && e.message);
    }
  }

  function requestPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB request failed')); };
    });
  }

  function transactionPromise(transaction) {
    return new Promise(function (resolve, reject) {
      transaction.oncomplete = function () { resolve(); };
      transaction.onerror = function () { reject(tagQuota(transaction.error || new Error('IndexedDB transaction failed'))); };
      transaction.onabort = function () { reject(tagQuota(transaction.error || new Error('IndexedDB transaction aborted'))); };
    });
  }

  /**
   * 标记「空间写满」。DOMException 的 code 是只读的，不能直接改，
   * 所以挂在 quota 上，由上层判断 err.quota 决定提示文案。
   */
  function tagQuota(err) {
    if (!err) return err;
    var name = String(err.name || '');
    var quota = name === 'QuotaExceededError' ||
      name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      Number(err.code) === 22;
    if (quota) {
      try { err.quota = true; } catch (e) { /* 冻结对象就退化成按名字判断 */ }
    }
    return err;
  }

  function fallbackKey(store, key) {
    return FALLBACK_PREFIX + store + ':' + encodeURIComponent(String(key));
  }

  function fallbackPrefix(store) { return FALLBACK_PREFIX + store + ':'; }

  function fallbackGetAll(store) {
    var storage = ls();
    var result = [];
    if (!storage) return result;
    var prefix = fallbackPrefix(store);
    for (var i = 0; i < storage.length; i++) {
      var key = storage.key(i);
      if (!key || key.indexOf(prefix) !== 0) continue;
      var raw = storage.getItem(key);
      if (!raw) continue;
      try { result.push(JSON.parse(raw)); } catch (e) { /* 跳过损坏记录 */ }
    }
    return result;
  }

  var Storage = {
    /** 打开数据库、选择后端并完成旧数据迁移；可重复调用，返回同一个 Promise */
    init: function () {
      if (!initPromise) {
        initPromise = openDatabase().then(function (database) {
          db = database;
          backend = 'indexeddb';
          db.onversionchange = function () { db.close(); db = null; initPromise = null; };
        }).catch(function () {
          backend = 'localstorage';
        }).then(function () {
          return Storage.migrateLegacy();
        }).then(function () { return true; });
      }
      return initPromise;
    },

    backend: function () { return backend; },

    /** kv 仓库里的标量值以 { key, value } 包装，读取时统一拆包 */
    kvGet: function (key) {
      return Storage.get('kv', key).then(function (record) {
        if (!record || typeof record !== 'object') return record;
        var keys = Object.keys(record);
        if (keys.length === 2 && Object.prototype.hasOwnProperty.call(record, 'value')) return record.value;
        return record;
      });
    },

    kvPut: function (key, value) {
      var record = value;
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        record = { key: key, value: value };
      }
      return Storage.put('kv', key, record);
    },

    get: function (store, key) {
      if (!STORES[store]) return Promise.resolve(null);
      if (backend === 'indexeddb' && db) {
        try {
          return requestPromise(db.transaction(store, 'readonly').objectStore(store).get(key))
            .then(function (value) { return value === undefined ? null : value; });
        } catch (e) { return Promise.resolve(null); }
      }
      var raw = ls() && ls().getItem(fallbackKey(store, key));
      if (!raw) return Promise.resolve(null);
      try { return Promise.resolve(JSON.parse(raw)); } catch (e) { return Promise.resolve(null); }
    },

    getAll: function (store) {
      if (!STORES[store]) return Promise.resolve([]);
      if (backend === 'indexeddb' && db) {
        return new Promise(function (resolve, reject) {
          var result = [];
          var transaction;
          try { transaction = db.transaction(store, 'readonly'); }
          catch (e) { reject(e); return; }
          var request = transaction.objectStore(store).openCursor();
          request.onsuccess = function () {
            var cursor = request.result;
            if (cursor) { result.push(cursor.value); cursor.continue(); }
          };
          request.onerror = function () { reject(request.error || new Error('IndexedDB cursor failed')); };
          transaction.oncomplete = function () { resolve(result); };
        });
      }
      return Promise.resolve(fallbackGetAll(store));
    },

    /** 流式扫描：不把整表堆进内存，逐条回调（用于全文搜索这类大表遍历） */
    scan: function (store, onRecord) {
      if (!STORES[store]) return Promise.resolve(0);
      if (backend === 'indexeddb' && db) {
        return new Promise(function (resolve, reject) {
          var count = 0;
          var transaction;
          try { transaction = db.transaction(store, 'readonly'); }
          catch (e) { reject(e); return; }
          var request = transaction.objectStore(store).openCursor();
          request.onsuccess = function () {
            var cursor = request.result;
            if (!cursor) return;
            count++;
            var keep = true;
            try { keep = onRecord(cursor.value) !== false; } catch (e) { /* 单条异常不中断扫描 */ }
            // onRecord 返回 false 表示调用方已不需要后续数据（例如用户改了关键字），提前收工
            if (keep) cursor.continue();
          };
          request.onerror = function () { reject(request.error || new Error('IndexedDB cursor failed')); };
          transaction.oncomplete = function () { resolve(count); };
        });
      }
      var list = fallbackGetAll(store);
      list.forEach(function (record) {
        try { onRecord(record); } catch (e) { /* ignore */ }
      });
      return Promise.resolve(list.length);
    },

    put: function (store, key, value) {
      return Storage.putMany(store, [{ key: key, value: value }]);
    },

    /** entries: [{ key, value }]，同仓库一次事务写入 */
    putMany: function (store, entries) {
      if (!STORES[store] || !entries || !entries.length) return Promise.resolve();
      if (backend === 'indexeddb' && db) {
        return new Promise(function (resolve, reject) {
          var transaction;
          try { transaction = db.transaction(store, 'readwrite'); }
          catch (e) { reject(e); return; }
          var objectStore = transaction.objectStore(store);
          entries.forEach(function (entry) {
            var record = entry.value;
            if (!record || typeof record !== 'object') {
              record = {};
              record[STORES[store]] = entry.key;
              record.value = entry.value;
            } else if (record[STORES[store]] === undefined) {
              // 避免破坏调用方对象：只补 keyPath 字段
              record[STORES[store]] = entry.key;
            }
            objectStore.put(record);
          });
          transaction.oncomplete = function () { resolve(); };
          transaction.onerror = function () { reject(tagQuota(transaction.error || new Error('IndexedDB write failed'))); };
          transaction.onabort = function () { reject(tagQuota(transaction.error || new Error('IndexedDB write aborted'))); };
        });
      }
      var storage = ls();
      if (!storage) return Promise.resolve();
      var failed = null;
      entries.forEach(function (entry) {
        var record = entry.value;
        if (!record || typeof record !== 'object') {
          record = {}; record[STORES[store]] = entry.key; record.value = entry.value;
        } else if (record[STORES[store]] === undefined) {
          record = Object.assign({}, record);
          record[STORES[store]] = entry.key;
        }
        try { storage.setItem(fallbackKey(store, entry.key), JSON.stringify(record)); }
        catch (e) {
          // 降级后端容量只有 ~5MB：记下第一条失败，循环结束后整体 reject，
          // 让上层能提示用户，而不是写了一半又装作成功。
          if (!failed) failed = e;
        }
      });
      if (failed) {
        if (global.console) console.warn('[Storage] localStorage 写入失败（可能容量不足）：' + store);
        var quotaErr = new Error('localStorage 容量不足，' + store + ' 写入失败');
        quotaErr.quota = true;
        quotaErr.cause = failed;
        return Promise.reject(quotaErr);
      }
      return Promise.resolve();
    },

    del: function (store, key) {
      if (!STORES[store]) return Promise.resolve();
      if (backend === 'indexeddb' && db) {
        return new Promise(function (resolve, reject) {
          var transaction;
          try { transaction = db.transaction(store, 'readwrite'); }
          catch (e) { reject(e); return; }
          transaction.objectStore(store).delete(key);
          transaction.oncomplete = function () { resolve(); };
          transaction.onerror = function () { reject(transaction.error || new Error('IndexedDB delete failed')); };
        });
      }
      var storage = ls();
      if (storage) storage.removeItem(fallbackKey(store, key));
      return Promise.resolve();
    },

    clear: function (store) {
      if (!STORES[store]) return Promise.resolve();
      if (backend === 'indexeddb' && db) {
        return new Promise(function (resolve, reject) {
          var transaction;
          try { transaction = db.transaction(store, 'readwrite'); }
          catch (e) { reject(e); return; }
          transaction.objectStore(store).clear();
          transaction.oncomplete = function () { resolve(); };
          transaction.onerror = function () { reject(transaction.error || new Error('IndexedDB clear failed')); };
        });
      }
      var storage = ls();
      if (!storage) return Promise.resolve();
      var prefix = fallbackPrefix(store);
      var keys = [];
      for (var i = 0; i < storage.length; i++) {
        var key = storage.key(i);
        if (key && key.indexOf(prefix) === 0) keys.push(key);
      }
      keys.forEach(function (key) { storage.removeItem(key); });
      return Promise.resolve();
    },

    /** 旧版 localStorage → IndexedDB 一次性迁移 */
    migrateLegacy: function () {
      var storage = ls();
      if (!storage) return Promise.resolve(0);
      var done = null;
      try { done = JSON.parse(storage.getItem(LEGACY.done) || 'null'); } catch (e) { done = null; }
      if (done) return Promise.resolve(0);

      var chain = Promise.resolve();
      var count = 0;

      function legacyJSON(key) {
        try { var raw = storage.getItem(key); return raw ? JSON.parse(raw) : null; }
        catch (e) { return null; }
      }
      function queue(store, entries) {
        if (!entries.length) return;
        count += entries.length;
        chain = chain.then(function () { return Storage.putMany(store, entries); })
          .catch(function () { /* 单批失败不阻断其他数据 */ });
      }

      var docs = legacyJSON(LEGACY.docs);
      if (docs && typeof docs === 'object') {
        var metaEntries = [];
        var bodyEntries = [];
        Object.keys(docs).forEach(function (path) {
          var doc = docs[path] || {};
          if (!doc.path) doc.path = path;
          if (Object.prototype.hasOwnProperty.call(doc, 'body')) {
            bodyEntries.push({ key: path, value: { path: path, body: doc.body == null ? '' : String(doc.body), updatedAt: doc.updatedAt || 0 } });
            delete doc.body;
          }
          metaEntries.push({ key: path, value: doc });
        });
        queue('docs', metaEntries);
        queue('docBodies', bodyEntries);
      }
      var pending = legacyJSON(LEGACY.pending);
      if (pending && typeof pending === 'object') {
        queue('pending', Object.keys(pending).map(function (path) {
          var item = pending[path] || {};
          if (!item.path) item.path = path;
          return { key: path, value: item };
        }));
      }
      var folders = legacyJSON(LEGACY.folders);
      if (Array.isArray(folders)) {
        queue('folders', folders.filter(Boolean).map(function (path) {
          return { key: path, value: { path: path } };
        }));
      }
      var tree = legacyJSON(LEGACY.tree);
      if (tree && typeof tree === 'object') queue('kv', [{ key: 'tree', value: tree }]);
      ['settings', 'binding', 'lastSync', 'pinned', 'device', 'locale'].forEach(function (name) {
        var value = legacyJSON(LEGACY[name]);
        if (value !== null && value !== undefined) {
          count++;
          chain = chain.then(function () { return Storage.kvPut(name, value); })
            .catch(function () { /* 忽略单条失败 */ });
        }
      });
      var apiCache = legacyJSON(LEGACY.apiCache);
      if (apiCache && typeof apiCache === 'object') {
        queue('apiCache', Object.keys(apiCache).map(function (key) {
          var item = apiCache[key] || {};
          if (!item.key) item.key = key;
          return { key: key, value: item };
        }));
      }
      // 兼容旧版 config-sync demo：未绑定过时把它转成 binding
      if (!legacyJSON(LEGACY.binding)) {
        var oldBinding = legacyJSON(LEGACY_BINDING);
        if (oldBinding && oldBinding.repo) {
          var parts = String(oldBinding.repo).split('/');
          queue('kv', [{ key: 'binding', value: {
            token: oldBinding.token || '', owner: parts[0] || '', repo: parts[1] || '',
            branch: oldBinding.branch || 'main', rootDir: oldBinding.path || 'docs', remember: true
          } }]);
        }
      }

      return chain.then(function () {
        return Storage.put('kv', 'migrationDone', Date.now());
      }).then(function () {
        Object.keys(LEGACY).forEach(function (name) {
          if (name === 'done') return;
          try { storage.removeItem(LEGACY[name]); } catch (e) { /* 忽略 */ }
        });
        return count;
      });
    }
  };

  LEGACY.done = 'docs-kb:migrationDone';
  App.Storage = Storage;
})(window);
