/* sw.js 行为验证：用假的 CacheStorage / fetch / clients 跑真实生命周期 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SW_SRC = fs.readFileSync(path.join(__dirname, '../..', 'sw.js'), 'utf8');
const SCOPE = 'https://example.test/app/';

let pass = 0, fail = 0;
const check = (cond, label, extra) => {
  if (cond) { pass++; console.log('  PASS ' + label + (extra ? ' → ' + extra : '')); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
};

const urlOf = (req) => (typeof req === 'string' ? new URL(req, SCOPE).href : req.url);

class FakeCache {
  constructor() { this.map = new Map(); }
  async match(req) {
    const rec = this.map.get(urlOf(req));
    if (!rec) return undefined;
    return new Response(rec.bytes, { status: rec.status, headers: rec.headers });
  }
  async put(req, res) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    this.map.set(urlOf(req), { status: res.status, headers: res.headers, bytes });
  }
  async add(req) {
    const res = await server.fetch(req);
    if (!res.ok) throw new Error('bad response ' + res.status);
    await this.put(req, res);
  }
}

const cacheStore = new Map();
const caches = {
  async open(name) {
    if (!cacheStore.has(name)) cacheStore.set(name, new FakeCache());
    return cacheStore.get(name);
  },
  async keys() { return Array.from(cacheStore.keys()); },
  async delete(name) { return cacheStore.delete(name); }
};

// 假服务器：内容可随时替换
const server = {
  files: new Map(),
  offline: false,
  set(url, text) { this.files.set(new URL(url, SCOPE).href, text); },
  async fetch(req) {
    if (this.offline) throw new TypeError('offline');
    const url = urlOf(req);
    if (!this.files.has(url)) return new Response('not found', { status: 404 });
    return new Response(this.files.get(url), { status: 200 });
  }
};

const messages = [];
let controllers = [];
const listeners = {};
const self = {
  registration: { scope: SCOPE },
  addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  skipWaiting() { self._waited = true; },
  clients: {
    matchAll: async () => controllers.map((c) => ({ postMessage: (m) => { messages.push(m); } })),
    claim: async () => { self._claimed = true; }
  }
};

const sandbox = {
  self, caches, Response, Request, URL, Uint8Array, Promise, console,
  fetch: (req) => server.fetch(req)
};
sandbox.self.location = { origin: 'https://example.test' };
vm.createContext(sandbox);
vm.runInContext(SW_SRC, sandbox, { filename: 'sw.js' });

async function dispatch(type, event) {
  const waits = [];
  event.waitUntil = (p) => { waits.push(p); };
  let respond = null;
  event.respondWith = (p) => { respond = p; };
  (listeners[type] || []).forEach((fn) => fn(event));
  const result = respond ? await respond : null;
  await Promise.all(waits);
  return result;
}

(async () => {
  console.log('\n[1] install 预缓存');
  server.set('index.html', '<html>v1</html>');
  server.set('css/style.css', 'body{color:red}');
  server.set('js/pwa.js', 'console.log("pwa")');
  await dispatch('install', {});
  const cache = await caches.open('like-notes-assets-v1');
  check(!!(await cache.match(new Request(SCOPE + 'css/style.css'))), '预缓存命中 css/style.css');
  check(!!(await cache.match(new Request(SCOPE + 'index.html'))), '预缓存命中 index.html');

  console.log('\n[2] 静态资源：缓存优先 + 后台比对（内容未变）');
  messages.length = 0;
  const cssReq = new Request(SCOPE + 'css/style.css');
  const res1 = await dispatch('fetch', { request: cssReq });
  check(res1 && (await res1.text()) === 'body{color:red}', '直接返回缓存内容');
  check(messages.length === 0, '内容一致时不广播更新');

  console.log('\n[3] 静态资源：服务端内容变了 → 更新缓存并广播');
  controllers.push({});   // 模拟一个打开的页面，用于接收广播
  server.set('css/style.css', 'body{color:blue}');
  const res2 = await dispatch('fetch', { request: new Request(SCOPE + 'css/style.css') });
  check((await res2.text()) === 'body{color:red}', '本次仍返回旧缓存（秒开，不阻塞）');
  const cache2 = await caches.open('like-notes-assets-v1');
  const updated = await (await cache2.match(new Request(SCOPE + 'css/style.css'))).text();
  check(updated === 'body{color:blue}', '后台已把新内容写回缓存', updated);
  check(messages.some((m) => m.type === 'assets-updated'), '已广播 assets-updated',
    JSON.stringify(messages[0]));

  console.log('\n[4] 第二次请求同一资源不再重复广播');
  messages.length = 0;
  const res3 = await dispatch('fetch', { request: new Request(SCOPE + 'css/style.css') });
  check((await res3.text()) === 'body{color:blue}', '读到的是新缓存');
  check(messages.length === 0, '内容已一致，不再广播');

  console.log('\n[5] 导航请求：在线走网络');
  server.set('index.html', '<html>v2</html>');
  const nav = await dispatch('fetch', {
    request: new Request(SCOPE + 'index.html', { headers: { accept: 'text/html' } })
  });
  check(nav && (await nav.text()) === '<html>v2</html>', '在线时拿到最新 HTML');

  console.log('\n[6] 导航请求：离线回落缓存');
  server.offline = true;
  const nav2 = await dispatch('fetch', {
    request: new Request(SCOPE + 'index.html?x=1', { headers: { accept: 'text/html' } })
  });
  const body2 = nav2 ? await nav2.text() : '';
  check(body2.indexOf('v2') >= 0, '离线时回落上一份 HTML', body2.slice(0, 20));
  check(nav2 && nav2.status === 200, '离线仍返回 200');
  server.offline = false;

  console.log('\n[7] 跨域请求不拦截（GitHub API / 图片交给网络）');
  const crossReq = new Request('https://api.github.com/repos/o/r');
  let intercepted = false;
  const evt = { request: crossReq, waitUntil() {}, respondWith() { intercepted = true; } };
  (listeners.fetch || []).forEach((fn) => fn(evt));
  check(!intercepted, '跨域请求未进入缓存逻辑');

  console.log('\n[8] 非 GET 请求不拦截');
  const postReq = new Request(SCOPE + 'js/app.js', { method: 'POST', body: 'x' });
  intercepted = false;
  (listeners.fetch || []).forEach((fn) => fn({ request: postReq, waitUntil() {}, respondWith() { intercepted = true; } }));
  check(!intercepted, 'POST 直接放行');

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})();
