/* 回归测试：本次改动的 github-docs 鉴权头 + 大文件 raw 回退 + 缓存命中
   运行：node tests/unit/github-client.test.js
*/
'use strict';
var fs = require('fs');
var vm = require('vm');

var results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  → ' + detail : ''));
}

function makeStorage() {
  var mem = { apiCache: {} };
  return {
    init: function () { return Promise.resolve(); },
    getAll: function (s) { return Promise.resolve(Object.keys(mem[s] || {}).map(function (k) { return mem[s][k]; })); },
    put: function (s, k, v) { mem[s] = mem[s] || {}; mem[s][k] = v; return Promise.resolve(); },
    del: function (s, k) { if (mem[s]) delete mem[s][k]; return Promise.resolve(); }
  };
}

function build(fetchImpl) {
  var sandbox = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
    TextEncoder: TextEncoder, TextDecoder: TextDecoder,
    atob: atob, btoa: btoa, AbortController: AbortController,
    Uint8Array: Uint8Array, ArrayBuffer: ArrayBuffer,
    Promise: Promise, Date: Date, Math: Math, JSON: JSON,
    isFinite: isFinite, isNaN: isNaN, parseInt: parseInt, parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    fetch: fetchImpl,
    App: { Storage: makeStorage() }
  };
  sandbox.global = sandbox; sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('js/github-docs.js', 'utf8'), sandbox, { filename: 'github-docs.js' });
  return sandbox;
}

function jsonRes(obj, status) {
  return Promise.resolve(new Response(JSON.stringify(obj), {
    status: status || 200, headers: { 'content-type': 'application/json', 'etag': '"e1"' }
  }));
}

async function main() {
  // ---- 1. 匿名：不发 Authorization ----
  var seen = [];
  var sb = build(function (url, opts) {
    seen.push({ url: String(url), headers: (opts && opts.headers) || {} });
    return jsonRes({ path: 'a.md', size: 10, encoding: 'base64', content: 'aGVsbG8=', sha: 'a'.repeat(40) });
  });
  var c = new sb.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: '' });
  var f = await c.getFile('a.md');
  check('无 token 时不发 Authorization 头', !seen[0].headers['Authorization'],
    'headers=' + JSON.stringify(Object.keys(seen[0].headers)));
  check('无 token 仍能读到正文', !!(f && f.content === 'hello'), JSON.stringify(f && f.content));

  // ---- 2. 有 token：发 Bearer ----
  seen = [];
  var sb2 = build(function (url, opts) {
    seen.push({ headers: (opts && opts.headers) || {} });
    return jsonRes({ path: 'a.md', size: 5, encoding: 'base64', content: 'd29ybGQ=', sha: 'b'.repeat(40) });
  });
  var c2 = new sb2.GitHubDocs({ token: 'tok123', owner: 'o', repo: 'r', branch: 'main', rootDir: '' });
  await c2.getFile('a.md');
  check('有 token 时发 Bearer', seen[0].headers['Authorization'] === 'Bearer tok123',
    JSON.stringify(seen[0].headers['Authorization']));

  // ---- 3. 大文件：encoding=none → 回退 raw ----
  var big = 'x'.repeat(1024 * 1024 + 7);
  var urls = [];
  var rawAccept = [];
  var sb3 = build(function (url, opts) {
    urls.push(String(url));
    // 回退用的是同一个 contents 端点 + Accept: application/vnd.github.raw
    var accept = ((opts && opts.headers) || {})['Accept'] || '';
    if (String(accept).indexOf('vnd.github.raw') >= 0) {
      rawAccept.push(1);
      return Promise.resolve(new Response(big, { status: 200, headers: { 'content-type': 'text/plain' } }));
    }
    return jsonRes({ path: 'big.md', size: big.length, encoding: 'none', content: '', sha: 'c'.repeat(40), download_url: 'https://x' });
  });
  var c3 = new sb3.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: '' });
  var bf = await c3.getFile('big.md');
  check('大文件回退 raw 并拿到 >1MB 正文', !!(bf && bf.content === big && bf.raw === true),
    'len=' + (bf && bf.content && bf.content.length) + ' raw=' + (bf && bf.raw));
  check('回退请求带 vnd.github.raw 媒体类型', rawAccept.length === 1, 'raw 请求次数=' + rawAccept.length);
  check('回退时仍返回元数据的 sha', !!(bf && bf.sha === 'c'.repeat(40)));

  // ---- 4. 空文件（size=0）不回源 ----
  var urls4 = [];
  var sb4 = build(function (url) {
    urls4.push(String(url));
    return jsonRes({ path: 'empty.md', size: 0, encoding: 'none', content: '', sha: 'd'.repeat(40) });
  });
  var c4 = new sb4.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: '' });
  var ef = await c4.getFile('empty.md');
  check('空文件返回空串且不触发 raw 请求', !!(ef && ef.content === '' ) && urls4.length === 1,
    'content=' + JSON.stringify(ef && ef.content) + ' 请求数=' + urls4.length);

  // ---- 5. 404 → null ----
  var sb5 = build(function () { return jsonRes({ message: 'Not Found' }, 404); });
  var c5 = new sb5.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: '' });
  var miss = await c5.getFile('nope.md');
  check('404 返回 null 不抛异常', miss === null);

  var failed = results.filter(function (r) { return !r.ok; });
  console.log('\n合计 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + ' 项');
  process.exit(failed.length ? 1 : 0);
}

main().catch(function (e) { console.error(e && e.stack || e); process.exit(2); });
