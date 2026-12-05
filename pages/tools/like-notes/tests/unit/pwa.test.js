/* pwa.js 行为验证：注册时机、file:// 保护、自动刷新与「有草稿就提示」的分叉 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../..', 'js/pwa.js'), 'utf8');

let pass = 0, fail = 0;
const check = (cond, label, extra) => {
  if (cond) { pass++; console.log('  PASS ' + label + (extra ? ' → ' + extra : '')); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
};

function makeNode(tag) {
  const node = {
    tagName: tag, className: '', textContent: '', children: [],
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; },
    addEventListener(type, fn) { this.handlers = this.handlers || {}; this.handlers[type] = fn; },
    click() { if (this.handlers && this.handlers.click) this.handlers.click(); }
  };
  return node;
}

function build(protocol, opts) {
  opts = opts || {};
  const clock = { now: opts.now || 1700000000000 };
  let timers = [];
  const reloads = [];
  const registered = [];
  const messageHandlers = [];
  const controllerHandlers = [];

  const swReg = {
    addEventListener(type, fn) { controllerHandlers.push({ type, fn }); },
    update() { return Promise.resolve(); },
    installing: null
  };

  const documentStub = {
    querySelector: (sel) => (sel === '.toast-stack' ? (opts.stack || null) : null),
    createElement: makeNode,
    addEventListener() {},
    documentElement: {
      getAttribute: () => opts.theme || null,
      contains: () => true
    },
    body: { appendChild() {} },
    visibilityState: 'visible'
  };

  const sandbox = {
    console,
    Promise,
    URL,
    Date: { now: () => clock.now },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: (fn, ms) => { timers.push({ fn, ms, interval: true }); return timers.length; },
    clearInterval: () => {},
    sessionStorage: {
      store: {},
      getItem(k) { return this.store[k] || null; },
      setItem(k, v) { this.store[k] = v; }
    },
    document: documentStub,
    MutationObserver: function (fn) { this.observe = () => {}; },
    location: {
      protocol: protocol,
      href: 'https://example.test/app/index.html',
      reload() { reloads.push(Date.now()); }
    },
    navigator: {
      serviceWorker: {
        register(url) { registered.push(url); return Promise.resolve(swReg); },
        addEventListener(type, fn) { messageHandlers.push({ type, fn }); },
        controller: opts.controlled ? {} : null
      }
    },
    App: opts.app || {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.global = sandbox;
  sandbox.addEventListener = (type, fn) => { controllerHandlers.push({ type: 'window:' + type, fn }); };

  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'js/pwa.js' });

  return {
    sandbox, clock, timers, reloads, registered, swReg,
    messageHandlers, controllerHandlers,
    advance(ms) { clock.now += ms; },
    flushTimers(only) {
      const due = timers.filter((t) => !only || only(t));
      timers = timers.filter((t) => only && !only(t));
      due.forEach((t) => {
        try { t.fn(); } catch (e) { console.log('  [timer 抛错] ' + e.message); fail++; }
      });
      return due.length;
    }
  };
}

const flush = () => new Promise((r) => setImmediate(r));

(async () => {
  console.log('\n[1] file:// 下不注册');
  {
    const env = build('file:');
    await flush();
    check(env.registered.length === 0, '没有尝试注册 Service Worker');
  }

  console.log('\n[2] http(s) 下注册并接管');
  {
    const env = build('https:');
    await flush();
    check(env.registered.length === 1, '调用了一次 register');
    check(env.registered[0] === 'https://example.test/app/sw.js', '注册地址基于页面位置',
      env.registered[0]);
    check(!!env.sandbox.App.Pwa, '暴露 App.Pwa 供手动检查');
  }

  console.log('\n[3] 没有草稿 → 收到更新后自动刷新');
  {
    const env = build('https:', {
      controlled: true,
      app: { Runtime: { hasUnsaved: () => false } }
    });
    await flush();
    env.advance(10000);                       // 越过「刚打开 2.5 秒内不打断」的保护
    const msg = env.messageHandlers.find((h) => h.type === 'message');
    msg.fn({ data: { type: 'assets-updated', url: '/app/js/app.js' } });
    check(env.reloads.length === 0, '不是立刻刷新，而是先排一个定时器');
    env.flushTimers();
    check(env.reloads.length === 1, '定时器触发后执行了刷新');
  }

  console.log('\n[4] 有未保存草稿 → 只提示，不自动刷新');
  {
    let dirty = true;
    const env = build('https:', {
      controlled: true,
      app: { Runtime: { hasUnsaved: () => dirty } }
    });
    await flush();
    env.advance(10000);
    const msg = env.messageHandlers.find((h) => h.type === 'message');
    msg.fn({ data: { type: 'assets-updated' } });
    env.flushTimers((t) => !t.interval);
    check(env.reloads.length === 0, '有草稿时绝不刷新');

    // 保存后再等一轮轮询，应自动换新版本
    dirty = false;
    env.flushTimers((t) => t.interval);
    check(env.reloads.length === 1, '草稿保存后自动刷新');
  }

  console.log('\n[5] 防循环：5 分钟内已有 3 次刷新 → 拒绝再刷');
  {
    const now = 1700000000000;
    const seeded = (n) => JSON.stringify(Array.from({ length: n }, () => now - 1000));

    const env = build('https:', { now, app: { Runtime: { hasUnsaved: () => false } } });
    await flush();
    env.sandbox.sessionStorage.store['like-notes:pwa-reloads'] = seeded(3);
    env.sandbox.App.Pwa.apply();
    check(env.reloads.length === 0, '已有 3 次记录时不再刷新');

    const env2 = build('https:', { now, app: { Runtime: { hasUnsaved: () => false } } });
    await flush();
    env2.sandbox.sessionStorage.store['like-notes:pwa-reloads'] = seeded(2);
    env2.sandbox.App.Pwa.apply();
    check(env2.reloads.length === 1, '只有 2 次记录时允许刷新');

    const stale = build('https:', { now, app: { Runtime: { hasUnsaved: () => false } } });
    await flush();
    stale.sandbox.sessionStorage.store['like-notes:pwa-reloads'] =
      JSON.stringify([now - 6 * 60 * 1000, now - 7 * 60 * 1000, now - 8 * 60 * 1000]);
    stale.sandbox.App.Pwa.apply();
    check(stale.reloads.length === 1, '窗口外的旧记录不计入');
  }

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail ? 1 : 0);
})();
