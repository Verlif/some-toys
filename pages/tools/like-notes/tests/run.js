#!/usr/bin/env node
/**
 * 项目校验入口：node tests/run.js
 *
 * 约定（新增测试照着来就行）：
 *   - 单元测试放 tests/unit/*.test.js，打印 PASS/FAIL，最后 process.exit(失败数 ? 1 : 0)
 *   - 静态检查放 tests/static/*.js，同样用退出码表示结果
 *   - 需要真实网络的放 tests/live/*.js，默认不跑，加 --live 才执行
 *
 * 说明：这里用 vm 在同一个进程里逐个加载用例，而不是 fork 子进程——
 * 某些受限环境下 spawn 会被拒绝（EPERM），而同进程加载在哪都能跑。
 * 用例必须自己调用 process.exit() 表示结束，否则会走到超时。
 *
 * 用法：
 *   node tests/run.js              跑单元测试 + 静态检查
 *   node tests/run.js push         只跑文件名里带 push 的
 *   node tests/run.js --live       额外跑真实网络用例（会调用 GitHub，耗时数分钟）
 *   node tests/run.js --verbose    把每个用例的输出全打出来
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');
const withLive = argv.includes('--live');
const filter = argv.find(arg => !arg.startsWith('-'));
const TIMEOUT_MS = 5 * 60 * 1000;

function listFiles(dir, pattern) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => pattern.test(name))
    .sort()
    .map(name => path.join(dir, name));
}

/** 在隔离上下文里跑一个用例文件，等它自己 exit 或者超时 */
function runOne(file) {
  return new Promise(resolve => {
    const lines = [];
    const started = Date.now();
    let settled = false;

    function finish(code, note) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        file: path.relative(ROOT, file).replace(/\\/g, '/'),
        ok: code === 0,
        status: code,
        elapsed: Date.now() - started,
        output: lines.join('\n').replace(/\r\n/g, '\n').trim(),
        note: note || ''
      });
    }

    const timer = setTimeout(() => finish(124, '超时'), TIMEOUT_MS);

    const fakeConsole = {
      log: (...args) => lines.push(args.map(String).join(' ')),
      info: (...args) => lines.push(args.map(String).join(' ')),
      warn: (...args) => lines.push(args.map(String).join(' ')),
      error: (...args) => lines.push(args.map(String).join(' '))
    };

    // 真实 process 的大部分能力要保留（env、argv、平台判断），只接管 exit
    const sink = {
      write: chunk => { lines.push(String(chunk).replace(/\n$/, '')); return true; }
    };
    const fakeProcess = Object.create(process, {
      exit: { value: code => finish(typeof code === 'number' ? code : 0), configurable: true },
      stdout: { value: sink, configurable: true },
      stderr: { value: sink, configurable: true },
      argv: { value: ['node', file], configurable: true }
    });

    const sandbox = {
      require: require,
      module: { exports: {} },
      exports: {},
      __dirname: path.dirname(file),
      __filename: file,
      process: fakeProcess,
      console: fakeConsole,
      Buffer: Buffer,
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      setInterval: setInterval,
      clearInterval: clearInterval,
      setImmediate: setImmediate,
      URL: URL,
      URLSearchParams: URLSearchParams,
      TextEncoder: TextEncoder,
      TextDecoder: TextDecoder,
      Response: Response,
      Request: Request,
      Headers: Headers,
      fetch: fetch,
      AbortController: AbortController,
      Blob: Blob,
      File: typeof File === 'function' ? File : undefined,
      FormData: FormData,
      structuredClone: typeof structuredClone === 'function' ? structuredClone : undefined,
      queueMicrotask: queueMicrotask,
      performance: performance,
      crypto: typeof crypto !== 'undefined' ? crypto : undefined,
      atob: atob,
      btoa: btoa
    };
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;

    try {
      vm.createContext(sandbox);
      vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file, timeout: TIMEOUT_MS });
    } catch (err) {
      if (!settled) {
        lines.push(String((err && err.stack) || err));
        finish(1, '抛出异常');
      }
    }
  });
}

function summaryLine(result) {
  const match = /====\s*(\d+)\s*passed,\s*(\d+)\s*failed\s*====/.exec(result.output);
  if (match) return match[1] + ' 项通过，' + match[2] + ' 项失败';
  const lines = result.output.split('\n').filter(Boolean);
  if (result.note) return result.note;
  return lines.length ? lines[lines.length - 1].trim() : '';
}

async function main() {
  const groups = [
    { title: '单元测试', files: listFiles(path.join(ROOT, 'tests/unit'), /\.test\.js$/) },
    {
      title: '静态检查',
      files: [
        path.join(ROOT, 'tests/static/scope-check.js'),
        path.join(ROOT, 'tests/static/ctx-contract.js')
      ].filter(f => fs.existsSync(f))
    }
  ];
  if (withLive) {
    groups.push({ title: '真实网络（需要联网）', files: listFiles(path.join(ROOT, 'tests/live'), /\.js$/) });
  }

  let passed = 0, failed = 0;

  for (const group of groups) {
    const files = filter
      ? group.files.filter(f => f.toLowerCase().includes(filter.toLowerCase()))
      : group.files;
    if (!files.length) continue;
    console.log('\n' + group.title);
    for (const file of files) {
      const result = await runOne(file);
      const name = path.basename(result.file);
      const detail = summaryLine(result);
      const time = (result.elapsed / 1000).toFixed(1) + 's';
      if (result.ok) {
        passed++;
        console.log('  ✓ ' + name.padEnd(34) + time.padStart(7) + '  ' + detail);
      } else {
        failed++;
        console.log('  ✗ ' + name.padEnd(34) + time.padStart(7) + '  ' + (detail || '失败'));
      }
      if (verbose || !result.ok) {
        const lines = result.output.split('\n');
        const shown = verbose ? lines : lines.slice(-25);
        shown.forEach(line => console.log('      ' + line));
      }
    }
  }

  console.log('\n' + (failed ? '✗' : '✓') + ' 共 ' + (passed + failed) + ' 组用例：' + passed + ' 通过，' + failed + ' 失败');
  if (!withLive) console.log('  （真实网络用例未执行，需要时加 --live）');
  process.exit(failed ? 1 : 0);
}

main();
