/* PWA：注册 service worker，并在「代码更新」时把新版本推到用户面前
 *
 * 更新原则：
 *   - 编辑器里没有未保存的改动 → 静默自动刷新，用户无感。
 *   - 有未保存的改动 → 弹一条带按钮的提示，绝不吞掉正在写的内容。
 *   - 同一会话内最多连续刷新 3 次，防止和服务端缓存互相拉扯时死循环。
 */
(function (global) {
  'use strict';

  var App = global.App = global.App || {};
  var navigatorRef = global.navigator;

  function t(key, fallback) {
    try {
      if (App.I18n && typeof App.I18n.t === 'function') {
        var value = App.I18n.t(key);
        if (value && value !== key) return value;
      }
    } catch (e) { /* i18n 尚未就绪 */ }
    return fallback;
  }

  if (!navigatorRef || !('serviceWorker' in navigatorRef)) return;

  // file:// 下没有安全上下文，注册必然失败，直接跳过（本地双击打开时就是这种情况）
  if (global.location.protocol === 'file:') {
    if (global.console) {
      console.info('[pwa] 当前以 file:// 打开，Service Worker 不可用；' +
        '想体验离线与安装，请用 http(s) 打开（例如 python -m http.server）。');
    }
    return;
  }

  var SW_URL = new URL('sw.js', global.location.href).href;
  var hadController = !!navigatorRef.serviceWorker.controller;
  var registration = null;
  var reloadTimer = null;
  var promptShown = false;
  var applying = false;
  var loadedAt = Date.now();

  function hasUnsaved() {
    try {
      if (App.Runtime && typeof App.Runtime.hasUnsaved === 'function') {
        return !!App.Runtime.hasUnsaved();
      }
    } catch (e) { /* 忽略 */ }
    // 退路：页面上有未保存标记就当作有草稿
    return !!document.querySelector('.doc-name-dirty, .tab.dirty, .tabbar .dirty');
  }

  function canReload() {
    var KEY = 'like-notes:pwa-reloads';
    var now = Date.now();
    var stamps = [];
    try { stamps = JSON.parse(global.sessionStorage.getItem(KEY) || '[]'); } catch (e) { stamps = []; }
    stamps = stamps.filter(function (at) { return now - at < 5 * 60 * 1000; });
    if (stamps.length >= 3) return false;
    stamps.push(now);
    try { global.sessionStorage.setItem(KEY, JSON.stringify(stamps)); } catch (e) { /* 隐私模式 */ }
    return true;
  }

  function applyUpdate() {
    if (applying) return;
    if (!canReload()) {
      if (global.console) console.warn('[pwa] 5 分钟内已刷新 3 次，先停下，避免循环刷新。');
      return;
    }
    applying = true;
    clearTimeout(reloadTimer);
    global.location.reload();
  }

  function showPrompt() {
    if (promptShown) return;
    promptShown = true;

    var stack = document.querySelector('.toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'toast-stack';
      document.body.appendChild(stack);
    }

    var node = document.createElement('div');
    node.className = 'toast toast-info pwa-toast';

    var text = document.createElement('span');
    text.textContent = t('pwa.updateReady', '新版本已就绪');
    node.appendChild(text);

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'pwa-toast-action';
    button.textContent = t('pwa.reloadNow', '立即刷新');
    button.addEventListener('click', applyUpdate);
    node.appendChild(button);

    stack.appendChild(node);

    // 兜底：即便用户没点，只要草稿保存了也自动换新版本
    var poll = global.setInterval(function () {
      if (!document.documentElement.contains(node)) { global.clearInterval(poll); return; }
      if (!hasUnsaved()) {
        global.clearInterval(poll);
        if (document.documentElement.contains(node)) node.parentNode.removeChild(node);
        applyUpdate();
      }
    }, 4000);
  }

  function scheduleUpdate() {
    if (applying) return;
    if (Date.now() - loadedAt < 2500) return;      // 刚打开就先别打断
    if (hasUnsaved()) { showPrompt(); return; }
    clearTimeout(reloadTimer);
    reloadTimer = global.setTimeout(applyUpdate, 1200);   // 合并同一批更新通知
  }

  // ---- service worker 本身的状态 ----
  function onInstalled(worker) {
    if (!worker) return;
    worker.addEventListener('statechange', function () {
      if (worker.state === 'installed' && navigatorRef.serviceWorker.controller) {
        // 新 SW 装好了，正在等待接管
        scheduleUpdate();
      }
    });
  }

  if (navigatorRef.serviceWorker.addEventListener) {
    navigatorRef.serviceWorker.addEventListener('controllerchange', function () {
      if (hadController) scheduleUpdate();
      hadController = true;
    });
    navigatorRef.serviceWorker.addEventListener('message', function (event) {
      var data = event.data || {};
      if (data.type === 'assets-updated') scheduleUpdate();
    });
  }

  function watchRegistration(reg) {
    registration = reg;
    if (reg.installing) onInstalled(reg.installing);
    reg.addEventListener('updatefound', function () { onInstalled(reg.installing); });
  }

  navigatorRef.serviceWorker.register(SW_URL).then(function (reg) {
    watchRegistration(reg);
  }).catch(function (err) {
    if (global.console) console.warn('[pwa] Service Worker 注册失败：', err && err.message);
  });

  // ---- 主动检查更新 ----
  var lastCheck = 0;
  function check(minGapMs) {
    if (!registration) return;
    var now = Date.now();
    if (now - lastCheck < minGapMs) return;
    lastCheck = now;
    registration.update().catch(function () { /* 离线时忽略 */ });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') check(5 * 60 * 1000);
  });
  global.addEventListener('online', function () { check(0); });
  global.setInterval(function () { check(20 * 60 * 1000); }, 5 * 60 * 1000);

  // ---- 浏览器地址栏颜色跟随主题 ----
  function syncThemeColor() {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    meta.setAttribute('content', dark ? '#171a22' : '#5b6ef6');
  }
  syncThemeColor();
  if (global.MutationObserver) {
    new global.MutationObserver(syncThemeColor).observe(document.documentElement, {
      attributes: true, attributeFilter: ['data-theme']
    });
  }

  App.Pwa = {
    check: function () { check(0); },
    apply: applyUpdate,
    isControlled: function () { return !!navigatorRef.serviceWorker.controller; }
  };
})(window);
