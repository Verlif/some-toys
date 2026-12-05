/* 本地桩验证：Git Data 批量提交通道（不联网） */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/github-docs.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(a === e, label, 'expected ' + e + ' got ' + a);
}

function makeResponse(spec) {
  const status = spec.status || 200;
  const body = spec.body === undefined ? null : spec.body;
  const headers = spec.headers || {};
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(k) { const v = headers[String(k).toLowerCase()]; return v === undefined ? null : String(v); } },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
    arrayBuffer: () => Promise.resolve(new Uint8Array(Buffer.from('abc')).buffer)
  };
}

function makeFetch(handler) {
  const calls = [];
  const fetch = (url, options) => {
    const method = (options && options.method) || 'GET';
    let body = null;
    if (options && options.body) {
      try { body = JSON.parse(options.body); } catch (e) { body = options.body; }
    }
    const call = { method, url, path: url.replace('https://api.github.com', ''), body, headers: options?.headers };
    calls.push(call);
    const spec = handler(call) || { status: 404, body: { message: 'Not Found' } };
    return Promise.resolve(makeResponse(spec));
  };
  fetch.calls = calls;
  return fetch;
}

function load(fetchStub) {
  const sandbox = {
    window: {}, self: {}, global: {}, console,
    fetch: fetchStub,
    TextEncoder, TextDecoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    setTimeout, clearTimeout, Promise, Date, Math, JSON,
    AbortController
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.global = sandbox;
  sandbox.global.App = {};
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'js/github-docs.js' });
  return sandbox;
}

function newClient(fetchStub, overrides) {
  const sb = load(fetchStub);
  return new sb.GitHubDocs(Object.assign({
    token: 't', owner: 'o', repo: 'r', branch: 'main', rootDir: 'docs',
    requestTimeout: 10, maxRetries: 0
  }, overrides || {}));
}

const shaOf = (body) => 'blob-' + Buffer.from(body.content, 'base64').toString('utf8').length;

