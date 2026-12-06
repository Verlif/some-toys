/* 设置中心：通用 / GitHub（含同步） / 编辑器 / 关于 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var Features = App.Features = App.Features || {};
  var UI = App.UI;
  var el = UI.el, t;
  // 二维码同步模块（js/features/qr-sync.js 在本文件之前加载）
  var QrSync = App.Features.QrSync || null;

  function maskToken(token) {
    token = String(token || '');
    if (!token) return '';
    if (token.length <= 10) return '••••••';
    return token.slice(0, 4) + '••••••' + token.slice(-4);
  }

  /** 复制文本：优先异步剪贴板，失败时用隐藏 textarea 兜底 */
  function copyText(text, done) {
    function legacy() {
      var area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = !!(document.execCommand && document.execCommand('copy')); } catch (err) { ok = false; }
      document.body.removeChild(area);
      if (done) done(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { if (done) done(true); }, legacy);
    } else legacy();
  }

  function create(ctx) {
    t = function (key, params) { return ctx.t(key, params); };
    var instance = { open: open };
    var currentTab = 'general';
    var dialog = null;
    var panels = {};
    var refs = {};
    var repoListNode = null;
    var branchListNode = null;
    // 设置面板当前选中的仓库；未点“绑定”前 ctx.binding 仍是旧值，分支列表与绑定按钮状态都以这里的为准
    var selectedOwner = '';
    var selectedRepo = '';
    // 已绑定时字段锁定并显示“更换”；点“更换”后进入编辑态恢复“绑定”
    var editingBinding = false;
    // 二维码区刷新入口：面板只构建一次，每次打开设置时手动刷新，保证显示已生效绑定
    var refreshQrRef = null;
    // 「引用资源」页签的统计入口：只在切到该页签时才扫描正文，避免打开设置就扫全库
    var refreshAssetRef = null;
    var tabKeys = [];
    // 编辑表单时 token 会临时写到 ctx.binding（供仓库列表接口使用）；
    // 关闭面板时若没真正绑定，恢复到上次生效的 token，避免内存态与持久化配置脱节
    var tokenSnapshot = '';

    function open() {
      currentTab = 'general';
      tokenSnapshot = ctx.binding.token || '';
      // 底部固定操作栏：左侧说明更改即时生效，右侧取消 / 完成
      var saveState = el('span', { class: 'settings-footer-state', text: t('settings.footer.saved') });
      saveState.setAttribute('data-i18n', 'settings.footer.saved');
      var cancelBtn = UI.button({ label: t('common.cancel'), onClick: function () { dialog.close(); } });
      cancelBtn.setAttribute('data-i18n', 'common.cancel');
      var doneBtn = UI.button({ label: t('common.confirm'), variant: 'primary', onClick: function () { dialog.close(); } });
      doneBtn.setAttribute('data-i18n', 'common.confirm');
      var footerActions = el('div', { class: 'settings-footer-actions' }, [cancelBtn, doneBtn]);
      dialog = UI.modal({
        title: t('settings.title'),
        wide: true,
        class: 'modal-settings',
        maskClass: 'modal-mask-settings',
        content: [buildTabs(), el('div', { class: 'tab-body', id: 'settings-panels' })],
        actions: [saveState, footerActions],
        onClose: function () {
          // 编辑中改过 token 但没点“绑定”：恢复已生效的 token；显式绑定成功时 tokenSnapshot 会被更新
          if (ctx.binding.token !== tokenSnapshot) ctx.binding.token = tokenSnapshot;
        }
      });
      var host = dialog.body.querySelectorAll('.tab-body')[0];
      Object.keys(panels).forEach(function (key) { host.appendChild(panels[key]); });
      showTab('general');
      if (refreshQrRef) refreshQrRef();
    }

    function buildTabs() {
      var bar = el('div', { class: 'tabs' });
      var tabs = [
        { key: 'general', label: t('settings.tab.general'), i18n: 'settings.tab.general', icon: 'settings' },
        { key: 'github', label: t('settings.tab.github'), i18n: 'settings.tab.github', icon: 'github' },
        { key: 'editor', label: t('settings.tab.editor'), i18n: 'settings.tab.editor', icon: 'code' },
        { key: 'shortcuts', label: t('settings.tab.shortcuts'), i18n: 'settings.tab.shortcuts', icon: 'command' },
        { key: 'assets', label: t('settings.tab.assets'), i18n: 'settings.tab.assets', icon: 'image' },
        { key: 'about', label: t('settings.tab.about'), i18n: 'settings.tab.about', icon: 'info' }
      ];
      tabKeys = tabs.map(function (tab) { return tab.key; });
      tabs.forEach(function (tab) {
        // data-i18n 放在文本节点上：语言切换时不会清掉导航图标
        var label = el('span', { text: tab.label });
        label.setAttribute('data-i18n', tab.i18n);
        var node = el('button', {
          type: 'button', class: 'tab' + (tab.key === currentTab ? ' active' : ''),
          onClick: function () { showTab(tab.key); }
        }, [UI.icon(tab.icon), label]);
        bar.appendChild(node);
        panels[tab.key] = buildPanel(tab.key);
      });
      return bar;
    }

    function showTab(key) {
      currentTab = key;
      dialog.root.querySelectorAll('.tabs .tab').forEach(function (node, index) {
        node.classList.toggle('active', tabKeys[index] === key);
      });
      Object.keys(panels).forEach(function (k) { panels[k].hidden = k !== key; });
      if (key === 'assets' && refreshAssetRef) refreshAssetRef();
    }

    function buildPanel(key) {
      if (key === 'general') return generalPanel();
      if (key === 'github') return githubPanel();
      if (key === 'editor') return editorPanel();
      if (key === 'shortcuts') return shortcutsPanel();
      if (key === 'assets') return assetsPanel();
      return aboutPanel();
    }

    function lab(text, i18n) {
      var node = el('span', { class: 'field-label', text: text });
      if (i18n) node.setAttribute('data-i18n', i18n);
      return node;
    }

    function section(i18nKey, children) {
      var title = el('div', { class: 'settings-section-title', text: t(i18nKey) });
      title.setAttribute('data-i18n', i18nKey);
      return el('section', { class: 'settings-section' }, [title].concat(children));
    }

    function generalPanel() {
      var locale = UI.select({
        value: ctx.locale(),
        options: ctx.locales().map(function (l) { return { value: l.code, label: l.label }; }),
        onChange: function (e) {
          ctx.setLocale(e.target.value);
          ctx.toast(t('toast.localeChanged'), 'ok');
        }
      });
      var theme = UI.segmented([
        { value: 'light', label: t('settings.general.theme.light'), i18n: 'settings.general.theme.light' },
        { value: 'dark', label: t('settings.general.theme.dark'), i18n: 'settings.general.theme.dark' }
      ], ctx.settings.theme, function (value) { ctx.setSetting('theme', value); });
      var autoSave = el('input', { type: 'checkbox', checked: !!ctx.settings.autoSave, onChange: function (e) { ctx.setSetting('autoSave', e.target.checked); } });
      var autoWrap = el('label', { class: 'checkbox' }, [autoSave, el('span', { text: t('settings.general.autoSave') })]);
      autoWrap.querySelector('span').setAttribute('data-i18n', 'settings.general.autoSave');
      var fontSize = UI.input({ type: 'number', value: ctx.settings.fontSize || 14, onChange: function (e) { ctx.setSetting('fontSize', Number(e.target.value) || 14); } });
      fontSize.style.maxWidth = '100px';
      var outline = el('input', { type: 'checkbox', checked: ctx.settings.showOutline !== false, onChange: function (e) { ctx.setSetting('showOutline', e.target.checked); } });
      var outlineWrap = el('label', { class: 'checkbox' }, [outline, el('span', { text: t('outline.title') })]);
      outlineWrap.querySelector('span').setAttribute('data-i18n', 'outline.title');
      return el('div', { class: 'settings-panel' }, [
        UI.field(t('settings.general.language'), locale, 'settings.general.language'),
        UI.field(t('settings.general.theme'), theme, 'settings.general.theme'),
        autoWrap,
        el('div', { class: 'divider' }),
        UI.field(t('settings.general.fontSize'), fontSize, 'settings.general.fontSize'),
        outlineWrap
      ]);
    }

    // 仓库/分支列表默认收起：选中后只回显已选项，只有用户主动聚焦或输入时才展开
    function setListOpen(node, open) {
      if (!node) return;
      node.hidden = !open;
      node.classList.toggle('is-open', !!open);
    }
    function closeRepoList() { setListOpen(repoListNode, false); }
    function closeBranchList() { setListOpen(branchListNode, false); }
    function closeLists() { closeRepoList(); closeBranchList(); }
    function openRepoList() {
      if (!refs.repoSearch || refs.repoSearch.disabled) return;
      closeBranchList();
      setListOpen(repoListNode, true);
    }
    function openBranchList() {
      if (!refs.branchSearch || refs.branchSearch.disabled) return;
      closeRepoList();
      setListOpen(branchListNode, true);
    }
    function markSelected(input, value) {
      if (!input) return;
      input.value = value;
      input.classList.add('is-selected');
    }

    function githubPanel() {
      // 未绑定时直接是编辑态；已绑定时先锁定展示，点“更换”才解锁
      editingBinding = !(ctx.binding.owner && ctx.binding.repo);
      var tokenTimer = null;
      var repoTimer = null;
      var branchTimer = null;
      // 每次打开面板都从已绑定配置初始化当前选中项
      selectedOwner = ctx.binding.owner || '';
      selectedRepo = ctx.binding.repo || '';
      refs.token = UI.input({
        type: 'password', value: ctx.binding.token || '', placeholder: 'ghp_…',
        onInput: function (e) {
          ctx.binding.token = e.target.value.trim();
          if (!ctx.binding.token) {
            notifiedToken = '';
            closeLists();
            if (repoListNode) repoListNode.innerHTML = '';
            if (branchListNode) branchListNode.innerHTML = '';
          }
          renderTokenStatus();
          updateGithubEnabled();
          clearTimeout(tokenTimer);
          if (ctx.binding.token) {
            // 只有 token 变化才主动拉取仓库/分支列表；打开设置或切换标签页都不请求
            tokenTimer = setTimeout(function () {
              loadRepos();
              if (selectedOwner && selectedRepo) loadBranches();
            }, 350);
          }
          refreshQr();
        }
      });
      // 令牌类型提示：输入框下方常驻一条状态，失焦/粘贴时再弹一次说明框
      refs.tokenStatus = el('div', { class: 'token-status', hidden: true });
      // 已提示过的令牌值：同一个值只弹一次，改内容后会重新提示。
      // 初始化为已保存的 token，避免打开设置后失焦就把老令牌再提示一遍
      var notifiedToken = String(ctx.binding.token || '').trim();
      function classifyToken(value) {
        var token = String(value || '').trim();
        // 太短的输入多半是打字过程中的半截内容，不判定类型，避免边输边报
        if (token.length < 20) return '';
        if (/^github_pat_/i.test(token)) return 'fine';
        if (/^ghp_/i.test(token)) return 'classic';
        return 'other';
      }
      function renderTokenStatus() {
        var kind = classifyToken(refs.token.value);
        refs.tokenStatus.hidden = !kind;
        refs.tokenStatus.className = 'token-status' + (kind ? ' token-status-' + kind : '');
        if (kind) {
          refs.tokenStatus.textContent = t('settings.github.tokenStatus.' + kind);
          refs.tokenStatus.setAttribute('data-i18n', 'settings.github.tokenStatus.' + kind);
        } else {
          refs.tokenStatus.textContent = '';
          refs.tokenStatus.removeAttribute('data-i18n');
        }
      }
      function notifyTokenKind() {
        var kind = classifyToken(refs.token.value);
        if (!kind) return;
        var value = refs.token.value.trim();
        if (value === notifiedToken) return;
        notifiedToken = value;
        showTokenNotice(kind);
      }
      // 粘贴后等一拍再读，input 的 value 此时才更新为粘贴内容
      refs.token.addEventListener('paste', function () { setTimeout(notifyTokenKind, 0); });
      refs.token.addEventListener('blur', function () {
        // 焦点只是移到设置面板内（如点“绑定”/“更换”按钮）时不弹窗，避免抢走这次点击；
        // 设置面板已关闭（点“完成”/遮罩）时也不再补弹，否则会盖在编辑界面上
        setTimeout(function () {
          if (!dialog || !dialog.mask.parentNode) return;
          var active = document.activeElement;
          if (active && dialog.root.contains(active)) return;
          notifyTokenKind();
        }, 0);
      });
      refs.remember = el('input', { type: 'checkbox', checked: ctx.binding.remember !== false });
      refs.rootDir = UI.input({ value: ctx.binding.rootDir == null ? 'docs' : ctx.binding.rootDir });
      refs.repoSearch = UI.input({
        placeholder: t('settings.github.repoPlaceholder'),
        onInput: function () {
          if (refs.repoSearch.disabled) return;
          refs.repoSearch.classList.remove('is-selected');
          clearTimeout(repoTimer);
          openRepoList();
          repoTimer = setTimeout(loadRepos, 250);
        }
      });
      refs.repoSearch.setAttribute('data-i18n-placeholder', 'settings.github.repoPlaceholder');
      refs.repoSearch.addEventListener('focus', function () { openRepoList(); loadRepos(); });
      refs.repoSearch.addEventListener('blur', function () {
        setTimeout(function () { if (document.activeElement !== refs.repoSearch) closeRepoList(); }, 120);
      });
      repoListNode = el('div', { class: 'dropdown-list inline', hidden: true });
      refs.branchSearch = UI.input({
        placeholder: t('settings.github.branchPlaceholder'),
        onInput: function () {
          if (refs.branchSearch.disabled) return;
          refs.branchSearch.classList.remove('is-selected');
          clearTimeout(branchTimer);
          openBranchList();
          branchTimer = setTimeout(function () { loadBranches(); }, 250);
        }
      });
      refs.branchSearch.addEventListener('focus', function () { openBranchList(); loadBranches(); });
      refs.branchSearch.addEventListener('blur', function () {
        setTimeout(function () { if (document.activeElement !== refs.branchSearch) closeBranchList(); }, 120);
      });
      refs.branchSearch.setAttribute('data-i18n-placeholder', 'settings.github.branchPlaceholder');
      branchListNode = el('div', { class: 'dropdown-list inline', hidden: true });
      refs.githubHint = el('div', { class: 'modal-note', text: t('settings.github.needToken') });
      refs.githubHint.setAttribute('data-i18n', 'settings.github.needToken');
      refs.repoValue = el('span', { class: 'badge', text: t('settings.github.bound') });
      refs.branchValue = el('span', { class: 'badge', text: ctx.binding.branch || 'main' });
      var repoField = el('div', { class: 'github-list-field' }, [
        lab(t('settings.github.repo'), 'settings.github.repo'), refs.repoSearch, repoListNode
      ]);
      var branchField = el('div', { class: 'github-list-field' }, [
        lab(t('settings.github.branch'), 'settings.github.branch'), refs.branchSearch, branchListNode
      ]);
      var rememberWrap = el('label', { class: 'checkbox' }, [refs.remember, el('span', { text: t('settings.github.remember') })]);
      rememberWrap.querySelector('span').setAttribute('data-i18n', 'settings.github.remember');
      var selection = el('div', { class: 'field-row github-selection' }, [
        el('span', { class: 'muted', text: '→' }), refs.repoValue, el('span', { class: 'muted', text: '@' }), refs.branchValue
      ]);
      refs.repoValue.textContent = ctx.binding.owner && ctx.binding.repo
        ? ctx.binding.owner + '/' + ctx.binding.repo : t('settings.github.bound');
      refs.branchValue.textContent = ctx.binding.branch || 'main';
      refs.bindBtn = UI.button({
        label: t('settings.github.bind'), variant: 'primary',
        onClick: function () {
          var binding = readBindingFromForm();
          if (!binding.token || !binding.owner || !binding.repo) {
            ctx.toast(t('log.notBound'), 'warn');
            return;
          }
          ctx.prepareBinding(binding).then(function (ok) {
            if (!ok) return;
            ctx.setBinding(binding);
            tokenSnapshot = ctx.binding.token || '';
            selectedOwner = binding.owner;
            selectedRepo = binding.repo;
            ctx.log(t('log.bound', {
              repo: binding.owner + '/' + binding.repo, branch: binding.branch,
              dir: binding.rootDir || t('sync.repoRoot')
            }));
            ctx.refreshExplorer();
            editingBinding = false;
            applyBindingLock();
            refreshQr();
          });
        }
      });
      refs.changeBtn = UI.button({
        label: t('settings.github.change'), variant: 'primary',
        onClick: function () {
          editingBinding = true;
          applyBindingLock();
          refreshQr();
        }
      });
      refs.changeBtn.setAttribute('data-i18n', 'settings.github.change');
      function applyBindingLock() {
        refs.token.disabled = !editingBinding;
        refs.remember.disabled = !editingBinding;
        refs.bindBtn.hidden = !editingBinding;
        refs.changeBtn.hidden = editingBinding;
        updateGithubEnabled();
      }
      var actions = el('div', { class: 'field-row github-actions' }, [
        UI.button({ label: t('settings.github.tokenHelp'), onClick: showTokenHelp })
      ]);

      // 自动同步与原「同步」页的所有设置都收拢到 GitHub 标签下
      var ghAutoSync = el('input', { type: 'checkbox', checked: !!ctx.settings.autoSync, onChange: function (e) {
        ghDelayWrap.hidden = !e.target.checked;
        ctx.setSetting('autoSync', e.target.checked);
      } });
      var ghAutoSyncWrap = el('label', { class: 'checkbox' }, [ghAutoSync, el('span', { text: t('settings.general.autoSync') })]);
      ghAutoSyncWrap.querySelector('span').setAttribute('data-i18n', 'settings.general.autoSync');
      var ghDelayInput = UI.input({ type: 'number', min: 1, value: ctx.settings.autoSyncDelay || 10, onChange: function (e) {
        ctx.setSetting('autoSyncDelay', Math.max(1, Number(e.target.value) || 10));
      } });
      ghDelayInput.min = '1';
      ghDelayInput.style.maxWidth = '100px';
      var ghDelayHint = el('p', { class: 'field-hint', text: t('settings.general.autoSyncHelp') });
      ghDelayHint.setAttribute('data-i18n', 'settings.general.autoSyncHelp');
      var ghDelayWrap = el('div', { class: 'auto-sync-delay', hidden: !ctx.settings.autoSync }, [
        UI.field(t('settings.general.autoSyncDelay'), ghDelayInput, 'settings.general.autoSyncDelay'),
        ghDelayHint
      ]);
      var ghMaxFetch = UI.input({ type: 'number', value: ctx.settings.maxFetch || 40, onChange: function (e) {
        ctx.setSetting('maxFetch', Math.max(1, Number(e.target.value) || 40));
      } });
      ghMaxFetch.style.maxWidth = '100%';
      var ghMaxRetries = UI.input({
        type: 'number', value: ctx.settings.maxRetries === undefined ? 2 : ctx.settings.maxRetries,
        onChange: function (e) {
          var value = Number(e.target.value);
          ctx.setSetting('maxRetries', isFinite(value) ? Math.max(0, Math.min(5, Math.round(value))) : 0);
        }
      });
      ghMaxRetries.style.maxWidth = '100%';
      function timeoutInput(setting, fallback) {
        var input = UI.input({
          type: 'number', value: ctx.settings[setting] === undefined ? fallback : ctx.settings[setting],
          onChange: function (e) {
            var value = Number(e.target.value);
            ctx.setSetting(setting, isFinite(value) ? Math.max(0, Math.min(600, Math.round(value))) : fallback);
          }
        });
        input.min = '0';
        input.max = '600';
        input.style.maxWidth = '100%';
        return input;
      }
      var ghRequestTimeout = timeoutInput('requestTimeout', 30);
      var ghSyncTimeout = timeoutInput('syncTimeout', 120);
      var syncFields = el('div', { class: 'settings-grid' }, [
        UI.field(t('settings.sync.maxFetch'), ghMaxFetch, 'settings.sync.maxFetch'),
        UI.field(t('settings.sync.maxRetries'), ghMaxRetries, 'settings.sync.maxRetries'),
        UI.field(t('settings.sync.requestTimeout'), ghRequestTimeout, 'settings.sync.requestTimeout'),
        UI.field(t('settings.sync.syncTimeout'), ghSyncTimeout, 'settings.sync.syncTimeout')
      ]);
      var syncNotes = el('div', { class: 'settings-notes' });
      ['settings.sync.retryInfo', 'settings.sync.info'].forEach(function (key) {
        var note = el('div', { class: 'modal-note', text: t(key) });
        note.setAttribute('data-i18n', key);
        syncNotes.appendChild(note);
      });

      if (ctx.binding.owner && ctx.binding.repo) {
        markSelected(refs.repoSearch, ctx.binding.owner + '/' + ctx.binding.repo);
        markSelected(refs.branchSearch, ctx.binding.branch || 'main');
      }
      // ----- 二维码同步：把本机 GitHub 配置加密后分享到另一台设备 -----
      function readBindingFromForm() {
        var parts = String(refs.repoValue.textContent || '').split('/');
        return {
          token: refs.token.value.trim(),
          owner: parts[0] || '',
          repo: parts.slice(1).join('/'),
          branch: String(refs.branchValue.textContent || 'main').trim() || 'main',
          // 空字符串表示仓库根目录，不能被兜底成 docs，否则会读错目录
          rootDir: refs.rootDir.value.trim(),
          remember: refs.remember.checked
        };
      }

      /** 当前真正生效的绑定快照：二维码必须与它一致，而不是跟表单里可能被改动的值一致 */
      function effectiveBinding() {
        var b = ctx.binding || {};
        return {
          token: String(b.token || '').trim(),
          owner: b.owner || '',
          repo: b.repo || '',
          branch: b.branch || 'main',
          rootDir: b.rootDir == null ? 'docs' : String(b.rootDir),
          remember: b.remember !== false
        };
      }

      var qrCanvas = el('canvas', { class: 'qr-canvas' });
      var qrPayload = '';
      var qrStatus = el('div', { class: 'modal-note qr-status', text: t('settings.github.qrHint') });
      qrStatus.setAttribute('data-i18n', 'settings.github.qrHint');
      var qrBox = el('div', { class: 'qr-box' }, [qrCanvas]);
      var qrRefreshBtn = UI.button({
        label: t('settings.github.qrRefresh'), iconName: 'refresh', small: true,
        onClick: function () { refreshQr(); }
      });
      qrRefreshBtn.setAttribute('data-i18n', 'settings.github.qrRefresh');
      var qrCopyBtn = UI.button({
        label: t('settings.github.qrCopy'), iconName: 'copy', small: true, disabled: true,
        onClick: function () {
          if (!qrPayload) return;
          copyText(qrPayload, function (ok) {
            if (ok) ctx.toast(t('settings.github.qrCopied'), 'ok');
            else ctx.toast(t('settings.github.qrCopyFailed'), 'warn');
          });
        }
      });
      qrCopyBtn.setAttribute('data-i18n', 'settings.github.qrCopy');
      var qrScanBtn = UI.button({
        label: t('settings.github.qrScan'), iconName: 'scan', variant: 'primary', small: true,
        onClick: openScanDialog
      });
      qrScanBtn.setAttribute('data-i18n', 'settings.github.qrScan');
      var qrSide = el('div', { class: 'qr-side' }, [
        qrStatus,
        el('div', { class: 'field-row github-actions' }, [qrRefreshBtn, qrCopyBtn])
      ]);
      var qrLayout = el('div', { class: 'qr-sync' }, [qrBox, qrSide]);
      var qrScanRow = el('div', { class: 'field-row github-actions' }, [qrScanBtn]);

      function refreshQr() {
        if (!QrSync) return;
        // 编辑态下表单可能与已生效绑定不一致，此时不生成二维码，避免扫出错误配置
        if (editingBinding) {
          qrPayload = '';
          qrBox.hidden = true;
          qrStatus.textContent = t('settings.github.qrBindFirst');
          qrStatus.removeAttribute('data-i18n');
          qrCopyBtn.disabled = true;
          qrScanBtn.disabled = false;
          return;
        }
        var binding = effectiveBinding();
        qrScanBtn.disabled = false;
        if (!binding.token || !binding.owner || !binding.repo) {
          qrPayload = '';
          qrBox.hidden = true;
          qrStatus.textContent = t('settings.github.qrNeedBinding');
          qrStatus.removeAttribute('data-i18n');
          qrCopyBtn.disabled = true;
          return;
        }
        try {
          qrPayload = QrSync.encodePayload(binding);
          QrSync.drawQr(qrCanvas, qrPayload, { size: 200 });
          qrBox.hidden = false;
          qrStatus.textContent = t('settings.github.qrHint');
          qrStatus.setAttribute('data-i18n', 'settings.github.qrHint');
          qrCopyBtn.disabled = false;
        } catch (err) {
          qrPayload = '';
          qrBox.hidden = true;
          qrStatus.textContent = t('settings.github.qrNeedBinding');
          qrStatus.removeAttribute('data-i18n');
          qrCopyBtn.disabled = true;
        }
      }

      refreshQrRef = refreshQr;

      function openScanDialog() {
        if (!QrSync) return;
        var stream = null, rafId = null, lastScan = 0, closed = false, finishing = false;
        var video = el('video', { class: 'qr-scan-video', autoplay: true, muted: true });
        video.setAttribute('playsinline', '');
        var hint = el('div', { class: 'modal-note', text: t('settings.github.qrScanHint') });
        hint.setAttribute('data-i18n', 'settings.github.qrScanHint');
        var pickInput = el('input', { type: 'file', accept: 'image/*' });
        pickInput.setAttribute('capture', 'environment');
        pickInput.style.display = 'none';
        var pickBtn = UI.button({ label: t('settings.github.qrPickImage'), iconName: 'image', onClick: function () { pickInput.click(); } });
        pickBtn.setAttribute('data-i18n', 'settings.github.qrPickImage');
        var dialog = UI.modal({
          title: t('settings.github.qrScanTitle'),
          class: 'modal-scan',
          maskClass: 'modal-mask-sheet',
          content: [video, hint, pickInput],
          actions: [
            pickBtn,
            UI.button({ label: t('common.close'), onClick: function () { dialog.close(); } })
          ],
          onClose: cleanup
        });

        function cleanup() {
          if (closed) return;
          closed = true;
          if (rafId) { window.cancelAnimationFrame(rafId); rafId = null; }
          QrSync.stopStream(stream);
          stream = null;
          try {
            video.pause();
            video.srcObject = null;
          } catch (err) { /* 忽略 */ }
          pickInput.remove();
        }

        function handleText(text) {
          if (finishing) return;
          finishing = true;
          cleanup();
          dialog.close();
          showImportConfirm(text);
        }

        function startLoop() {
          function tick() {
            if (closed) return;
            rafId = window.requestAnimationFrame(tick);
            var now = Date.now();
            if (now - lastScan < 200) return;
            lastScan = now;
            var text = null;
            try { text = QrSync.decodeVideoFrame(video, 640); } catch (err) { text = null; }
            if (text) handleText(text);
          }
          rafId = window.requestAnimationFrame(tick);
        }

        pickInput.addEventListener('change', function () {
          var file = pickInput.files && pickInput.files[0];
          if (!file) return;
          var url = URL.createObjectURL(file);
          var image = new Image();
          image.onload = function () {
            var text = null;
            try { text = QrSync.decodeImageElement(image); } catch (err) { text = null; }
            URL.revokeObjectURL(url);
            if (text) handleText(text);
            else hint.textContent = t('settings.github.qrBadCode');
          };
          image.onerror = function () {
            URL.revokeObjectURL(url);
            hint.textContent = t('settings.github.qrBadCode');
          };
          image.src = url;
        });

        if (QrSync.isCameraSupported()) {
          QrSync.cameraStream().then(function (s) {
            if (closed) { QrSync.stopStream(s); return; }
            stream = s;
            video.srcObject = s;
            var played = video.play();
            if (played && played.catch) played.catch(function () { /* 浏览器可能要求手势，忽略 */ });
            startLoop();
          }).catch(function () {
            if (!closed) hint.textContent = t('settings.github.qrCameraUnavailable');
          });
        } else {
          hint.textContent = t('settings.github.qrCameraUnavailable');
        }
      }

      function showImportConfirm(text) {
        var binding;
        try { binding = QrSync.decodePayload(text); }
        catch (err) { ctx.toast(t('settings.github.qrBadCode'), 'error'); return; }
        var summary = el('div', { class: 'qr-confirm' }, [
          el('div', { class: 'qr-confirm-row' }, [
            el('span', { class: 'qr-confirm-label', text: t('settings.github.qrTokenLabel') }),
            el('span', { class: 'qr-confirm-value', text: maskToken(binding.token) })
          ]),
          el('div', { class: 'qr-confirm-row' }, [
            el('span', { class: 'qr-confirm-label', text: t('settings.github.repo') }),
            el('span', { class: 'qr-confirm-value', text: binding.owner + '/' + binding.repo })
          ]),
          el('div', { class: 'qr-confirm-row' }, [
            el('span', { class: 'qr-confirm-label', text: t('settings.github.branch') }),
            el('span', { class: 'qr-confirm-value', text: binding.branch })
          ]),
          el('div', { class: 'qr-confirm-row' }, [
            el('span', { class: 'qr-confirm-label', text: t('settings.github.dir') }),
            el('span', { class: 'qr-confirm-value', text: binding.rootDir ? binding.rootDir : t('sync.repoRoot') })
          ])
        ]);
        var note = el('div', { class: 'modal-note', text: t('settings.github.qrConfirmHint') });
        note.setAttribute('data-i18n', 'settings.github.qrConfirmHint');
        var confirmDialog = UI.modal({
          title: t('settings.github.qrConfirmTitle'),
          content: [summary, note],
          actions: [
            UI.button({ label: t('common.cancel'), onClick: function () { confirmDialog.close(); } }),
            UI.button({ label: t('settings.github.qrImport'), variant: 'primary', onClick: function () {
              applyImportedBinding(binding);
              confirmDialog.close();
            } })
          ]
        });
      }

      function applyImportedBinding(binding) {
        var next = {
          token: binding.token, owner: binding.owner, repo: binding.repo,
          branch: binding.branch, rootDir: binding.rootDir, remember: true
        };
        ctx.prepareBinding(next).then(function (ok) {
          if (!ok) return;
          // setBinding 内部会在绑定变化后自动拉取一次，扫码导入不再停留在“只换配置不拉数据”
          ctx.setBinding(next);
          tokenSnapshot = ctx.binding.token || '';
          ctx.toast(t('settings.github.qrImported'), 'ok');
          ctx.log(t('settings.github.qrImported'));
          ctx.refreshExplorer();
          selectedOwner = binding.owner;
          selectedRepo = binding.repo;
          editingBinding = false;
          refs.token.value = binding.token;
          refs.remember.checked = true;
          refs.rootDir.value = binding.rootDir == null ? 'docs' : binding.rootDir;
          refs.repoValue.textContent = binding.owner + '/' + binding.repo;
          refs.branchValue.textContent = binding.branch;
          markSelected(refs.repoSearch, binding.owner + '/' + binding.repo);
          markSelected(refs.branchSearch, binding.branch);
          applyBindingLock();
          renderTokenStatus();
          refreshQr();
        });
      }

      closeLists(); // 打开设置时两个下拉默认收起；只有聚焦/输入才展开
      applyBindingLock();
      renderTokenStatus();
      refreshQr();
      return el('div', { class: 'settings-panel settings-panel-github' }, [
        section('settings.github.section.auth', [
          UI.field(t('settings.github.token'), refs.token, 'settings.github.token'),
          refs.tokenStatus,
          refs.githubHint,
          rememberWrap,
          actions
        ]),
        section('settings.github.section.repo', [
          repoField,
          branchField,
          selection,
          UI.field(t('settings.github.dir'), refs.rootDir, 'settings.github.dir'),
          el('div', { class: 'field-row github-actions' }, [refs.bindBtn, refs.changeBtn])
        ]),
        section('settings.github.section.sync', [
          ghAutoSyncWrap,
          ghDelayWrap,
          syncFields,
          syncNotes
        ]),
        section('settings.github.section.qr', [
          qrLayout,
          qrScanRow
        ])
      ]);
    }

    function updateGithubEnabled() {
      if (!refs.token) return;
      var enabled = !!refs.token.value.trim();
      [refs.repoSearch, refs.branchSearch, refs.rootDir].forEach(function (node) {
        if (node) node.disabled = !editingBinding || !enabled;
      });
      // 绑定按钮需 token + 仓库 + 分支都就绪，避免“填了 token 就能绑定”的误导
      if (refs.bindBtn) {
        refs.bindBtn.disabled = !editingBinding || !enabled || !selectedOwner || !selectedRepo || !String(refs.branchValue.textContent || '').trim();
      }
      if (!enabled) {
        // 无 token：两个选择器收起、禁用并清空候选项；有 token 时保持当前开合，避免刷新列表时把选项收掉
        closeLists();
        if (repoListNode) { repoListNode.innerHTML = ''; repoListNode.classList.remove('is-empty'); }
        if (branchListNode) { branchListNode.innerHTML = ''; branchListNode.classList.remove('is-empty'); }
      }
      if (refs.githubHint) refs.githubHint.hidden = !editingBinding || enabled;
    }

    function loadRepos() {
      updateGithubEnabled();
      if (!refs.token.value.trim()) { repoListNode.innerHTML = ''; return; }
      var wait = UI.busy(t('settings.github.loadingRepos'));
      ctx.listRepos().then(function (repos) {
        var query = refs.repoSearch.classList.contains('is-selected') ? '' : (refs.repoSearch.value || '').toLowerCase();
        var items = repos.filter(function (r) { return r.fullName.toLowerCase().indexOf(query) >= 0; }).slice(0, 40);
        repoListNode.innerHTML = '';
        repoListNode.classList.toggle('is-empty', !items.length);
        if (!items.length) {
          repoListNode.appendChild(el('div', { class: 'dropdown-empty', text: t('settings.github.emptyRepos') }));
          return;
        }
        items.forEach(function (r) {
          repoListNode.appendChild(el('div', {
            class: 'dropdown-item', text: r.fullName + (r.private ? ' 🔒' : ''),
            onMousedown: function (e) {
              e.preventDefault();
              markSelected(refs.repoSearch, r.fullName);
              refs.repoValue.textContent = r.fullName;
              var parts = r.fullName.split('/');
              selectedOwner = parts[0] || '';
              selectedRepo = parts.slice(1).join('/');
              markSelected(refs.branchSearch, '');
              refs.branchValue.textContent = 'main';
              branchListNode.innerHTML = '';
              closeRepoList();
              // 选完仓库直接展开分支列表：分支加载以面板内选中的仓库为准，不再读尚未更新的 ctx.binding
              if (selectedOwner && selectedRepo) { openBranchList(); loadBranches(); }
              else closeBranchList();
            }
          }));
        });
      }).catch(function (err) {
        ctx.log(t('log.syncFail', { msg: err.message }));
      }).then(function () { wait.close(); });
    }

    function loadBranches(owner, repo) {
      updateGithubEnabled();
      owner = owner || selectedOwner || ctx.binding.owner;
      repo = repo || selectedRepo || ctx.binding.repo;
      if (!owner || !repo) {
        branchListNode.innerHTML = '';
        branchListNode.classList.add('is-empty');
        branchListNode.appendChild(el('div', { class: 'dropdown-empty', text: t('settings.github.selectRepoFirst') }));
        return;
      }
      if (!refs.token.value.trim()) return;
      var wait = UI.busy(t('settings.github.loadingBranches'));
      ctx.listBranches(owner, repo).then(function (branches) {
        branchListNode.innerHTML = '';
        var query = refs.branchSearch.classList.contains('is-selected') ? '' : (refs.branchSearch.value || '').toLowerCase();
        var items = branches.filter(function (b) { return b.toLowerCase().indexOf(query) >= 0; });
        if (!items.length) items = branches.slice(0, 30);
        branchListNode.classList.toggle('is-empty', !items.length);
        if (!items.length) {
          branchListNode.appendChild(el('div', { class: 'dropdown-empty', text: t('settings.github.emptyBranches') }));
          return;
        }
        items.forEach(function (name) {
          branchListNode.appendChild(el('div', {
            class: 'dropdown-item' + (name === refs.branchValue.textContent ? ' active' : ''),
            text: name,
            onMousedown: function (e) {
              e.preventDefault();
              markSelected(refs.branchSearch, name);
              refs.branchValue.textContent = name;
              closeBranchList();
              updateGithubEnabled();
            }
          }));
        });
        // 允许输入新分支名（需要 commit 时由 GitHub 自动创建）
        if (refs.branchSearch.value.trim() && items.indexOf(refs.branchSearch.value.trim()) < 0) {
          branchListNode.insertBefore(el('div', {
            class: 'dropdown-item', text: '+ ' + refs.branchSearch.value.trim(),
            onMousedown: function (e) {
              e.preventDefault();
              var custom = refs.branchSearch.value.trim();
              markSelected(refs.branchSearch, custom);
              refs.branchValue.textContent = custom;
              closeBranchList();
              updateGithubEnabled();
            }
          }), branchListNode.firstChild);
        }
      }).catch(function (err) {
        ctx.log(t('log.syncFail', { msg: err.message }));
      }).then(function () { wait.close(); });
    }

    function buildHelpContent(text) {
      var wrap = el('div', { class: 'permission-help' });
      var list = null;
      function flushList() { if (list) { wrap.appendChild(list); list = null; } }
      (text || '').split('\n').forEach(function (line) {
        if (!line.trim()) return;
        if (line.indexOf('## ') === 0) {
          flushList();
          wrap.appendChild(el('h4', { class: 'help-h', text: line.slice(3) }));
        } else if (line.indexOf('- ') === 0) {
          if (!list) list = el('ul', { class: 'help-list' });
          list.appendChild(el('li', { text: line.slice(2) }));
        } else {
          flushList();
          wrap.appendChild(el('p', { class: 'help-p', text: line }));
        }
      });
      flushList();
      return wrap;
    }

    function helpLink(label, href, iconName, i18nKey) {
      var text = el('span', { text: label });
      text.setAttribute('data-i18n', i18nKey);
      return el('a', {
        class: 'help-link', href: href, target: '_blank', rel: 'noopener noreferrer', title: label
      }, [UI.icon(iconName), text]);
    }

    function showTokenNotice(kind) {
      // 令牌类型提示：fine-grained 只需确认仓库范围；经典/其他令牌建议换成 PAT
      var fine = kind === 'fine';
      var body = el('div', { class: 'token-notice token-notice-' + kind }, [
        el('p', { class: 'token-notice-lead', text: t('settings.github.notice.' + kind + '.lead') }),
        buildHelpContent(t('settings.github.notice.' + kind + '.body'))
      ]);
      var actions = [];
      if (fine) {
        actions.push(UI.button({ label: t('common.confirm'), variant: 'primary', onClick: function () { d.close(); } }));
      } else {
        // 说明窗口与提示窗口同为弹窗，先关提示再打开说明，避免两层遮罩互相遮挡、Esc 一次关掉两个
        actions.push(UI.button({
          label: t('settings.github.tokenHelp'),
          onClick: function () { d.close(); showTokenHelp(); }
        }));
        actions.push(UI.button({ label: t('common.confirm'), variant: 'primary', onClick: function () { d.close(); } }));
      }
      var d = UI.modal({
        title: t('settings.github.notice.' + kind + '.title'), class: 'modal-help',
        // 粘贴令牌会同时触发仓库列表请求，加载蒙层 z-index 400 会盖住普通弹窗
        maskClass: 'modal-mask-notice',
        content: body, actions: actions
      });
    }

    function showTokenHelp() {
      // 帮助窗口顶部提供可达的官方入口；链接文案与文档地址均走三语文案
      var links = el('div', { class: 'help-links' }, [
        helpLink(t('settings.github.helpLinkCreate'), 'https://github.com/settings/personal-access-tokens/new', 'github', 'settings.github.helpLinkCreate'),
        helpLink(t('settings.github.helpLinkDocs'), t('settings.github.helpDocsUrl'), 'external', 'settings.github.helpLinkDocs')
      ]);
      var d = UI.modal({
        title: t('settings.github.helpTitle'), class: 'modal-help',
        // 可能从令牌提示框里打开，而粘贴令牌时仓库列表的加载蒙层也在显示，这里同样要压在上面
        maskClass: 'modal-mask-notice',
        content: el('div', {}, [links, buildHelpContent(t('settings.github.helpBody'))]),
        actions: [UI.button({ label: t('common.close'), variant: 'primary', onClick: function () { d.close(); } })]
      });
    }

    function editorPanel() {
      var mode = UI.segmented([
        { value: 'source', label: t('settings.editor.source'), i18n: 'settings.editor.source' },
        { value: 'split', label: t('settings.editor.split'), i18n: 'settings.editor.split' },
        { value: 'preview', label: t('settings.editor.preview'), i18n: 'settings.editor.preview' }
      ], ctx.settings.defaultMode || 'split', function (value) { ctx.setSetting('defaultMode', value); });
      var tabSize = UI.select({
        value: String(ctx.settings.tabSize || 2),
        options: [{ value: '2', label: '2' }, { value: '4', label: '4' }],
        onChange: function (e) { ctx.setSetting('tabSize', Number(e.target.value)); }
      });
      tabSize.style.maxWidth = '80px';
      var maxPinned = UI.input({ type: 'number', value: ctx.settings.maxPinnedTabs || 8, onChange: function (e) { ctx.setSetting('maxPinnedTabs', Math.max(0, Number(e.target.value) || 0)); } });
      maxPinned.style.maxWidth = '80px';
      var maxTabs = UI.input({ type: 'number', value: ctx.settings.maxTabs || 20, onChange: function (e) { ctx.setSetting('maxTabs', Math.max(0, Number(e.target.value) || 0)); } });
      maxTabs.style.maxWidth = '80px';
      var fontFamily = UI.select({
        value: ctx.settings.fontFamily || 'mono',
        options: [
          { value: 'mono', label: t('settings.editor.font.mono') },
          { value: 'system', label: t('settings.editor.font.system') },
          { value: 'serif', label: t('settings.editor.font.serif') }
        ],
        onChange: function (e) { ctx.setSetting('fontFamily', e.target.value); }
      });
      fontFamily.style.maxWidth = '160px';

      function toggle(key, i18nKey, defaultValue) {
        var input = el('input', {
          type: 'checkbox',
          checked: ctx.settings[key] === undefined ? defaultValue : !!ctx.settings[key],
          onChange: function (e) { ctx.setSetting(key, e.target.checked); }
        });
        var wrap = el('label', { class: 'checkbox' }, [input, el('span', { text: t(i18nKey) })]);
        wrap.querySelector('span').setAttribute('data-i18n', i18nKey);
        return wrap;
      }

      return el('div', { class: 'settings-panel settings-panel-editor' }, [
        section('settings.editor.section.behavior', [
          UI.field(t('settings.editor.defaultMode'), mode, 'settings.editor.defaultMode'),
          UI.field(t('settings.editor.tabSize'), tabSize, 'settings.editor.tabSize'),
          UI.field(t('settings.editor.maxPinnedTabs'), maxPinned, 'settings.editor.maxPinnedTabs'),
          UI.field(t('settings.editor.maxTabs'), maxTabs, 'settings.editor.maxTabs'),
          toggle('smartList', 'settings.editor.smartList', true),
          toggle('autoCloseBrackets', 'settings.editor.autoCloseBrackets', true),
          toggle('wordWrap', 'settings.editor.wordWrap', true)
        ]),
        section('settings.editor.section.view', [
          toggle('lineNumbers', 'settings.editor.lineNumbers', true),
          toggle('previewSyncScroll', 'settings.editor.previewSyncScroll', true),
          toggle('showToolbar', 'settings.editor.toolbar', true)
        ]),
        section('settings.editor.section.appearance', [
          UI.field(t('settings.editor.fontFamily'), fontFamily, 'settings.editor.fontFamily'),
          toggle('syntaxHighlight', 'settings.editor.syntaxHighlight', true),
          toggle('spellCheck', 'settings.editor.spellCheck', false)
        ])
      ]);
    }

    // 快捷键：逐项改绑/清除。点击键位后用下一个按键组合覆盖，Esc 取消、Backspace 清除；
    // 两个动作撞同一个组合时，后设置的顶掉先设置的，并提示被顶掉的是哪个动作。
    function shortcutsPanel() {
      var Plan = App.ShortcutPlan;
      var rows = {};
      var capturingId = null;
      var captureHandler = null;
      var cancelHandler = null;

      function bindings() { return Plan.resolve(ctx.settings); }

      function refreshOne(id) {
        var row = rows[id];
        if (!row) return;
        var spec = bindings()[id];
        var capturing = capturingId === id;
        row.btn.textContent = capturing
          ? t('settings.shortcuts.capture')
          : (spec ? Plan.format(spec) : t('settings.shortcuts.unbound'));
        row.btn.classList.toggle('capturing', capturing);
        row.btn.classList.toggle('unbound', !spec && !capturing);
      }

      function refreshAll() {
        Object.keys(rows).forEach(refreshOne);
      }

      function stopCapture() {
        if (captureHandler) document.removeEventListener('keydown', captureHandler, true);
        if (cancelHandler) document.removeEventListener('mousedown', cancelHandler, true);
        captureHandler = null;
        cancelHandler = null;
        var id = capturingId;
        capturingId = null;
        if (id) refreshOne(id);
      }

      function applyBinding(id, spec) {
        var map = {};
        var current = ctx.settings.shortcuts || {};
        Object.keys(current).forEach(function (key) { map[key] = current[key]; });
        var before = bindings();
        var taken = null;
        Object.keys(before).forEach(function (other) {
          if (other !== id && spec && before[other] === spec) taken = other;
        });
        map[id] = spec;
        if (taken) map[taken] = '';
        stopCapture();
        ctx.setSetting('shortcuts', map);
        refreshAll();
        if (taken) {
          var def = Plan.defById(taken);
          ctx.toast(t('toast.shortcutConflict', {
            action: def ? t(def.i18n) : taken,
            key: Plan.format(spec)
          }), 'warn');
        }
      }

      function startCapture(id) {
        stopCapture();
        capturingId = id;
        refreshOne(id);
        captureHandler = function (e) {
          // 面板已经被关掉（重建对话框）时不再接收按键
          if (!rows[id] || !document.body.contains(rows[id].btn)) { stopCapture(); return; }
          if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation(); stopCapture(); return;
          }
          if (e.key === 'Backspace' || e.key === 'Delete') {
            e.preventDefault(); e.stopPropagation(); applyBinding(id, ''); return;
          }
          var spec = Plan.fromEvent(e);
          if (!spec) return; // 只按了修饰键，继续等待
          e.preventDefault(); e.stopPropagation();
          applyBinding(id, spec);
        };
        cancelHandler = function (e) {
          var target = e.target;
          if (target && target.closest && target.closest('.shortcut-key')) return;
          stopCapture();
        };
        document.addEventListener('keydown', captureHandler, true);
        document.addEventListener('mousedown', cancelHandler, true);
      }

      var list = el('div', { class: 'shortcut-list' });
      Plan.DEFS.forEach(function (def) {
        var label = el('span', { class: 'shortcut-label', text: t(def.i18n) });
        label.setAttribute('data-i18n', def.i18n);
        var btn = el('button', { type: 'button', class: 'shortcut-key' });
        btn.setAttribute('aria-label', t(def.i18n));
        btn.addEventListener('click', function () { startCapture(def.id); });
        var clearBtn = el('button', { type: 'button', class: 'shortcut-clear' }, [UI.icon('close')]);
        clearBtn.setAttribute('title', t('settings.shortcuts.clear'));
        clearBtn.setAttribute('aria-label', t('settings.shortcuts.clear'));
        clearBtn.addEventListener('click', function () { applyBinding(def.id, ''); });
        rows[def.id] = { btn: btn, def: def };
        list.appendChild(el('div', { class: 'shortcut-row' }, [
          label,
          el('div', { class: 'shortcut-control' }, [btn, clearBtn])
        ]));
      });
      refreshAll();

      var note = el('p', { class: 'muted shortcut-note', text: t('settings.shortcuts.note') });
      note.setAttribute('data-i18n', 'settings.shortcuts.note');
      var resetBtn = UI.button({
        label: t('settings.shortcuts.resetAll'),
        onClick: function () {
          stopCapture();
          ctx.setSetting('shortcuts', {});
          refreshAll();
        }
      });
      resetBtn.setAttribute('data-i18n', 'settings.shortcuts.resetAll');

      return el('div', { class: 'settings-panel settings-panel-shortcuts' }, [
        section('settings.shortcuts.section', [list]),
        el('div', { class: 'shortcut-footer' }, [resetBtn]),
        note
      ]);
    }

    // 引用资源：列出本地缓存的所有资产，统计每张图被多少篇文档、多少处引用；
    // 只有 0 引用的资产允许删除，删除会走现有的远端删除队列，不在这里自动清理引用。
    function assetsPanel() {
      var summary = el('p', { class: 'muted' });
      var listHost = el('div', { class: 'asset-ref-list' });
      var orphans = [];

      var deleteAllBtn = UI.button({ label: t('settings.assets.deleteAll'), onClick: function () { deleteAll(); } });
      deleteAllBtn.disabled = true;

      function currentAssets() {
        return (ctx.assets ? ctx.assets() : []).filter(function (a) { return a && a.path; });
      }

      function deleteOne(path) {
        Promise.resolve(ctx.deleteAsset(path)).then(function (removed) {
          if (removed) refresh();
        });
      }

      function deleteAll() {
        var paths = orphans.slice();
        if (!paths.length) return;
        UI.confirm(t('settings.assets.confirmDeleteAll', { count: paths.length }), {
          title: t('settings.assets.deleteAll'), okLabel: t('common.delete'), danger: true
        }).then(function (yes) {
          if (!yes) return;
          return ctx.deleteAssets(paths).then(function (count) {
            ctx.toast(t('settings.assets.deleted', { count: count }), 'ok');
            refresh();
          });
        });
      }

      function refresh() {
        var assets = currentAssets();
        var usage = {};
        var known = {};
        assets.forEach(function (asset) {
          usage[asset.path] = { count: 0, docs: {} };
          known[asset.path] = true;
        });
        summary.textContent = t('settings.assets.computing');
        listHost.innerHTML = '';
        // 流式扫描正文：只累计次数和相关文档名，不把正文留在内存里
        var scan = ctx.storage && ctx.storage.scan
          ? ctx.storage.scan('docBodies', function (record) {
            var targets = App.AssetRefs.extractTargets(record.body || '');
            for (var i = 0; i < targets.length; i++) {
              var path = App.AssetRefs.resolveTarget(record.path, targets[i]);
              if (!path || !known[path]) continue;
              usage[path].count++;
              usage[path].docs[record.path] = (usage[path].docs[record.path] || 0) + 1;
            }
          })
          : Promise.resolve();
        var done = function () { render(assets, usage); };
        scan.then(done, done);
      }

      function render(assets, usage) {
        orphans = assets.filter(function (a) { return !usage[a.path].count; }).map(function (a) { return a.path; });
        summary.textContent = t('settings.assets.summary', { total: assets.length, orphans: orphans.length });
        deleteAllBtn.disabled = orphans.length === 0;
        listHost.innerHTML = '';
        if (!assets.length) {
          listHost.appendChild(el('p', { class: 'muted', text: t('settings.assets.empty') }));
          return;
        }
        // 未引用的排在最前面，便于集中清理
        assets.slice().sort(function (a, b) {
          var oa = usage[a.path].count === 0;
          var ob = usage[b.path].count === 0;
          if (oa !== ob) return oa ? -1 : 1;
          return a.path.localeCompare(b.path);
        }).forEach(function (asset) {
          listHost.appendChild(assetRow(asset, usage[asset.path]));
        });
      }

      function assetRow(asset, info) {
        var orphan = info.count === 0;
        var name = String(asset.path).split('/').pop();
        var docsBox = el('div', { class: 'asset-ref-docs', hidden: true });
        Object.keys(info.docs).sort().forEach(function (docPath) {
          docsBox.appendChild(el('div', { class: 'asset-ref-doc', text: docPath + ' ×' + info.docs[docPath] }));
        });
        var refBtn = el('button', {
          type: 'button',
          class: 'asset-ref-count' + (orphan ? ' is-orphan' : ''),
          text: orphan ? t('settings.assets.unreferenced') : t('settings.assets.refs', { count: info.count }),
          title: orphan ? '' : t('settings.assets.showDocs'),
          onClick: function () { docsBox.hidden = !docsBox.hidden; }
        });
        refBtn.disabled = orphan;
        var del = UI.button({ label: t('common.delete'), onClick: function () { deleteOne(asset.path); } });
        del.disabled = !orphan;
        if (!orphan) del.title = t('settings.assets.inUse');
        return el('div', { class: 'asset-ref-row' + (orphan ? ' is-orphan' : '') }, [
          el('div', { class: 'asset-ref-main' }, [
            UI.icon(/^image\//.test(asset.mime || '') ? 'image' : 'file'),
            el('span', { class: 'asset-ref-name', text: name }),
            el('span', { class: 'asset-ref-size muted', text: App.AssetRefs.formatBytes(asset.size) }),
            el('span', { style: { flex: '1' } }),
            refBtn,
            del
          ]),
          el('div', { class: 'asset-ref-path muted', text: asset.path }),
          docsBox
        ]);
      }

      refreshAssetRef = refresh;
      return el('div', { class: 'settings-panel settings-panel-assets' }, [
        el('p', { class: 'muted', text: t('settings.assets.desc') }),
        summary,
        deleteAllBtn,
        listHost
      ]);
    }

    function aboutPanel() {
      var backend = ctx.storage && ctx.storage.backend() === 'indexeddb'
        ? t('settings.about.storage.indexeddb') : t('settings.about.storage.localstorage');
      return el('div', { class: 'settings-panel' }, [
        el('h3', { text: t('settings.about.title') }),
        el('p', { class: 'muted', text: t('settings.about.body') }),
        el('p', { class: 'muted', text: t('settings.about.storage', { backend: backend }) })
      ]);
    }

    return instance;
  }

  Features.Settings = { create: create };
})(window);
