/**
 * GitHubDocs - GitHub REST 客户端（限流友好）
 *
 * 设计目标：
 * - 缓存优先：所有 GET 结果按 URL 缓存在 IndexedDB，命中 TTL 直接返回，不发请求
 * - 条件请求：带 If-None-Match，服务端 304 时不返回正文（GitHub 对 304 不计配额）
 * - 增量同步：Git Tree 一次请求拿全文件清单及各文件的 blob sha，只下载 sha 变化的文件
 * - 节流队列：并发上限、最小请求间隔、同 URL 去重、按 X-RateLimit / Retry-After 自动退避
 * - 按需加载：仓库/分支列表、提交历史只在用户主动操作时请求，页面加载零 API 调用
 */
(function (global) {
  'use strict';

  var API_ROOT = 'https://api.github.com';
  var CACHE_KEY = 'docs-kb:api-cache';
  var DEFAULT_TTL = 5 * 60 * 1000;
  var TREE_TTL = 60 * 1000;
  var REPO_TTL = 10 * 60 * 1000;
  var MIN_INTERVAL = 180;
  var MAX_INFLIGHT = 3;
  var MAX_RETRIES = 2;
  var DEFAULT_TIMEOUT = 30 * 1000;
  // 响应缓存的容量上限：条数 + 估算体积，超出按最久未写入淘汰
  var CACHE_MAX_ENTRIES = 300;
  var CACHE_MAX_BYTES = 8 * 1024 * 1024;

  // 响应缓存为所有客户端实例共享，落 IndexedDB 的 apiCache 仓库。
  var appStorage = global.App && global.App.Storage;
  var apiCache = {};
  var cacheBytes = 0;
  var cacheReady = null;
  var cacheWrites = Promise.resolve();

  /** 粗略估算一条缓存记录的体积（JSON 字节数），用于容量淘汰 */
  function estimateBytes(record) {
    if (!record) return 0;
    var data = record.data;
    if (typeof data === 'string') return data.length + 64;
    try { return JSON.stringify(data).length + 64; } catch (e) { return 64; }
  }

  function loadApiCache() {
    if (!cacheReady) {
      cacheReady = (appStorage ? appStorage.init() : Promise.resolve()).then(function () {
        return appStorage ? appStorage.getAll('apiCache') : Promise.resolve([]);
      }).then(function (records) {
        cacheBytes = 0;
        (records || []).forEach(function (record) {
          if (record && record.key) {
            var entry = {
              data: record.data, etag: record.etag || null, fetchedAt: record.fetchedAt || 0
            };
            apiCache[record.key] = entry;
            cacheBytes += estimateBytes(entry);
          }
        });
        // 上次遗留的超额缓存，启动时清一次
        evictCache();
        return apiCache;
      }).catch(function () { return apiCache; });
    }
    return cacheReady;
  }

  /** 按容量上限淘汰最久未写入的缓存记录（模块级，供启动与写入共用） */
  function evictCache() {
    var keys = Object.keys(apiCache);
    if (keys.length <= CACHE_MAX_ENTRIES && cacheBytes <= CACHE_MAX_BYTES) return;
    keys.sort(function (a, b) {
      return (apiCache[a].fetchedAt || 0) - (apiCache[b].fetchedAt || 0);
    });
    var index = 0;
    while (index < keys.length &&
      (keys.length - index > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES)) {
      var key = keys[index++];
      cacheBytes -= estimateBytes(apiCache[key]);
      delete apiCache[key];
      queueCacheWrite((function (k) {
        return function () { return appStorage.del('apiCache', k); };
      })(key));
    }
  }

  function queueCacheWrite(task) {
    if (!appStorage) return;
    cacheWrites = cacheWrites.then(task).catch(function () { /* 缓存写入失败不影响请求 */ });
  }

  function now() {
    return Date.now();
  }

  function enc(value) {
    return encodeURIComponent(String(value));
  }

  function b64encode(text) {
    var bytes = new TextEncoder().encode(text);
    var binary = '';
    for (var i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }

  function b64decode(text) {
    var binary = atob(String(text).replace(/\s/g, ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function base64ToBytes(text) {
    var binary = atob(String(text).replace(/\s/g, ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var binary = '';
    for (var i = 0; i < view.length; i += 8192) {
      binary += String.fromCharCode.apply(null, view.subarray(i, i + 8192));
    }
    return btoa(binary);
  }

  function dataUrlToBytes(dataUrl) {
    var match = /^data:([^;,]+)?(;base64)?,(.*)$/.exec(String(dataUrl || ''));
    if (!match) throw new Error('无效的图片数据');
    var raw = match[3];
    if (match[2]) return { mime: match[1] || 'application/octet-stream', bytes: base64ToBytes(raw) };
    return { mime: match[1] || 'text/plain', bytes: new TextEncoder().encode(decodeURIComponent(raw)) };
  }

  function bytesToDataUrl(bytes, mime) {
    return 'data:' + (mime || 'application/octet-stream') + ';base64,' + bytesToBase64(bytes);
  }

  function GitHubDocs(options) {
    options = options || {};
    this.token = options.token || '';
    this.owner = options.owner || '';
    this.repo = options.repo || '';
    this.branch = options.branch || 'main';
    // 空字符串代表仓库根目录（用户显式配置），只有未配置时才回退到 docs
    this.rootDir = options.rootDir == null
      ? 'docs' : String(options.rootDir).replace(/^\/+|\/+$/g, '');
    this.onLog = options.onLog || function () {};
    var configuredRetries = Number(options.maxRetries);
    this.maxRetries = isFinite(configuredRetries)
      ? Math.max(0, Math.min(5, Math.round(configuredRetries)))
      : MAX_RETRIES;
    var configuredTimeout = Number(options.requestTimeout);
    this.requestTimeout = isFinite(configuredTimeout)
      ? Math.max(0, Math.min(600 * 1000, Math.round(configuredTimeout * 1000)))
      : DEFAULT_TIMEOUT;

    this._controllers = {};
    this._queue = [];
    this._inflight = 0;
    this._lastAt = 0;
    this._cooldownUntil = 0;
    this._timer = null;
    this._dedupe = {};
    this._limits = { remaining: null, resetAt: 0 };
    this._cache = apiCache;
  }

  // ---------- 本地响应缓存（IndexedDB） ----------

  GitHubDocs.prototype._loadCache = function () { return apiCache; };

  GitHubDocs.prototype._saveCache = function () {
    queueCacheWrite(function () {
      return Promise.all(Object.keys(apiCache).map(function (key) {
        return appStorage.put('apiCache', key, apiCache[key]);
      }));
    });
  };

  GitHubDocs.prototype._cacheGet = function (key, ttl) {
    var hit = this._cache[key];
    if (!hit) return null;
    if (ttl > 0 && now() - (hit.fetchedAt || 0) > ttl) return null;
    return hit;
  };

  GitHubDocs.prototype._cachePut = function (key, data, etag) {
    var previous = apiCache[key];
    if (previous) cacheBytes -= estimateBytes(previous);
    var record = { data: data, etag: etag || null, fetchedAt: now() };
    apiCache[key] = record;
    cacheBytes += estimateBytes(record);
    queueCacheWrite(function () { return appStorage.put('apiCache', key, record); });
    evictCache();
  };

  GitHubDocs.prototype._cacheDrop = function (key) {
    if (apiCache[key]) {
      cacheBytes -= estimateBytes(apiCache[key]);
      delete apiCache[key];
      queueCacheWrite(function () { return appStorage.del('apiCache', key); });
    }
  };

  GitHubDocs.prototype._cacheDropPrefix = function (prefix) {
    var keys = Object.keys(apiCache).filter(function (key) { return key.indexOf(prefix) === 0; });
    keys.forEach(function (key) {
      cacheBytes -= estimateBytes(apiCache[key]);
      delete apiCache[key];
    });
    if (keys.length) {
      queueCacheWrite(function () {
        return Promise.all(keys.map(function (key) { return appStorage.del('apiCache', key); }));
      });
    }
  };

  // ---------- 限流队列 ----------

  GitHubDocs.prototype._enqueue = function (task) {
    var self = this;
    return new Promise(function (resolve, reject) {
      task.resolve = resolve;
      task.reject = reject;
      self._queue.push(task);
      self._pump();
    });
  };

  GitHubDocs.prototype._pump = function () {
    var self = this;
    if (this._inflight >= MAX_INFLIGHT || !this._queue.length) return;

    var wait = Math.max(
      0,
      this._lastAt + MIN_INTERVAL - now(),
      this._cooldownUntil - now()
    );
    if (wait > 0) {
      if (!this._timer) {
        this._timer = setTimeout(function () {
          self._timer = null;
          self._pump();
        }, Math.min(wait, 1000));
      }
      return;
    }

    var task = this._queue.shift();
    this._inflight++;
    this._lastAt = now();
    this._request(task).then(function (res) {
      self._inflight--;
      task.resolve(res);
      self._pump();
    }, function (err) {
      self._inflight--;
      var retryable = !!(err.rateLimited || err.retryable);
      if (retryable && (task.retries || 0) < self.maxRetries) {
        task.retries = (task.retries || 0) + 1;
        if (err.retryAfter) {
          self._cooldownUntil = Math.max(self._cooldownUntil, now() + err.retryAfter);
        }
        self._queue.unshift(task);
        self.onLog('网络/限流波动，退避后重试（' + task.retries + '/' + self.maxRetries + '）');
      } else {
        task.reject(err);
      }
      self._pump();
    });
    this._pump();
  };

  GitHubDocs.prototype._readLimits = function (res) {
    var raw = res.headers.get('x-ratelimit-remaining');
    if (raw === null) return;
    var remaining = Number(raw);
    if (!isNaN(remaining)) this._limits.remaining = remaining;
    var reset = Number(res.headers.get('x-ratelimit-reset'));
    if (!isNaN(reset)) this._limits.resetAt = reset * 1000;
    if (remaining === 0 && this._limits.resetAt > now()) {
      this._cooldownUntil = Math.max(this._cooldownUntil, this._limits.resetAt + 1000);
      this.onLog('API 配额已用尽，暂停请求至 ' + new Date(this._limits.resetAt).toLocaleTimeString());
    } else if (remaining > 0 && remaining <= 20) {
      this.onLog('API 配额不足：剩余 ' + remaining);
    }
  };

  GitHubDocs.prototype._request = function (task) {
    var self = this;
    var headers = {
      'Accept': task.accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    // 未配置 token 时不带 Authorization 头：空 token 会被 GitHub 判为 401，
    // 而公开仓库匿名请求本来就能用（限流更低）。
    if (this.token) headers['Authorization'] = 'Bearer ' + this.token;
    Object.keys(task.headers || {}).forEach(function (key) {
      headers[key] = task.headers[key];
    });
    var options = { method: task.method || 'GET', headers: headers };
    if (task.body !== undefined) {
      options.body = typeof task.body === 'string' ? task.body : JSON.stringify(task.body);
    }

    var requestId = 'r' + (++this._requestSeq || (this._requestSeq = 1));
    var controller = typeof global.AbortController !== 'undefined' ? new global.AbortController() : null;
    var timer = null;
    if (controller) {
      options.signal = controller.signal;
      this._controllers[requestId] = controller;
    }
    function cleanup() {
      if (timer) { clearTimeout(timer); timer = null; }
      delete self._controllers[requestId];
    }
    function timeoutError() {
      var err = new Error('请求超时（' + Math.round(self.requestTimeout / 1000) + ' 秒）');
      err.timedOut = true;
      return err;
    }
    var pending = fetch(API_ROOT + task.path, options).then(function (res) {
      self._readLimits(res);
      if (res.status === 304 || res.status === 204) {
        return { status: res.status, data: null, etag: res.headers.get('etag') || null };
      }
      if (!res.ok) {
        var err = new Error('GitHub API ' + res.status);
        err.status = res.status;
        var retryAfter = Number(res.headers.get('retry-after'));
        if (!isFinite(retryAfter)) retryAfter = 0;
        if (res.status === 409) {
          err.code = 'CONFLICT';
          err.message = '文件已被其他人更新（409）';
        } else if (res.status === 401) {
          err.message = 'token 无效或已过期';
        } else if (res.status === 403 || res.status === 429) {
          err.message = 'API 限流或权限不足';
          if (retryAfter > 0) {
            self._cooldownUntil = Math.max(self._cooldownUntil, now() + retryAfter * 1000);
            err.rateLimited = true;
            err.retryAfter = retryAfter * 1000;
          } else if (self._limits.remaining === 0 && self._limits.resetAt > now()) {
            self._cooldownUntil = Math.max(self._cooldownUntil, self._limits.resetAt + 1000);
            err.rateLimited = true;
            err.retryAfter = self._limits.resetAt + 1000 - now();
          }
        } else if (res.status === 404) {
          err.message = '资源不存在（仓库、分支或文件）';
        } else if (res.status === 413 || res.status === 422) {
          err.code = 'UNPROCESSABLE';
          // contents API 的 413/422 基本是「文件超出大小上限」；Git Data 通道的 422
          // 多是 ref 非快进或 tree 冲突，必须分开提示，否则会把并发写入误报成文件过大。
          if (task.path.indexOf('/contents/') >= 0) {
            err.message = '文件过大，GitHub contents API 拒绝了本次写入';
            err.tooLarge = true;
          } else {
            err.message = 'GitHub 拒绝了本次请求（422）';
          }
        } else if (res.status >= 500) {
          err.retryable = true;
          err.retryAfter = 1000;
        }
        return res.json().then(function (body) {
          if (body && body.message) {
            // 空仓库首次写入时 GitHub 也返回 409，但这是「无初始提交」而非文件冲突
            if (/git repository is empty/i.test(body.message)) {
              err.code = 'EMPTY_REPO';
              err.message = '仓库为空，正在自动创建初始提交';
            } else if (err.status === 422 && /fast.?forward/i.test(body.message)) {
              // 提交期间分支被推进：不是数据错误，重新取 head 后在最新树上重放即可
              err.code = 'NON_FAST_FORWARD';
              err.message = '远端有新提交，正在合并后重试';
            } else {
              err.message += '：' + body.message;
            }
          }
          throw err;
        }, function () { throw err; });
      }
      // raw 媒体类型返回的是文件正文本身（text/plain 或二进制流），不是 JSON
      if (task.raw === 'text') {
        return res.text().then(function (text) {
          return { status: res.status, data: text, etag: res.headers.get('etag') || null };
        });
      }
      if (task.raw === 'bytes') {
        return res.arrayBuffer().then(function (buffer) {
          return { status: res.status, data: new Uint8Array(buffer), etag: res.headers.get('etag') || null };
        });
      }
      return res.json().then(function (data) {
        return { status: res.status, data: data, etag: res.headers.get('etag') || null };
      });
    }, function (err) {
      if (!err || typeof err !== 'object') err = new Error(String(err || '网络请求失败'));
      if (!err.timedOut && err.name !== 'AbortError') err.retryable = true;
      if (err.name === 'AbortError' && !err.timedOut) err = timeoutError();
      err.message = err.message || '网络请求失败';
      throw err;
    });

    if (!this.requestTimeout) {
      return pending.then(function (value) { cleanup(); return value; }, function (err) { cleanup(); throw err; });
    }
    var timeout = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (controller) { try { controller.abort(); } catch (e) {} }
        reject(timeoutError());
      }, self.requestTimeout);
    });
    return Promise.race([pending, timeout]).then(function (value) {
      cleanup();
      return value;
    }, function (err) {
      cleanup();
      throw err;
    });
  };

  /** 立刻中止所有在途请求并丢弃排队任务，用于同步总超时 */
  GitHubDocs.prototype.abortAll = function () {
    var self = this;
    Object.keys(this._controllers).forEach(function (id) {
      try { self._controllers[id].abort(); } catch (e) {}
    });
    var err = new Error('同步超时，已中止未完成的请求');
    err.timedOut = true;
    this._queue.splice(0).forEach(function (task) { task.reject(err); });
    this._cooldownUntil = 0;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  };

  /** GET 统一入口：缓存命中 / 条件请求 / 并发去重 */
  GitHubDocs.prototype._get = function (path, options) {
    options = options || {};
    var self = this;
    // raw 读取返回的是完整正文/二进制，进缓存会撑爆内存，一律直连不缓存
    if (options.raw) options.cache = false;
    var key = 'GET ' + path + (options.force ? ' !force' : '');
    if (this._dedupe[key]) return this._dedupe[key];

    var ttl = options.ttl === undefined ? DEFAULT_TTL : options.ttl;
    var cacheKey = 'GET ' + path;
    var hit = options.cache === false ? null : this._cacheGet(cacheKey, ttl);
    if (hit && !options.force) {
      return Promise.resolve({
        status: 200, data: hit.data, etag: hit.etag, fromCache: true
      });
    }

    // TTL 过期后仍带上旧 ETag 做条件请求：内容没变时服务端回 304，不耗配额、不传正文
    var stale = options.cache === false ? null : this._cacheGet(cacheKey, 0);
    var headers = {};
    if (stale && stale.etag) headers['If-None-Match'] = stale.etag;
    var task = { path: path, method: 'GET', headers: headers };
    // raw 读取绕过 JSON 解析：大文件只能走 raw，contents API 对 >1MB 返回空 content
    if (options.raw) {
      task.raw = options.raw;
      task.accept = options.raw === 'bytes' ? 'application/vnd.github.raw' : 'application/vnd.github.raw';
    }
    var promise = this._enqueue(task).then(function (res) {
      if (res.status === 304 && stale) {
        self._cachePut(cacheKey, stale.data, stale.etag);
        return { status: 304, data: stale.data, etag: stale.etag, fromCache: true };
      }
      if (res.status === 200 && options.cache !== false) {
        self._cachePut('GET ' + path, res.data, res.etag);
      }
      return res;
    }).then(function (res) {
      delete self._dedupe[key];
      return res;
    }, function (err) {
      delete self._dedupe[key];
      throw err;
    });
    this._dedupe[key] = promise;
    return promise;
  };

  GitHubDocs.prototype._apiPath = function (relPath) {
    var full = (this.rootDir ? this.rootDir + '/' : '') + String(relPath).replace(/^\/+/, '');
    return '/repos/' + enc(this.owner) + '/' + enc(this.repo) + '/contents/' +
      full.split('/').map(enc).join('/');
  };

  /** 判断 404 是否来自「仓库还没有任何提交」，避免把错误分支误判为空仓库 */
  GitHubDocs.prototype._repoIsEmpty = function () {
    var path = '/repos/' + enc(this.owner) + '/' + enc(this.repo);
    return this._get(path, { ttl: REPO_TTL }).then(function (res) {
      return !!(res.data && res.data.size === 0);
    });
  };

  /**
   * 空仓库没有分支，Git Data API 会返回 409 Git Repository is empty。
   * GitHub 官方推荐用 contents API 写第一个文件来完成初始化；初始化后即可正常读写 Git Tree。
   */
  GitHubDocs.prototype._bootstrapEmptyRepo = function () {
    if (this._bootstrapPromise) return this._bootstrapPromise;
    var self = this;
    var base = '/repos/' + enc(this.owner) + '/' + enc(this.repo);
    var keepPath = this.rootDir ? this.rootDir + '/.gitkeep' : '.gitkeep';
    var path = base + '/contents/' + keepPath.split('/').map(enc).join('/');
    var json = { 'Content-Type': 'application/json' };
    var message = 'docs: initialize empty repository';
    var content = b64encode('\n');

    function put(withBranch) {
      var body = { message: message, content: content };
      if (withBranch && self.branch) body.branch = self.branch;
      return self._enqueue({ method: 'PUT', path: path, headers: json, body: body });
    }

    this._bootstrapPromise = put(true).catch(function (err) {
      // 个别空仓库不接受 branch 参数（422/409），改用默认分支再试一次
      if (err.status !== 422 && err.status !== 409 && err.code !== 'EMPTY_REPO') throw err;
      return put(false);
    }).then(function () {
      self.invalidateTree();
      self._cacheDrop('GET ' + base); // 仓库已不再为空，避免后续误判
      return true;
    }).catch(function (err) {
      self._bootstrapPromise = null;
      throw err;
    });
    return this._bootstrapPromise;
  };

  GitHubDocs.prototype._treeKey = function () {
    return 'GET /repos/' + enc(this.owner) + '/' + enc(this.repo) + '/git/trees/' +
      enc(this.branch) + '?recursive=1';
  };

  GitHubDocs.prototype.invalidateTree = function () {
    this._cacheDrop(this._treeKey());
    this._cacheDrop(this._treeKey() + ' !force');
  };

  GitHubDocs.prototype.invalidateDoc = function (relPath) {
    this._cacheDropPrefix(this._apiPath(relPath));
  };

  /** 供状态栏展示：剩余配额、重置时间、退避剩余、队列长度 */
  GitHubDocs.prototype.getLimits = function () {
    return {
      remaining: this._limits.remaining,
      resetAt: this._limits.resetAt,
      pausedUntil: this._cooldownUntil,
      queued: this._queue.length,
      inflight: this._inflight
    };
  };

  // ---------- 公开 API ----------

  GitHubDocs.prototype.listRepos = function () {
    if (!this.token) return Promise.resolve([]);
    return this._get('/user/repos?per_page=100&sort=updated', { ttl: REPO_TTL }).then(function (res) {
      return (res.data || []).map(function (item) {
        return { fullName: item.full_name, private: !!item.private };
      });
    });
  };

  GitHubDocs.prototype.listBranches = function (owner, repo) {
    if (!owner || !repo) return Promise.resolve([]);
    var path = '/repos/' + enc(owner) + '/' + enc(repo) + '/branches?per_page=100';
    return this._get(path, { ttl: REPO_TTL }).then(function (res) {
      return (res.data || []).map(function (item) { return item.name; });
    });
  };

  /** 一次调用获取目录下全部 md 文件及其 blob sha */
  GitHubDocs.prototype.listTree = function (force) {
    if (!this.owner || !this.repo) return Promise.resolve({ files: [], truncated: false, repoMdCount: 0 });
    var self = this;
    var path = '/repos/' + enc(this.owner) + '/' + enc(this.repo) + '/git/trees/' +
      enc(this.branch) + '?recursive=1';
    return this._get(path, { ttl: TREE_TTL, force: !!force }).then(function (res) {
      var data = res.data || {};
      var prefix = self.rootDir ? self.rootDir + '/' : '';
      var files = [];
      var folders = [];
      // 过滤目录前统计仓库里全部 md，便于上层判断“目录配错”还是“仓库真的没有文档”
      var repoMdCount = 0;
      (data.tree || []).forEach(function (item) {
        if (item.type !== 'blob' || !item.path) return;
        if (/\.md$/i.test(item.path)) repoMdCount++;
        if (prefix && item.path.indexOf(prefix) !== 0) return;
        var rel = prefix ? item.path.slice(prefix.length) : item.path;
        if (/\.md$/i.test(rel)) {
          files.push({ path: rel, sha: item.sha, size: item.size || 0 });
        } else if (/(^|\/)\.gitkeep$/i.test(rel)) {
          var dir = rel.slice(0, rel.lastIndexOf('/'));
          if (dir && folders.indexOf(dir) < 0) folders.push(dir);
        }
      });
      return {
        files: files,
        folders: folders,
        truncated: !!data.truncated,
        sha: data.sha || null,
        fromCache: !!res.fromCache,
        repoMdCount: repoMdCount
      };
    }).catch(function (err) {
      // 空仓库没有分支：tree 接口可能返回 404，也可能返回 409 Git Repository is empty.
      // 两种情况都自动建立初始提交，再当作空清单继续本轮同步，避免同步在读取阶段就中断。
      function emptyResult() {
        return self._bootstrapEmptyRepo().then(function () {
          return { files: [], folders: [], truncated: false, sha: null, fromCache: false, repoMdCount: 0 };
        });
      }
      if (err.code === 'EMPTY_REPO') return emptyResult(); // 409 已经确定是空仓库，无需再查仓库信息
      if (err.status !== 404) throw err;
      return self._repoIsEmpty().then(function (empty) {
        if (!empty) throw err;
        return emptyResult();
      });
    });
  };

  /** 读取单个文档；ref 可用于历史版本（不可变内容永久缓存） */
  GitHubDocs.prototype.getFile = function (relPath, options) {
    options = options || {};
    var self = this;
    var ref = options.ref || this.branch;
    var path = this._apiPath(relPath) + '?ref=' + enc(ref);
    var cacheOptions = { ttl: options.ref ? 0 : DEFAULT_TTL, force: !!options.force };
    return this._get(path, cacheOptions).then(function (res) {
      if (!res.data || typeof res.data !== 'object') return null;
      var meta = res.data;
      // 超过 1MB 的文件，contents API 只回元数据（content 为空、encoding 为 none），
      // 必须再走一次 raw 才能拿到正文；否则会被误判成「文件不存在」。
      // 空文件是合法情况（size 为 0），直接返回空串，不必回源。
      if (meta.size === 0) {
        return { path: relPath, content: '', sha: meta.sha, etag: res.etag, fromCache: !!res.fromCache };
      }
      if (!meta.content || meta.encoding === 'none') {
        return self._getFileRaw(relPath, ref).then(function (text) {
          return { path: relPath, content: text, sha: meta.sha, etag: res.etag, fromCache: false, raw: true };
        });
      }
      if (meta.encoding && meta.encoding !== 'base64') return null;
      return {
        path: relPath,
        content: b64decode(meta.content),
        sha: meta.sha,
        etag: res.etag,
        fromCache: !!res.fromCache
      };
    }).catch(function (err) {
      if (err.status === 404) return null;
      throw err;
    });
  };

  /** 走 raw 媒体类型读取正文，用于超过 1MB、contents API 不返回 content 的文件 */
  GitHubDocs.prototype._getFileRaw = function (relPath, ref) {
    var path = this._apiPath(relPath) + '?ref=' + enc(ref || this.branch);
    return this._get(path, { raw: 'text', cache: false, force: true }).then(function (res) {
      return typeof res.data === 'string' ? res.data : '';
    });
  };

  GitHubDocs.prototype.putFile = function (relPath, content, message, sha) {
    var self = this;
    var body = {
      message: message || 'docs: update',
      content: b64encode(content),
      branch: this.branch
    };
    if (sha) body.sha = sha;
    function send() {
      return self._enqueue({
        method: 'PUT',
        path: self._apiPath(relPath),
        headers: { 'Content-Type': 'application/json' },
        body: body
      });
    }
    function done(res) {
      self.invalidateDoc(relPath);
      self.invalidateTree();
      var payload = res.data || {};
      return {
        sha: payload.content && payload.content.sha || null,
        commit: payload.commit || null
      };
    }
    return send().then(done).catch(function (err) {
      if (err.code !== 'EMPTY_REPO') throw err;
      // 空仓库首次写入：先建初始提交，再按正常 contents API 写入本文件
      return self._bootstrapEmptyRepo().then(function () { return send().then(done); });
    });
  };

  GitHubDocs.prototype.deleteFile = function (relPath, message, sha) {
    var self = this;
    var body = { message: message || 'docs: delete', branch: this.branch };
    if (sha) body.sha = sha;
    return this._enqueue({
      method: 'DELETE',
      path: this._apiPath(relPath),
      headers: { 'Content-Type': 'application/json' },
      body: body
    }).then(function (res) {
      self.invalidateDoc(relPath);
      self.invalidateTree();
      return { sha: null, commit: (res.data || {}).commit || null };
    }).catch(function (err) {
      // 空仓库里没有可删除的文件，直接视为已完成
      if (err.status === 404 || err.code === 'EMPTY_REPO') return { sha: null, commit: null };
      throw err;
    });
  };

  /** 提交历史：仅当用户打开历史弹窗时调用，结果缓存 5 分钟 */
  GitHubDocs.prototype.listCommits = function (relPath, limit) {
    if (!this.owner || !this.repo) return Promise.resolve([]);
    var self = this;
    var fullPath = (this.rootDir ? this.rootDir + '/' : '') + String(relPath).replace(/^\/+/, '');
    var path = '/repos/' + enc(this.owner) + '/' + enc(this.repo) + '/commits' +
      '?path=' + enc(fullPath) + '&sha=' + enc(this.branch) + '&per_page=' + (limit || 30);
    return this._get(path, { ttl: DEFAULT_TTL }).then(function (res) {
      var commits = (res.data || []).map(function (item) {
        var commit = item.commit || {};
        var author = commit.author || {};
        return {
          sha: item.sha,
          message: commit.message || '',
          date: author.date || '',
          author: item.author && item.author.login || author.name || 'unknown',
          url: item.html_url || ''
        };
      });
      if (!commits.length) return commits;
      // GH 的 commits?path 偶尔会把无关提交一起返回（批量/合并提交等）。
      // 逐条核对提交实际改动的文件，保留确实改过这篇文档的提交。
      return self._filterCommitsByPath(commits, fullPath).then(function (kept) {
        return kept.length ? kept : commits;
      });
    });
  };

  /**
   * 核对每条提交是否真的改动了目标路径（方案 A）。
   * 对单条提交详情接口并发请求，拿到该提交的 files 清单后按路径判定；
   * 请求失败或数据缺失时保守保留该提交，避免误删历史。
   */
  GitHubDocs.prototype._filterCommitsByPath = function (commits, fullPath) {
    var self = this;
    var base = '/repos/' + enc(this.owner) + '/' + enc(this.repo) + '/commits/';
    var flags = new Array(commits.length);
    var index = 0;
    var CONCURRENCY = 4;

    function worker() {
      if (index >= commits.length) return Promise.resolve();
      var i = index++;
      var sha = commits[i].sha;
      // 单条提交详情：含 files[]。TTL 用默认值即可，缓存 5 分钟。
      return self._get(base + enc(sha), { ttl: DEFAULT_TTL }).then(function (res) {
        var files = ((res.data || {}).files) || [];
        if (!files.length) return true; // 没给 files：保守保留
        return files.some(function (f) {
          var name = f.filename || '';
          if (name === fullPath) return true;
          // 移动/重命名时旧路径也算相关
          var prev = f.previous_filename || f.previous || '';
          return prev === fullPath;
        });
      }).catch(function () { return true; }) // 校验失败：保守保留
        .then(function (keep) { flags[i] = keep; return worker(); });
    }

    var workers = [];
    for (var w = 0; w < Math.min(CONCURRENCY, commits.length); w++) workers.push(worker());
    return Promise.all(workers).then(function () {
      return commits.filter(function (commit, i) { return flags[i] !== false; });
    });
  };

  GitHubDocs.prototype.getFileAtRef = function (relPath, sha) {
    return this.getFile(relPath, { ref: sha });
  };

  /**
   * 读取二进制资源（图片等），返回 bytes 与 mime。
   * 不再顺手拼 dataUrl：大图拼一次 base64 会多占一倍内存，
   * 需要 dataUrl 的调用方（预览）自己按需转换即可。
   */
  GitHubDocs.prototype.getBinary = function (relPath, options) {
    options = options || {};
    var self = this;
    var ref = options.ref || this.branch;
    var mime = guessMime(relPath);
    var path = this._apiPath(relPath) + '?ref=' + enc(ref);
    return this._get(path, {
      ttl: options.ref ? 0 : DEFAULT_TTL,
      force: !!options.force
    }).then(function (res) {
      if (!res.data || typeof res.data !== 'object') return null;
      var meta = res.data;
      if (meta.size === 0) {
        return { path: relPath, bytes: new Uint8Array(0), mime: mime, sha: meta.sha, etag: res.etag, fromCache: !!res.fromCache };
      }
      // 大于 1MB 的二进制同样没有 content，改用 raw 直接取字节流
      if (!meta.content || meta.encoding === 'none') {
        return self._getBinaryRaw(relPath, ref).then(function (bytes) {
          return {
            path: relPath, bytes: bytes, mime: mime,
            sha: meta.sha, etag: res.etag, fromCache: false, raw: true
          };
        });
      }
      return {
        path: relPath,
        bytes: base64ToBytes(meta.content),
        mime: mime,
        sha: meta.sha,
        etag: res.etag,
        fromCache: !!res.fromCache
      };
    }).catch(function (err) {
      if (err.status === 404) return null;
      throw err;
    });
  };

  /** 走 raw 媒体类型读取二进制，用于超过 1MB 的资源文件 */
  GitHubDocs.prototype._getBinaryRaw = function (relPath, ref) {
    var path = this._apiPath(relPath) + '?ref=' + enc(ref || this.branch);
    return this._get(path, { raw: 'bytes', cache: false, force: true }).then(function (res) {
      if (res.data instanceof Uint8Array) return res.data;
      if (res.data && res.data.byteLength !== undefined) return new Uint8Array(res.data);
      return new Uint8Array(0);
    });
  };

  /** 上传二进制资源；入参可为 dataUrl / ArrayBuffer / Uint8Array */
  GitHubDocs.prototype.putBinary = function (relPath, source, message, sha, mime) {
    var bytes;
    if (typeof source === 'string') {
      bytes = dataUrlToBytes(source).bytes;
    } else {
      bytes = source;
    }
    var self = this;
    var body = {
      message: message || 'docs: upload asset',
      content: bytesToBase64(bytes),
      branch: this.branch
    };
    if (sha) body.sha = sha;
    function send() {
      return self._enqueue({
        method: 'PUT',
        path: self._apiPath(relPath),
        headers: { 'Content-Type': 'application/json' },
        body: body
      });
    }
    function done(res) {
      self.invalidateDoc(relPath);
      self.invalidateTree();
      var payload = res.data || {};
      // 不再回传 dataUrl：上传大图时那会额外造一份 base64 字符串，
      // 调用方都只需要成功与否，二进制已经在调用方手里。
      return {
        sha: payload.content && payload.content.sha || null,
        commit: payload.commit || null,
        bytes: bytes,
        mime: mime || guessMime(relPath)
      };
    }
    return send().then(done).catch(function (err) {
      if (err.code !== 'EMPTY_REPO') throw err;
      return self._bootstrapEmptyRepo().then(function () { return send().then(done); });
    });
  };

  // ---------- Git Data API：批量提交与大文件写入 ----------
  // contents API 对单文件写入有平台限制（大文件会被拒绝，且一次只能提交一个文件）。
  // Git Data 通道没有这个门槛：blob → tree → commit → ref 快进，一次提交可携带多个文件，
  // 单文件上限提高到 100MB。代价是 tree 提交不会像 contents API 那样用 sha 校验冲突，
  // 所以调用前必须先比对远端 sha（见 remoteShas），否则会静默覆盖别人的提交。

  GitHubDocs.prototype._gitBase = function () {
    return '/repos/' + enc(this.owner) + '/' + enc(this.repo) + '/git';
  };

  /** 分支头：{commitSha, treeSha}；分支还没有提交时抛 EMPTY_REPO，由上层初始化 */
  GitHubDocs.prototype._headCommit = function () {
    var self = this;
    function emptyError() {
      var err = new Error('分支还没有任何提交');
      err.code = 'EMPTY_REPO';
      err.status = 409;
      return err;
    }
    var refPath = this._gitBase() + '/ref/heads/' + enc(this.branch);
    return this._get(refPath, { cache: false, ttl: 0 }).then(function (res) {
      var sha = res.data && res.data.object && res.data.object.sha;
      if (!sha) throw emptyError();
      return self._get(self._gitBase() + '/commits/' + enc(sha), { cache: false, ttl: 0 })
        .then(function (commit) {
          var tree = commit.data && commit.data.tree && commit.data.tree.sha;
          if (!tree) throw emptyError();
          return { commitSha: sha, treeSha: tree };
        });
    }).catch(function (err) {
      // 空仓库返回 409；分支名写错也返回 404。两种情况都交给 _bootstrapEmptyRepo 兜底，
      // 真正的仓库/权限错误会在初始化那一步以更准确的文案抛出来。
      if (err.code === 'EMPTY_REPO' || err.status === 404 || err.status === 409) throw emptyError();
      throw err;
    });
  };

  /** 保证分支可用：空仓库先写初始提交再返回 head */
  GitHubDocs.prototype._ensureBranch = function () {
    var self = this;
    return this._headCommit().catch(function (err) {
      if (err.code !== 'EMPTY_REPO') throw err;
      return self._bootstrapEmptyRepo().then(function () { return self._headCommit(); });
    });
  };

  /** 上传单个 blob，返回 sha。content 为文本；binary 为 true 时按字节处理 */
  GitHubDocs.prototype.putBlob = function (content, binary) {
    var base64 = binary ? bytesToBase64(content) : b64encode(content);
    return this._enqueue({
      method: 'POST',
      path: this._gitBase() + '/blobs',
      headers: { 'Content-Type': 'application/json' },
      body: { content: base64, encoding: 'base64' }
    }).then(function (res) {
      var sha = res.data && res.data.sha;
      if (!sha) {
        var err = new Error('blob 上传成功但未返回 sha');
        err.retryable = true;
        throw err;
      }
      return sha;
    });
  };

  /** 读分支 tree 里每个文件的 blob sha（相对 rootDir），用于提交前发现外部改动 */
  GitHubDocs.prototype.remoteShas = function () {
    var self = this;
    var path = this._gitBase() + '/trees/' + enc(this.branch) + '?recursive=1';
    return this._get(path, { cache: false, ttl: 0 }).then(function (res) {
      var data = res.data || {};
      var prefix = self.rootDir ? self.rootDir + '/' : '';
      var shas = {};
      (data.tree || []).forEach(function (item) {
        if (item.type !== 'blob' || !item.path) return;
        if (prefix && item.path.indexOf(prefix) !== 0) return;
        shas[prefix ? item.path.slice(prefix.length) : item.path] = item.sha;
      });
      return { shas: shas, truncated: !!data.truncated };
    }).catch(function (err) {
      if (err.code === 'EMPTY_REPO' || err.status === 404 || err.status === 409) {
        return { shas: {}, truncated: false };
      }
      throw err;
    });
  };

  /** 只读一个文件的 blob sha，用于 tree 被截断（超大仓库）时逐个核对 */
  GitHubDocs.prototype.statFile = function (relPath) {
    var path = this._apiPath(relPath) + '?ref=' + enc(this.branch);
    return this._get(path, { ttl: 0, cache: false }).then(function (res) {
      var meta = res.data;
      if (!meta || Array.isArray(meta)) return null;
      return { sha: meta.sha, size: meta.size || 0 };
    }).catch(function (err) {
      if (err.status === 404) return null;
      throw err;
    });
  };

  /**
   * 批量提交：把 entries 合并成一次 commit。
   * entries: [{ path, text, delete? }]  path 相对 rootDir；delete 为 true 表示删除
   * options: { message, maxAttempts }
   * 返回 { commitSha, files: [{path, sha}], deleted: [path], failures: [{path, error}] }
   * 单个 blob 失败只进 failures，不影响同批其它文件——万级文件同步不能一错全停。
   */
  GitHubDocs.prototype.commitBatch = function (entries, options) {
    options = options || {};
    var self = this;
    var prefix = this.rootDir ? this.rootDir + '/' : '';
    var message = options.message || 'docs: sync';
    var maxAttempts = options.maxAttempts || 3;

    function fullPath(rel) {
      return prefix + String(rel).replace(/^\/+/, '');
    }

    function uploadBlobs() {
      var uploaded = [];
      var failures = [];
      return entries.reduce(function (chain, entry) {
        return chain.then(function () {
          var rel = String(entry.path);
          if (entry.delete) {
            uploaded.push({ rel: rel, path: fullPath(rel), sha: null });
            return null;
          }
          return self.putBlob(entry.bytes || entry.text, !!entry.bytes).then(function (sha) {
            uploaded.push({ rel: rel, path: fullPath(rel), sha: sha });
          }, function (err) {
            failures.push({ path: rel, error: err });
          });
        });
      }, Promise.resolve()).then(function () {
        return { uploaded: uploaded, failures: failures };
      });
    }

    function commitOnce(uploaded) {
      var tree = uploaded.map(function (item) {
        // sha 为 null 表示删除该路径（GitHub tree API 的删除语义）
        return { path: item.path, mode: '100644', type: 'blob', sha: item.sha };
      });
      var json = { 'Content-Type': 'application/json' };
      return self._headCommit().then(function (head) {
        return self._enqueue({
          method: 'POST',
          path: self._gitBase() + '/trees',
          headers: json,
          body: { base_tree: head.treeSha, tree: tree }
        }).then(function (res) {
          var treeSha = res.data && res.data.sha;
          if (!treeSha) throw new Error('创建 tree 失败：未返回 sha');
          return self._enqueue({
            method: 'POST',
            path: self._gitBase() + '/commits',
            headers: json,
            body: { message: message, tree: treeSha, parents: [head.commitSha] }
          }).then(function (commitRes) {
            var commitSha = commitRes.data && commitRes.data.sha;
            if (!commitSha) throw new Error('创建 commit 失败：未返回 sha');
            return self._enqueue({
              method: 'PATCH',
              path: self._gitBase() + '/refs/heads/' + enc(self.branch),
              headers: json,
              body: { sha: commitSha, force: false }
            }).then(function () {
              return { commitSha: commitSha, treeSha: treeSha };
            });
          });
        });
      });
    }

    function attempt(uploaded, times) {
      return commitOnce(uploaded).catch(function (err) {
        // 上传期间有人提交：重取 head 后在最新树上重放，blob 已存在不必重传
        if (err.code === 'NON_FAST_FORWARD' && times < maxAttempts) {
          self.onLog('远端有新提交，已在最新版本上重新提交（' + times + '/' + maxAttempts + '）');
          return attempt(uploaded, times + 1);
        }
        throw err;
      });
    }

    return this._ensureBranch().then(function () {
      return uploadBlobs();
    }).then(function (out) {
      var result = {
        commitSha: null,
        files: out.uploaded.filter(function (i) { return i.sha; }).map(function (i) { return { path: i.rel, sha: i.sha }; }),
        deleted: out.uploaded.filter(function (i) { return !i.sha; }).map(function (i) { return i.rel; }),
        failures: out.failures
      };
      if (!out.uploaded.length) return result;
      return attempt(out.uploaded, 1).then(function (info) {
        result.commitSha = info.commitSha;
        // 提交后本地缓存里的 blob sha 全部过期，统一作废
        out.uploaded.forEach(function (item) { self.invalidateDoc(item.rel); });
        self.invalidateTree();
        return result;
      });
    });
  };

  GitHubDocs.prototype.invalidateAsset = function (relPath) {
    this.invalidateDoc(relPath);
  };

  function guessMime(path) {
    var ext = String(path).split('.').pop().toLowerCase();
    var map = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon' };
    return map[ext] || 'application/octet-stream';
  }

  global.GitHubDocs = GitHubDocs;
  global.GitHubDocs.encode = b64encode;
  global.GitHubDocs.decode = b64decode;
  global.GitHubDocs.bytesToBase64 = bytesToBase64;
  global.GitHubDocs.base64ToBytes = base64ToBytes;
  global.GitHubDocs.ready = loadApiCache();
})(window);
