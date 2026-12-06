/* like-notes service worker
 *
 * 设计目标：改完代码不用改任何版本号，用户下次打开就是新版。
 *
 * 策略：
 *   1. 页面导航请求 —— 网络优先，断网时回落到缓存的 index.html。
 *   2. 静态资源 —— 先用缓存秒开（stale-while-revalidate），同时后台带
 *      no-cache 回源校验；服务器 304 就什么都不做，返回 200 且内容变了
 *      才写回缓存，并广播 "assets-updated" 通知页面刷新。
 *   3. 跨域请求（GitHub API 等）一律不拦截、不缓存。
 *
 * 之所以不用「构建时注入版本号」：这个项目是纯静态站点，没有构建步骤；
 * 内容比对能在运行时自动发现更新，效果等价且不依赖改代码的人记得改版本。
 */
'use strict';

var CACHE = 'like-notes-assets-v1';
var SCOPE = self.registration.scope;

var PRECACHE = [
  'index.html',
  'manifest.webmanifest',
  'css/style.css',
  'css/tokens.css',
  'css/components.css',
  'css/layout.css',
  'css/markdown.css',
  'js/config-sync.js',
  'js/idb.js',
  'js/zip.js',
  'js/github-docs.js',
  'js/docs-store.js',
  'js/push-plan.js',
  'js/search-plan.js',
  'js/tree-plan.js',
  'js/tab-plan.js',
  'js/date-utils.js',
  'js/asset-refs.js',
  'js/syntax-plan.js',
  'js/undo-plan.js',
  'js/shortcut-plan.js',
  'js/markdown.js',
  'js/i18n.js',
  'js/ui.js',
  'js/vendor/qrcode-generator.min.js',
  'js/vendor/jsqr.min.js',
  'js/features/qr-sync.js',
  'js/features/settings.js',
  'js/features/explorer.js',
  'js/features/smart-keys.js',
  'js/features/editor.js',
  'js/features/images.js',
  'js/app.js',
  'js/pwa.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon-180.png',
  'icons/favicon.ico'
];

function abs(url) {
  return new URL(url, SCOPE).href;
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  var ua = new Uint8Array(a);
  var ub = new Uint8Array(b);
  for (var i = 0; i < ua.length; i++) {
    if (ua[i] !== ub[i]) return false;
  }
  return true;
}

function broadcast(message) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      try { list[i].postMessage(message); } catch (e) { /* 客户端已关闭 */ }
    }
  });
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // 逐个 add：任何一个资源缺失都不该让整个安装失败
      return Promise.all(PRECACHE.map(function (url) {
        return cache.add(new Request(abs(url), { cache: 'reload' })).catch(function () { return null; });
      }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return key !== CACHE && key.indexOf('like-notes') === 0;
      }).map(function (key) { return caches.delete(key); }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

/** 后台回源比对：内容不同才更新缓存并通知页面 */
function revalidate(request) {
  return caches.open(CACHE).then(function (cache) {
    return cache.match(request).then(function (cached) {
      if (!cached) return null;
      return fetch(new Request(request, { cache: 'no-cache' })).then(function (fresh) {
        if (!fresh || !fresh.ok) return null;
        return Promise.all([
          cached.clone().arrayBuffer(),
          fresh.clone().arrayBuffer()
        ]).then(function (buffers) {
          if (sameBytes(buffers[0], buffers[1])) return null;
          return cache.put(request, fresh.clone()).then(function () {
            return broadcast({
              type: 'assets-updated',
              url: new URL(request.url).pathname
            });
          });
        });
      });
    });
  }).catch(function () { return null; });
}

function networkFirst(request) {
  return fetch(request).then(function (response) {
    if (!response || !response.ok) return response;
    // 先把响应写进缓存再交给页面：否则紧跟着的刷新可能读到旧副本
    var copy = response.clone();
    return caches.open(CACHE).then(function (cache) {
      return cache.put(request, copy);
    }).catch(function () { return null; }).then(function () {
      return response;
    });
  }).catch(function () {
    return caches.open(CACHE).then(function (cache) {
      return cache.match(request).then(function (hit) {
        return hit || cache.match(abs('index.html'));
      });
    }).then(function (hit) {
      if (hit) return hit;
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>离线</title>' +
        '<body style="font:16px/1.7 system-ui;padding:40px;color:#1c2333">' +
        '<h1>当前处于离线状态</h1><p>还没有可用的本地副本，请联网后再打开一次。</p>',
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  if (request.headers.get('range')) return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }

  // 跨域（GitHub API / 图片）交给浏览器与业务层自己处理
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate' ||
      (request.headers.get('accept') || '').indexOf('text/html') >= 0) {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(request).then(function (cached) {
        if (cached) {
          event.waitUntil(revalidate(request));
          return cached;
        }
        return fetch(request).then(function (response) {
          if (response && response.ok && response.type === 'basic') {
            var copy = response.clone();
            cache.put(request, copy).catch(function () {});
          }
          return response;
        });
      });
    }).catch(function () {
      // 既没缓存又断网：给一个明确的失败响应，而不是未处理的 reject
      return new Response('', { status: 504, statusText: 'Offline' });
    })
  );
});

self.addEventListener('message', function (event) {
  var data = event.data || {};
  if (data.type === 'skip-waiting') {
    self.skipWaiting();
  } else if (data.type === 'check-update') {
    // sw.js 自身的更新由页面侧 registration.update() 触发，这里无需处理
  }
});
