/* 应用控制器：负责装配各模块、管理会话状态与 GitHub 同步流程 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var UI = App.UI;
  var el = UI.el;
  var I18n = App.I18n;
  var Features = App.Features;

  var KEY_SETTINGS = 'docs-kb:settings';
  var KEY_BINDING = 'docs-kb:binding';
  var KEY_FOLDERS = 'docs-kb:folders';
  var KEY_LAST_SYNC = 'docs-kb:lastSync';
  var KEY_PINNED = 'docs-kb:pinnedTabs';
  var KEY_TAB_META = 'docs-kb:tabMeta';
  var KEY_TAB_ORDER = 'docs-kb:tabOrder';
  var KEY_OFFLINE = 'docs-kb:offline';
  var TREE_TTL = 60 * 1000;
  var mobileQuery = window.matchMedia ? window.matchMedia('(max-width: 820px)') : null;

  var defaultSettings = {
    theme: 'light', locale: 'zh-CN', fontSize: 14, tabSize: 2,
    autoSave: true, autoSync: false, autoSyncDelay: 10,
    defaultMode: 'split', showToolbar: true, showOutline: true,
    lineNumbers: true, wordWrap: true, spellCheck: false, syntaxHighlight: true,
    previewSyncScroll: true, autoCloseBrackets: true, smartList: true, fontFamily: 'mono',
    // 快捷键覆盖表：动作 id → 键位；空字符串表示用户主动关闭该动作的快捷键
    shortcuts: {},
    sidebarWidth: 272, outlineWidth: 236,
    maxPinnedTabs: 8, maxTabs: 20,
    maxFetch: 40, maxRetries: 2, requestTimeout: 30, syncTimeout: 120,
    // 内部兼容标记：旧版本默认关闭括号补全，升级后首次加载时迁移一次
    smartKeysVersion: 1
  };

  var state = {
    settings: Object.assign({}, defaultSettings),
    binding: { token: '', owner: '', repo: '', branch: 'main', rootDir: 'docs', remember: true },
    folders: [],
    assets: [],
    pendingAssets: [],
    pendingAssetDeletes: [],
    lastSync: 0,
    offline: false,
    syncing: false,
    activePath: null,
    tabs: [],
    tabOrder: [],
    tabMeta: {},
    pinned: [],
    dirty: {},
    logs: [],
    timer: null,
    autoSyncTimer: null,
    // 正文按需异步载入，用它丢弃过期的读取结果
    openToken: 0
  };

  var dom = {};
  var ctx = {};
  var store, client, explorer, editor, images, settingsPanel;
  var storage = App.Storage;

  function writeJSON(key, value) {
    if (storage) storage.kvPut(key, value).catch(function () { /* 忽略写入失败 */ });
  }

  // 应用元数据（设置 / 绑定 / 文件夹 / 时间 / 固定标签）统一从 IndexedDB 读取
  function loadState() {
    if (!storage) return Promise.resolve();
    return storage.init().then(function () {
      return Promise.all([
        storage.kvGet(KEY_SETTINGS), storage.kvGet(KEY_BINDING), storage.kvGet(KEY_FOLDERS),
        storage.kvGet(KEY_LAST_SYNC), storage.kvGet(KEY_PINNED),
        storage.kvGet(KEY_TAB_META), storage.kvGet(KEY_TAB_ORDER), storage.kvGet(KEY_OFFLINE),
        storage.getAll('assets'), storage.getAll('assetPending'), storage.getAll('assetDeletes')
      ]);
    }).then(function (values) {
      var settings = values[0], binding = values[1];
      // 旧版本 autoCloseBrackets 默认关闭：升级到智能键版本时迁移为开启一次，之后尊重用户选择
      if (settings && typeof settings === 'object' && settings.smartKeysVersion !== 1 &&
          settings.autoCloseBrackets === false) {
        settings = Object.assign({}, settings, { autoCloseBrackets: true, smartKeysVersion: 1 });
      }
      state.settings = Object.assign({}, defaultSettings, settings && typeof settings === 'object' ? settings : {});
      state.binding = binding && typeof binding === 'object' ? Object.assign({
        token: '', owner: '', repo: '', branch: 'main', rootDir: 'docs', remember: true
      }, binding) : state.binding;
      // 兼容旧版本 addFolder 漏拼路径段产生的 "A/" 等畸形条目，避免树里出现空名文件夹、
      // 也避免导入时 cleanPath 把目标 "A/" 折叠回源文件夹 "A"
      var folders = Array.isArray(values[2]) ? values[2] : [];
      state.folders = [];
      folders.forEach(function (folder) {
        var path = cleanPath(folder);
        if (path && state.folders.indexOf(path) < 0) state.folders.push(path);
      });
      state.folders.slice().forEach(function (path) {
        var parent = dirname(path);
        while (parent) {
          if (state.folders.indexOf(parent) < 0) state.folders.push(parent);
          parent = dirname(parent);
        }
      });
      state.lastSync = Number(values[3]) || 0;
      state.pinned = Array.isArray(values[4]) ? values[4] : [];
      state.tabMeta = values[5] && typeof values[5] === 'object' ? values[5] : {};
      state.tabOrder = Array.isArray(values[6]) ? values[6].filter(function (p) { return typeof p === 'string'; }) : [];
      // 离线状态跨刷新保留：显式存过 false/true 才覆盖默认在线
      state.offline = values[7] === undefined || values[7] === null ? false : !!values[7];
      state.assets = Array.isArray(values[8]) ? values[8] : [];
      function paths(value) {
        return (Array.isArray(value) ? value : [])
          .map(function (item) { return item && item.path ? String(item.path) : (typeof item === 'string' ? item : ''); })
          .filter(Boolean);
      }
      state.pendingAssets = paths(values[9]);
      state.pendingAssetDeletes = paths(values[10]);
    }).catch(function () { /* 存储不可用时保留默认值 */ });
  }

  // ---------- 通用能力（供模块调用） ----------
  function t(key, params) { return I18n.t(key, params); }

  function log(message) {
    var time = new Date().toLocaleTimeString();
    var line = '[' + time + '] ' + message;
    state.logs.push(line);
    if (state.logs.length > 200) state.logs.shift();
    if (dom.logPanel && !dom.logPanel.hidden) dom.logPanel.textContent = state.logs.join('\n');
    if (global.console) console.log(line);
  }

  function toast(message, type) { UI.toast(message, type); }

  // ---- 全局兜底：没被接住的异常也要让用户看见，而不是只躺在控制台 ----
  var lastErrorSig = '';
  var lastErrorAt = 0;
  /** 从堆栈里挑出第一个本项目文件位置，方便直接把「在哪一行」报给用户 */
  function errorLocation(err) {
    var stack = String((err && err.stack) || '');
    var lines = stack.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var match = /((?:[A-Za-z0-9_\-./]+\.js|sw\.js):\d+:\d+)/.exec(lines[i]);
      if (match) return match[1];
    }
    return '';
  }
  function reportUnexpectedError(err, source) {
    var message = String((err && err.message) || err || 'unknown');
    var location = errorLocation(err);
    if (global.console) console.error('[app] 未捕获的异常（' + source + '）：', err);
    try {
      log(t('log.unexpectedError', { msg: message }) + (location ? '（' + location + '）' : ''));
      // 同一个错误 5 秒内只弹一次，避免在渲染循环里刷屏
      var sig = String((err && err.stack) || message);
      var now = Date.now();
      if (sig === lastErrorSig && now - lastErrorAt < 5000) return;
      lastErrorSig = sig;
      lastErrorAt = now;
      toast(t('toast.unexpectedError', { msg: message }), 'danger');
    } catch (e) { /* 兜底逻辑自己出错时保持沉默，别制造二次异常 */ }
  }
  if (global.addEventListener) {
    global.addEventListener('error', function (event) {
      // 图片/脚本加载失败也会走到这里，但没有 error 对象，这类不该打扰用户
      if (!event || !event.error) return;
      reportUnexpectedError(event.error, 'error');
    });
    global.addEventListener('unhandledrejection', function (event) {
      reportUnexpectedError(event && event.reason, 'unhandledrejection');
    });
  }

  /**
   * 还有没写进本地的改动吗。
   * 关标签页/刷新时用它拦一下：自动保存关掉时，这是最后一道防线。
   */
  function hasUnsavedDocs() {
    for (var path in state.dirty) {
      if (Object.prototype.hasOwnProperty.call(state.dirty, path) && state.dirty[path]) return true;
    }
    return false;
  }
  if (global.addEventListener) {
    global.addEventListener('beforeunload', function (event) {
      if (!hasUnsavedDocs()) return;
      event.preventDefault();
      event.returnValue = '';
      return '';
    });
  }

  function hasLocalChanges() {
    return !!(store && store.pending && Object.keys(store.pending).length > 0) ||
      state.pendingAssets.length > 0 || state.pendingAssetDeletes.length > 0;
  }

  function clearAutoSyncTimer() {
    if (state.autoSyncTimer) clearTimeout(state.autoSyncTimer);
    state.autoSyncTimer = null;
  }

  // 本地每次改动都重新计时；到点后只同步一次，手动同步进行中则顺延
  function autoSyncReady() {
    return state.settings.autoSync && !state.offline && !!state.binding.owner && !!state.binding.repo && hasLocalChanges();
  }

  function scheduleAutoSync() {
    clearAutoSyncTimer();
    if (!autoSyncReady()) return;
    var delay = Math.max(1, Number(state.settings.autoSyncDelay) || 10);
    function run() {
      state.autoSyncTimer = null;
      if (!autoSyncReady()) return;
      if (state.syncing) {
        state.autoSyncTimer = setTimeout(run, 1000);
        return;
      }
      syncNow(false);
    }
    state.autoSyncTimer = setTimeout(run, delay * 1000);
  }

  function setSetting(key, value) {
    state.settings[key] = value;
    writeJSON(KEY_SETTINGS, state.settings);
    applySettings();
    // editor.setMode 内部会在窄屏把 split 归为 source；设置值本身保持不变
    if (key === 'defaultMode' && editor) editor.setMode(value);
    if (key === 'theme') updateHeader();
    if (key === 'maxRetries' || key === 'requestTimeout') refreshClient();
    if (key === 'autoSync') {
      if (value) scheduleAutoSync();
      else clearAutoSyncTimer();
    }
    if (key === 'autoSyncDelay') scheduleAutoSync();
  }

  function applySettings() {
    document.documentElement.setAttribute('data-theme', state.settings.theme === 'dark' ? 'dark' : 'light');
    document.documentElement.style.setProperty('--editor-font-size', (state.settings.fontSize || 14) + 'px');
    var fonts = {
      mono: "'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
      system: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft YaHei', sans-serif",
      serif: "Georgia, 'Times New Roman', 'Songti SC', serif"
    };
    document.documentElement.style.setProperty('--editor-font-family', fonts[state.settings.fontFamily] || fonts.mono);
    if (dom.workspace) {
      dom.workspace.style.setProperty('--sidebar-w', Math.max(160, state.settings.sidebarWidth || 272) + 'px');
      dom.workspace.style.setProperty('--outline-w', Math.max(160, state.settings.outlineWidth || 236) + 'px');
      dom.workspace.classList.toggle('no-outline', state.settings.showOutline === false);
      dom.workspace.classList.toggle('no-sidebar', state.settings.showSidebar === false);
    }
    // 活动栏图标跟随设置同步高亮，保证从设置里切换折叠也与图标状态一致
    if (dom.activityBar) {
      var activityButtons = dom.activityBar.querySelectorAll('.activity-btn');
      if (activityButtons[0]) activityButtons[0].classList.toggle('active', state.settings.showSidebar !== false);
      if (activityButtons[1]) activityButtons[1].classList.toggle('active', state.settings.showOutline !== false);
    }
    if (editor) {
      editor.textarea.style.fontSize = (state.settings.fontSize || 14) + 'px';
      editor.textarea.style.tabSize = state.settings.tabSize || 2;
      editor.textarea.spellcheck = state.settings.spellCheck === true;
      editor.textarea.wrap = state.settings.wordWrap === false ? 'off' : 'soft';
      editor.root.classList.toggle('no-line-numbers', state.settings.lineNumbers === false);
      editor.root.classList.toggle('no-word-wrap', state.settings.wordWrap === false);
      // 折行/字体/字号/行号显示变化后，行号列需要按新的排版重新测量
      if (editor.refreshLineNumbers) editor.refreshLineNumbers();
      if (editor.refreshHighlight) editor.refreshHighlight();
      var toolbar = editor.root.querySelector('.editor-toolbar');
      if (toolbar) toolbar.style.display = state.settings.showToolbar === false ? 'none' : '';
      // 快捷键改动后按钮提示要同步（设置里改绑/清除都走 applySettings）
      if (editor.refreshToolbarHints) editor.refreshToolbarHints();
      if (editor.refreshSyncToggle) editor.refreshSyncToggle();
    }
  }

  function setLocale(locale) {
    if (!I18n.setLocale(locale)) return;
    state.settings.locale = locale;
    writeJSON(KEY_SETTINGS, state.settings);
    refreshExplorer();
    renderTabs();
    updateHeader();
    updateDocStats();
    if (editor) editor.renderPreview();
  }

  function createClient() {
    var b = state.binding;
    if (!b.token || !b.owner || !b.repo) return null;
    var retries = Number(state.settings.maxRetries);
    if (!isFinite(retries)) retries = 2;
    retries = Math.max(0, Math.min(5, Math.round(retries)));
    return new GitHubDocs({
      token: b.token, owner: b.owner, repo: b.repo,
      branch: b.branch || 'main', rootDir: b.rootDir == null ? 'docs' : b.rootDir,
      maxRetries: retries,
      requestTimeout: state.settings.requestTimeout,
      onLog: function (msg) { log(msg); }
    });
  }

  function bindingSignature(b) {
    b = b || {};
    return [b.owner || '', b.repo || '', b.branch || 'main',
      b.rootDir == null ? 'docs' : String(b.rootDir)].join('|');
  }

  /**
   * 绑定变更保护：目标仓库/分支/目录与当前不同、且本地已有文档或待同步内容时，
   * 让用户先决定旧仓库残留数据怎么处理，避免旧文档被静默推到新仓库。
   * 返回 Promise<boolean>：false 表示用户取消了本次绑定。
   */
  function prepareBinding(binding) {
    var next = Object.assign({}, binding);
    if (bindingSignature(next) === bindingSignature(state.binding)) return Promise.resolve(true);
    if (!store) return Promise.resolve(true);
    var docCount = store.list().length;
    var pendingCount = store.pendingList().length + state.pendingAssets.length + state.pendingAssetDeletes.length;
    if (!docCount && !pendingCount) return Promise.resolve(true);
    var target = [next.owner, next.repo].filter(Boolean).join('/');
    return new Promise(function (resolve) {
      var decided = false;
      var dialog = UI.modal({
        title: t('binding.switchTitle'),
        content: [
          el('div', { class: 'modal-note', text: t('binding.switchIntro', {
            target: target, branch: next.branch || 'main', docs: docCount, pending: pendingCount
          }) })
        ],
        actions: [
          UI.button({ label: t('common.cancel'), onClick: function () { dialog.close(); } }),
          UI.button({ label: t('binding.keepLocal'), onClick: function () {
            decided = true;
            store.resetForBinding(true);
            resolve(true);
            dialog.close();
          } }),
          UI.button({ label: t('binding.clearLocal'), variant: 'primary', onClick: function () {
            decided = true;
            store.resetForBinding(false);
            resolve(true);
            dialog.close();
          } })
        ],
        onClose: function () { if (!decided) resolve(false); }
      });
    });
  }

  function setBinding(binding) {
    var changed = bindingSignature(binding) !== bindingSignature(state.binding);
    state.binding = Object.assign({}, binding);
    state.binding.token = String(state.binding.token || '').trim();
    var persisted = Object.assign({}, state.binding);
    if (!persisted.remember) persisted.token = '';
    writeJSON(KEY_BINDING, persisted);
    client = createClient();
    // 设置面板持有 ctx 对象并长期读取 ctx.binding，这里必须同步指向新对象
    if (ctx) ctx.binding = state.binding;
    if (changed) {
      state.lastSync = null;
      writeJSON(KEY_LAST_SYNC, null);
    }
    updateHeader();
    refreshExplorer();
    scheduleAutoSync();
    // 换了仓库/分支/目录后先拉一次（保留本地文档时也允许顺带上传），
    // 避免旧版本“什么都没拉就提示同步完成”
    if (changed && client && !state.offline) {
      setTimeout(function () { pullFromRemote({ force: true, push: true }); }, 0);
    }
  }

  function refreshClient() { client = createClient(); updateHeader(); }

  function temporaryClient() {
    return new GitHubDocs({
      token: state.binding.token || '', maxRetries: state.settings.maxRetries || 0,
      requestTimeout: state.settings.requestTimeout,
      onLog: function (msg) { log(msg); }
    });
  }

  function listRepos() {
    var c = client && client.token === state.binding.token ? client : temporaryClient();
    return c.listRepos();
  }

  function listBranches(owner, repo) {
    var c = client && client.token === state.binding.token ? client : temporaryClient();
    return c.listBranches(owner, repo);
  }

  function dataUrlToBytes(dataUrl) {
    var comma = String(dataUrl).indexOf(',');
    if (comma < 0) return new Uint8Array(0);
    var meta = dataUrl.slice(0, comma);
    var body = dataUrl.slice(comma + 1);
    var binary;
    try { binary = global.atob ? global.atob(body) : ''; } catch (e) { return new Uint8Array(0); }
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
    if (meta.indexOf(';base64') < 0) {
      try { bytes = new TextEncoder().encode(decodeURIComponent(binary)); } catch (e) { /* 保留原字节 */ }
    }
    return bytes;
  }

  // 资源二进制与元数据分开存：assets 表只留 mime/大小，字节进 assetBlobs，
  // 目录树与启动流程都不必把图片内容读进内存。
  function saveAsset(path, dataUrl, mime) {
    if (!storage) return Promise.resolve();
    var bytes = dataUrlToBytes(dataUrl);
    return saveAssetBytes(path, bytes, mime || (String(dataUrl).match(/^data:([^;,]+)/) || [])[1]);
  }

  /** 直接以字节数组写入资源，省掉 dataUrl 编解码这一趟 */
  function saveAssetBytes(path, bytes, mime) {
    if (!storage) return Promise.resolve();
    var record = {
      path: String(path),
      mime: mime || mimeForPath(path),
      size: bytes ? bytes.length : 0
    };
    return storage.init().then(function () {
      return Promise.all([
        storage.put('assets', record.path, record),
        storage.put('assetBlobs', record.path, { path: record.path, bytes: bytes })
      ]);
    });
  }

  /** 读取资源二进制；老记录若还带 dataUrl/bytes 就地兼容 */
  function getAssetBytes(path) {
    if (!storage) return Promise.resolve(null);
    return storage.init().then(function () { return storage.get('assetBlobs', String(path)); })
      .then(function (blob) {
        if (blob && blob.bytes) return blob.bytes;
        return storage.get('assets', String(path)).then(function (record) {
          if (!record) return null;
          if (record.bytes) return record.bytes;
          if (record.dataUrl) return dataUrlToBytes(record.dataUrl);
          return null;
        });
      }, function () { return null; });
  }

  function fetchAsset(path) {
    if (!client || state.offline) return Promise.resolve(null);
    return client.getBinary(path).then(function (file) {
      if (!file) return null;
      var mime = file.mime || mimeForPath(path);
      // 直接落库原始字节，避免再绕一趟 base64
      if (storage && file.bytes) saveAssetBytes(path, file.bytes, mime).catch(function () {});
      if (!file.bytes) return null;
      return bytesToDataUrl(file.bytes, mime);
    }).catch(function () { return null; });
  }

  // 先查 IndexedDB 缓存，未命中再回源 GitHub 并缓存，离线也能查看已缓存图片
  function getAssetDataUrl(path) {
    if (!storage) return fetchAsset(path);
    return getAssetBytes(path).then(function (bytes) {
      if (bytes) {
        var record = findAsset(path);
        return bytesToDataUrl(bytes, (record && record.mime) || mimeForPath(path));
      }
      return fetchAsset(path);
    });
  }

  // ---------- 文件夹导出 / 导入（ZIP） ----------

  function cleanPath(path) {
    var parts = String(path == null ? '' : path).replace(/\\/g, '/').split('/');
    var out = [];
    parts.forEach(function (part) {
      if (!part || part === '.') return;
      if (part === '..') { out.pop(); return; }
      out.push(part.replace(/[<>:"|?*]/g, '-'));
    });
    return out.join('/');
  }

  function decodeLink(link) {
    try { return decodeURIComponent(link); } catch (e) { return link; }
  }

  function resolveRel(base, rel) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(rel)) return null;
    return cleanPath((rel.charAt(0) === '/' ? '' : (base || '')) + '/' + rel);
  }

  function relativeBetween(dir, target) {
    var from = dir ? dir.split('/') : [];
    var to = target.split('/');
    var i = 0;
    while (i < from.length && i < to.length && from[i] === to[i]) i++;
    var parts = from.slice(i).map(function () { return '..'; }).concat(to.slice(i));
    return parts.join('/') || target;
  }

  function rewriteLinks(text, oldDir, newDir, mapPath) {
    return String(text || '').replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (full, label, raw) {
      var match = /^(\S+)([\s\S]*)$/.exec(raw.trim());
      if (!match) return full;
      var link = decodeLink(match[1]);
      if (/^(?:data:|https?:|#|\/\/)/i.test(link)) return full;
      var oldAsset = resolveRel(oldDir, link);
      if (!oldAsset) return full;
      var newAsset = mapPath(oldAsset);
      if (!newAsset) return full;
      return '![' + label + '](' + relativeBetween(newDir, newAsset) + match[2] + ')';
    });
  }

  /** 扫描文档正文里的图片链接；入参是 { path, body } 数组，正文由调用方按需取 */
  function referencedAssets(docs) {
    var found = {};
    docs.forEach(function (doc) {
      var dir = dirname(doc.path);
      var body = String(doc.body || '');
      var re = /!\[([^\]]*)\]\(([^)]+)\)/g;
      var match;
      while ((match = re.exec(body))) {
        var token = /^(\S+)/.exec(match[2].trim());
        if (!token) continue;
        var link = decodeLink(token[1]);
        if (/^(?:data:|https?:|#|\/\/)/i.test(link)) continue;
        var path = resolveRel(dir, link);
        if (path) found[path] = true;
      }
    });
    return Object.keys(found);
  }

  function mimeForPath(path) {
    var ext = String(path).split('.').pop().toLowerCase();
    var map = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon', bmp: 'image/bmp'
    };
    return map[ext] || 'application/octet-stream';
  }

  function bytesToDataUrl(bytes, mime) {
    var chunk = 0x8000;
    var binary = '';
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    for (var i = 0; i < view.length; i += chunk) {
      binary += String.fromCharCode.apply(null, view.subarray(i, i + chunk));
    }
    var base64 = global.btoa ? global.btoa(binary) : '';
    return 'data:' + (mime || 'application/octet-stream') + ';base64,' + base64;
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 15000);
  }

  function exportArchive(folder) {
    folder = cleanPath(folder || '');
    var docs = store.list().filter(function (doc) {
      return !folder || doc.path.indexOf(folder + '/') === 0 || doc.path === folder;
    });
    if (!docs.length) { toast(t('transfer.empty'), 'warn'); return Promise.resolve(null); }
    var waiting = UI.busy(t('transfer.exporting'));
    var folderPaths = state.folders.filter(function (path) {
      return !folder || path.indexOf(folder + '/') === 0 || path === folder;
    });
    var assetRecords = {};
    var packedAssets = [];

    // 正文逐篇按需读盘：万级文档导出时不会一次性把全部正文塞进内存。
    // 每读完一篇就顺手抽出它的图片引用，正文本身随即释放。
    var assetPaths = [];
    var seenAssets = {};
    var entries = [];
    return docs.reduce(function (chain, doc) {
      return chain.then(function () {
        return store.getBody(doc.path).then(function (body) {
          referencedAssets([{ path: doc.path, body: body }]).forEach(function (path) {
            if (seenAssets[path]) return;
            seenAssets[path] = true;
            assetPaths.push(path);
          });
          entries.push({
            name: doc.path,
            data: DocsStore.serialize({
              title: doc.title, tags: doc.tags, body: body,
              updatedAt: doc.updatedAt, deviceId: doc.deviceId
            })
          });
        });
      });
    }, Promise.resolve()).then(function () {
      return (storage ? storage.init().then(function () { return storage.getAll('assets'); }) : Promise.resolve([]))
        .then(function (records) {
          (records || []).forEach(function (record) { if (record && record.path) assetRecords[record.path] = record; });
          return assetPaths.reduce(function (chain, path) {
            if (!assetRecords[path]) return chain;
            return chain.then(function () {
              return getAssetBytes(path).then(function (data) {
                if (!data) return;
                entries.push({ name: path, data: data });
                packedAssets.push(path);
              });
            });
          }, Promise.resolve());
        });
    }).then(function () {
        var manifest = {
          version: 1, type: 'docs-kb', root: folder,
          exportedAt: Date.now(),
          docs: docs.map(function (doc) { return doc.path; }),
          folders: folderPaths,
          assets: packedAssets
        };
        entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
        return App.Zip.create(entries);
      }).then(function (bytes) {
        var name = (folder ? folder.split('/').pop() : 'docs-kb') + '.zip';
        downloadBlob(new Blob([bytes], { type: 'application/zip' }), name);
        toast(t('toast.exported', { name: name }), 'ok');
        return name;
      }).catch(function (err) {
        toast(t('transfer.invalidZip', { msg: err && err.message || String(err) }), 'error');
        return null;
      }).then(function (name) { waiting.close(); return name; });
  }

  function mapImportPath(path, sourceRoot, targetPrefix) {
    var relative = path;
    if (sourceRoot && relative.indexOf(sourceRoot + '/') === 0) {
      relative = relative.slice(sourceRoot.length + 1);
    }
    return cleanPath(targetPrefix ? targetPrefix + '/' + relative : relative);
  }

  function parseArchive(bytes) {
    return App.Zip.read(bytes).then(function (files) {
      var byName = {};
      files.forEach(function (file) { byName[file.name] = file; });
      var manifest = byName['manifest.json'] ? JSON.parse(App.Zip.decodeText(byName['manifest.json'].data)) : null;
      var sourceRoot = manifest && manifest.root ? cleanPath(manifest.root) : '';
      var docNames = (manifest && Array.isArray(manifest.docs) ? manifest.docs : files
        .filter(function (file) { return /\.md$/i.test(file.name); })
        .map(function (file) { return file.name; })).filter(function (name) {
        return byName[name] && /\.md$/i.test(name);
      });
      var assetNames = (manifest && Array.isArray(manifest.assets) ? manifest.assets : files
        .filter(function (file) { return !/\.md$/i.test(file.name) && file.name !== 'manifest.json'; })
        .map(function (file) { return file.name; })).filter(function (name) {
        return !!byName[name] && !/\.md$/i.test(name);
      });
      return { files: byName, manifest: manifest, sourceRoot: sourceRoot, docNames: docNames, assetNames: assetNames };
    });
  }

  function buildImportPlan(parsed, target) {
    var plan = { docs: [], assets: [], folders: [], sourceRoot: parsed.sourceRoot, target: target };
    var sourceRoot = parsed.sourceRoot;
    parsed.docNames.forEach(function (name) {
      var to = mapImportPath(name, sourceRoot, target);
      if (!to) return;
      var text = App.Zip.decodeText(parsed.files[name].data);
      plan.docs.push({
        from: name, to: to, text: text,
        local: store.get(to),
        conflict: !!store.get(to)
      });
    });
    parsed.assetNames.forEach(function (name) {
      var to = mapImportPath(name, sourceRoot, target);
      if (to) plan.assets.push({ from: name, to: to, bytes: parsed.files[name].data });
    });
    var manifestFolders = parsed.manifest && Array.isArray(parsed.manifest.folders) ? parsed.manifest.folders : [];
    manifestFolders.forEach(function (folder) {
      var to = mapImportPath(folder, sourceRoot, target);
      if (to && plan.folders.indexOf(to) < 0) plan.folders.push(to);
    });
    plan.docs.forEach(function (item) {
      var dir = dirname(item.to);
      while (dir) {
        if (plan.folders.indexOf(dir) < 0) plan.folders.push(dir);
        dir = dirname(dir);
      }
    });
    return plan;
  }

  function importDialog(plan, onConfirm) {
    var decisions = {};
    var content = [
      el('p', { class: 'muted', text: t('transfer.preview', {
        docs: plan.docs.length, assets: plan.assets.length, folders: plan.folders.length
      }) })
    ];
    if (plan.docs.some(function (item) { return item.conflict; })) {
      content.push(el('p', { class: 'muted', text: t('transfer.conflictIntro') }));
      var list = el('div', { class: 'conflict-list' });
      plan.docs.filter(function (item) { return item.conflict; }).forEach(function (item) {
        var overwriteBtn, skipBtn;
        function choose(value) {
          decisions[item.to] = value;
          overwriteBtn.classList.toggle('btn-primary', value === 'overwrite');
          skipBtn.classList.toggle('btn-primary', value === 'skip');
        }
        skipBtn = UI.button({ label: t('transfer.skip'), onClick: function () { choose('skip'); } });
        overwriteBtn = UI.button({ label: t('transfer.overwrite'), onClick: function () { choose('overwrite'); } });
        var local = item.local;
        // 正文按需加载：先占位，读到后再填，避免冲突预览把全文拉进内存
        var localPre = el('pre', { class: 'conflict-code', text: t('transfer.loading') });
        store.getBody(item.to).then(function (body) {
          localPre.textContent = DocsStore.serialize({
            title: local.title, tags: local.tags, body: body,
            updatedAt: local.updatedAt, deviceId: local.deviceId
          }).slice(0, 1200);
        }).catch(function () { localPre.textContent = ''; });
        list.appendChild(el('div', { class: 'conflict-item' }, [
          el('div', { class: 'conflict-item-head', text: item.to }),
          el('div', { class: 'conflict-columns' }, [
            el('div', { class: 'conflict-col' }, [
              el('div', { class: 'conflict-col-title', text: t('conflict.localVersion') }),
              localPre
            ]),
            el('div', { class: 'conflict-col' }, [
              el('div', { class: 'conflict-col-title', text: t('transfer.incomingVersion') }),
              el('pre', { class: 'conflict-code', text: item.text.slice(0, 1200) })
            ])
          ]),
          el('div', { class: 'conflict-actions' }, [skipBtn, overwriteBtn])
        ]));
      });
      content.push(list);
      content.push(el('div', { class: 'conflict-actions' }, [
        UI.button({ label: t('transfer.skipAll'), onClick: function () {
          plan.docs.forEach(function (item) { if (item.conflict) decisions[item.to] = 'skip'; });
          Array.prototype.forEach.call(list.querySelectorAll('.conflict-item .btn'), function (btn, i) {
            btn.classList.toggle('btn-primary', i % 2 === 0);
          });
        } }),
        UI.button({ label: t('transfer.overwriteAll'), onClick: function () {
          plan.docs.forEach(function (item) { if (item.conflict) decisions[item.to] = 'overwrite'; });
          Array.prototype.forEach.call(list.querySelectorAll('.conflict-item .btn'), function (btn, i) {
            btn.classList.toggle('btn-primary', i % 2 === 1);
          });
        } })
      ]));
    }
    var dialog = UI.modal({
      title: t('transfer.title'),
      wide: true,
      content: content,
      actions: [
        UI.button({ label: t('common.cancel'), onClick: function () { dialog.close(); } }),
        UI.button({ label: t('common.confirm'), variant: 'primary', onClick: function () {
          dialog.close();
          onConfirm(decisions);
        } })
      ]
    });
  }

  function applyImport(plan, decisions) {
    var waiting = UI.busy(t('transfer.importing'));
    var writes = Promise.resolve();
    plan.assets.forEach(function (asset) {
      writes = writes.then(function () {
        // 元数据进 assets、字节进 assetBlobs，与运行时写入保持一致
        return saveAssetBytes(asset.to, asset.bytes, mimeForPath(asset.to));
      });
    });
    return writes.then(function () {
      var skipped = 0;
      plan.docs.forEach(function (item) {
        if (item.conflict && decisions[item.to] !== 'overwrite') { skipped++; return; }
        var meta = DocsStore.parse(item.text);
        var oldDir = dirname(item.from);
        var newDir = dirname(item.to);
        var body = rewriteLinks(meta.body, oldDir, newDir, function (path) {
          return mapImportPath(path, plan.sourceRoot, plan.target);
        });
        var doc = store.upsert(item.to, {
          title: meta.title, tags: meta.tags, body: body
        });
        if (meta.updatedAt) doc.updatedAt = meta.updatedAt;
      });
      var folders = state.folders.slice();
      plan.folders.forEach(function (folder) {
        if (folders.indexOf(folder) < 0) folders.push(folder);
      });
      state.folders = folders;
      writeJSON(KEY_FOLDERS, folders);
      ctx.folders = folders;
      return { skipped: skipped };
    }).then(function (result) {
      return refreshAssetsAndExplorer().then(function () { return result; });
    }).then(function (result) {
      renderTabs();
      updateStatus();
      scheduleAutoSync();
      toast(t('toast.imported', {
        docs: plan.docs.length - result.skipped, assets: plan.assets.length, skipped: result.skipped
      }), 'ok');
    }).catch(function (err) {
      toast(t('transfer.invalidZip', { msg: err && err.message || String(err) }), 'error');
    }).then(function () { waiting.close(); });
  }

  function pickZip(callback) {
    var picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.zip,application/zip';
    picker.style.display = 'none';
    document.body.appendChild(picker);
    picker.addEventListener('change', function () {
      var file = picker.files && picker.files[0];
      picker.remove();
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { callback(new Uint8Array(reader.result)); };
      reader.onerror = function () { toast(t('transfer.invalidZip', { msg: 'FileReader' }), 'error'); };
      reader.readAsArrayBuffer(file);
    });
    picker.click();
  }

  function importArchive(folder) {
    folder = cleanPath(folder || '');
    pickZip(function (bytes) {
      parseArchive(bytes).then(function (parsed) {
        if (parsed.manifest) parsed.sourceRoot = cleanPath(parsed.manifest.root || '');
        else parsed.sourceRoot = '';
        var plan = buildImportPlan(parsed, folder);
        if (!plan.docs.length && !plan.assets.length) {
          toast(t('transfer.empty'), 'warn');
          return;
        }
        importDialog(plan, function (decisions) { return applyImport(plan, decisions); });
      }).catch(function (err) {
        var msg = err && err.message || String(err);
        var key = /DEFLATE unsupported|Unsupported ZIP compression/i.test(msg) ? 'transfer.noDeflate' : 'transfer.invalidZip';
        toast(t(key, { msg: msg }), 'error');
      });
    });
  }

  // ---------- 文档操作 ----------
  function dirname(path) {
    var i = String(path).lastIndexOf('/');
    return i < 0 ? '' : path.slice(0, i);
  }

  function uniquePath(folder, name) {
    var base = String(name).replace(/[\\/:*?"<>|]/g, '-').replace(/\.md$/i, '').trim() || t('editor.untitled');
    var path = (folder ? folder + '/' : '') + base + '.md';
    var n = 2;
    while (store.get(path) || state.folders.indexOf(path.replace(/\.md$/, '')) >= 0) {
      path = (folder ? folder + '/' : '') + base + '-' + n + '.md';
      n++;
    }
    return path;
  }

  function uniqueAssetPath(folder, name) {
    var clean = String(name || 'file').replace(/[\\/:*?"<>|]/g, '-').trim() || 'file';
    var dot = clean.lastIndexOf('.');
    var base = dot > 0 ? clean.slice(0, dot) : clean;
    var ext = dot > 0 ? clean.slice(dot) : '';
    var path = (folder ? folder + '/' : '') + clean;
    var n = 2;
    // storage.get 是异步的，必须逐级检查；直接放进 while 条件会因 Promise 恒为真而死循环
    function next() {
      if (!store.get(path) && !state.assets.some(function (a) { return a.path === path; })) return Promise.resolve(path);
      path = (folder ? folder + '/' : '') + base + '-' + n + ext;
      n++;
      return next();
    }
    return next();
  }

  function readFileAsText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('read failed')); };
      reader.readAsText(file);
    });
  }

  function readFileAsBytes(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(new Uint8Array(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('read failed')); };
      reader.readAsArrayBuffer(file);
    });
  }

  function queueAsset(path) {
    if (state.pendingAssets.indexOf(path) >= 0) return Promise.resolve();
    state.pendingAssets.push(path);
    if (!storage) return Promise.resolve();
    return storage.put('assetPending', path, { path: path, updatedAt: Date.now() });
  }

  function queueAssetDelete(path) {
    if (state.pendingAssetDeletes.indexOf(path) >= 0) return Promise.resolve();
    state.pendingAssetDeletes.push(path);
    if (!storage) return Promise.resolve();
    return storage.put('assetDeletes', path, { path: path, updatedAt: Date.now() });
  }

  // 目录树拖入文件：.md 作为文档入库，其他文件只写本地 IndexedDB，等待同步时才上传
  // preserveStructure=true 时按 file.__dropPath / webkitRelativePath 保留子目录结构
  function uploadFiles(files, folder, preserveStructure) {
    files = Array.prototype.slice.call(files || []).filter(Boolean);
    if (!files.length) return Promise.resolve();
    folder = cleanPath(folder || '');
    var busy = UI.busy(t('explorer.uploadingFiles', { count: files.length }));
    var chain = Promise.resolve();
    function segment(value) {
      return String(value || '').replace(/[\\/:*?"<>|]/g, '-').trim();
    }
    files.forEach(function (file) {
      chain = chain.then(function () {
        var relative = preserveStructure
          ? (file.__dropPath || file.webkitRelativePath || file.name || 'file')
          : (file.name || 'file');
        var parts = String(relative).replace(/\\/g, '/').split('/').map(segment).filter(Boolean);
        if (!parts.length) parts = [segment(file.name) || 'file'];
        var name = parts.pop();
        var dir = folder ? [folder].concat(parts).join('/') : parts.join('/');
        if (parts.length) addFolder(dir, true);
        if (/\.md$/i.test(name)) {
          return readFileAsText(file).then(function (text) {
            var parsed = DocsStore.parse(text);
            var path = uniquePath(dir, name);
            store.upsert(path, {
              title: parsed.title || name.replace(/\.md$/i, ''),
              tags: parsed.tags || [],
              body: parsed.body || text
            });
          });
        }
        // 二进制直接按 ArrayBuffer 读，省掉 dataUrl 中转，大文件内存占用减半
        return readFileAsBytes(file).then(function (bytes) {
          return uniqueAssetPath(dir, name).then(function (path) {
            var mime = file.type || mimeForPath(path);
            return saveAssetBytes(path, bytes, mime).then(function () { return queueAsset(path); });
          });
        });
      });
    });
    return chain.then(function () {
      return refreshAssetsAndExplorer();
    }).then(function () {
      updateStatus();
      scheduleAutoSync();
      ctx.toast(t('toast.uploadedFiles', { count: files.length }), 'ok');
    }).catch(function (err) {
      ctx.toast(t('editor.uploadFailed', { msg: err.message }), 'error');
    }).then(function () {
      busy.close();
    });
  }

  function downloadDoc(path) {
    var doc = store.get(path);
    if (!doc) return;
    var name = String(path).split('/').pop() || t('editor.untitled');
    store.getBody(path).then(function (body) {
      downloadBlob(new Blob([DocsStore.serialize({
        title: doc.title, tags: doc.tags, body: body,
        updatedAt: doc.updatedAt, deviceId: doc.deviceId
      })], { type: 'text/markdown;charset=utf-8' }), name);
    });
  }

  function reloadAssets() {
    if (!storage) return Promise.resolve();
    return storage.getAll('assets').then(function (list) { state.assets = Array.isArray(list) ? list : []; });
  }

  // 资源写入 / 删除后统一走这里：先以 IndexedDB 为准重建内存列表，再刷新目录树
  function refreshAssetsAndExplorer() {
    return reloadAssets().then(function () { refreshExplorer(); });
  }

  function findAsset(path) {
    return state.assets.filter(function (a) { return a && a.path === path; })[0] || null;
  }

  function downloadAsset(path) {
    var record = findAsset(path);
    if (!record) return;
    var mime = record.mime || mimeForPath(path);
    getAssetBytes(path).then(function (bytes) {
      if (!bytes) { toast(t('explorer.unsupportedPreview'), 'warn'); return; }
      downloadBlob(new Blob([bytes], { type: mime }), String(path).split('/').pop() || 'file');
    });
  }

  function deleteAsset(path) {
    if (!findAsset(path)) return Promise.resolve(false);
    return UI.confirm(t('explorer.confirmDeleteAsset', { name: String(path).split('/').pop() }), {
      title: t('explorer.deleteAsset'), okLabel: t('common.delete'), danger: true
    }).then(function (yes) {
      if (!yes) return false;
      var chain = Promise.resolve();
      if (storage) {
        chain = chain.then(function () {
          return Promise.all([
            storage.del('assets', path),
            storage.del('assetBlobs', path),
            storage.del('assetPending', path)
          ]);
        });
      }
      return chain.then(function () {
        state.assets = state.assets.filter(function (a) { return a && a.path !== path; });
        var index = state.pendingAssets.indexOf(path);
        if (index >= 0) state.pendingAssets.splice(index, 1);
        return queueAssetDelete(path);
      }).then(function () {
        return refreshAssetsAndExplorer();
      }).then(function () {
        updateStatus();
        scheduleAutoSync();
        toast(t('toast.deleted', { name: String(path).split('/').pop() }), 'ok');
        return true;
      });
    });
  }

  // 设置里「引用资源」批量清理未引用资产：不逐个弹确认，删完只刷新一次目录树
  function deleteAssets(paths) {
    var list = (Array.isArray(paths) ? paths : []).filter(function (path) { return !!findAsset(path); });
    if (!list.length) return Promise.resolve(0);
    var chain = Promise.resolve();
    if (storage) {
      chain = chain.then(function () {
        return Promise.all(list.map(function (path) {
          return Promise.all([
            storage.del('assets', path),
            storage.del('assetBlobs', path),
            storage.del('assetPending', path)
          ]);
        }));
      });
    }
    return chain.then(function () {
      list.forEach(function (path) {
        state.assets = state.assets.filter(function (a) { return a && a.path !== path; });
        var index = state.pendingAssets.indexOf(path);
        if (index >= 0) state.pendingAssets.splice(index, 1);
      });
      return Promise.all(list.map(function (path) { return queueAssetDelete(path); }));
    }).then(function () {
      return refreshAssetsAndExplorer();
    }).then(function () {
      updateStatus();
      scheduleAutoSync();
      return list.length;
    });
  }

  function previewAsset(path) {
    var record = findAsset(path);
    if (!record) return;
    var name = String(path).split('/').pop() || 'file';
    var ext = (name.split('.').pop() || '').toLowerCase();
    var mime = record.mime || mimeForPath(path);
    getAssetBytes(path).then(function (raw) {
      if (!raw) { toast(t('explorer.unsupportedPreview'), 'warn'); return; }
      var dataUrl = bytesToDataUrl(raw, mime);
      var content = [];
      if (/^(png|jpe?g|gif|webp|svg|bmp|ico)$/.test(ext)) {
        content.push(el('img', { src: dataUrl, style: { maxWidth: '100%', maxHeight: '60vh', display: 'block', margin: '0 auto' } }));
      } else if (/^(txt|md|json|csv|log|ya?ml|xml|css|js|ts|html?|ini|cfg|env|sh|py|java|go|rs|sql|toml)$/.test(ext)) {
        var text = App.Zip && App.Zip.decodeText ? App.Zip.decodeText(raw) : '';
        if (text.length > 512 * 1024) text = text.slice(0, 512 * 1024) + '\n…';
        content.push(el('pre', { class: 'asset-preview-text', text: text }));
      } else if (ext === 'pdf') {
        content.push(el('iframe', { src: dataUrl, style: { width: '100%', height: '60vh', border: 'none' } }));
      } else {
        content.push(el('div', { class: 'muted', text: t('explorer.unsupportedPreview') }));
      }
      UI.modal({
        title: name, wide: true, content: content,
        actions: [
          UI.button({ label: t('explorer.downloadAsset'), onClick: function () { downloadAsset(path); } }),
          UI.button({ label: t('common.close') })
        ]
      });
    });
  }

  function openDoc(path) {
    var doc = store.get(path);
    if (!doc) return;
    if (state.tabs.indexOf(path) < 0) {
      state.tabs.push(path);
      if (state.tabOrder.indexOf(path) < 0) state.tabOrder.push(path);
    }
    state.activePath = path;
    // 每次回到标签都刷新最后打开时间（用于超限淘汰）
    state.tabMeta[path] = { lastOpened: Date.now() };
    writeJSON(KEY_TAB_META, state.tabMeta);
    writeJSON(KEY_TAB_ORDER, state.tabOrder);
    enforceTabLimits();
    // 正文按需从 docBodies 载入，不再依赖启动时全量进内存。
    // 读取是异步的，用令牌防止快速切换文档时旧的读取结果覆盖新文档。
    var token = ++state.openToken;
    return store.getBody(path).then(function (body) {
      if (token !== state.openToken || state.activePath !== path) return null;
      var view = Object.assign({}, doc, { body: body });
      editor.open(view);
      editor.updateDirty();
      renderTabs();
      refreshExplorer();
      // 移动端：从文件/大纲页打开文档后直接进入编辑页，省去手动切 tab
      if (isMobileLayout()) setMobilePage('editor');
      return view;
    });
  }

  function writePinned(paths) {
    state.pinned = paths;
    writeJSON(KEY_PINNED, state.pinned);
  }

  function writeTabOrder() { writeJSON(KEY_TAB_ORDER, state.tabOrder); }

  /** 重命名 / 移动后同步 tabs、顺序与打开时间里的路径 */
  function renamePathInTabs(oldPath, newPath) {
    state.tabs = state.tabs.map(function (p) { return p === oldPath ? newPath : p; });
    state.tabOrder = state.tabOrder.map(function (p) { return p === oldPath ? newPath : p; });
    if (Object.prototype.hasOwnProperty.call(state.tabMeta, oldPath)) {
      state.tabMeta[newPath] = state.tabMeta[oldPath];
      delete state.tabMeta[oldPath];
      writeJSON(KEY_TAB_META, state.tabMeta);
    }
    writeTabOrder();
  }

  /**
   * 按设置里的上限裁剪标签：固定 / 非固定分别算，
   * 超出时淘汰最久未打开且非活动的标签。
   */
  function enforceTabLimits() {
    var plan = App.TabPlan;
    if (!plan) return;
    var result = plan.enforceLimits(state.tabOrder, state.pinned, state.tabMeta, {
      pinned: state.settings.maxPinnedTabs,
      unpinned: state.settings.maxTabs
    }, state.activePath);
    if (!result.removed.length) return;
    result.removed.forEach(function (path) {
      var i = state.tabs.indexOf(path);
      if (i >= 0) state.tabs.splice(i, 1);
      if (state.pinned.indexOf(path) >= 0) {
        state.pinned = state.pinned.filter(function (p) { return p !== path; });
        writeJSON(KEY_PINNED, state.pinned);
      }
      delete state.tabMeta[path];
    });
    state.tabOrder = result.kept;
    writeJSON(KEY_TAB_META, state.tabMeta);
    writeTabOrder();
    if (state.activePath && state.tabs.indexOf(state.activePath) < 0) {
      state.activePath = state.tabs[state.tabs.length - 1] || null;
      if (state.activePath) openDoc(state.activePath);
      else editor.clear();
    }
    toast(t('tab.limitReached', { count: result.removed.length }), 'warn');
  }

  function closeTab(path) {
    var index = state.tabs.indexOf(path);
    if (index < 0) return;
    if (state.dirty[path]) {
      var doc = store.get(path);
      if (doc && state.activePath === path) saveActive(true);
    }
    state.tabs.splice(index, 1);
    state.tabOrder = App.TabPlan.remove(state.tabOrder, [path]);
    writeTabOrder();
    delete state.tabMeta[path];
    writeJSON(KEY_TAB_META, state.tabMeta);
    if (state.pinned.indexOf(path) >= 0) writePinned(state.pinned.filter(function (p) { return p !== path; }));
    if (state.activePath === path) {
      state.activePath = state.tabs[Math.max(0, index - 1)] || null;
      if (state.activePath) openDoc(state.activePath);
      else editor.clear();
    }
    renderTabs();
    refreshExplorer();
  }

  /** 批量关闭标签：逐个走 closeTab，保留脏文档保存与活动标签切换的既有逻辑 */
  function closeTabs(paths) {
    paths.slice().forEach(function (path) { closeTab(path); });
  }

  function togglePin(path, pin) {
    var index = state.pinned.indexOf(path);
    var shouldPin = pin === undefined ? index < 0 : !!pin;
    if (shouldPin && index < 0) writePinned(state.pinned.concat([path]));
    else if (!shouldPin && index >= 0) writePinned(state.pinned.filter(function (p) { return p !== path; }));
    enforceTabLimits();
    renderTabs();
  }

  function activeDoc() { return state.activePath ? store.get(state.activePath) : null; }
  function activePath() { return state.activePath; }
  function isDirty(path) { return !!state.dirty[path]; }

  /** 红点=本地未保存，黄点=已保存本地待同步，绿点=已同步无改动 */
  function docStatus(path) {
    if (state.dirty[path]) return 'dirty';
    var doc = store.get(path);
    if (!doc) return 'synced';
    if (store.pending[path] || !doc.sha) return 'pending';
    return 'synced';
  }

  function statusDot(path) {
    var status = docStatus(path);
    return el('span', {
      class: 'doc-status-dot doc-status-' + status,
      title: t('doc.status.' + status), dataset: { docStatus: status }
    });
  }

  /** 输入时不重绘整棵树，只就地更新对应文档的状态点 */
  function updateDocStatusDots(path) {
    var status = docStatus(path);
    var title = t('doc.status.' + status);
    document.querySelectorAll('.tree-item[data-path], .doc-tab[data-path]').forEach(function (node) {
      if (node.dataset.path !== path) return;
      var dot = node.querySelector('.doc-status-dot');
      if (dot) {
        dot.className = 'doc-status-dot doc-status-' + status;
        dot.dataset.docStatus = status;
        dot.title = title;
      }
      var label = node.querySelector('.tree-label');
      if (label) {
        label.classList.toggle('doc-name-dirty', status === 'dirty');
        label.classList.toggle('doc-name-pending', status === 'pending' && state.settings.autoSync !== false && !state.offline);
      }
    });
  }

  function syncDraftTitle() {
    if (!state.activePath) return;
    var doc = store.get(state.activePath);
    if (!doc) return;
    var title = editor.titleInput.value.trim();
    if (title && doc.title !== title) doc.title = title; // 仅更新内存标题用于即时展示，保存由 store.upsert 负责
  }

  /** 标题变化时就地更新标签页；文件树始终显示真实文件名（含 .md） */
  function updateDocTitleLabels(path) {
    var doc = store.get(path);
    var fileName = path.split('/').pop();
    var tabNameText = (doc && doc.title) || fileName.replace(/\.md$/i, '');
    document.querySelectorAll('.doc-tab[data-path], .tree-item[data-type="doc"][data-path]').forEach(function (node) {
      if (node.dataset.path !== path) return;
      var tabName = node.querySelector('.doc-tab-name');
      if (tabName) tabName.textContent = tabNameText;
      var treeLabel = node.querySelector('.tree-label');
      // 文件树标签内还包含状态点，只改第一个文本节点，避免把状态点删掉
      if (treeLabel && treeLabel.firstChild && treeLabel.firstChild.nodeType === 3) treeLabel.firstChild.nodeValue = fileName;
    });
  }

  function onEditorInput() {
    if (!state.activePath) return;
    state.dirty[state.activePath] = true;
    syncDraftTitle();
    editor.updateDirty();
    renderTabs();
    updateDocTitleLabels(state.activePath);
    updateDocStatusDots(state.activePath);
    if (state.settings.autoSave !== false) {
      clearTimeout(state.timer);
      state.timer = setTimeout(function () { saveActive(true); }, 800);
    }
  }

  function saveActive(silent) {
    if (!state.activePath) return;
    var draft = editor.getDraft();
    store.upsert(state.activePath, draft);
    scheduleAutoSync();
    delete state.dirty[state.activePath];
    editor.updateDirty();
    renderTabs();
    refreshExplorer();
    updateStatus();
    if (!silent) toast(t('toast.saved', { name: draft.title }), 'ok');
  }

  function createDoc(folder) {
    UI.prompt(t('explorer.docName'), '未命名文档', { title: t('explorer.newDoc'), okLabel: t('common.create') }).then(function (name) {
      if (!name || !name.trim()) return;
      var path = uniquePath(folder || '', name);
      store.upsert(path, { title: path.split('/').pop().replace(/\.md$/, ''), tags: [], body: '# ' + name.trim() + '\n\n' });
      scheduleAutoSync();
      openDoc(path);
      toast(t('toast.created', { name: name.trim() }), 'ok');
      log(t('toast.created', { name: path }));
    });
  }

  function renameDoc(path) {
    var doc = store.get(path);
    if (!doc) return;
    UI.prompt(t('explorer.docName'), path.split('/').pop().replace(/\.md$/, ''), { title: t('common.rename') }).then(function (name) {
      if (!name || !name.trim()) return;
      var target = uniquePath(dirname(path), name);
      if (target === path) return;
      if (state.dirty[path]) saveActive(true);
      store.rename(path, target, name.trim());
      scheduleAutoSync();
      renamePathInTabs(path, target);
      if (state.pinned.indexOf(path) >= 0) writePinned(state.pinned.map(function (p) { return p === path ? target : p; }));
      if (state.activePath === path) state.activePath = target;
      openDoc(target);
      toast(t('toast.renamed', { name: target }), 'ok');
    });
  }

  function moveDoc(oldPath, newPath) {
    if (!oldPath || oldPath === newPath || !store.get(oldPath)) return;
    if (state.dirty[oldPath]) saveActive(true);
    var dir = dirname(newPath);
    if (dir && state.folders.indexOf(dir) < 0) addFolder(dir, true);
    store.rename(oldPath, newPath);
    scheduleAutoSync();
    renamePathInTabs(oldPath, newPath);
    if (state.pinned.indexOf(oldPath) >= 0) writePinned(state.pinned.map(function (p) { return p === oldPath ? newPath : p; }));
    if (state.activePath === oldPath) state.activePath = newPath;
    openDoc(newPath);
    toast(t('toast.moved', { name: newPath }), 'ok');
  }

  function moveDocPrompt(path) {
    UI.prompt(t('explorer.move'), dirname(path), { title: t('explorer.move') }).then(function (folder) {
      if (folder === null) return;
      folder = String(folder).trim().replace(/^\/+|\/+$/g, '');
      var target = (folder ? folder + '/' : '') + path.split('/').pop();
      moveDoc(path, target);
    });
  }

  /** 文档被删除后：清掉本地标签 / 临时状态 / 活动标签（不负责 store.remove 与 UI 刷新） */
  function forgetDocState(path) {
    delete state.dirty[path];
    state.tabs = state.tabs.filter(function (p) { return p !== path; });
    state.tabOrder = App.TabPlan.remove(state.tabOrder, [path]);
    delete state.tabMeta[path];
    if (state.pinned.indexOf(path) >= 0) {
      state.pinned = state.pinned.filter(function (p) { return p !== path; });
      writeJSON(KEY_PINNED, state.pinned);
    }
    if (state.activePath === path) {
      state.activePath = state.tabs[state.tabs.length - 1] || null;
      if (state.activePath) openDoc(state.activePath); else editor.clear();
    }
  }

  function deleteDoc(path) {
    UI.confirm(t('explorer.confirmDeleteDoc', { name: path.split('/').pop() }), { danger: true }).then(function (yes) {
      if (!yes) return;
      store.remove(path);
      scheduleAutoSync();
      forgetDocState(path);
      writeTabOrder();
      writeJSON(KEY_TAB_META, state.tabMeta);
      refreshExplorer();
      renderTabs();
      toast(t('toast.deleted', { name: path }), 'ok');
    });
  }

  function addFolder(path, silent) {
    var parts = String(path).split('/');
    var prefix = '';
    parts.forEach(function (part) {
      prefix = prefix ? prefix + '/' + part : part;
      if (prefix && state.folders.indexOf(prefix) < 0) state.folders.push(prefix);
    });
    writeJSON(KEY_FOLDERS, state.folders);
    if (!silent) refreshExplorer();
  }

  function createFolder(parent) {
    UI.prompt(t('explorer.folderName'), '', { title: t('explorer.newFolder'), okLabel: t('common.create') }).then(function (name) {
      if (!name || !name.trim()) return;
      var path = (parent ? parent + '/' : '') + name.trim().replace(/[\\/:*?"<>|]/g, '-');
      if (state.folders.indexOf(path) >= 0) { toast(t('explorer.noMatch'), 'warn'); return; }
      addFolder(path);
      if (client && !state.offline) {
        client.putFile(path + '/.gitkeep', '\n', 'docs: add folder ' + path).then(function () {
          log(t('log.folderCreated', { path: path }));
        }).catch(function (err) { log(t('log.syncFail', { msg: err.message })); });
      }
      toast(t('toast.created', { name: path }), 'ok');
    });
  }

  function renameFolder(path) {
    UI.prompt(t('explorer.folderName'), path.split('/').pop(), { title: t('explorer.renameFolder') }).then(function (name) {
      if (!name || !name.trim()) return;
      var parent = dirname(path);
      var target = (parent ? parent + '/' : '') + name.trim().replace(/[\\/:*?"<>|]/g, '-');
      if (target === path || state.folders.indexOf(target) >= 0) return;
      store.list().filter(function (doc) { return doc.path.indexOf(path + '/') === 0; })
        .forEach(function (doc) { moveDoc(doc.path, target + doc.path.slice(path.length)); });
      state.folders = state.folders.map(function (f) {
        if (f === path) return target;
        return f.indexOf(path + '/') === 0 ? target + f.slice(path.length) : f;
      });
      writeJSON(KEY_FOLDERS, state.folders);
      if (client && !state.offline) {
        client.deleteFile(path + '/.gitkeep', 'docs: rename folder ' + path).catch(function () {});
        client.putFile(target + '/.gitkeep', '\n', 'docs: rename folder ' + target).catch(function (err) { log(t('log.syncFail', { msg: err.message })); });
      }
      refreshExplorer();
      toast(t('toast.renamed', { name: target }), 'ok');
    });
  }

  /** 删除文件夹：非空时提供「级联删除」与「仅释放文件夹（文档移到上级）」两种确认 */
  function deleteFolder(path) {
    var docPaths = store.list().filter(function (doc) { return doc.path.indexOf(path + '/') === 0; })
      .map(function (doc) { return doc.path; });
    var childFolders = state.folders.filter(function (f) { return f.indexOf(path + '/') === 0; });
    var prefix = path + '/';

    function removeFolderShell() {
      state.folders = state.folders.filter(function (f) { return f !== path && f.indexOf(prefix) !== 0; });
      writeJSON(KEY_FOLDERS, state.folders);
      if (client && !state.offline) client.deleteFile(path + '/.gitkeep', 'docs: remove folder ' + path).catch(function () {});
    }
    function finish(message) {
      refreshExplorer();
      renderTabs();
      if (message) toast(message, 'ok');
    }

    // 空文件夹：沿用简单确认
    if (!docPaths.length && !childFolders.length) {
      UI.confirm(t('explorer.confirmDeleteFolder', { name: path }), { danger: true }).then(function (yes) {
        if (!yes) return;
        removeFolderShell();
        finish(t('toast.deleted', { name: path }));
      });
      return;
    }

    // 非空：三按钮对话框，文案里写明规模
    var body = el('div', { class: 'modal-note' }, [
      el('div', { text: t('explorer.folderNotEmpty', { name: path }) }),
      el('div', { class: 'muted', text: t('explorer.folderContents', {
        docs: docPaths.length, folders: childFolders.length
      }) })
    ]);
    var dialog = UI.modal({
      title: t('explorer.deleteFolder'), small: true, class: 'modal-folder-delete',
      content: [body], actions: []
    });
    var actions = [
      UI.button({ label: t('common.cancel'), onClick: function () { dialog.close(); } }),
      UI.button({
        label: t('explorer.deleteFolderKeepDocs'), variant: 'primary',
        onClick: function () {
          dialog.close();
          var parent = dirname(path);
          docPaths.forEach(function (docPath) {
            moveDoc(docPath, (parent ? parent + '/' : '') + docPath.split('/').pop());
          });
          removeFolderShell();
          finish(t('toast.folderReleased', { name: path }));
        }
      }),
      UI.button({
        label: t('explorer.deleteFolderCascade'), variant: 'danger',
        onClick: function () {
          dialog.close();
          docPaths.forEach(function (docPath) {
            store.remove(docPath);
            forgetDocState(docPath);
          });
          removeFolderShell();
          scheduleAutoSync();
          writeTabOrder();
          writeJSON(KEY_TAB_META, state.tabMeta);
          finish(t('toast.folderCascadeDeleted', { name: path, docs: docPaths.length }));
        }
      })
    ];
    actions.forEach(function (b) { dialog.footer.appendChild(b); });
  }

  function resolveConflict(choice) {
    var doc = activeDoc();
    if (!doc) return;
    if (choice === 'remote') store.adoptRemote(doc.path);
    else store.keepLocal(doc.path);
    scheduleAutoSync();
    openDoc(doc.path);
    toast(t('toast.saved', { name: doc.title }), 'ok');
  }

  // ---------- 同步 ----------
  function remoteRecord(f, remote, parsed) {
    return {
      title: parsed.title || f.path.split('/').pop().replace(/\.md$/, ''),
      tags: parsed.tags || [],
      body: parsed.body || '',
      updatedAt: parsed.updatedAt || 0,
      deviceId: parsed.deviceId || '',
      sha: remote.sha,
      etag: remote.etag
    };
  }

  function conflictEntry(path, local, remote, type) {
    return { path: path, local: local, remote: remote, type: type || 'content' };
  }

  /** 冲突弹窗：逐条并排展示本地/远端内容，用户自行选择 */
  function showConflictDialog(conflicts) {
    if (!conflicts || !conflicts.length) return;
    var dialog = UI.modal({
      title: t('conflict.title'),
      wide: true,
      content: el('div', { class: 'conflict-list' }, [
        el('div', { class: 'modal-note', text: t('conflict.intro') })
      ]),
      actions: [UI.button({ label: t('common.close'), onClick: function () { dialog.close(); } })]
    });
    var list = dialog.body.querySelector('.conflict-list');

    function removeRow(row) {
      if (row && row.parentNode) row.parentNode.removeChild(row);
      if (!list.querySelector('.conflict-item')) dialog.close();
    }
    function rowFor(path) {
      return Array.prototype.filter.call(list.querySelectorAll('.conflict-item'), function (node) {
        return node.getAttribute('data-path') === path;
      })[0];
    }
    function finish(entry, row) {
      removeRow(row);
      if (state.activePath === entry.path) openDoc(entry.path);
      refreshExplorer();
      updateStatus();
    }

    conflicts.forEach(function (entry) {
      var remoteText = entry.remote && entry.remote.deleted
        ? t('conflict.remoteDeleted')
        : ((entry.remote && entry.remote.body) || '');
      var localText = entry.local && entry.local.deleted
        ? t('conflict.localDeleted')
        : ((entry.local && entry.local.body) || '');
      var row = el('div', { class: 'conflict-item', dataset: { path: entry.path } }, [
        el('div', { class: 'conflict-item-head' }, [UI.icon('info'), el('strong', { text: entry.path })]),
        el('div', { class: 'conflict-columns' }, [
          el('div', { class: 'conflict-col' }, [
            el('div', { class: 'conflict-col-title', text: t('conflict.localVersion') }),
            el('pre', { class: 'conflict-code', text: localText })
          ]),
          el('div', { class: 'conflict-col' }, [
            el('div', { class: 'conflict-col-title', text: t('conflict.remoteVersion') }),
            el('pre', { class: 'conflict-code', text: remoteText })
          ])
        ]),
        el('div', { class: 'conflict-actions' }, [
          UI.button({ label: t('conflict.useRemote'), small: true, variant: 'primary', onClick: function () {
            store.adoptRemote(entry.path);
            finish(entry, row);
          } }),
          UI.button({ label: t('conflict.keepLocal'), small: true, onClick: function () {
            store.keepLocal(entry.path);
            finish(entry, row);
          } }),
          UI.button({ label: t('conflict.later'), small: true, onClick: function () { removeRow(row); } })
        ])
      ]);
      list.appendChild(row);
    });
  }

  /**
   * 拉取远端。发现任何与本地待同步内容的冲突就整批中止，
   * 不写入远端内容、不推送本地改动，弹出冲突窗由用户决定。
   */
  function pullFromRemote(options) {
    options = options || {};
    // 空仓库自动初始化后的重试需要复用同一次同步会话，不能被 busy guard 拦住
    if (state.syncing && !options._emptyRepoRetried) {
      // 重试/重复点击时给出明确反馈，不再静默返回
      if (!options.silent) toast(t('log.syncBusy'), 'warn');
      return Promise.resolve({ aborted: true, reason: 'busy' });
    }
    if (state.offline) {
      log(t('log.offlineSkip'));
      if (!options.silent) toast(t('log.offlineSkip'), 'warn');
      return Promise.resolve({ aborted: true, reason: 'offline' });
    }
    if (!client || !state.binding.owner || !state.binding.repo) {
      log(t('log.notBound'));
      if (!options.silent) {
        toast(t('log.notBound'), 'warn');
        settingsPanel.open();
      }
      return Promise.resolve({ aborted: true, reason: 'unbound' });
    }

    // 先把编辑器里尚未落盘的改动并入 store，否则 applyRemote 会把它当成“无本地改动”直接覆盖
    if (editor && state.activePath && isDirty(state.activePath)) saveActive();

    state.syncing = true;
    updateHeader();
    log(options.push === false ? t('log.pullStart') : t('log.syncStart'));

    // 整次同步兜底超时：中止在途请求与排队任务，保证转圈状态一定能结束
    var timeoutSec = Number(state.settings.syncTimeout);
    if (!isFinite(timeoutSec) || timeoutSec < 0) timeoutSec = 120;
    timeoutSec = Math.min(600, Math.round(timeoutSec));
    var timedOut = false;
    var watchdog = null;
    if (timeoutSec > 0) {
      watchdog = setTimeout(function () {
        if (!state.syncing) return;
        timedOut = true;
        if (client && client.abortAll) client.abortAll();
        var message = t('log.syncTimeout', { seconds: timeoutSec });
        log(message);
        toast(message, 'warn');
      }, timeoutSec * 1000);
    }

    return client.listTree(!!options.force).then(function (treeResult) {
      var files = treeResult.files || [];
      var remoteMap = {};
      files.forEach(function (f) { remoteMap[f.path] = f.sha; });
      (treeResult.folders || []).forEach(function (f) { addFolder(f, true); });
      var repoMdCount = treeResult.repoMdCount || 0;
      if (treeResult.fromCache) log(t('log.treeCache'));
      if (treeResult.truncated) {
        log(t('log.treeTruncated'));
        toast(t('log.treeTruncated'), 'warn');
      }
      // 目录配置和仓库实际内容对不上时明确提示，避免“0 篇可拉 → 直接同步成功”的假象
      if (!files.length && repoMdCount > 0) {
        var dirLabel = state.binding.rootDir ? state.binding.rootDir : t('sync.repoRoot');
        var dirMessage = t('log.rootDirEmpty', { dir: dirLabel, count: repoMdCount });
        log(dirMessage);
        toast(dirMessage, 'warn');
      }

      var pendingPaths = Object.keys(store.pending);
      var changed = files.filter(function (f) {
        var doc = store.get(f.path) || store.docs[f.path];
        return !doc || doc.sha !== f.sha;
      });
      if (files.length && !changed.length) log(t('log.remoteUnchanged', { count: files.length }));
      // 有待同步改动的文件优先拉取，确保冲突不会被 maxFetch 截断漏掉
      var priority = changed.filter(function (f) { return pendingPaths.indexOf(f.path) >= 0; });
      var others = changed.filter(function (f) { return pendingPaths.indexOf(f.path) < 0; })
        .slice(0, Math.max(0, (state.settings.maxFetch || 40) - priority.length));
      var toFetch = priority.concat(others);
      if (toFetch.length) log(t('log.fetchCount', { count: toFetch.length }));
      if (changed.length > toFetch.length) {
        var restMessage = t('log.fetchTruncated', { count: changed.length - toFetch.length, total: changed.length });
        log(restMessage);
        toast(restMessage, 'warn');
      }

      var applied = 0;
      var removed = 0;

      function fetchOne(f) {
        return client.getFile(f.path, { force: !!options.force }).then(function (remote) {
          // 内容缓存可能返回旧版本：与清单 sha 不一致时强制重取一次
          if (remote && f.sha && remote.sha !== f.sha) {
            client.invalidateDoc(f.path);
            return client.getFile(f.path, { force: true });
          }
          return remote;
        });
      }

      return Promise.all(toFetch.map(function (f) {
        return fetchOne(f).then(function (remote) {
          if (!remote) return null;
          var parsed = DocsStore.parse(remote.content);
          return { path: f.path, meta: remoteRecord(f, remote, parsed) };
        });
      })).then(function (fetched) {
        var conflicts = [];
        var candidates = [];
        fetched.forEach(function (item) {
          if (!item || !store.pending[item.path]) return;
          var local = store.docs[item.path];
          if (local) {
            candidates.push({ path: item.path, local: local, remote: Object.assign({ deleted: false }, item.meta) });
          }
        });
        if (!treeResult.truncated) {
          Object.keys(store.docs).forEach(function (path) {
            var doc = store.docs[path];
            if (doc.deleted || !doc.sha || remoteMap[path]) return;
            if (store.pending[path]) {
              candidates.push({ path: path, local: doc, remote: { deleted: true, updatedAt: 0, deviceId: '' } });
            }
          });
        }
        // 冲突对比要展示本地正文，先按需把候选文档的正文读进来
        return candidates.reduce(function (chain, candidate) {
          return chain.then(function () {
            return store.getBody(candidate.path).then(function (body) {
              conflicts.push(conflictEntry(candidate.path, {
                title: candidate.local.title || '', body: body,
                updatedAt: candidate.local.updatedAt || 0,
                deviceId: candidate.local.deviceId || '',
                deleted: !!candidate.local.deleted
              }, candidate.remote, candidate.remote && candidate.remote.deleted ? 'delete' : 'content'));
            });
          });
        }, Promise.resolve()).then(function () { return { conflicts: conflicts, fetched: fetched }; });
      }).then(function (stage) {
        // fetched 是上一个回调的局部参数，这里必须从 stage 里取，否则运行时拿不到
        var conflicts = stage.conflicts;
        var fetched = stage.fetched;
        if (conflicts.length) {
          conflicts.forEach(function (entry) {
            if (entry.type === 'delete') store.applyRemoteDeletion(entry.path);
            else store.markConflictWithRemote(entry.path, entry.remote, t('conflict.found'));
          });
          log(t('log.pullConflictAbort', { count: conflicts.length }));
          toast(t('toast.conflict'), 'warn');
          showConflictDialog(conflicts);
          refreshExplorer();
          updateStatus();
          return { aborted: true, conflicts: conflicts };
        }

        fetched.forEach(function (item) {
          if (item) {
            store.applyRemote(item.path, item.meta);
            applied++;
          }
        });
        if (!treeResult.truncated) {
          store.list().forEach(function (doc) {
            if (doc.sha && !remoteMap[doc.path] && !store.pending[doc.path]) {
              var result = store.applyRemoteDeletion(doc.path);
              if (result === 'conflict') log(t('log.conflictRemoteDeleted', { path: doc.path }));
              else removed++;
            }
          });
        }
        if (options.push !== false) {
          return pushPending().then(function (stats) {
            return {
              aborted: false,
              summary: { listed: files.length, fetched: applied, deleted: removed,
                pushed: (stats && stats.pushed) || 0 }
            };
          });
        }
        return {
          aborted: false,
          summary: { listed: files.length, fetched: applied, deleted: removed, pushed: 0 }
        };
      });
    }).then(function (result) {
      if (!result || !result.aborted) {
        state.lastSync = Date.now();
        writeJSON(KEY_LAST_SYNC, state.lastSync);
        var summary = (result && result.summary) || null;
        if (summary) {
          log(t('log.syncSummary', {
            listed: summary.listed, fetched: summary.fetched,
            deleted: summary.deleted, pushed: summary.pushed
          }));
        }
        if (options.push !== false) {
          log(t('log.syncDone'));
          if (summary) toast(t('toast.syncedDetail', { pull: summary.fetched, push: summary.pushed }), 'ok');
          else toast(t('toast.synced'), 'ok');
        } else {
          log(t('log.pullDone'));
        }
      }
      refreshExplorer();
      renderTabs();
      updateStatus();
      return result;
    }).catch(function (err) {
      // 空仓库信号可能来自 tree 读取或首次写入；无论哪一步，都自动建初始提交并重试本轮同步
      if (err.code === 'EMPTY_REPO' && !options._emptyRepoRetried && client && client._bootstrapEmptyRepo) {
        log(t('log.emptyRepoInit'));
        return client._bootstrapEmptyRepo().then(function () {
          var retry = Object.assign({}, options, { _emptyRepoRetried: true, force: true });
          return pullFromRemote(retry);
        }).catch(function (bootErr) {
          log(t('log.syncFail', { msg: bootErr.message }));
          toast(t('log.syncFail', { msg: bootErr.message }), 'error');
          return { aborted: true, error: bootErr };
        });
      }
      if (timedOut && err && err.timedOut) return { aborted: true, error: err, timedOut: true };
      log(t('log.syncFail', { msg: err.message }));
      toast(t('log.syncFail', { msg: err.message }), 'error');
      return { aborted: true, error: err };
    }).then(function (result) {
      if (watchdog) clearTimeout(watchdog);
      state.syncing = false;
      updateHeader();
      return result;
    });
  }

  function syncNow(force) {
    // 手动同步默认强制刷新远端清单与内容缓存；自动同步显式传 false 复用短 TTL 缓存
    return pullFromRemote({ force: force === undefined ? true : !!force, push: true });
  }

  function assetName(path) { return String(path).split('/').pop(); }

  /** 单个资产上传成功后的收尾：出队、清标记、回写 blob sha（下次同步就不必重下） */
  function finishAssetUpload(path, sha) {
    var index = state.pendingAssets.indexOf(path);
    if (index >= 0) state.pendingAssets.splice(index, 1);
    if (!storage) return Promise.resolve();
    var tasks = [storage.del('assetPending', path)];
    if (sha) {
      tasks.push(storage.get('assets', path).then(function (record) {
        if (!record) return null;
        record.sha = sha;
        return storage.put('assets', path, record);
      }).catch(function () { return null; }));
    }
    return Promise.all(tasks);
  }

  function finishAssetDelete(path) {
    var index = state.pendingAssetDeletes.indexOf(path);
    if (index >= 0) state.pendingAssetDeletes.splice(index, 1);
    return storage ? storage.del('assetDeletes', path) : Promise.resolve();
  }

  /** 删除远端资产：先确认远端确实有，再合并成批删（tree 的 sha:null 语义） */
  function pushAssetDeletes(paths, failures) {
    if (!paths.length) return Promise.resolve();
    var checked = [];
    var chain = Promise.resolve();
    paths.forEach(function (path) {
      chain = chain.then(function () {
        return client.statFile(path).then(function (meta) {
          checked.push({ path: path, exists: !!meta });
        }).catch(function (err) {
          failures.push({ path: path, error: err });
        });
      });
    });
    return chain.then(function () {
      var gone = checked.filter(function (item) { return !item.exists; });
      var real = checked.filter(function (item) { return item.exists; });
      // 远端本来就没有：本地清掉待删标记即可
      return Promise.all(gone.map(function (item) { return finishAssetDelete(item.path); })).then(function () {
        var seq = Promise.resolve();
        App.PushPlan.chunk(real, PUSH_BATCH_SIZE).forEach(function (batch) {
          seq = seq.then(function () {
            var message = batch.length === 1
              ? 'docs: delete ' + assetName(batch[0].path)
              : 'docs: delete ' + batch.length + ' assets';
            return client.commitBatch(batch.map(function (item) {
              return { path: item.path, delete: true };
            }), { message: message }).then(function () {
              return Promise.all(batch.map(function (item) { return finishAssetDelete(item.path); }));
            }).catch(function (err) {
              batch.forEach(function (item) { failures.push({ path: item.path, error: err }); });
            });
          });
        });
        return seq;
      });
    });
  }

  function pushPendingAssets() {
    if (!state.pendingAssets.length && !state.pendingAssetDeletes.length) return Promise.resolve();
    if (!client || !state.binding.owner || !state.binding.repo || !state.binding.token || state.offline) return Promise.resolve();

    var failures = [];
    var uploads = state.pendingAssets.slice();
    var deletes = state.pendingAssetDeletes.slice();

    function reportFailures() {
      if (!failures.length) return;
      var first = failures[0];
      var msg = String((first.error && first.error.message) || first.error || '');
      log(t('log.assetPushFail', { count: failures.length, msg: msg }));
      toast(t('toast.assetPushFail', { count: failures.length }), 'warn');
    }

    // 1. 读出待上传的字节：单条读失败只影响它自己，不会卡住整个队列
    return Promise.all(uploads.map(function (path) {
      return getAssetBytes(path).then(function (bytes) {
        if (!bytes || !bytes.length) return { path: path, missing: true };
        return { path: path, bytes: bytes };
      }).catch(function (err) {
        failures.push({ path: path, error: err });
        return null;
      });
    })).then(function (loaded) {
      var missing = loaded.filter(function (item) { return item && item.missing; });
      var entries = loaded.filter(function (item) { return item && item.bytes; });
      // 本地已经没有正文的，直接出队，不占后续批次
      return Promise.all(missing.map(function (item) { return finishAssetUpload(item.path, null); }))
        .then(function () {
          // 2. 分批提交；批与批互相隔离，一批失败不影响后面的批次
          var chain = Promise.resolve();
          App.PushPlan.groupAssets(entries, ASSET_BATCH_COUNT, ASSET_BATCH_BYTES).forEach(function (batch) {
            chain = chain.then(function () {
              var message = batch.length === 1
                ? 'docs: upload ' + assetName(batch[0].path)
                : 'docs: upload ' + batch.length + ' assets';
              return client.commitBatch(batch.map(function (item) {
                return { path: item.path, bytes: item.bytes };
              }), { message: message }).then(function (result) {
                (result.failures || []).forEach(function (f) { failures.push(f); });
                var shas = {};
                (result.files || []).forEach(function (file) { shas[file.path] = file.sha; });
                return Promise.all(batch.map(function (item) {
                  // 只有真正进了 tree 的文件才算成功，失败的留在队列里等下次
                  if (!Object.prototype.hasOwnProperty.call(shas, item.path)) return null;
                  return finishAssetUpload(item.path, shas[item.path]);
                }));
              }).catch(function (err) {
                batch.forEach(function (item) { failures.push({ path: item.path, error: err }); });
              });
            });
          });
          return chain;
        });
    }).then(function () {
      return pushAssetDeletes(deletes, failures);
    }).then(reportFailures);
  }

  // 每批合并成一次提交。GitHub 对单次 tree/commit 的条目数没有硬上限，
  // 但批次越大单次请求越大、失败重放成本越高，100 是请求体积与失败隔离的折中。
  var PUSH_BATCH_SIZE = 100;
  // 待推送文件少于这个数量时逐项回查远端 sha：一次递归读 tree 在超大仓库要几十秒
  var STAT_PATH_LIMIT = 20;
  // 资产（图片/附件）按「个数 + 总字节」双上限分批：GitHub 的 contents API 单次写入
  // 超过 1MB 会被拒，所以资产统一走 Git Data 批量提交，6MB 是单次请求体积的安全值。
  var ASSET_BATCH_COUNT = 10;
  var ASSET_BATCH_BYTES = 6 * 1024 * 1024;

  /** 把冲突项逐个拉回远端正文，交给现有的冲突流程处理，返回这些 path */
  function isolatePushConflicts(conflicts) {
    var handled = [];
    var chain = Promise.resolve();
    conflicts.forEach(function (item) {
      chain = chain.then(function () {
        // 本地删掉、且从未同步过：远端那份不是我们产生的，不提示冲突，直接放弃本地删除意图
        if (item.op === 'delete' && !item.doc.sha) {
          store.markSynced(item.path, null, null);
          handled.push(item.path);
          return null;
        }
        log(t('log.uploadConflict', { path: item.path }));
        client.invalidateDoc(item.path);
        return client.getFile(item.path, { force: true }).then(function (remote) {
          handled.push(item.path);
          if (!remote) { store.markSynced(item.path, null, null); return null; }
          var parsed = DocsStore.parse(remote.content);
          store.markConflictWithRemote(item.path, {
            title: parsed.title, tags: parsed.tags, body: parsed.body,
            updatedAt: parsed.updatedAt, deviceId: parsed.deviceId,
            sha: remote.sha, etag: remote.etag
          }, t('log.uploadConflict', { path: item.path }));
          toast(t('toast.conflict'), 'warn');
          return null;
        });
      });
    });
    return chain.then(function () { return handled; });
  }

  /**
   * 提交前核对远端 blob sha。tree 提交不会像 contents API 那样用 sha 参数做 409 校验，
   * 少了这一步就会把别人刚推的版本静默覆盖掉——这是 Git Data 通道唯一的代价。
   */
  function findPushConflicts(items) {
    if (!items.length) return Promise.resolve([]);
    // 文件少时逐项回查更划算：一次递归读 tree 在超大仓库要几十秒，
    // 而十来个文件只需十来个 304 级的小请求。
    if (items.length <= STAT_PATH_LIMIT) {
      var shas = {};
      return items.reduce(function (chain, item) {
        return chain.then(function () {
          return client.statFile(item.path).then(function (meta) {
            // 只记录存在的路径；不存在的当作「未知」，由 classify 按保守策略处理
            if (meta) shas[item.path] = meta.sha;
          }, function () { /* 回查失败保持未知 */ });
        });
      }, Promise.resolve()).then(function () {
        return App.PushPlan.classifyConflicts(items, shas);
      });
    }
    return client.remoteShas().then(function (remote) {
      if (!remote.truncated) return remote.shas;
      // tree 被截断（超大仓库）时，未列出的路径不能当作「远端不存在」，逐个回查
      var known = remote.shas;
      var suspect = items.filter(function (item) {
        return !Object.prototype.hasOwnProperty.call(known, item.path);
      });
      return suspect.reduce(function (chain, item) {
        return chain.then(function () {
          return client.statFile(item.path).then(function (meta) {
            if (meta) known[item.path] = meta.sha;
          }, function () { /* 回查失败保持未知，classify 按保守策略处理 */ });
        });
      }, Promise.resolve()).then(function () { return known; });
    }).then(function (known) {
      return App.PushPlan.classifyConflicts(items, known);
    });
  }

  /** 按批读取正文并提交；单批失败不影响后续批次 */
  function pushDocsBatch(items) {
    var result = { pushed: 0, failed: [], batches: 0 };
    if (!items.length) return Promise.resolve(result);
    var batches = App.PushPlan.chunk(items, PUSH_BATCH_SIZE);
    var chain = Promise.resolve();
    batches.forEach(function (group) {
      chain = chain.then(function () {
        // 正文不在内存里，按批从 docBodies 读出来，避免万级文档一次性占满内存
        return Promise.all(group.map(function (item) {
          if (item.op === 'delete') return { path: item.path, delete: true };
          return store.getBody(item.path).then(function (body) {
            return { path: item.path, text: DocsStore.serialize(Object.assign({}, item.doc, { body: body })) };
          }, function (err) {
            result.failed.push({ path: item.path, error: err });
            return null;
          });
        })).then(function (resolved) {
          var entries = resolved.filter(Boolean);
          if (!entries.length) return null;
          var only = entries.length === 1 ? entries[0] : null;
          var message = only
            ? (only.delete ? 'docs: delete ' + only.path : 'docs: update ' + only.path)
            : 'docs: sync ' + entries.length + ' files';
          return client.commitBatch(entries, { message: message }).then(function (res) {
            result.batches++;
            res.files.forEach(function (file) {
              store.markSynced(file.path, file.sha, null);
              result.pushed++;
              log(t('log.pushed', { path: file.path }));
            });
            res.deleted.forEach(function (path) {
              store.markSynced(path, null, null);
              result.pushed++;
              log(t('log.pushed', { path: path }));
            });
            res.failures.forEach(function (failure) { result.failed.push(failure); });
            return null;
          }, function (err) {
            // 整批失败：记下来继续下一批。pending 保持原样，下次同步会自动重试这些文件。
            result.failed.push({ path: '(' + entries.length + ' 个文件的批次)', error: err });
            log('批次提交失败（' + entries.length + ' 个文件）：' + err.message);
            return null;
          });
        });
      });
    });
    return chain.then(function () { return result; });
  }

  function pushPending() {
    var items = store.pendingList();
    if (!items.length && !state.pendingAssets.length && !state.pendingAssetDeletes.length) {
      log(t('log.noPending'));
      return Promise.resolve({ pushed: 0 });
    }
    if (items.length) log(t('log.pushStart', { count: items.length }));
    return findPushConflicts(items).then(function (conflicts) {
      if (!conflicts.length) return items;
      return isolatePushConflicts(conflicts).then(function (handled) {
        return items.filter(function (item) { return handled.indexOf(item.path) < 0; });
      });
    }).then(function (clean) {
      return pushDocsBatch(clean);
    }).then(function (res) {
      return pushPendingAssets().then(function () {
        if (res.failed.length) {
          var first = res.failed[0];
          var detail = first && first.error && first.error.message ? '：' + first.error.message : '';
          log('有 ' + res.failed.length + ' 个文件未推送成功' + detail);
        }
        return { pushed: res.pushed, failed: res.failed };
      });
    });
  }

  // ---------- 历史版本 ----------
  function showHistory(path) {
    if (!client || !state.binding.owner || !state.binding.repo) {
      log(t('log.historyNeedBind')); toast(t('log.historyNeedBind'), 'warn'); return;
    }
    var listNode = el('div', { class: 'history-list' });
    var detail = el('div', { class: 'history-detail markdown-body' });
    var splitter = el('div', {
      class: 'history-splitter', role: 'separator', tabindex: '0',
      'aria-orientation': 'vertical', 'aria-label': t('history.splitter'),
      title: t('history.splitterHint')
    });
    var titleNode = el('h3', { text: t('history.title') });
    var body = el('div', { class: 'history-body' }, [listNode, splitter, detail]);
    var dialog = UI.modal({ title: t('history.title'), wide: true, content: [body], actions: [] });
    titleNode.textContent = t('history.select');

    // 左栏宽度：180–480px，且始终给右栏留至少 320px；拖拽与键盘都能调
    var MIN_LIST = 180, MAX_LIST = 480, MIN_DETAIL = 320, STEP = 16;
    var listWidth = 260;
    function clampWidth(value) {
      var hostWidth = body.clientWidth || 900;
      var upper = Math.max(MIN_LIST, Math.min(MAX_LIST, hostWidth - MIN_DETAIL - 10));
      return Math.max(MIN_LIST, Math.min(upper, Math.round(value)));
    }
    function applyWidth(value) {
      listWidth = clampWidth(value);
      listNode.style.width = listWidth + 'px';
      splitter.setAttribute('aria-valuenow', String(listWidth));
      splitter.setAttribute('aria-valuemin', String(MIN_LIST));
      splitter.setAttribute('aria-valuemax', String(clampWidth(MAX_LIST)));
    }
    applyWidth(listWidth);

    splitter.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      var startX = e.clientX;
      var startWidth = listWidth;
      if (splitter.setPointerCapture) {
        try { splitter.setPointerCapture(e.pointerId); } catch (err) {}
      }
      splitter.classList.add('dragging');
      document.body.classList.add('resizing');
      function move(ev) { applyWidth(startWidth + ev.clientX - startX); }
      function up() {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        splitter.classList.remove('dragging');
        document.body.classList.remove('resizing');
      }
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    });
    splitter.addEventListener('keydown', function (e) {
      var delta = 0;
      if (e.key === 'ArrowLeft') delta = -STEP;
      else if (e.key === 'ArrowRight') delta = STEP;
      else if (e.key === 'Home') delta = MIN_LIST - listWidth;
      else if (e.key === 'End') delta = clampWidth(MAX_LIST) - listWidth;
      else return;
      e.preventDefault();
      applyWidth(listWidth + (e.shiftKey ? delta * 4 : delta));
    });
    listNode.appendChild(el('div', { class: 'muted', text: t('history.loading') }));
    client.listCommits(path, 30).then(function (commits) {
      listNode.innerHTML = '';
      if (!commits.length) { listNode.appendChild(el('div', { class: 'muted', text: t('history.empty') })); return; }
      commits.forEach(function (commit) {
        var item = el('div', {
          class: 'tree-item',
          onClick: function () {
            Array.prototype.forEach.call(listNode.querySelectorAll('.tree-item'), function (n) { n.classList.remove('active'); });
            item.classList.add('active');
            detail.textContent = t('history.loading');
            client.getFileAtRef(path, commit.sha).then(function (file) {
              if (!file) return;
              var parsed = DocsStore.parse(file.content);
              var header = el('div', { class: 'muted', style: { marginBottom: '12px' } }, [
                el('div', { text: App.DateTime.format(commit.date) + ' · ' + commit.author }),
                el('div', { class: 'mono', text: commit.message })
              ]);
              detail.innerHTML = '';
              detail.appendChild(header);
              var rendered = Markdown.render(parsed.body);
              var article = el('div');
              article.innerHTML = rendered.html;
              detail.appendChild(article);
              detail.appendChild(UI.button({
                label: t('history.restore'), variant: 'primary',
                onClick: function () {
                  store.upsert(path, { title: parsed.title || path, tags: parsed.tags, body: parsed.body });
                  scheduleAutoSync();
                  openDoc(path);
                  toast(t('toast.saved', { name: path }), 'ok');
                  dialog.close();
                }
              }));
            }).catch(function (err) { detail.textContent = t('history.loadFailed', { msg: err.message }); });
          }
        }, [
          el('div', { style: { overflow: 'hidden' } }, [
            el('div', { class: 'tree-label', text: commit.message.split('\n')[0] || commit.sha.slice(0, 7) }),
            el('div', { class: 'tree-meta', text: App.DateTime.format(commit.date) + ' · ' + commit.author })
          ])
        ]);
        listNode.appendChild(item);
      });
    }).catch(function (err) {
      listNode.innerHTML = '';
      listNode.appendChild(el('div', { class: 'muted', text: t('history.loadFailed', { msg: err.message }) }));
    });
  }

  // ---------- 命令面板 ----------
  function openCommandPalette() {
    var input = UI.input({ placeholder: t('command.placeholder') });
    var list = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '320px', overflow: 'auto' } });
    var dialog = UI.modal({
      title: t('command.title'), small: true, focus: input,
      content: [input, el('div', { style: { marginTop: '10px' } }, [list])], actions: []
    });
    // 万级文档时不能把所有文档都铺成菜单项：只保留匹配度最高的前 50 条
    var DOC_LIMIT = 50;
    var docCommands = null;
    var docCommandsFrom = null;
    function buildDocCommands() {
      // store.list() 本身带缓存，返回同一个数组引用；引用变了说明文档集合变了
      var source = store.list();
      if (docCommands && docCommandsFrom === source) return docCommands;
      docCommandsFrom = source;
      docCommands = source.map(function (doc) {
        return { iconName: 'file', label: t('command.openDoc') + '：' + (doc.title || doc.path), path: doc.path };
      });
      return docCommands;
    }
    function render() {
      var q = input.value.toLowerCase();
      list.innerHTML = '';
      var commands = [
        { iconName: 'filePlus', label: t('command.newDoc'), run: function () { createDoc(''); } },
        { iconName: 'sync', label: t('command.sync'), run: function () { syncNow(); } },
        { iconName: 'download', label: t('explorer.exportAll'), run: function () { exportArchive(''); } },
        { iconName: 'upload', label: t('explorer.importAll'), run: function () { importArchive(''); } },
        { iconName: 'settings', label: t('command.settings'), run: function () { settingsPanel.open(); } },
        { iconName: 'moon', label: t('command.toggleTheme'), run: function () { setSetting('theme', state.settings.theme === 'dark' ? 'light' : 'dark'); } }
      ];
      var shown = 0;
      commands.forEach(function (c) {
        if (q && c.label.toLowerCase().indexOf(q) < 0) return;
        if (shown++ >= DOC_LIMIT) return;
        list.appendChild(commandItem(c));
      });
      var docs = buildDocCommands();
      for (var i = 0; i < docs.length && shown < DOC_LIMIT; i++) {
        var c = docs[i];
        if (q && c.label.toLowerCase().indexOf(q) < 0) continue;
        shown++;
        list.appendChild(commandItem(c, c.path));
      }
      if (!list.children.length) list.appendChild(el('div', { class: 'dropdown-empty', text: t('command.empty') }));
    }
    function commandItem(c, path) {
      return el('div', {
        class: 'menu-item',
        onClick: function () {
          dialog.close();
          if (path) openDoc(path); else c.run();
        }
      }, [UI.icon(c.iconName), el('span', { text: c.label })]);
    }
    input.addEventListener('input', render);
    render();
  }

  // ---------- 界面装配 ----------
  function showTabMenu(e, path) {
    e.preventDefault();
    openDoc(path);
    var index = state.tabs.indexOf(path);
    var isPinned = state.pinned.indexOf(path) >= 0;
    UI.menu([
      { label: t('tab.closeOthers'), i18n: 'tab.closeOthers', onSelect: function () { closeTabs(state.tabs.filter(function (p) { return p !== path; })); } },
      { label: t('tab.closeLeft'), i18n: 'tab.closeLeft', disabled: index <= 0, onSelect: function () { closeTabs(state.tabs.slice(0, index)); } },
      { label: t('tab.closeRight'), i18n: 'tab.closeRight', disabled: index >= state.tabs.length - 1, onSelect: function () { closeTabs(state.tabs.slice(index + 1)); } },
      { label: t('tab.closeAll'), i18n: 'tab.closeAll', onSelect: function () { closeTabs(state.tabs.slice()); } },
      '-',
      { label: t(isPinned ? 'tab.unpin' : 'tab.pin'), i18n: isPinned ? 'tab.unpin' : 'tab.pin', onSelect: function () { togglePin(path); } }
    ], e.clientX, e.clientY);
  }

  function renderTabs() {
    var bar = dom.tabbar;
    var pinnedBar = dom.pinnedTabbar;
    if (!bar || !pinnedBar) return;
    // 文档删除或同步移除后，固定列表里不能留失效路径
    state.pinned = state.pinned.filter(function (p) { return state.tabs.indexOf(p) >= 0; });
    bar.innerHTML = '';
    pinnedBar.innerHTML = '';
    function makeTab(path, pinned) {
      var doc = store.get(path);
      if (!doc) return null;
      var children = [UI.icon('file')];
      if (pinned) children.push(el('span', { class: 'doc-tab-pinned', text: t('tab.pin') }));
      children.push(
        el('span', { class: 'doc-tab-name', text: doc.title || path.split('/').pop() }),
        statusDot(path),
        el('button', {
          type: 'button', class: 'doc-tab-close', text: '×',
          onClick: function (e) { e.stopPropagation(); closeTab(path); }
        })
      );
      return el('div', {
        class: 'doc-tab' + (pinned ? ' pinned' : '') + (state.activePath === path ? ' active' : ''),
        dataset: { path: path },
        onClick: function () { openDoc(path); },
        onDblclick: function () { if (state.dirty[path]) saveActive(true); },
        onContextmenu: function (e) { showTabMenu(e, path); }
      }, children);
    }
    // 按 tabOrder 显示；tabs 里有但 order 里没有的（旧数据）补到末尾
    state.tabs.forEach(function (path) {
      if (state.tabOrder.indexOf(path) < 0) state.tabOrder.push(path);
    });
    if (state.tabOrder.length) writeTabOrder();
    state.tabOrder.forEach(function (path) {
      if (state.tabs.indexOf(path) < 0) return;
      var tab = makeTab(path, state.pinned.indexOf(path) >= 0);
      if (!tab) return;
      (state.pinned.indexOf(path) >= 0 ? pinnedBar : bar).appendChild(tab);
    });
    pinnedBar.hidden = state.pinned.length === 0;
    wireTabDrag(bar, pinnedBar);
  }

  /** 标签拖拽：同栏排序 + 跨固定栏切换固定状态 */
  function wireTabDrag(bar, pinnedBar) {
    [bar, pinnedBar].forEach(function (container) {
      Array.prototype.forEach.call(container.querySelectorAll('.doc-tab'), function (tab) {
        tab.draggable = true;
        tab.addEventListener('dragstart', function (e) {
          e.dataTransfer.setData('text/plain', tab.dataset.path);
          e.dataTransfer.effectAllowed = 'move';
          tab.classList.add('dragging');
        });
        tab.addEventListener('dragend', function () {
          tab.classList.remove('dragging');
          clearDropHints();
        });
        tab.addEventListener('dragover', function (e) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          showDropHint(tab, e.clientX < tab.getBoundingClientRect().left + tab.offsetWidth / 2);
        });
        tab.addEventListener('drop', function (e) {
          e.preventDefault();
          e.stopPropagation();
          var path = e.dataTransfer.getData('text/plain');
          if (!path || state.tabs.indexOf(path) < 0 || path === tab.dataset.path) { clearDropHints(); return; }
          var before = tab.classList.contains('drop-before');
          applyTabDrop(path, tab.dataset.path, before, container === pinnedBar);
          clearDropHints();
        });
      });
      container.addEventListener('dragover', function (e) { e.preventDefault(); });
      container.addEventListener('drop', function (e) {
        e.preventDefault();
        var path = e.dataTransfer.getData('text/plain');
        if (!path || e.target !== container) return;
        applyTabDrop(path, null, false, container === pinnedBar);
        clearDropHints();
      });
    });
  }

  function clearDropHints() {
    document.querySelectorAll('.doc-tab.drop-before, .doc-tab.drop-after').forEach(function (node) {
      node.classList.remove('drop-before', 'drop-after');
    });
  }

  function showDropHint(tab, before) {
    clearDropHints();
    tab.classList.add(before ? 'drop-before' : 'drop-after');
  }

  /** 把 path 放到 target 前/后；target 为空表示放到容器末尾。toPinned 表示目标容器是否固定栏 */
  function applyTabDrop(path, target, before, toPinned) {
    state.tabOrder = App.TabPlan.reorder(state.tabOrder, path, target, before);
    if (toPinned && state.pinned.indexOf(path) < 0) state.pinned = state.pinned.concat([path]);
    if (!toPinned && state.pinned.indexOf(path) >= 0) {
      state.pinned = state.pinned.filter(function (p) { return p !== path; });
    }
    writeJSON(KEY_PINNED, state.pinned);
    writeTabOrder();
    enforceTabLimits();
    renderTabs();
  }

  function replaceButtonIcon(button, name) {
    if (!button) return;
    var old = button.querySelector('.icon');
    if (!old) return;
    old.parentNode.replaceChild(UI.icon(name), old);
  }

  function updateHeader() {
    if (!dom.repoBadge) return;
    var bound = client && state.binding.owner;
    dom.repoBadge.textContent = bound
      ? state.binding.owner + '/' + state.binding.repo + ' @ ' + (state.binding.branch || 'main')
      : t('header.localMode');
    dom.repoBadge.classList.toggle('badge-ok', !!bound);
    // 极窄屏下徽标只显示状态圆点，靠 title/aria-label 保留完整信息
    dom.repoBadge.title = dom.repoBadge.textContent;
    dom.repoBadge.setAttribute('aria-label', dom.repoBadge.textContent);
    var offlineButton = dom.offlineBtn;
    if (offlineButton) offlineButton.classList.toggle('btn-danger', state.offline);
    if (offlineButton) {
      replaceButtonIcon(offlineButton, state.offline ? 'cloudOff' : 'cloud');
      offlineButton.querySelector('span:last-child').textContent = state.offline ? t('header.offline') : t('header.online');
    }
    replaceButtonIcon(dom.themeBtn, state.settings.theme === 'dark' ? 'sun' : 'moon');
    var syncBtn = dom.syncBtn;
    if (syncBtn) {
      syncBtn.disabled = state.syncing || state.offline || !bound;
      syncBtn.classList.toggle('is-syncing', state.syncing);
      syncBtn.setAttribute('aria-busy', state.syncing ? 'true' : 'false');
    }
    if (dom.syncLabel) dom.syncLabel.textContent = t(state.syncing ? 'header.syncing' : 'header.sync');
  }

  /** 状态栏：当前文档统计 + 光标位置（行:列） */
  function updateDocStats() {
    if (!editor) return;
    var doc = activeDoc();
    if (dom.statusDocStats) {
      if (doc && editor.getStats) {
        var s = editor.getStats();
        dom.statusDocStats.textContent = t('status.docStats', {
          lines: s.lines, chars: s.chars, words: s.words
        });
      } else {
        dom.statusDocStats.textContent = '';
      }
    }
    if (dom.statusCursor) {
      var c = doc && editor.getCursor ? editor.getCursor() : { line: 1, col: 1 };
      dom.statusCursor.textContent = t('status.cursor', { line: c.line, col: c.col });
    }
  }

  function onCursorChange() { updateDocStats(); }

  /** 点击状态栏光标位置：输入 行 或 行:列 快速跳转 */
  function gotoLinePrompt() {
    if (!editor || !activeDoc()) return;
    UI.prompt(t('status.gotoLineHint'), '', { title: t('status.gotoLine') }).then(function (input) {
      if (input === null) return;
      var m = String(input).trim().match(/^(\d+)(?:[:：](\d+))?$/);
      if (!m) { toast(t('status.gotoInvalid'), 'warn'); return; }
      editor.goto(Number(m[1]), m[2] ? Number(m[2]) : 1);
      updateDocStats();
    });
  }

  /** 构造待同步清单：文档（含删除）+ 资产上传 / 删除，最多 20 条，多出的折叠 */
  function buildPendingItems() {
    var items = [];
    store.pendingList().forEach(function (item) {
      var doc = item.doc || {};
      var name = doc.title || String(item.path).split('/').pop();
      items.push({
        kind: item.op === 'delete' ? 'delete' : 'doc',
        name: name,
        path: item.path
      });
    });
    state.pendingAssets.forEach(function (path) {
      items.push({ kind: 'upload', name: String(path).split('/').pop(), path: path });
    });
    state.pendingAssetDeletes.forEach(function (path) {
      items.push({ kind: 'assetDelete', name: String(path).split('/').pop(), path: path });
    });
    return items;
  }

  function updatePendingPopover(count) {
    var node = dom.pendingPopover;
    if (!node) return;
    if (!count) { node.hidden = true; node.innerHTML = ''; return; }
    var items = buildPendingItems();
    var MAX = 20;
    var shown = items.slice(0, MAX);
    var frag = document.createDocumentFragment();
    frag.appendChild(el('div', { class: 'pending-popover-title', text: t('status.pendingTitle', { count: count }) }));
    shown.forEach(function (item) {
      frag.appendChild(el('div', { class: 'pending-popover-row' }, [
        el('span', { class: 'pending-popover-kind', text: t('status.pendingKind.' + item.kind) }),
        el('div', { class: 'pending-popover-text' }, [
          el('div', { class: 'pending-popover-name', text: item.name }),
          el('div', { class: 'pending-popover-path', text: item.path })
        ])
      ]));
    });
    if (items.length > MAX) {
      frag.appendChild(el('div', {
        class: 'pending-popover-more',
        text: t('status.pendingMore', { count: items.length - MAX })
      }));
    }
    node.innerHTML = '';
    node.appendChild(frag);
  }

  var pendingHideTimer = null;
  function showPendingPopover() {
    var node = dom.pendingPopover;
    if (!node || !dom.statusPending || !dom.statusPending.classList.contains('has-pending')) return;
    if (pendingHideTimer) { clearTimeout(pendingHideTimer); pendingHideTimer = null; }
    node.hidden = false;
    // 定位到待同步项上方，左边缘对齐，避免超出视口
    var rect = dom.statusPending.getBoundingClientRect();
    var left = Math.max(8, Math.min(rect.left, window.innerWidth - node.offsetWidth - 8));
    node.style.left = left + 'px';
    node.style.bottom = (window.innerHeight - rect.top + 6) + 'px';
  }
  function hidePendingPopover(delay) {
    if (pendingHideTimer) clearTimeout(pendingHideTimer);
    pendingHideTimer = setTimeout(function () {
      if (dom.pendingPopover) dom.pendingPopover.hidden = true;
      pendingHideTimer = null;
    }, delay === undefined ? 120 : delay);
  }

  function updateStatus() {
    var stats = store.stats();
    if (dom.statusDocs) dom.statusDocs.textContent = t('status.docs') + ': ' + stats.count;
    var pendingCount = stats.pending + state.pendingAssets.length + state.pendingAssetDeletes.length;
    if (dom.statusPending) {
      dom.statusPending.textContent = t('status.pending') + ': ' + pendingCount;
      dom.statusPending.classList.toggle('has-pending', pendingCount > 0);
    }
    updatePendingPopover(pendingCount);
    if (dom.statusUpdated) {
      dom.statusUpdated.textContent = stats.updatedAt
        ? t('status.updated') + ': ' + new Date(stats.updatedAt).toLocaleString()
        : '';
    }
    if (dom.syncStatus) {
      var conflicts = Object.keys(store.docs).filter(function (path) {
        return !!store.docs[path].conflict;
      }).length;
      var bound = !!(client && state.binding.owner && state.binding.repo);
      var cls = 'neutral';
      var text;
      if (state.offline || !bound) {
        text = t('status.sync.never');
      } else if (conflicts || stats.pending > 0 || state.pendingAssets.length > 0 || state.pendingAssetDeletes.length > 0) {
        cls = 'bad';
        text = t('status.sync.unsynced') +
          (conflicts ? ' · ' + t('status.sync.conflicts', { count: conflicts }) : '');
      } else if (state.lastSync) {
        cls = 'good';
        text = t('status.sync.last', { time: new Date(state.lastSync).toLocaleTimeString() });
      } else {
        text = t('status.sync.never');
      }
      dom.syncStatus.className = 'sync-status ' + cls;
      dom.syncStatus.textContent = text;
      dom.syncStatus.title = state.lastSync
        ? t('status.sync.lastFull', { time: new Date(state.lastSync).toLocaleString() })
        : t('status.sync.never');
    }
    if (dom.rateStatus) dom.rateStatus.title = t('status.quotaHelp');
    if (dom.rateStatus && client) {
      var limits = client.getLimits();
      dom.rateStatus.textContent = limits.remaining === null
        ? t('status.localMode')
        : (limits.pausedUntil > Date.now() ? t('status.paused') : t('status.remaining') + ': ' + limits.remaining);
    } else if (dom.rateStatus) {
      dom.rateStatus.textContent = t('status.localMode');
    }
    updateDocStats();
  }

  function buildActivityBar() {
    var bar = dom.activityBar;
    bar.innerHTML = '';
    var filesButton = null;
    var outlineButton = null;
    var buttons = [
      { iconName: 'files', title: 'nav.files', onClick: function () {
        // 统一走 setSetting：class、持久化与页面初始化使用同一份状态
        var show = state.settings.showSidebar === false;
        setSetting('showSidebar', show);
        if (filesButton) filesButton.classList.toggle('active', show);
      } },
      { iconName: 'panelRight', title: 'outline.title', onClick: function () {
        // 像 IDEA 一样用左侧活动栏图标折叠/展开右侧大纲
        var show = state.settings.showOutline === false;
        setSetting('showOutline', show);
        if (outlineButton) outlineButton.classList.toggle('active', show);
      } },
      { iconName: 'search', title: 'nav.search', onClick: function () { explorer.focusSearch(); } },
      { iconName: 'history', title: 'nav.history', onClick: function () { if (state.activePath) showHistory(state.activePath); } },
      { iconName: 'command', title: 'command.title', onClick: openCommandPalette }
    ];
    buttons.forEach(function (item, index) {
      var node = UI.iconButton(item.iconName, { title: t(item.title), onClick: item.onClick });
      node.classList.add('activity-btn');
      if (index === 0) {
        filesButton = node;
        if (state.settings.showSidebar !== false) node.classList.add('active');
      }
      if (index === 1) {
        outlineButton = node;
        if (state.settings.showOutline !== false) node.classList.add('active');
      }
      node.setAttribute('data-i18n-title', item.title);
      bar.appendChild(node);
    });
    bar.appendChild(el('div', { class: 'activity-spacer' }));
    var settingsBtn = UI.iconButton('settings', { title: t('nav.settings'), onClick: function () { settingsPanel.open(); } });
    settingsBtn.classList.add('activity-btn');
    settingsBtn.setAttribute('data-i18n-title', 'nav.settings');
    bar.appendChild(settingsBtn);
  }

  function wireHeader() {
    dom.offlineBtn = el('button', { class: 'btn btn-sm', onClick: function () {
      state.offline = !state.offline;
      writeJSON(KEY_OFFLINE, state.offline);
      if (state.offline) clearAutoSyncTimer();
      else scheduleAutoSync();
      updateHeader();
      toast(state.offline ? t('toast.offline') : t('toast.online'), state.offline ? 'warn' : 'ok');
    } }, [UI.icon(state.offline ? 'cloudOff' : 'cloud'), el('span', { text: state.offline ? t('header.offline') : t('header.online') })]);
    dom.syncBtn = el('button', { class: 'btn btn-primary btn-sm', onClick: function () { syncNow(true); } }, [
      UI.icon('sync'), el('span', { id: 'syncLabel', text: t('header.sync') })
    ]);
    dom.syncLabel = dom.syncBtn.querySelector('span:last-child');
    // 右上角只保留一个主题切换按钮；设置入口统一放在左下角活动栏
    var themeBtn = UI.iconButton('moon', { title: t('settings.general.theme'), class: 'topbar-icon', onClick: function () {
      setSetting('theme', state.settings.theme === 'dark' ? 'light' : 'dark');
    } });
    themeBtn.setAttribute('data-i18n-title', 'settings.general.theme');
    dom.themeBtn = themeBtn;
    dom.topbarActions.appendChild(dom.offlineBtn);
    dom.topbarActions.appendChild(dom.syncBtn);
    dom.topbarActions.appendChild(themeBtn);

    // 左上角品牌图标是最顺手的设置入口，移动端活动栏隐藏后也能打开设置
    if (dom.brand) {
      dom.brand.setAttribute('role', 'button');
      dom.brand.setAttribute('tabindex', '0');
      dom.brand.setAttribute('data-i18n-title', 'nav.settings');
      dom.brand.title = t('nav.settings');
      dom.brand.addEventListener('click', function () {
        if (settingsPanel) settingsPanel.open();
      });
      dom.brand.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          if (settingsPanel) settingsPanel.open();
        }
      });
    }
  }

  function isMobileLayout() { return !!(mobileQuery && mobileQuery.matches); }

  function setMobilePage(page) {
    if (!dom.app || !dom.mobileSegment) return;
    var target = ['files', 'editor', 'outline'].indexOf(page) >= 0 ? page : 'editor';
    dom.app.setAttribute('data-mobile-page', target);
    Array.prototype.forEach.call(dom.mobileSegment.querySelectorAll('button[data-mobile-page]'), function (button) {
      button.classList.toggle('active', button.getAttribute('data-mobile-page') === target);
    });
    if (target === 'files') refreshExplorer();
    if (target === 'outline' && editor) editor.renderPreview();
  }

  function wireMobileSegment() {
    if (!dom.mobileSegment) return;
    dom.mobileSegment.addEventListener('click', function (e) {
      var button = e.target;
      while (button && button !== dom.mobileSegment && !button.hasAttribute('data-mobile-page')) button = button.parentNode;
      if (button && button !== dom.mobileSegment) setMobilePage(button.getAttribute('data-mobile-page'));
    });
    setMobilePage(dom.app.getAttribute('data-mobile-page') || 'editor');
  }

  function onViewportChange() {
    if (!editor) return;
    if (isMobileLayout()) {
      // 进入窄屏：分栏降级为源码，只显示一个面板
      if (editor.mode() === 'split') editor.setMode('source');
    } else {
      // 回到宽屏：恢复设置里保存的模式（可能是 split）
      editor.setMode(state.settings.defaultMode || 'split');
    }
  }

  function refreshExplorer() {
    // renameFolder/deleteFolder 会重建 state.folders 数组，同步引用避免树读取旧数据
    if (ctx) ctx.folders = state.folders;
    if (explorer) explorer.refresh();
    updateStatus();
  }

  /** 所有带 title 的控件统一用自定义悬浮提示，0.5 秒延迟显示 */
  function wireTooltips() {
    var tip = null;
    var timer = null;
    var current = null;
    function hide() {
      clearTimeout(timer);
      if (tip && tip.parentNode) tip.parentNode.removeChild(tip);
      tip = null;
      current = null;
    }
    document.addEventListener('mouseover', function (e) {
      if (!e.target || !e.target.closest) return;
      var node = e.target.closest('[title], [data-tooltip]');
      if (!node || node === current) return;
      hide();
      current = node;
      var text = node.getAttribute('data-tooltip') || node.getAttribute('title');
      if (!text) return;
      if (!node.hasAttribute('data-tooltip')) {
        // 去掉原生 title，避免浏览器自己的延迟与自定义提示重叠
        node.setAttribute('aria-label', text);
        node.setAttribute('data-tooltip', text);
        node.removeAttribute('title');
      }
      timer = setTimeout(function () {
        if (current !== node) return;
        tip = el('div', { class: 'ui-tooltip', text: text });
        document.body.appendChild(tip);
        var r = node.getBoundingClientRect();
        var tr = tip.getBoundingClientRect();
        var left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, r.left + r.width / 2 - tr.width / 2));
        var top = r.bottom + 8;
        if (top + tr.height > window.innerHeight - 8) top = r.top - tr.height - 8;
        tip.style.left = left + 'px';
        tip.style.top = top + 'px';
      }, 500);
    });
    document.addEventListener('mouseout', function (e) {
      if (!current) return;
      if (e.relatedTarget && current.contains(e.relatedTarget)) return;
      hide();
    });
    window.addEventListener('scroll', hide, true);
  }

  /** 侧栏 / 大纲之间的拖拽分割线，宽度持久化到设置里；同时支持键盘方向键微调 */
  function wireSplitters() {
    function bind(id, side) {
      var node = document.getElementById(id);
      if (!node) return;
      var cssVar = side === 'sidebar' ? '--sidebar-w' : '--outline-w';
      var settingKey = side === 'sidebar' ? 'sidebarWidth' : 'outlineWidth';
      var defaultValue = side === 'sidebar' ? 272 : 236;
      var MAX = side === 'sidebar' ? 520 : 480;
      var STEP = 16;

      function current() { return state.settings[settingKey] || defaultValue; }
      function setWidth(value, persist) {
        value = Math.max(160, Math.min(MAX, Math.round(value)));
        dom.workspace.style.setProperty(cssVar, value + 'px');
        node.setAttribute('aria-valuenow', String(value));
        node.setAttribute('aria-valuemin', '160');
        node.setAttribute('aria-valuemax', String(MAX));
        if (persist && value !== current()) setSetting(settingKey, value);
      }
      // 初始化 aria 状态
      setWidth(current(), false);

      node.addEventListener('pointerdown', function (e) {
        if (mobileQuery && mobileQuery.matches) return;
        e.preventDefault();
        var startX = e.clientX;
        var startWidth = current();
        var preview = startWidth;
        if (node.setPointerCapture) {
          try { node.setPointerCapture(e.pointerId); } catch (err) {}
        }
        document.body.classList.add('resizing');
        function move(ev) {
          var delta = ev.clientX - startX;
          // 侧栏在左，右移变宽；大纲在右，左移变宽
          preview = side === 'sidebar' ? startWidth + delta : startWidth - delta;
          setWidth(preview, false);
        }
        function up() {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          document.removeEventListener('pointercancel', up);
          document.body.classList.remove('resizing');
          setWidth(preview, true);
        }
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
        document.addEventListener('pointercancel', up);
      });

      node.addEventListener('keydown', function (e) {
        if (mobileQuery && mobileQuery.matches) return;
        var delta = 0;
        if (e.key === 'ArrowLeft') delta = -(side === 'sidebar' ? STEP : -STEP);
        else if (e.key === 'ArrowRight') delta = (side === 'sidebar' ? STEP : -STEP);
        else if (e.key === 'Home') delta = 160 - current();
        else if (e.key === 'End') delta = MAX - current();
        else return;
        e.preventDefault();
        setWidth(current() + (e.shiftKey ? delta * 4 : delta), true);
      });
    }
    bind('sidebarSplitter', 'sidebar');
    bind('outlineSplitter', 'outline');
  }

  function init() {
    dom.app = document.getElementById('app');
    dom.workspace = document.getElementById('workspace');
    dom.activityBar = document.getElementById('activityBar');
    dom.sidebar = document.getElementById('sidebar');
    dom.editorRegion = document.getElementById('editorRegion');
    dom.outlineRegion = document.getElementById('outlineRegion');
    dom.repoBadge = document.getElementById('repoBadge');
    dom.syncStatus = document.getElementById('syncStatus');
    dom.topbarActions = document.getElementById('topbarActions');
    dom.mobileSegment = document.getElementById('mobileSegment');
    dom.statusDocs = document.getElementById('statusDocs');
    dom.statusPending = document.getElementById('statusPending');
    dom.pendingPopover = document.getElementById('pendingPopover');
    dom.statusUpdated = document.getElementById('statusUpdated');
    dom.statusDocStats = document.getElementById('statusDocStats');
    dom.statusCursor = document.getElementById('statusCursor');
    dom.rateStatus = document.getElementById('rateStatus');
    dom.logPanel = document.getElementById('logPanel');
    dom.brand = document.querySelector('.brand');

    // 应用元数据、语言与 API 缓存都改为 IndexedDB 异步读取，加载完再装配界面
    loadState().then(function () {
      return Promise.all([I18n.ready, global.GitHubDocs.ready]);
    }).then(function () {
      startUI();
    }).catch(function (err) {
      if (global.console) console.error('[docs-kb] init failed:', err);
      startUI();
    });
  }

  function startUI() {
    I18n.setLocale(state.settings.locale || 'zh-CN');
    applySettings();

    ctx = {
      t: t, toast: toast, log: log,
      settings: state.settings, setSetting: setSetting, applySettings: applySettings,
      locale: function () { return I18n.locale(); }, locales: function () { return I18n.locales(); },
      setLocale: setLocale,
      binding: state.binding, setBinding: setBinding, prepareBinding: prepareBinding, refreshClient: refreshClient,
      listRepos: listRepos, listBranches: listBranches,
      getAssetDataUrl: getAssetDataUrl, saveAsset: saveAsset, saveAssetBytes: saveAssetBytes,
      bytesToDataUrl: bytesToDataUrl, storage: storage,
      uploadFiles: uploadFiles, downloadDoc: downloadDoc,
      assets: function () { return state.assets; },
      previewAsset: previewAsset, downloadAsset: downloadAsset, deleteAsset: deleteAsset, deleteAssets: deleteAssets,
      refreshAssets: refreshAssetsAndExplorer,
      exportFolder: exportArchive, importFolder: importArchive,
      exportAll: function () { exportArchive(''); },
      importAll: function () { importArchive(''); },
      offline: function () { return state.offline; },
      store: null, client: null, folders: state.folders,
      activeDoc: activeDoc, activePath: activePath, isDirty: isDirty,
      docStatus: docStatus, statusDot: statusDot,
      openDoc: openDoc, createDoc: createDoc, renameDoc: renameDoc, deleteDoc: deleteDoc,
      createFolder: createFolder, renameFolder: renameFolder, deleteFolder: deleteFolder,
      moveDoc: moveDoc, moveDocPrompt: moveDocPrompt,
      onEditorInput: onEditorInput, onCursorChange: onCursorChange,
      saveActive: saveActive, resolveConflict: resolveConflict,
      showHistory: showHistory, syncNow: syncNow, refreshExplorer: refreshExplorer
    };

    // PWA 刷新前要知道「现在能不能直接重载」：编辑器里有未保存改动时必须先问用户
    global.App.Runtime = {
      hasUnsaved: function () {
        for (var path in state.dirty) {
          if (state.dirty[path]) return true;
        }
        return false;
      },
      saveActive: function () {
        if (state.activePath && isDirty(state.activePath)) saveActive(true);
      }
    };

    store = new DocsStore({ onChange: function () { updateStatus(); } });
    // 落盘失败（多半是配额写满）必须让用户看见，否则就是「以为保存了其实没有」
    var lastStorageWarnAt = 0;
    store.onWriteError = function (err) {
      var now = Date.now();
      if (now - lastStorageWarnAt < 8000) return;
      lastStorageWarnAt = now;
      var msg = String((err && err.message) || '');
      if (err && err.quota) {
        log(t('log.storageFull', { msg: msg }));
        toast(t('toast.storageFull'), 'danger');
      } else {
        log(t('log.storageWriteFail', { msg: msg }));
        toast(t('toast.storageWriteFail'), 'warn');
      }
    };
    client = createClient();
    ctx.store = store;
    Object.defineProperty(ctx, 'client', { get: function () { return client; }, configurable: true });

    var pinnedTabbar = el('div', { class: 'tabbar tabbar-pinned', hidden: true });
    var tabbar = el('div', { class: 'tabbar' });
    dom.editorRegion.appendChild(pinnedTabbar);
    dom.editorRegion.appendChild(tabbar);
    var editorMount = el('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0' } });
    dom.editorRegion.appendChild(editorMount);
    dom.pinnedTabbar = pinnedTabbar;
    dom.tabbar = tabbar;

    settingsPanel = Features.Settings.create(ctx);
    explorer = Features.Explorer.create(ctx, dom.sidebar);
    editor = Features.Editor.create(ctx, { editor: editorMount, outline: dom.outlineRegion });
    images = Features.Images.create(ctx);
    ctx.editor = editor;
    ctx.images = images;
    ctx.explorer = explorer;
    ctx.settingsPanel = settingsPanel;

    buildActivityBar();
    wireHeader();
    wireMobileSegment();
    wireTooltips();
    wireSplitters();
    if (mobileQuery) {
      if (mobileQuery.addEventListener) mobileQuery.addEventListener('change', onViewportChange);
      else if (mobileQuery.addListener) mobileQuery.addListener(onViewportChange);
    }
    onViewportChange();
    applySettings();
    updateHeader();

    store.ready.then(function () { return reloadAssets(); }).then(function () {
      var docs = store.list();
      if (docs.length) openDoc(docs[0].path); else editor.clear();
      refreshExplorer();
      renderTabs();
      updateStatus();
      log(t('log.init', { count: docs.length }));
      // 打开页面先拉取一次：只拉取不上传；发现冲突立即停止并交用户决定
      setTimeout(function () { pullFromRemote({ push: false, silent: true, force: true }); }, 0);
    }).catch(function (err) {
      if (global.console) console.error('[docs-kb] store ready failed:', err);
    });

    I18n.onChange(function () {
      refreshExplorer();
      renderTabs();
      updateHeader();
      if (editor) editor.renderPreview();
      // 折行开关的提示文案随语言切换刷新
      if (editor && editor.refreshLineNumbers) editor.refreshLineNumbers();
      // 工具栏提示里拼了快捷键，语言切换时要一并重建
      if (editor && editor.refreshToolbarHints) editor.refreshToolbarHints();
      if (editor && editor.refreshSyncToggle) editor.refreshSyncToggle();
    });

    document.getElementById('logToggle').addEventListener('click', function () {
      dom.logPanel.hidden = !dom.logPanel.hidden;
      if (!dom.logPanel.hidden) dom.logPanel.textContent = state.logs.join('\n');
    });
    if (dom.statusCursor) dom.statusCursor.addEventListener('click', gotoLinePrompt);
    if (dom.statusPending) {
      dom.statusPending.addEventListener('mouseenter', showPendingPopover);
      dom.statusPending.addEventListener('mouseleave', function () { hidePendingPopover(); });
      dom.statusPending.addEventListener('focus', showPendingPopover);
      dom.statusPending.addEventListener('blur', function () { hidePendingPopover(0); });
    }
    if (dom.pendingPopover) {
      dom.pendingPopover.addEventListener('mouseenter', function () {
        if (pendingHideTimer) { clearTimeout(pendingHideTimer); pendingHideTimer = null; }
      });
      dom.pendingPopover.addEventListener('mouseleave', function () { hidePendingPopover(); });
    }
    document.addEventListener('keydown', function (e) {
      // 输入法组合期与已经被别的处理逻辑消费掉的事件不再接管
      if (e.defaultPrevented || e.isComposing || e.key === 'Process') return;
      var Plan = App.ShortcutPlan;
      if (!Plan) return;
      var bindings = Plan.resolve(state.settings);
      // 重做的第二套习惯键位 Ctrl+Y：只在重做仍是默认 Ctrl+Shift+Z 时生效，用户改绑后不再抢这个组合
      if (bindings.redo === 'mod+shift+z' && editor && editor.isFocused() && Plan.matches(e, 'mod+y')) {
        e.preventDefault();
        editor.redo();
        return;
      }
      var ids = Object.keys(bindings);
      for (var i = 0; i < ids.length; i++) {
        var id = ids[i];
        var spec = bindings[id];
        if (!spec || !Plan.matches(e, spec)) continue;
        var def = Plan.defById(id);
        if (!def) continue;
        // 编辑器命令只在光标位于正文编辑框时接管，其他场景留给浏览器和输入框
        if (def.scope === 'editor' && !(editor && editor.isFocused())) continue;
        if (id === 'save') { e.preventDefault(); saveActive(); return; }
        if (id === 'palette') { e.preventDefault(); openCommandPalette(); return; }
        if (id === 'toggleMode') {
          if (!editor) continue;
          e.preventDefault();
          editor.setMode(editor.mode() === 'split' ? 'source' : 'split');
          return;
        }
        if (id === 'undo') {
          if (!editor) continue;
          e.preventDefault();
          editor.undo();
          return;
        }
        if (id === 'redo') {
          if (!editor) continue;
          e.preventDefault();
          editor.redo();
          return;
        }
        if (editor && editor.runCommand(id)) { e.preventDefault(); return; }
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(window);