// ---------------------------------------------------------------- 场景 1：正常批次
async function scenarioHappyPath() {
  console.log('\n[1] 正常批次：2 个文件 + 1 个删除，一次提交');
  let treePosted = null, commitPosted = null, refPatched = null;
  const fetchStub = makeFetch((call) => {
    if (call.method === 'GET' && call.path === '/repos/o/r/git/ref/heads/main') {
      return { body: { object: { sha: 'C1', type: 'commit' } } };
    }
    if (call.method === 'GET' && call.path === '/repos/o/r/git/commits/C1') {
      return { body: { sha: 'C1', tree: { sha: 'T1' } } };
    }
    if (call.method === 'POST' && call.path === '/repos/o/r/git/blobs') {
      return { status: 201, body: { sha: shaOf(call.body) } };
    }
    if (call.method === 'POST' && call.path === '/repos/o/r/git/trees') {
      treePosted = call.body;
      return { status: 201, body: { sha: 'T2' } };
    }
    if (call.method === 'POST' && call.path === '/repos/o/r/git/commits') {
      commitPosted = call.body;
      return { status: 201, body: { sha: 'C2' } };
    }
    if (call.method === 'PATCH' && call.path === '/repos/o/r/git/refs/heads/main') {
      refPatched = call.body;
      return { body: { object: { sha: 'C2' } } };
    }
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const res = await client.commitBatch([
    { path: 'a.md', text: 'aaa' },
    { path: 'b.md', text: 'bbbb' },
    { path: 'c.md', delete: true }
  ], { message: 'docs: sync 3 files' });

  eq(res.commitSha, 'C2', '返回新的 commit sha');
  eq(res.files.map(f => f.path).sort(), ['a.md', 'b.md'], '两个文件按相对路径返回');
  eq(res.deleted, ['c.md'], '删除项单独返回');
  eq(res.failures.length, 0, '无失败');
  eq(treePosted.base_tree, 'T1', 'tree 以分支头 tree 为基底');
  eq(treePosted.tree.length, 3, 'tree 携带 3 个条目');
  eq(treePosted.tree.find(t => t.path === 'docs/c.md').sha, null, '删除项用 sha:null 表达');
  check(treePosted.tree.every(t => t.path.indexOf('docs/') === 0), '路径已加上 rootDir 前缀');
  eq(commitPosted.parents, ['C1'], 'commit 以原 head 为父');
  eq(commitPosted.message, 'docs: sync 3 files', '提交信息透传');
  eq(refPatched.force, false, 'ref 快进不做强推');
}

// ---------------------------------------------------------------- 场景 2：非快进重试
async function scenarioNonFastForward() {
  console.log('\n[2] 非快进（422）→ 重取 head 后在最新树上重放');
  let refReads = 0, patchAttempts = 0, commits = [];
  const fetchStub = makeFetch((call) => {
    if (call.method === 'GET' && call.path === '/repos/o/r/git/ref/heads/main') {
      refReads++;
      return { body: { object: { sha: refReads === 1 ? 'C1' : 'C9', type: 'commit' } } };
    }
    if (call.method === 'GET' && /\/git\/commits\/C/.test(call.path)) {
      const sha = call.path.split('/').pop();
      return { body: { sha, tree: { sha: 'T-' + sha } } };
    }
    if (call.method === 'POST' && call.path === '/repos/o/r/git/blobs') return { status: 201, body: { sha: 'B1' } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/trees') return { status: 201, body: { sha: 'T-new' } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/commits') { commits.push(call.body); return { status: 201, body: { sha: 'C-new-' + commits.length } }; }
    if (call.method === 'PATCH' && call.path === '/repos/o/r/git/refs/heads/main') {
      patchAttempts++;
      if (patchAttempts === 1) return { status: 422, body: { message: 'Update is not a fast forward' } };
      return { body: { object: { sha: call.body.sha } } };
    }
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const res = await client.commitBatch([{ path: 'x.md', text: 'x' }], { message: 'm' });

  eq(res.commitSha, 'C-new-2', '重试后成功');
  check(patchAttempts === 2, 'ref 被推进两次（首次失败）', patchAttempts);
  check(refReads >= 2, '重试时重新读取了分支头', refReads);
  eq(commits[1].parents, ['C9'], '重放的提交接在最新 head 上');
  const blobCalls = fetchStub.calls.filter(c => c.path === '/repos/o/r/git/blobs');
  eq(blobCalls.length, 1, '重试不重传 blob');
}

// ---------------------------------------------------------------- 场景 3：单 blob 失败隔离
async function scenarioBlobFailure() {
  console.log('\n[3] 单个 blob 失败 → 其余文件照常提交');
  let seq = 0;
  const fetchStub = makeFetch((call) => {
    if (call.method === 'GET' && call.path === '/repos/o/r/git/ref/heads/main') return { body: { object: { sha: 'C1' } } };
    if (call.method === 'GET' && call.path === '/repos/o/r/git/commits/C1') return { body: { sha: 'C1', tree: { sha: 'T1' } } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/blobs') {
      seq++;
      // 第二个 blob 用 422 模拟「被服务端拒绝」，422 不可重试
      if (seq === 2) return { status: 422, body: { message: 'content is too large' } };
      return { status: 201, body: { sha: 'B' + seq } };
    }
    if (call.method === 'POST' && call.path === '/repos/o/r/git/trees') return { status: 201, body: { sha: 'T2' } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/commits') return { status: 201, body: { sha: 'C2' } };
    if (call.method === 'PATCH' && call.path === '/repos/o/r/git/refs/heads/main') return { body: {} };
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const res = await client.commitBatch([
    { path: 'ok1.md', text: '1' }, { path: 'bad.md', text: '2' }, { path: 'ok2.md', text: '3' }
  ], { message: 'm' });

  eq(res.files.map(f => f.path).sort(), ['ok1.md', 'ok2.md'], '成功的两个文件照常提交');
  eq(res.failures.length, 1, '失败被单独记录');
  eq(res.failures[0].path, 'bad.md', '失败路径正确');
  const treePosted = fetchStub.calls.find(c => c.path === '/repos/o/r/git/trees').body;
  eq(treePosted.tree.map(t => t.path).sort(), ['docs/ok1.md', 'docs/ok2.md'], '失败文件不进入 tree');
}

// ---------------------------------------------------------------- 场景 4：空仓库引导
async function scenarioEmptyRepo() {
  console.log('\n[4] 空仓库 → 先建初始提交再走 Git Data');
  let refReads = 0, bootstrapCalls = 0;
  const fetchStub = makeFetch((call) => {
    if (call.method === 'GET' && call.path === '/repos/o/r/git/ref/heads/main') {
      refReads++;
      if (refReads === 1) return { status: 409, body: { message: 'Git Repository is empty.' } };
      return { body: { object: { sha: 'C1' } } };
    }
    if (call.method === 'PUT' && call.path.indexOf('/contents/') >= 0) {
      bootstrapCalls++;
      return { status: 201, body: { content: { sha: 'K1' } } };
    }
    if (call.method === 'GET' && call.path === '/repos/o/r/git/commits/C1') return { body: { sha: 'C1', tree: { sha: 'T1' } } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/blobs') return { status: 201, body: { sha: 'B1' } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/trees') return { status: 201, body: { sha: 'T2' } };
    if (call.method === 'POST' && call.path === '/repos/o/r/git/commits') return { status: 201, body: { sha: 'C2' } };
    if (call.method === 'PATCH' && call.path === '/repos/o/r/git/refs/heads/main') return { body: {} };
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const res = await client.commitBatch([{ path: 'a.md', text: 'a' }], { message: 'm' });

  check(bootstrapCalls === 1, '空仓库先写 .gitkeep 完成初始化', bootstrapCalls);
  eq(res.commitSha, 'C2', '初始化后正常提交');
}

// ---------------------------------------------------------------- 场景 5：remoteShas
async function scenarioRemoteShas() {
  console.log('\n[5] remoteShas：按 rootDir 过滤并去掉前缀');
  const fetchStub = makeFetch((call) => {
    if (call.path === '/repos/o/r/git/trees/main?recursive=1') {
      return {
        body: {
          truncated: true,
          tree: [
            { type: 'blob', path: 'docs/a.md', sha: 'A1' },
            { type: 'blob', path: 'docs/sub/b.md', sha: 'B1' },
            { type: 'blob', path: 'other/c.md', sha: 'C1' },
            { type: 'tree', path: 'docs/sub', sha: 'D1' }
          ]
        }
      };
    }
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const res = await client.remoteShas();
  eq(res.shas, { 'a.md': 'A1', 'sub/b.md': 'B1' }, '只保留 rootDir 下的 blob 并去掉前缀');
  check(res.truncated === true, 'truncated 透传，交给上层按需回查');
}

// ---------------------------------------------------------------- 场景 6：statFile
async function scenarioStatFile() {
  console.log('\n[6] statFile：存在返回 sha、缺失返回 null');
  const fetchStub = makeFetch((call) => {
    if (call.path.indexOf('/contents/docs/a.md?ref=main') >= 0) return { body: { sha: 'A1', size: 1234, content: '', encoding: 'none' } };
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);
  const a = await client.statFile('a.md');
  const b = await client.statFile('missing.md');
  eq(a, { sha: 'A1', size: 1234 }, '读到 sha 与大小');
  eq(b, null, '不存在返回 null 而不是抛错');
}

// ---------------------------------------------------------------- 场景 7：422 文案不再误报「文件过大」
async function scenarioErrorMessages() {
  console.log('\n[7] 422/413 文案：contents 才是「文件过大」，Git Data 不是');
  const fetchStub = makeFetch((call) => {
    if (call.method === 'PATCH') return { status: 422, body: { message: 'Reference update failed' } };
    if (call.path.indexOf('/contents/') >= 0) return { status: 413, body: { message: 'Payload too large' } };
    return { status: 404, body: { message: 'Not Found' } };
  });
  const client = newClient(fetchStub);

  let contentsErr = null;
  try { await client.putFile('huge.md', 'x', 'm', null); } catch (e) { contentsErr = e; }
  check(!!contentsErr && contentsErr.tooLarge === true, 'contents 的 413 标记 tooLarge');

  let refErr = null;
  try {
    await client._enqueue({ method: 'PATCH', path: '/repos/o/r/git/refs/heads/main', headers: { 'Content-Type': 'application/json' }, body: { sha: 'x', force: false } });
  } catch (e) { refErr = e; }
  check(!!refErr && !refErr.tooLarge, 'Git Data 的 422 不再误报文件过大');
  check(!!refErr && refErr.status === 422 && /拒绝/.test(refErr.message), '422 给出通用拒绝文案', refErr && refErr.message);
}

(async () => {
  await scenarioHappyPath();
  await scenarioNonFastForward();
  await scenarioBlobFailure();
  await scenarioEmptyRepo();
  await scenarioRemoteShas();
  await scenarioStatFile();
  await scenarioErrorMessages();
  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error('HARNESS ERROR', err); process.exit(2); });
