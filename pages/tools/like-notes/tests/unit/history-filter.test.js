/* 回归测试：历史记录只显示真正改动过当前文档的提交（方案 A）
   运行：node tests/unit/history-filter.test.js */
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
    status: status || 200, headers: { 'content-type': 'application/json', 'etag': '"e-hist"' }
  }));
}

function commitItem(sha) {
  return {
    sha: sha,
    commit: { message: 'm ' + sha, author: { date: '2026-01-01T00:00:00Z', name: 'tester' } },
    author: { login: 'tester' },
    html_url: 'https://example.com/' + sha
  };
}

async function main() {
  // ---- 1. 过滤：只保留改过目标文档的提交 ----
  var target = 'docs/hello.md';
  var rel = 'hello.md';
  var shas = ['aaa', 'bbb', 'ccc'];
  var detailBySha = {
    'aaa': { files: [{ filename: 'docs/hello.md' }, { filename: 'docs/other.md' }] },
    'bbb': { files: [{ filename: 'docs/other.md' }] }, // 无关
    'ccc': { files: [{ filename: 'docs/hello.md' }] }
  };
  var sb = build(function (url) {
    url = String(url);
    if (url.indexOf('/commits?path=') >= 0) {
      return jsonRes(shas.map(commitItem));
    }
    var m = url.match(/\/commits\/([^/?]+)$/);
    if (m) return jsonRes(detailBySha[decodeURIComponent(m[1])] || {});
    return jsonRes({});
  });
  var c = new sb.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: 'docs' });
  var commits = await c.listCommits(rel, 30);
  check('过滤掉未改动目标文档的提交', commits.length === 2 && commits[0].sha === 'aaa' && commits[1].sha === 'ccc',
    '得到 ' + commits.map(function (x) { return x.sha; }).join(','));

  // ---- 2. 保守：校验请求失败时保留原始提交 ----
  var sb2 = build(function (url) {
    url = String(url);
    if (url.indexOf('/commits?path=') >= 0) return jsonRes(shas.map(commitItem));
    return jsonRes({ message: 'Not Found' }, 404); // 单条详情失败
  });
  var c2 = new sb2.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: 'docs' });
  var commits2 = await c2.listCommits(rel, 30);
  check('校验失败时保守保留全部提交', commits2.length === 3,
    '得到 ' + commits2.length + ' 条');

  // ---- 3. 移动/重命名：旧路径也视为相关 ----
  var sb3 = build(function (url) {
    url = String(url);
    if (url.indexOf('/commits?path=') >= 0) return jsonRes(shas.map(commitItem));
    var m = url.match(/\/commits\/([^/?]+)$/);
    var sha = m && decodeURIComponent(m[1]);
    if (sha === 'aaa') return jsonRes({ files: [{ filename: 'docs/new.md', previous_filename: 'docs/hello.md' }] });
    if (sha === 'bbb') return jsonRes({ files: [{ filename: 'docs/x.md' }] });
    if (sha === 'ccc') return jsonRes({ files: [{ filename: 'docs/hello.md' }] });
    return jsonRes({});
  });
  var c3 = new sb3.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: 'docs' });
  var commits3 = await c3.listCommits(rel, 30);
  check('重命名前旧路径也算相关', commits3.length === 2 && commits3[0].sha === 'aaa' && commits3[1].sha === 'ccc',
    '得到 ' + commits3.map(function (x) { return x.sha; }).join(','));

  // ---- 4. 全部无关时回退到原始列表（避免出现空历史）----
  var sb4 = build(function (url) {
    url = String(url);
    if (url.indexOf('/commits?path=') >= 0) return jsonRes(shas.map(commitItem));
    return jsonRes({ files: [{ filename: 'docs/unrelated.md' }] });
  });
  var c4 = new sb4.GitHubDocs({ token: '', owner: 'o', repo: 'r', branch: 'main', rootDir: 'docs' });
  var commits4 = await c4.listCommits(rel, 30);
  check('全部无关时回退保留原始列表', commits4.length === 3,
    '得到 ' + commits4.length + ' 条');

  var failed = results.filter(function (r) { return !r.ok; });
  console.log('\n合计 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + ' 项');
  process.exit(failed.length ? 1 : 0);
}

main().catch(function (e) { console.error(e && e.stack || e); process.exit(2); });
