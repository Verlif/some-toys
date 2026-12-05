/* 真实网络验证（只读）：Git Data 通道的 ref / commit / tree / statFile 在真实 GitHub 上可用 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/github-docs.js'), 'utf8');

const sandbox = {
  window: {}, self: {}, global: {}, console,
  fetch, TextEncoder, TextDecoder,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  setTimeout, clearTimeout, Promise, Date, Math, JSON, AbortController
};
sandbox.window = sandbox; sandbox.self = sandbox; sandbox.global = sandbox;
sandbox.global.App = {};
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'js/github-docs.js' });

const client = new sandbox.GitHubDocs({
  token: '', owner: 'microsoft', repo: 'TypeScript', branch: 'main',
  rootDir: 'tsc', requestTimeout: 120, maxRetries: 1
});

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  FAIL ' + label + (extra ? '  → ' + extra : '')); }
}

(async () => {
  console.log('[1] _headCommit：读分支头与 tree');
  const head = await client._headCommit();
  check(/^[0-9a-f]{40}$/.test(head.commitSha || ''), '拿到真实 commit sha', head.commitSha);
  check(/^[0-9a-f]{40}$/.test(head.treeSha || ''), '拿到真实 tree sha', head.treeSha);

  console.log('\n[2] remoteShas：递归读 tree 并按 rootDir 过滤');
  const t0 = Date.now();
  const remote = await client.remoteShas();
  const keys = Object.keys(remote.shas);
  check(keys.length > 100, '读到 rootDir 下的文件', keys.length + ' 个');
  check(keys.every((k) => k.indexOf('tsc/') !== 0), '前缀已剥离（相对路径）');
  check(keys.every((k) => /^[0-9a-f]{40}$/.test(remote.shas[k])), '每个条目都是 blob sha');
  console.log('      耗时 ' + (Date.now() - t0) + 'ms，truncated=' + remote.truncated);

  console.log('\n[3] statFile：单文件元数据');
  const sample = keys[0];
  const meta = await client.statFile(sample);
  check(!!meta && meta.sha === remote.shas[sample], 'statFile 的 sha 与 tree 一致', sample);
  const missing = await client.statFile('__definitely_not_here__.md');
  check(missing === null, '不存在的文件返回 null');

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error('\nHARNESS ERROR:', err && err.message, err && err.status); process.exit(2); });
