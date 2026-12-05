/**
 * DocsStore - 文档知识库的本地数据层（IndexedDB）
 *
 * 每篇文档在仓库里是一个 Markdown 文件，头部 frontmatter 保存标题、标签、时间戳和设备号。
 * 本地全量缓存、待同步队列与 Tree 快照落在 IndexedDB；冲突按 LWW
 * （updatedAt，deviceId 决胜）处理。所有写操作在内存中立即生效，后台串行落盘。
 *
 * 正文与元数据分开存放：docs 表只存标题/标签/时间/sha，正文在 docBodies 表，
 * 打开文档时才按需载入并进入有上限的 LRU 缓存，万级文档时启动内存占用不再随篇数线性增长。
 */
(function (global) {
  'use strict';

  var Storage = global.App && global.App.Storage;

  /** 正文内存缓存上限：只保留最近打开的若干篇，避免长尾文档常驻内存 */
  var BODY_CACHE_LIMIT = 40;

  function now() {
    return Date.now();
  }

  function randomId() {
    return 'dev-' + Math.random().toString(36).slice(2, 10);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /** 解析 frontmatter：--- 包裹的 title / tags / updatedAt / deviceId */
  function parse(text) {
    var src = String(text == null ? '' : text);
    var result = { title: '', tags: [], updatedAt: 0, deviceId: '', body: src };
    var match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
    if (!match) return result;
    result.body = src.slice(match[0].length);
    match[1].split(/\r?\n/).forEach(function (line) {
      var idx = line.indexOf(':');
      if (idx < 0) return;
      var key = line.slice(0, idx).trim();
      var value = line.slice(idx + 1).trim();
      if (key === 'title') result.title = value;
      else if (key === 'tags') {
        result.tags = value.replace(/^\[|\]$/g, '')
          .split(',').map(function (tag) { return tag.trim(); }).filter(Boolean);
      } else if (key === 'updatedAt') result.updatedAt = Number(value) || 0;
      else if (key === 'deviceId') result.deviceId = value;
    });
    return result;
  }

  function serialize(meta) {
    var tags = (meta.tags || []).map(function (tag) {
      return String(tag).replace(/[\[\],]/g, ' ').trim();
    }).filter(Boolean);
    var title = String(meta.title || '未命名文档').replace(/\r?\n/g, ' ');
    return '---\n' +
      'title: ' + title + '\n' +
      'tags: [' + tags.join(', ') + ']\n' +
      'updatedAt: ' + (meta.updatedAt || 0) + '\n' +
      'deviceId: ' + String(meta.deviceId || '') + '\n' +
      '---\n' + (meta.body || '');
  }

  function DocsStore(options) {
    options = options || {};
    this.onChange = options.onChange || function () {};
    // 落盘失败时的回调（配额写满等），由 app.js 接管提示；null 表示只打 console
    this.onWriteError = null;
    this.docs = {};
    this.pending = {};
    this.tree = { map: {}, fetchedAt: 0 };
    this.deviceId = randomId();
    this._writes = Promise.resolve();
    // 正文 LRU：path -> body，只保留最近打开的若干篇
    this._bodies = {};
    this._bodyOrder = [];
    this._bodyLoading = {};
    // 改名时正在搬移正文的新键：读它之前要等搬完，否则会读到空正文
    this._bodyMoving = {};

    var self = this;
    this.ready = (Storage ? Storage.init() : Promise.resolve()).then(function () {
      return Promise.all([
        Storage ? Storage.getAll('docs') : Promise.resolve([]),
        Storage ? Storage.getAll('pending') : Promise.resolve([]),
        Storage ? Storage.kvGet('tree') : Promise.resolve(null),
        Storage ? Storage.kvGet('device') : Promise.resolve(null)
      ]);
    }).then(function (results) {
      var docs = results[0] || [], pending = results[1] || [];
      var tree = results[2], device = results[3];
      docs.forEach(function (doc) {
        if (!doc || !doc.path) return;
        // 兼容尚未迁移的记录：正文若还挂在元数据里，转进正文缓存
        if (Object.prototype.hasOwnProperty.call(doc, 'body')) {
          self._touchBody(doc.path, doc.body == null ? '' : String(doc.body));
          delete doc.body;
        }
        self.docs[doc.path] = doc;
      });
      pending.forEach(function (item) {
        if (item && item.path) self.pending[item.path] = item;
      });
      if (tree && typeof tree === 'object' && tree.map) self.tree = tree;
      if (device) self.deviceId = device;
      else if (Storage) self._enqueue(Storage.kvPut('device', self.deviceId));
      // 加载前渲染过空列表时，list() 的缓存是空数组；数据到齐后必须失效，
      // 否则界面会一直认为"一篇文档都没有"
      self._invalidateList();
      return self;
    });
  }

  /** 维护正文 LRU 顺序，超限时淘汰最久未用的条目 */
  DocsStore.prototype._touchBody = function (path, body) {
    if (body !== undefined) this._bodies[path] = body;
    var index = this._bodyOrder.indexOf(path);
    if (index >= 0) this._bodyOrder.splice(index, 1);
    this._bodyOrder.push(path);
    while (this._bodyOrder.length > BODY_CACHE_LIMIT) {
      var evicted = this._bodyOrder.shift();
      if (evicted !== path) delete this._bodies[evicted];
    }
    return this._bodies[path];
  };

  /** 取正文：命中内存缓存直接返回，否则从 docBodies 读取并进入缓存 */
  DocsStore.prototype.getBody = function (path) {
    var self = this;
    if (Object.prototype.hasOwnProperty.call(this._bodies, path)) {
      return Promise.resolve(this._touchBody(path));
    }
    if (this._bodyMoving[path]) {
      // 正文正从旧键搬过来，等搬完再读，避免读到尚未写入的空值
      return this._bodyMoving[path].then(function () {
        delete self._bodyMoving[path];
        return self.getBody(path);
      }, function () {
        delete self._bodyMoving[path];
        return self.getBody(path);
      });
    }
    if (this._bodyLoading[path]) return this._bodyLoading[path];
    if (!Storage) return Promise.resolve(this._touchBody(path, ''));
    var loading = Storage.get('docBodies', path).then(function (record) {
      delete self._bodyLoading[path];
      var body = record && typeof record === 'object' ? String(record.body == null ? '' : record.body) : '';
      return self._touchBody(path, body);
    }, function () {
      delete self._bodyLoading[path];
      return '';
    });
    this._bodyLoading[path] = loading;
    return loading;
  };

  /** 同步取已缓存的正文；未载入时返回 null，调用方应改用 getBody */
  DocsStore.prototype.peekBody = function (path) {
    return Object.prototype.hasOwnProperty.call(this._bodies, path) ? this._bodies[path] : null;
  };

  DocsStore.prototype._putBodies = function (paths) {
    if (!Storage || !paths.length) return;
    var self = this;
    // 入队时就把正文快照下来：写任务是异步执行的，期间 LRU 可能已把这条淘汰掉，
    // 若等到执行时再读 this._bodies 会取不到值，导致正文根本没落盘。
    var entries = paths.filter(function (path) {
      return Object.prototype.hasOwnProperty.call(self._bodies, path);
    }).map(function (path) {
      var doc = self.docs[path];
      return { key: path, value: { path: path, body: self._bodies[path], updatedAt: (doc && doc.updatedAt) || 0 } };
    });
    if (!entries.length) return;
    this._enqueue(function () { return Storage.putMany('docBodies', entries); });
  };

  DocsStore.prototype._delBodies = function (paths) {
    if (!Storage || !paths.length) return;
    var self = this;
    paths.forEach(function (path) {
      delete self._bodies[path];
      delete self._bodyMoving[path];
      var index = self._bodyOrder.indexOf(path);
      if (index >= 0) self._bodyOrder.splice(index, 1);
    });
    this._enqueue(function () {
      return Promise.all(paths.map(function (path) { return Storage.del('docBodies', path); }));
    });
  };

  /** 串行落盘，避免快速编辑时写操作乱序 */
  DocsStore.prototype._enqueue = function (task) {
    var self = this;
    this._writes = this._writes.then(task).catch(function (err) {
      if (global.console) console.warn('[DocsStore] 写入失败:', err && err.message);
      // 交给上层提示：以前这里只打一行 console.warn，用户看到的是「保存了但内容没变」
      if (typeof self.onWriteError === 'function') {
        try { self.onWriteError(err); } catch (e) { /* 提示本身失败不能再拖垮写队列 */ }
      }
    });
    return this._writes;
  };

  DocsStore.prototype._putDocs = function (paths) {
    if (!paths || !paths.length) return;
    this._invalidateList();
    if (!Storage) return;
    var self = this;
    // 同 _putBodies：入队时快照，避免异步执行期间对象被改动或删除导致写入丢失
    var entries = paths.filter(function (path) {
      return !!self.docs[path];
    }).map(function (path) { return { key: path, value: clone(self.docs[path]) }; });
    if (!entries.length) return;
    this._enqueue(function () { return Storage.putMany('docs', entries); });
  };

  DocsStore.prototype._putPending = function (paths) {
    if (!Storage || !paths.length) return;
    var self = this;
    var entries = paths.filter(function (path) {
      return !!self.pending[path];
    }).map(function (path) { return { key: path, value: self.pending[path] }; });
    if (!entries.length) return;
    this._enqueue(function () { return Storage.putMany('pending', entries); });
  };

  DocsStore.prototype._delDocs = function (paths) {
    if (!paths || !paths.length) return;
    this._invalidateList();
    if (!Storage) return;
    this._enqueue(function () {
      return Promise.all(paths.map(function (path) { return Storage.del('docs', path); }));
    });
  };

  DocsStore.prototype._delPending = function (paths) {
    if (!Storage || !paths.length) return;
    this._enqueue(function () {
      return Promise.all(paths.map(function (path) { return Storage.del('pending', path); }));
    });
  };

  /** 可见文档列表（排除已删除），按更新时间倒序；结果缓存，写操作时失效 */
  DocsStore.prototype.list = function () {
    if (this._listCache) return this._listCache;
    var self = this;
    this._listCache = Object.keys(this.docs).map(function (path) {
      return self.docs[path];
    }).filter(function (doc) {
      return !doc.deleted;
    }).sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return this._listCache;
  };

  /** 任何改变 docs 的操作都要让列表缓存失效 */
  DocsStore.prototype._invalidateList = function () {
    this._listCache = null;
  };

  DocsStore.prototype.get = function (path) {
    var doc = this.docs[path];
    return doc && !doc.deleted ? doc : null;
  };

  DocsStore.prototype.pendingList = function () {
    var self = this;
    return Object.keys(this.pending).map(function (path) {
      return { path: path, op: self.pending[path].op, doc: self.docs[path] || null };
    }).filter(function (item) {
      return !!item.doc;
    });
  };

  DocsStore.prototype.stats = function () {
    return {
      count: this.list().length,
      pending: Object.keys(this.pending).length,
      updatedAt: this.list().reduce(function (max, doc) {
        return Math.max(max, doc.updatedAt || 0);
      }, 0)
    };
  };

  /** 新建或更新一篇文档，并标记为待同步 */
  DocsStore.prototype.upsert = function (path, fields) {
    fields = fields || {};
    var doc = this.docs[path] || {
      path: path, sha: null, etag: null, syncedAt: 0, conflict: false, remote: null
    };
    doc.title = fields.title || doc.title || path;
    doc.tags = Array.isArray(fields.tags) ? fields.tags.slice() : (doc.tags || []);
    if (fields.body !== undefined && fields.body !== null) {
      this._touchBody(path, String(fields.body));
    }
    doc.updatedAt = now();
    doc.deviceId = this.deviceId;
    doc.deleted = false;
    doc.conflict = false;
    doc.remote = null;
    this.docs[path] = doc;
    this.pending[path] = {
      path: path, op: 'upsert', updatedAt: doc.updatedAt, deviceId: doc.deviceId
    };
    this._putDocs([path]);
    this._putBodies([path]);
    this._putPending([path]);
    this.onChange();
    return doc;
  };

  /**
   * 删除文档。从未推到远端的新文档直接丢弃（省一次 API 调用）；
   * 已存在的文档留墓碑，等同步时发 DELETE。
   */
  DocsStore.prototype.remove = function (path) {
    var doc = this.docs[path];
    if (!doc) return;
    if (!doc.sha && this.pending[path] && this.pending[path].op === 'upsert') {
      delete this.docs[path];
      delete this.pending[path];
      this._delDocs([path]);
      this._delBodies([path]);
      this._delPending([path]);
    } else {
      doc.deleted = true;
      doc.updatedAt = now();
      doc.deviceId = this.deviceId;
      doc.conflict = false;
      doc.remote = null;
      this.pending[path] = {
        path: path, op: 'delete', updatedAt: doc.updatedAt, deviceId: doc.deviceId
      };
      this._putDocs([path]);
      this._delBodies([path]);
      this._putPending([path]);
    }
    this.onChange();
  };

  /**
   * 重命名 / 移动文档。正文已在内存缓存里时同步搬运；
   * 未缓存的正文由 _moveBody 从 docBodies 直接改键，期间对新键的读取会等它完成。
   */
  DocsStore.prototype.rename = function (oldPath, newPath, title) {
    if (oldPath === newPath) return null;
    var oldDoc = this.docs[oldPath];
    if (!oldDoc) return null;
    var body = this.peekBody(oldPath);
    var fields = { title: title || oldDoc.title, tags: (oldDoc.tags || []).slice() };
    // 正文没在缓存里就不要写空串，交给 _moveBody 从库里搬，避免用空正文覆盖真实内容
    if (body !== null) fields.body = body;
    var fresh = this.upsert(newPath, fields);
    var moved = this._moveBody(oldPath, newPath, body);
    if (moved && typeof moved.then === 'function') this._bodyMoving[newPath] = moved;
    this.remove(oldPath);
    return fresh;
  };

  /** 把正文从旧键搬到新键（正文未载入内存时直接读库搬运），返回搬运完成的 Promise */
  DocsStore.prototype._moveBody = function (oldPath, newPath, cached) {
    var self = this;
    if (!Storage) return null;
    if (cached !== null && cached !== undefined) {
      this._touchBody(newPath, cached);
      this._putBodies([newPath]);
      return null;
    }
    return this._enqueue(function () {
      return Storage.get('docBodies', oldPath).then(function (record) {
        if (!record) return null;
        var body = String(record.body == null ? '' : record.body);
        // 搬运是异步的，期间用户可能已经编辑了新文档：此时以内存里的新内容为准
        if (!Object.prototype.hasOwnProperty.call(self._bodies, newPath)) {
          self._touchBody(newPath, body);
        }
        return Storage.put('docBodies', newPath, {
          path: newPath, body: self._bodies[newPath], updatedAt: record.updatedAt || 0
        });
      });
    });
  };

  function remoteWins(local, remote) {
    var lt = local.updatedAt || 0;
    var rt = remote.updatedAt || 0;
    if (rt !== lt) return rt > lt;
    return String(remote.deviceId || '') > String(local.deviceId || '');
  }

  /**
   * 把远端文档并入本地。返回：added / updated / local-kept / conflict / unchanged
   * 远端删除单独走 applyRemoteDeletion。
   */
  DocsStore.prototype.applyRemote = function (path, remote) {
    var local = this.docs[path];
    var pending = this.pending[path];

    if (!local) {
      var incoming = Object.assign({
        path: path, sha: null, etag: null, syncedAt: 0,
        conflict: false, remote: null, deleted: false
      }, remote);
      // 正文进正文缓存与 docBodies 表，元数据记录里不保留 body
      if (Object.prototype.hasOwnProperty.call(incoming, 'body')) {
        this._touchBody(path, incoming.body == null ? '' : String(incoming.body));
        delete incoming.body;
      }
      this.docs[path] = incoming;
      this._putDocs([path]);
      this._putBodies([path]);
      this.onChange();
      return 'added';
    }

    var win = remoteWins(local, remote);
    if (pending) {
      if (!win) return 'local-kept';
      local.conflict = true;
      local.remote = clone(remote);
      local.sha = remote.sha || local.sha;
      local.etag = remote.etag || local.etag;
      this._putDocs([path]);
      this.onChange();
      return 'conflict';
    }

    if (local.sha === remote.sha && local.updatedAt === remote.updatedAt) return 'unchanged';
    local.title = remote.title || local.title;
    local.tags = (remote.tags || []).slice();
    this._touchBody(path, remote.body == null ? '' : String(remote.body));
    local.updatedAt = remote.updatedAt || 0;
    local.deviceId = remote.deviceId || '';
    local.sha = remote.sha || null;
    local.etag = remote.etag || null;
    local.deleted = false;
    local.conflict = false;
    local.remote = null;
    this._putDocs([path]);
    this._putBodies([path]);
    this.onChange();
    return 'updated';
  };

  /** 远端已删除该文件 */
  DocsStore.prototype.applyRemoteDeletion = function (path) {
    var doc = this.docs[path];
    if (!doc || doc.deleted) return 'none';
    var pending = this.pending[path];
    if (pending && pending.op === 'upsert') {
      doc.conflict = true;
      doc.remote = { deleted: true, updatedAt: 0, deviceId: '' };
      this._putDocs([path]);
      this.onChange();
      return 'conflict';
    }
    doc.deleted = true;
    doc.conflict = false;
    doc.remote = null;
    delete this.pending[path];
    this._putDocs([path]);
    this._delBodies([path]);
    this._delPending([path]);
    this.onChange();
    return 'deleted';
  };

  /** 冲突处理：采用远端版本 */
  DocsStore.prototype.adoptRemote = function (path) {
    var doc = this.docs[path];
    if (!doc || !doc.conflict || !doc.remote) return;
    var remote = doc.remote;
    if (remote.deleted) {
      delete this.docs[path];
      delete this.pending[path];
      this._delDocs([path]);
      this._delBodies([path]);
      this._delPending([path]);
    } else {
      doc.title = remote.title || doc.title;
      doc.tags = (remote.tags || []).slice();
      this._touchBody(path, remote.body == null ? '' : String(remote.body));
      doc.updatedAt = remote.updatedAt || 0;
      doc.deviceId = remote.deviceId || '';
      doc.sha = remote.sha || null;
      doc.etag = remote.etag || null;
      doc.deleted = false;
      doc.conflict = false;
      doc.remote = null;
      delete this.pending[path];
      this._putDocs([path]);
      this._putBodies([path]);
      this._delPending([path]);
    }
    this.onChange();
  };

  /** 冲突处理：保留本地版本，重新打时间戳以便下次同步覆盖远端 */
  DocsStore.prototype.keepLocal = function (path) {
    var doc = this.docs[path];
    if (!doc) return;
    var wasDeleted = !!doc.deleted;
    var remoteDeleted = !!(doc.remote && doc.remote.deleted);
    doc.updatedAt = now();
    doc.deviceId = this.deviceId;
    doc.conflict = false;
    doc.remote = null;
    doc.deleted = false;
    // 远端文件仍在时用远端 sha 覆盖它；远端已删除则不带 sha，让 PUT 重建文件。
    if (remoteDeleted) doc.sha = null;
    this.pending[path] = {
      path: path,
      op: wasDeleted ? 'delete' : 'upsert',
      updatedAt: doc.updatedAt,
      deviceId: doc.deviceId
    };
    this._putDocs([path]);
    this._putPending([path]);
    this.onChange();
  };

  /** 上传冲突时打标记，保留用户正在编辑的内容 */
  DocsStore.prototype.markConflict = function (path, message) {
    var doc = this.docs[path];
    if (!doc) return;
    doc.conflict = true;
    if (!doc.remote) doc.remote = { message: message || '', updatedAt: 0, deviceId: '' };
    this._putDocs([path]);
    this.onChange();
  };

  /** 上传冲突后拉回远端最新版本，让用户可以二选一 */
  DocsStore.prototype.markConflictWithRemote = function (path, remote, message) {
    var doc = this.docs[path];
    if (!doc || !remote) return;
    doc.conflict = true;
    doc.remote = clone(remote);
    if (message) doc.remote.message = message;
    doc.sha = remote.sha || doc.sha;
    doc.etag = remote.etag || doc.etag;
    // 保留本地排队状态，用户选择“保留本地”后即可用远端 sha 覆盖推送
    this._putDocs([path]);
    this.onChange();
  };

  /** 推送成功后清除待同步标记 */
  DocsStore.prototype.markSynced = function (path, sha, etag) {
    var doc = this.docs[path];
    delete this.pending[path];
    this._delPending([path]);
    if (!doc) return;
    if (doc.deleted) {
      delete this.docs[path];
      this._delDocs([path]);
      this._delBodies([path]);
    } else {
      if (sha) doc.sha = sha;
      if (etag) doc.etag = etag;
      doc.syncedAt = now();
      doc.conflict = false;
      doc.remote = null;
      this._putDocs([path]);
    }
    this.onChange();
  };

  /**
   * 切换绑定（仓库/分支/目录）时重置本地同步状态。
   * keepDocs=false：清空本地文档与待同步队列，旧仓库数据不再参与同步；
   * keepDocs=true：保留文档内容，但清掉旧仓库的 sha/etag 并全部重新标记为待同步。
   */
  DocsStore.prototype.resetForBinding = function (keepDocs) {
    var self = this;
    var docPaths = Object.keys(this.docs);
    var pendingPaths = Object.keys(this.pending);
    var kept = [];
    if (keepDocs) {
      docPaths.forEach(function (path) {
        var doc = self.docs[path];
        if (!doc || doc.deleted) {
          delete self.docs[path];
          return;
        }
        doc.sha = null;
        doc.etag = null;
        doc.syncedAt = 0;
        doc.conflict = false;
        doc.remote = null;
        self.pending[path] = {
          path: path,
          op: 'upsert',
          updatedAt: doc.updatedAt || now(),
          deviceId: self.deviceId
        };
        kept.push(path);
      });
      var droppedPending = pendingPaths.filter(function (path) { return kept.indexOf(path) < 0; });
      droppedPending.forEach(function (path) { delete self.pending[path]; });
      this._delPending(droppedPending);
      this._putDocs(kept);
      this._putPending(kept);
    } else {
      this.docs = {};
      this.pending = {};
      this._bodies = {};
      this._bodyOrder = [];
      this._delDocs(docPaths);
      this._delBodies(docPaths);
      this._delPending(pendingPaths);
    }
    this.tree = { map: {}, fetchedAt: 0 };
    if (Storage) this._enqueue(function () {
      return Storage.kvPut('tree', { map: {}, fetchedAt: 0 });
    });
    this.onChange();
  };

  DocsStore.prototype.setTree = function (map, fetchedAt) {
    var tree = { map: map || {}, fetchedAt: fetchedAt || now() };
    this.tree = tree;
    if (Storage) this._enqueue(function () { return Storage.kvPut('tree', tree); });
  };

  DocsStore.prototype.treeIsFresh = function (ttl) {
    return now() - (this.tree.fetchedAt || 0) < ttl;
  };

  DocsStore.parse = parse;
  DocsStore.serialize = serialize;
  global.DocsStore = DocsStore;
})(window);
