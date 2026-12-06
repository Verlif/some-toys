/* 编辑器：多标签内容、Markdown 工具栏、分栏预览、大纲与冲突处理 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var Features = App.Features = App.Features || {};
  var UI = App.UI;
  var el = UI.el;

  function create(ctx, mounts) {
    var active = null;
    var SmartKeys = Features.SmartKeys || null;
    // 程序化替换文本期间抑制 input 重复处理（execCommand 会触发 input）
    var applyingEdit = false;
    var mobileQuery = window.matchMedia ? window.matchMedia('(max-width: 820px)') : null;
    var mode = ctx.settings.defaultMode || 'split';
    // 窄屏只能用源码或预览；分栏偏好保留在设置里，回到宽屏再恢复
    if (mobileQuery && mobileQuery.matches && mode === 'split') mode = 'source';
    var assetCache = {};
    var activeOutlineId = null;
    var activeOutlineIndex = -1;
    // 工具栏按钮与对应命令：工具条在 create 里较早构建，声明必须放在使用之前
    var toolbarButtons = [];
    // 工具栏上的撤销/重做按钮：需要按历史栈状态单独切换禁用态
    var toolbarUndoBtn = null;
    var toolbarRedoBtn = null;
    // 撤销/重做：自己维护快照栈（原生撤销栈会被 setRangeText 打断，见 js/undo-plan.js）
    var undoPlan = App.UndoPlan ? App.UndoPlan.create() : null;
    var lastState = { text: '', start: 0, end: 0 };

    var titleInput = el('input', {
      class: 'doc-title-input', placeholder: ctx.t('editor.titlePlaceholder'),
      onInput: function () { ctx.onEditorInput(); }
    });
    titleInput.setAttribute('data-i18n-placeholder', 'editor.titlePlaceholder');
    var tags = [];
    var tagChips = el('span', { class: 'tag-chips' });
    var tagSuggestions = el('div', { class: 'tag-suggest-list', hidden: true });
    var tagsInput = el('input', {
      type: 'text', class: 'doc-tags-input', placeholder: ctx.t('editor.tagsPlaceholder'),
      onInput: function () { renderTagSuggestions(); ctx.onEditorInput(); },
      onFocus: function () { renderTagSuggestions(); },
      onBlur: function () { setTimeout(hideTagSuggestions, 120); },
      onKeydown: function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          addTag(tagsInput.value);
          tagsInput.value = '';
          hideTagSuggestions();
          ctx.onEditorInput();
        } else if (e.key === ',' || e.key === '，') {
          e.preventDefault(); // 不再让用户用逗号手工分隔标签
        } else if (e.key === 'Backspace' && !tagsInput.value && tags.length) {
          removeTag(tags.length - 1);
          ctx.onEditorInput();
        }
      },
      onPaste: function (e) {
        var raw = e.clipboardData && e.clipboardData.getData('text');
        if (!raw) return;
        e.preventDefault();
        tagsInput.value += String(raw).replace(/[,，]/g, '');
        renderTagSuggestions();
        ctx.onEditorInput();
      }
    });
    tagsInput.setAttribute('data-i18n-placeholder', 'editor.tagsPlaceholder');
    var tagsWrap = el('div', { class: 'doc-tags-wrap' }, [tagChips, tagsInput, tagSuggestions]);

    function allTags() {
      var found = {};
      var docs = (ctx.store && ctx.store.docs) || {};
      Object.keys(docs).forEach(function (path) {
        (docs[path].tags || []).forEach(function (tag) { found[tag] = true; });
      });
      return Object.keys(found).sort();
    }

    function renderTagChips() {
      tagChips.innerHTML = '';
      tags.forEach(function (tag, index) {
        var remove = withI18n(UI.iconButton('close', {
          small: true, title: ctx.t('common.delete'), onClick: function () {
            removeTag(index);
            ctx.onEditorInput();
          }
        }), 'common.delete');
        tagChips.appendChild(el('span', { class: 'tag-chip' }, [el('span', { text: tag }), remove]));
      });
    }

    function addTag(raw) {
      var tag = String(raw || '').replace(/^#/, '').replace(/[,，]/g, '').trim();
      if (!tag || tags.indexOf(tag) >= 0) return;
      tags.push(tag);
      renderTagChips();
    }

    function removeTag(index) {
      tags.splice(index, 1);
      renderTagChips();
    }

    function setTags(list) {
      tags = (list || []).slice();
      renderTagChips();
      hideTagSuggestions();
    }

    function renderTagSuggestions() {
      var query = tagsInput.value.trim().toLowerCase();
      var matches = allTags().filter(function (tag) {
        return tags.indexOf(tag) < 0 && tag.toLowerCase().indexOf(query) >= 0;
      }).slice(0, 8);
      tagSuggestions.innerHTML = '';
      if (!matches.length) { tagSuggestions.hidden = true; return; }
      matches.forEach(function (tag) {
        tagSuggestions.appendChild(el('button', {
          type: 'button', class: 'tag-suggest', onMousedown: function (e) {
            e.preventDefault();
            addTag(tag);
            tagsInput.value = '';
            hideTagSuggestions();
            ctx.onEditorInput();
          }
        }, [UI.icon('tag'), el('span', { text: tag })]));
      });
      tagSuggestions.hidden = false;
    }

    function hideTagSuggestions() { tagSuggestions.hidden = true; }

    var conflictText = el('span', {});
    var conflictBar = el('div', { class: 'conflict-bar', hidden: true }, [
      UI.icon('info'), conflictText,
      el('span', { style: { flex: '1' } }),
      withI18n(UI.button({ label: ctx.t('editor.useRemote'), small: true, onClick: function () { ctx.resolveConflict('remote'); } }), 'editor.useRemote'),
      withI18n(UI.button({ label: ctx.t('editor.keepLocal'), small: true, variant: 'primary', onClick: function () { ctx.resolveConflict('local'); } }), 'editor.keepLocal')
    ]);

    var lineNumbers = el('div', { class: 'line-numbers' });
    // 隐藏测量层：用与 textarea 相同的字体/宽度排版，量出每个逻辑行实际占用的视觉行数。
    // 软换行时一个逻辑行可能占多行，行号要按这些高度逐行排布才能对齐。
    var lineMeasure = el('div', { class: 'line-measure' });
    lineMeasure.setAttribute('aria-hidden', 'true');
    // 语法高亮层：与 textarea 同字体、同内边距、同换行规则，textarea 的文字透明后由它上色
    var highlightLayer = el('div', { class: 'hl-layer' });
    highlightLayer.setAttribute('aria-hidden', 'true');
    var textarea = el('textarea', {
      spellcheck: false, placeholder: ctx.t('editor.placeholder'),
      onSelect: function () { if (ctx.onCursorChange) ctx.onCursorChange(); },
      onKeyup: function () { if (ctx.onCursorChange) ctx.onCursorChange(); },
      onClick: function () { if (ctx.onCursorChange) ctx.onCursorChange(); },
      onInput: function () {
        if (applyingEdit) return;
        // 用户手打：记录「改动前」的状态，连续输入会在快照栈里合并成一步
        if (undoPlan) {
          undoPlan.record(lastState);
          lastState = snapshot();
        }
        refreshUndoButtons();
        ctx.onEditorInput();
        if (ctx.onCursorChange) ctx.onCursorChange();
        updateLineNumbers();
        renderPreviewSoon();
      },
      onKeydown: function (e) {
        // 输入法组合输入期间不拦截按键，避免打断中文候选词
        if (e.isComposing || e.keyCode === 229) return;
        var smart = ctx.settings.smartList !== false && SmartKeys;
        var pairOn = ctx.settings.autoCloseBrackets !== false && SmartKeys;
        var start = textarea.selectionStart;
        var end = textarea.selectionEnd;
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && smart) {
          var enterEdit = SmartKeys.enter(textarea.value, start, end, {
            tabSize: ctx.settings.tabSize, expandPairs: pairOn
          });
          if (enterEdit) { e.preventDefault(); applySmartEdit(enterEdit); return; }
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          if (smart && SmartKeys.shouldIndent(textarea.value, start, end)) {
            var indentEdit = e.shiftKey
              ? SmartKeys.outdent(textarea.value, start, end, { tabSize: ctx.settings.tabSize })
              : SmartKeys.indent(textarea.value, start, end, { tabSize: ctx.settings.tabSize });
            if (indentEdit) applySmartEdit(indentEdit);
            return;
          }
          if (e.shiftKey) { removeLeadingIndent(start); return; }
          insertText(' '.repeat(ctx.settings.tabSize || 2));
          afterSmartEdit();
          return;
        }
        if (pairOn) {
          var pairEdit = null;
          if (e.key === 'Backspace' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
            pairEdit = SmartKeys.backspacePair(textarea.value, start, end);
          } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
            pairEdit = SmartKeys.typePair(textarea.value, start, end, e.key, {});
          }
          if (pairEdit) { e.preventDefault(); applySmartEdit(pairEdit); return; }
        }
      },
      onPaste: function (e) { if (ctx.images) ctx.images.handlePaste(e); },
      onDrop: function (e) { if (ctx.images) ctx.images.handleDrop(e); },
      onScroll: function () {
        syncScroll();
        lineNumbers.scrollTop = textarea.scrollTop;
        syncHighlightScroll();
        scheduleOutlineFromSource();
      }
    });
    textarea.setAttribute('data-i18n-placeholder', 'editor.placeholder');
    var sourceWrap = el('div', { class: 'source-editor' }, [highlightLayer, textarea]);
    var preview = el('div', { class: 'markdown-body' });
    preview.addEventListener('scroll', function () {
      syncScrollFromPreview();
      syncOutlineFromPreview();
    });
    textarea.addEventListener('keyup', syncOutlineFromSource);
    textarea.addEventListener('click', syncOutlineFromSource);
    // 输入法组合期间切回纯文本显示，否则候选词落在透明文字的 textarea 里会看不见
    textarea.addEventListener('compositionstart', function () {
      highlightComposing = true;
      setOverlayVisible(false);
    });
    textarea.addEventListener('compositionend', function () { highlightComposing = false; scheduleHighlight(); });
    var panes = el('div', { class: 'panes' }, [
      el('div', { class: 'pane pane-source' }, [
        el('div', { class: 'pane-header' }, [
          UI.icon('code'), withI18n(el('span', { text: ctx.t('editor.edit') }), 'editor.edit')
        ]),
        el('div', { class: 'pane-body' }, [lineNumbers, sourceWrap])
      ]),
      el('div', { class: 'pane pane-preview' }, [
        el('div', { class: 'pane-header' }, [
          UI.icon('eye'), withI18n(el('span', { text: ctx.t('editor.preview') }), 'editor.preview')
        ]),
        preview
      ])
    ]);

    var titleBlock = el('div', { class: 'doc-title-block' }, [
      titleInput,
      el('div', { class: 'doc-subrow' }, [tagsWrap])
    ]);
    var modeSwitch = UI.segmented([
      { value: 'source', label: ctx.t('settings.editor.source'), i18n: 'settings.editor.source', icon: 'code' },
      { value: 'split', label: ctx.t('settings.editor.split'), i18n: 'settings.editor.split', icon: 'columns' },
      { value: 'preview', label: ctx.t('settings.editor.preview'), i18n: 'settings.editor.preview', icon: 'eye' }
    ], mode, function (value) { setMode(value); ctx.setSetting('defaultMode', value); });
    var wrapToggle = withI18n(UI.iconButton('wrap', {
      title: ctx.t('editor.wrapOn'),
      onClick: toggleWordWrap
    }), 'editor.wrapOn');
    wrapToggle.classList.add('editor-wrap-toggle');
    wrapToggle.setAttribute('aria-pressed', 'true');
    wrapToggle.setAttribute('aria-label', ctx.t('editor.wrapOn'));
    // 分栏同步滚动开关：只在分栏模式下显示，窄屏由 setMode 归到源码模式后自动隐藏
    var syncToggle = withI18n(UI.iconButton('sync', {
      title: ctx.t('editor.syncOn'),
      onClick: togglePreviewSync
    }), 'editor.syncOn');
    syncToggle.classList.add('editor-sync-toggle');
    syncToggle.setAttribute('aria-pressed', 'true');
    syncToggle.setAttribute('aria-label', ctx.t('editor.syncOn'));
    // 右侧工具收进一个分组：两个开关按钮彼此靠近，整体贴住视图切换
    var headTools = el('div', { class: 'editor-head-tools' }, [
      syncToggle,
      wrapToggle,
      el('div', { class: 'editor-view-switch' }, [modeSwitch])
    ]);
    var header = el('div', { class: 'doc-header editor-head-row' }, [
      titleBlock,
      headTools
    ]);

    var toolbar = el('div', { class: 'editor-toolbar' });
    toolbar.appendChild(buildToolbar());
    toolbar.appendChild(el('div', { class: 'editor-actions' }, [
      withI18n(UI.iconButton('save', { title: ctx.t('editor.saveLocal'), onClick: function () { ctx.saveActive(); } }), 'editor.saveLocal'),
      withI18n(UI.iconButton('history', { title: ctx.t('editor.history'), onClick: function () { if (active) ctx.showHistory(active.path); } }), 'editor.history'),
      withI18n(UI.iconButton('edit', { title: ctx.t('editor.rename'), onClick: function () { if (active) ctx.renameDoc(active.path); } }), 'editor.rename'),
      withI18n(UI.iconButton('trash', { title: ctx.t('editor.delete'), onClick: function () { if (active) ctx.deleteDoc(active.path); } }), 'editor.delete')
    ]));

    var empty = UI.empty('file', ctx.t('editor.untitled'), UI.button({
      label: ctx.t('explorer.newDoc'), variant: 'primary', onClick: function () { ctx.createDoc(''); }
    }));
    var root = el('div', { class: 'editor-shell' }, [empty, header, conflictBar, toolbar, panes, lineMeasure]);
    header.hidden = true;
    root.querySelector('.doc-title-input').hidden = true;
    tagsWrap.hidden = true;
    conflictBar.hidden = true;
    toolbar.hidden = true;
    panes.hidden = true;
    mounts.editor.innerHTML = '';
    mounts.editor.appendChild(root);

    var outlineTitle = el('div', { class: 'outline-header', text: ctx.t('outline.title') });
    outlineTitle.setAttribute('data-i18n', 'outline.title');
    var outlineList = el('div', { class: 'outline-list' });
    var outlineEmpty = el('div', { class: 'side-empty', text: ctx.t('outline.empty') });
    outlineEmpty.setAttribute('data-i18n', 'outline.empty');
    mounts.outline.classList.add('outline');
    mounts.outline.innerHTML = '';
    mounts.outline.appendChild(outlineTitle);
    mounts.outline.appendChild(outlineList);
    mounts.outline.appendChild(outlineEmpty);
    // 初始模式必须同步到 .panes 样式类；须等大纲节点就绪，否则 setMode 内的 renderPreview 会访问未初始化的变量
    setMode(mode);

    function withI18n(node, key) {
      node.setAttribute('data-i18n-title', key);
      return node;
    }
    function shortcutHint(id) {
      var Plan = App.ShortcutPlan;
      if (!Plan || !id) return '';
      var spec = Plan.resolve(ctx.settings)[id];
      return spec ? ' (' + Plan.format(spec) + ')' : '';
    }

    // 语言或快捷键设置变化后刷新按钮提示（标题里要带键位）
    function refreshToolbarHints() {
      toolbarButtons.forEach(function (item) {
        var title = ctx.t(item.i18nKey) + shortcutHint(item.command);
        item.btn.title = title;
        item.btn.setAttribute('aria-label', title);
      });
    }

    // 没有可撤销/可重做的步骤时按钮置灰，避免点了没反应的错觉
    function refreshUndoButtons() {
      var canUndo = !!(active && undoPlan && undoPlan.canUndo());
      var canRedo = !!(active && undoPlan && undoPlan.canRedo());
      if (toolbarUndoBtn) toolbarUndoBtn.disabled = !canUndo;
      if (toolbarRedoBtn) toolbarRedoBtn.disabled = !canRedo;
    }

    function buildToolbar() {
      var bar = el('div', { class: 'toolbar' });
      // 分组：撤销/重做 / 行内格式 / 插入与块级结构，右侧文档操作由 .editor-actions 承载
      // 第三项是命令 id，与快捷键共用同一套 COMMANDS；图片插入不是命令，直接给函数
      var groups = [
        [
          ['undo', 'editor.toolbar.undo', 'undo'],
          ['redo', 'editor.toolbar.redo', 'redo']
        ],
        [
          ['heading', 'editor.toolbar.heading', 'heading'],
          ['bold', 'editor.toolbar.bold', 'bold'],
          ['italic', 'editor.toolbar.italic', 'italic'],
          ['code', 'editor.toolbar.code', 'inlineCode'],
          ['link', 'editor.toolbar.link', 'link'],
          ['imagePlus', 'editor.toolbar.image', function () { if (ctx.images) ctx.images.pickFile(); }]
        ],
        [
          ['quote', 'editor.toolbar.quote', 'quote'],
          ['list', 'editor.toolbar.ul', 'ul'],
          ['listOrdered', 'editor.toolbar.ol', 'ol'],
          ['task', 'editor.toolbar.task', 'task'],
          ['table', 'editor.toolbar.table', 'table'],
          ['codeBlock', 'editor.toolbar.codeblock', 'codeBlock'],
          ['minus', 'editor.toolbar.hr', 'hr']
        ]
      ];
      groups.forEach(function (group) {
        var box = el('div', { class: 'toolbar-group' });
        group.forEach(function (item) {
          var command = typeof item[2] === 'string' ? item[2] : null;
          var btn = UI.iconButton(item[0], {
            title: ctx.t(item[1]),
            onClick: function () {
              if (!active) return;
              if (command) { runCommand(command); return; }
              item[2]();
              textarea.focus();
              ctx.onEditorInput();
              renderPreviewSoon();
            }
          });
          // 标题由 refreshToolbarHints 统一维护（需要拼接键位提示），不再挂 data-i18n-title
          toolbarButtons.push({ btn: btn, i18nKey: item[1], command: command });
          if (command === 'undo') toolbarUndoBtn = btn;
          else if (command === 'redo') toolbarRedoBtn = btn;
          box.appendChild(btn);
        });
        bar.appendChild(box);
      });
      refreshToolbarHints();
      refreshUndoButtons();
      return bar;
    }

    // 工具栏与快捷键共用同一套命令，避免两处实现漂移
    var COMMANDS = {
      heading: function () { prefixLine('## '); },
      bold: function () { wrap('**', '**', 'bold text'); },
      italic: function () { wrap('*', '*', 'italic text'); },
      inlineCode: function () { wrap('`', '`', 'code'); },
      link: function () { wrap('[', '](https://)', 'link text'); },
      quote: function () { prefixLine('> '); },
      ul: function () { prefixLine('- '); },
      ol: function () { prefixLine('1. '); },
      task: function () { prefixLine('- [ ] '); },
      table: function () { insertText('| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |'); },
      codeBlock: function () { insertText('```\n\n```'); },
      hr: function () { insertText('\n---\n'); },
      undo: function () { undo(); },
      redo: function () { redo(); }
    };

    function runCommand(id) {
      if (!active || !COMMANDS[id]) return false;
      COMMANDS[id]();
      textarea.focus();
      // 撤销/重做在 restoreUndoState 里已经刷新了行号、预览与脏标记，不用再重复一遍
      if (id !== 'undo' && id !== 'redo') {
        ctx.onEditorInput();
        renderPreviewSoon();
      }
      return true;
    }

    // 快捷键只在光标位于正文编辑框时生效，避免在标题栏/搜索框里误插 Markdown 片段
    function isFocused() {
      return !!(active && document.activeElement === textarea);
    }

    // ---- 语法高亮：透明文字的 textarea + 同排版的着色层 ----
    // 实测：2 万字符染色约 25ms、5 万字符约 68ms、20 万字符约 185ms、80 万近 640ms。
    // 两层是独立排版：滚到底部时高亮层的可滚动高度可能比 textarea 少一个横向滚动条的高度，
    // 高亮层提前触底 → 文字比选区偏下几像素。syncHighlightScroll 会实时对齐两者的可滚动高度。
    var HIGHLIGHT_FAST_CHARS = 20000;
    var HIGHLIGHT_FAST_LINES = 400;
    var HIGHLIGHT_SLOW_DELAY = 250;
    var HIGHLIGHT_HUGE_CHARS = 300000;
    var HIGHLIGHT_HUGE_LINES = 4000;
    var HIGHLIGHT_HUGE_DELAY = 500;
    // 当前文档规模由 updateLineNumbers 统一维护，调度高亮时不必重复数换行
    var docChars = 0;
    var docLines = 0;

    function highlightSlowDoc() {
      return docChars > HIGHLIGHT_FAST_CHARS || docLines > HIGHLIGHT_FAST_LINES;
    }

    function highlightHugeDoc() {
      return docChars > HIGHLIGHT_HUGE_CHARS || docLines > HIGHLIGHT_HUGE_LINES;
    }
    var highlightComposing = false;
    var highlightPending = false;
    var highlightTimer = null;

    function highlightEnabled() {
      return ctx.settings.syntaxHighlight !== false && !!(App.SyntaxPlan && App.SyntaxPlan.tokenize);
    }

    // 把两层的「可滚动距离」调成一致，滚到底部时文字和选区才不会错开。
    // 差值主要来自 textarea 的横向滚动条（占掉 clientHeight）和末尾空行的渲染差异。
    function alignOverlayMetrics() {
      var taMax = textarea.scrollHeight - textarea.clientHeight;
      var lyMax = highlightLayer.scrollHeight - highlightLayer.clientHeight;
      var delta = taMax - lyMax;
      if (Math.abs(delta) < 1) return;
      var style = highlightLayer.style;
      var current = parseFloat(style.paddingBottom);
      if (isNaN(current)) current = parseFloat(window.getComputedStyle(highlightLayer).paddingBottom) || 0;
      style.paddingBottom = Math.max(0, Math.round(current + delta)) + 'px';
    }

    function syncHighlightScroll() {
      // textarea 的竖向滚动条会占掉内容宽度，高亮层必须让出同样宽度才能保持折行一致
      var scrollbar = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
      var padRight = (parseFloat(window.getComputedStyle(textarea).paddingRight) || 0) + scrollbar;
      var current = parseFloat(highlightLayer.style.paddingRight) || 0;
      if (Math.abs(current - padRight) > 0.5) highlightLayer.style.paddingRight = padRight + 'px';
      var x = textarea.scrollLeft || 0;
      var y = textarea.scrollTop || 0;
      // 注意不能对整块高亮层做 translate：层本身移出去后 overflow 会把内容裁掉。
      // 层是固定的（inset:0），用 scrollTop/scrollLeft 滚它的内容，和 textarea 的滚动语义一致。
      if (highlightLayer.scrollTop !== y) highlightLayer.scrollTop = y;
      if (highlightLayer.scrollLeft !== x) highlightLayer.scrollLeft = x;
      if (root.classList.contains('syntax-on')) alignOverlayMetrics();
    }

    // 高亮层是「透明文字的 textarea + 上色层」，层跟不上文字时打字会看不见；
    // 大文档输入时先切回原生文字，停手后再补颜色。
    function setOverlayVisible(on) {
      root.classList.toggle('syntax-on', on);
      highlightLayer.style.visibility = on ? '' : 'hidden';
    }

    function paintHighlight() {
      if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
      highlightPending = false;
      if (!highlightEnabled()) {
        highlightLayer.innerHTML = '';
        setOverlayVisible(false);
        return;
      }
      var value = textarea.value;
      try {
        highlightLayer.innerHTML = App.SyntaxPlan.render(value, App.SyntaxPlan.tokenize(value)) + '\u200b';
      } catch (err) {
        highlightLayer.innerHTML = '';
      }
      setOverlayVisible(true);
      syncHighlightScroll();
    }

    // 小文档下一帧内合并重绘；大文档先显示原生文字，停手 250ms/500ms 后再上色
    function scheduleHighlight() {
      if (!highlightEnabled()) {
        if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
        highlightPending = false;
        highlightLayer.innerHTML = '';
        setOverlayVisible(false);
        return;
      }
      if (highlightComposing) return;
      if (highlightSlowDoc()) {
        // 关键：先把颜色交还 textarea，保证每个字立刻可见，着色层稍后再补
        setOverlayVisible(false);
        highlightPending = false;
        if (highlightTimer) clearTimeout(highlightTimer);
        highlightTimer = setTimeout(paintHighlight, highlightHugeDoc() ? HIGHLIGHT_HUGE_DELAY : HIGHLIGHT_SLOW_DELAY);
        return;
      }
      setOverlayVisible(true);
      if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
      if (highlightPending) return;
      highlightPending = true;
      requestAnimationFrame(paintHighlight);
    }

    function refreshHighlight() {
      if (!highlightEnabled()) {
        if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
        highlightPending = false;
        highlightLayer.innerHTML = '';
        setOverlayVisible(false);
        return;
      }
      // 超大文档染色一次要几百毫秒，先把原生文字给用户看，晚一点再上色
      if (highlightHugeDoc()) {
        setOverlayVisible(false);
        if (highlightTimer) clearTimeout(highlightTimer);
        highlightTimer = setTimeout(paintHighlight, HIGHLIGHT_HUGE_DELAY);
        return;
      }
      // 打开文档/改设置这类一次性动作直接染色，不用等下一帧
      paintHighlight();
    }

    function isWordWrapOn() {
      return ctx.settings.wordWrap !== false && textarea.wrap !== 'off' &&
        !root.classList.contains('no-word-wrap');
    }

    function currentLineHeight() {
      var cs = window.getComputedStyle(textarea);
      var lh = parseFloat(cs.lineHeight);
      if (!lh || isNaN(lh)) lh = (parseFloat(cs.fontSize) || 14) * 1.75;
      return lh;
    }

    // 同步测量层的排版参数，保证与 textarea 的可用文本宽度一致
    function applyMeasureStyle() {
      var cs = window.getComputedStyle(textarea);
      var paddingLeft = parseFloat(cs.paddingLeft) || 0;
      var paddingRight = parseFloat(cs.paddingRight) || 0;
      var style = lineMeasure.style;
      style.width = Math.max(40, Math.round(textarea.clientWidth - paddingLeft - paddingRight)) + 'px';
      style.fontFamily = cs.fontFamily;
      style.fontSize = cs.fontSize;
      style.fontWeight = cs.fontWeight;
      style.fontStyle = cs.fontStyle;
      style.letterSpacing = cs.letterSpacing;
      style.lineHeight = cs.lineHeight;
      style.tabSize = String(ctx.settings.tabSize || 2);
    }

    // 返回每个逻辑行占用的视觉行数
    function measureRows(lines) {
      applyMeasureStyle();
      var count = lines.length;
      var children = lineMeasure.children;
      while (children.length > count) lineMeasure.removeChild(lineMeasure.lastChild);
      while (children.length < count) lineMeasure.appendChild(document.createElement('div'));
      for (var i = 0; i < count; i++) {
        // 空行也需要一个行盒；零宽空格可让空行保持一行高度
        children[i].textContent = lines[i] === '' ? '\u200b' : lines[i];
      }
      var lh = currentLineHeight();
      var rows = new Array(count);
      for (var j = 0; j < count; j++) {
        var height = children[j].getBoundingClientRect().height || lh;
        rows[j] = Math.max(1, Math.round(height / lh - 0.001));
      }
      return rows;
    }

    // 大文档用单个文本节点渲染行号：十万行也只占 1 个 DOM 节点，避免逐行建节点卡死
    var LINE_TEXT_THRESHOLD = 1200;
    var lineNumbersMode = 'items';
    // 单文本节点模式上次渲染的行数：行数不变时跳过整个行号列的重写
    var renderedLineCount = -1;
    // 记录「no-word-wrap」是否由超大文档强制加上，避免覆盖用户在设置里的选择
    var forcedNoWrap = false;

    function renderLineNumbersText(count, lineHeight) {
      if (lineNumbersMode !== 'text') { lineNumbers.innerHTML = ''; lineNumbersMode = 'text'; }
      // 行数没变（只是在本行内打字）就不重写整个行号文本，避免几万行字符串反复生成
      if (renderedLineCount !== count) {
        var parts = new Array(count);
        for (var i = 0; i < count; i++) parts[i] = String(i + 1);
        lineNumbers.textContent = parts.join('\n');
        renderedLineCount = count;
      }
      var cs = window.getComputedStyle(textarea);
      lineNumbers.style.paddingTop = (parseFloat(cs.paddingTop) || 16) + 'px';
      lineNumbers.style.lineHeight = lineHeight + 'px';
    }

    function renderLineNumbers(rows, lineHeight) {
      if (lineNumbersMode !== 'items') { lineNumbers.innerHTML = ''; lineNumbersMode = 'items'; }
      renderedLineCount = -1;
      var count = rows.length;
      var nodes = lineNumbers.children;
      while (nodes.length > count) lineNumbers.removeChild(lineNumbers.lastChild);
      while (nodes.length < count) {
        var item = document.createElement('div');
        item.className = 'line-number';
        lineNumbers.appendChild(item);
      }
      for (var i = 0; i < count; i++) {
        var node = nodes[i];
        node.textContent = String(i + 1);
        node.style.height = (rows[i] * lineHeight) + 'px';
      }
      // 行号列与编辑区的顶部内边距保持一致，首行数字才对得齐
      var cs = window.getComputedStyle(textarea);
      lineNumbers.style.paddingTop = (parseFloat(cs.paddingTop) || 16) + 'px';
      lineNumbers.style.lineHeight = lineHeight + 'px';
    }

    function updateLineNumbers() {
      if (!active) return;
      var value = textarea.value;
      var lines = value.split('\n');
      // 规模缓存：语法高亮/预览调度都按它分级，避免每键重复数换行
      docChars = value.length;
      docLines = lines.length;
      scheduleHighlight();
      var lineHeight = currentLineHeight();
      // 超大文档：逐行测量与逐行建节点都会卡死，改为关闭软折行 + 单节点渲染行号
      var huge = lines.length > LINE_TEXT_THRESHOLD;
      if (huge) {
        if (!root.classList.contains('no-word-wrap')) {
          forcedNoWrap = true;
          root.classList.add('no-word-wrap');
          refreshWrapToggle();
        }
        renderLineNumbersText(lines.length, lineHeight);
        lineNumbers.scrollTop = textarea.scrollTop;
        return;
      }
      // 换回普通文档时，把「因过大而强制关闭」的折行状态还原
      if (forcedNoWrap) {
        forcedNoWrap = false;
        if (ctx.settings.wordWrap !== false) {
          root.classList.remove('no-word-wrap');
          refreshWrapToggle();
        }
      }
      var rows;
      if (isWordWrapOn()) {
        rows = measureRows(lines);
      } else {
        // 关闭折行时每个逻辑行恰好一行，可以跳过测量
        rows = new Array(lines.length);
        for (var i = 0; i < lines.length; i++) rows[i] = 1;
      }
      renderLineNumbers(rows, lineHeight);
      lineNumbers.scrollTop = textarea.scrollTop;
    }

    // 布局变化后的重排（设置、窗口缩放、视图切换等），限制在下一帧
    var lineNumbersPending = false;
    function refreshLineNumbers() {
      if (lineNumbersPending) return;
      lineNumbersPending = true;
      var run = function () {
        lineNumbersPending = false;
        updateLineNumbers();
        refreshWrapToggle();
      };
      if (window.requestAnimationFrame) window.requestAnimationFrame(run);
      else setTimeout(run, 16);
    }

    function refreshWrapToggle() {
      var on = isWordWrapOn();
      var key = on ? 'editor.wrapOn' : 'editor.wrapOff';
      // 超大文档会被强制关闭软折行，这里如实提示，而不是显示一个点了没反应的开关
      var forced = active && lineCount(textarea.value) > LINE_TEXT_THRESHOLD;
      wrapToggle.setAttribute('data-i18n-title', key);
      wrapToggle.title = forced ? ctx.t('editor.wrapTooLarge') : ctx.t(key);
      wrapToggle.setAttribute('aria-label', wrapToggle.title);
      wrapToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      wrapToggle.classList.toggle('active', on);
      wrapToggle.classList.toggle('disabled', !!forced);
    }

    // 同步滚动开关与设置里的「分栏同步滚动」共用同一个设置项
    function isPreviewSyncOn() {
      return ctx.settings.previewSyncScroll !== false;
    }

    function refreshSyncToggle() {
      var on = isPreviewSyncOn();
      var key = on ? 'editor.syncOn' : 'editor.syncOff';
      syncToggle.setAttribute('data-i18n-title', key);
      syncToggle.title = ctx.t(key);
      syncToggle.setAttribute('aria-label', syncToggle.title);
      syncToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      syncToggle.classList.toggle('active', on);
      // 只有分栏模式才有两份可滚动的面板，单栏模式隐藏开关
      syncToggle.hidden = mode !== 'split';
    }

    function togglePreviewSync() {
      ctx.setSetting('previewSyncScroll', !isPreviewSyncOn());
      refreshSyncToggle();
    }

    function lineCount(text) {
      var n = 1;
      for (var i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
      return n;
    }

    function toggleWordWrap() {
      // 超大文档强制关闭软折行，点开关没有意义，直接给出提示
      if (active && lineCount(textarea.value) > LINE_TEXT_THRESHOLD) {
        ctx.toast(ctx.t('editor.wrapTooLarge'));
        return;
      }
      // 与设置 → 编辑器里的「自动换行」共用同一个设置项
      ctx.setSetting('wordWrap', !isWordWrapOn());
      // 期望「点一下立刻生效」：同步重排一次（applySettings 里的下一帧重排仍会兜底）
      updateLineNumbers();
      refreshWrapToggle();
    }

    // 尺寸变化时重新分行：文本宽度变了，折行位置和行号高度都会变
    var lineNumbersTimer = null;
    function scheduleLineNumbers() {
      if (lineNumbersTimer) return;
      lineNumbersTimer = setTimeout(function () {
        lineNumbersTimer = null;
        updateLineNumbers();
      }, 80);
    }
    if (window.ResizeObserver) {
      try { new window.ResizeObserver(scheduleLineNumbers).observe(textarea); } catch (err) { /* 忽略 */ }
    }
    window.addEventListener('resize', scheduleLineNumbers);
    refreshWrapToggle();

    function setMode(value) {
      // 窄屏不允许分栏：即使设置里存的是 split，也只落到源码
      if (mobileQuery && mobileQuery.matches && value === 'split') value = 'source';
      mode = value;
      panes.classList.toggle('source-only', value === 'source');
      panes.classList.toggle('preview-only', value === 'preview');
      Array.prototype.forEach.call(modeSwitch.querySelectorAll('.seg'), function (node) {
        node.classList.toggle('active', node.dataset.value === value);
      });
      // 大纲来自正文 Markdown：大文档只扫标题行，普通文档照旧整篇渲染
      if (isBigDoc()) {
        renderOutlineOnly();
        if (value !== 'source') deferPreview();
      } else {
        renderPreview();
      }
      // 视图切换会改变源码区宽度（分栏/单栏），折行结果与行号高度需要重算
      refreshLineNumbers();
      refreshSyncToggle();
    }

    function open(doc) {
      active = doc;
      root.querySelector('.empty')?.remove?.();
      header.hidden = false;
      titleInput.hidden = false;
      tagsWrap.hidden = false;
      toolbar.hidden = false;
      panes.hidden = false;
      titleInput.value = doc.title || '';
      setTags(doc.tags || []);
      textarea.value = doc.body || '';
      // 显式把光标放回开头：赋值 value 后浏览器可能恢复上次光标或停在末尾，
      // 状态栏的行号应反映「刚打开文档在第 1 行」而不是残留位置。
      textarea.setSelectionRange(0, 0);
      textarea.scrollTop = 0;
      resetUndo();
      if (ctx.onCursorChange) ctx.onCursorChange();
      updateLineNumbers();
      refreshHighlight();
      lineNumbers.scrollTop = 0;
      setConflict(doc);
      updateDirty();
      activeOutlineId = null;
      activeOutlineIndex = -1;
      if (isBigDoc()) {
        renderOutlineOnly();
        // 分栏/预览模式下整篇渲染推迟到下一帧之后，打开大文档时界面先出来
        if (mode !== 'source') deferPreview();
      } else {
        renderPreview();
      }
    }

    function clear() {
      active = null;
      header.hidden = true;
      titleInput.hidden = true;
      tagsWrap.hidden = true;
        toolbar.hidden = true;
      panes.hidden = true;
      conflictBar.hidden = true;
      activeOutlineId = null;
      activeOutlineIndex = -1;
      outlineList.innerHTML = '';
      outlineEmpty.hidden = false;
      lastState = null;
      if (ctx.onCursorChange) ctx.onCursorChange();
      if (undoPlan) undoPlan.reset(null);
      refreshUndoButtons();
      if (!root.querySelector('.empty')) {
        root.insertBefore(UI.empty('file', ctx.t('editor.untitled')), header);
      }
    }

    function setConflict(doc) {
      var conflict = !!(doc && doc.conflict);
      conflictBar.hidden = !conflict;
      if (conflict) {
        var remote = doc.remote || {};
        conflictText.textContent = remote.deleted
          ? ctx.t('log.conflictRemoteDeleted', { path: doc.path })
          : (remote.message || ctx.t('editor.conflict') + ': ' + doc.path);
      }
    }

    function updateDirty() {
      // 保存状态统一由文件树/标签页的状态点表达，编辑器内不再显示单独徽标
    }

    // ---- 撤销/重做：快照栈，一次退一步（原生撤销栈会被 setRangeText 打断） ----
    function snapshot() {
      return { text: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd };
    }

    function resetUndo() {
      if (!undoPlan) return;
      lastState = snapshot();
      undoPlan.reset(lastState);
      refreshUndoButtons();
    }

    function syncUndoState() {
      lastState = active ? snapshot() : null;
      refreshUndoButtons();
    }

    // 程序化编辑（工具栏命令、智能键、缩进）前调用：强制单独成一步，不和相邻手打合并
    function markUndo() {
      if (!undoPlan || !active) return;
      undoPlan.record(lastState, { force: true });
    }

    function restoreUndoState(state) {
      if (!state) return;
      textarea.value = state.text;
      textarea.setSelectionRange(state.start, state.end);
      updateLineNumbers();
      refreshHighlight();
      lineNumbers.scrollTop = textarea.scrollTop;
      syncHighlightScroll();
      // 撤销/重做后的大文档同样先防抖，避免一次重绘冻住
      renderPreviewSoon();
      ctx.onEditorInput();
    }

    function undo() {
      if (!undoPlan || !active) return false;
      var target = undoPlan.undo(snapshot());
      if (!target) return false;
      restoreUndoState(target);
      syncUndoState();
      return true;
    }

    function redo() {
      if (!undoPlan || !active) return false;
      var target = undoPlan.redo(snapshot());
      if (!target) return false;
      restoreUndoState(target);
      syncUndoState();
      return true;
    }

    function getDraft() {
      return {
        title: titleInput.value.trim() || ctx.t('editor.untitled'),
        tags: tags.slice(),
        body: textarea.value
      };
    }

    function insertText(text, startOffset, endOffset) {
      var start = textarea.selectionStart;
      var end = textarea.selectionEnd;
      markUndo();
      // 优先 execCommand：浏览器的原生撤销栈也能记住这次插入；失败再退回 setRangeText
      if (document.activeElement !== textarea) textarea.focus();
      textarea.setSelectionRange(start, end);
      var applied = false;
      if (document.execCommand) {
        try {
          applyingEdit = true;
          applied = document.execCommand('insertText', false, text);
        } catch (err) {
          applied = false;
        }
        applyingEdit = false;
      }
      if (!applied) textarea.setRangeText(text, start, end, 'end');
      if (startOffset !== undefined) textarea.selectionStart = start + startOffset;
      if (endOffset !== undefined) textarea.selectionEnd = start + endOffset;
      updateLineNumbers();
      textarea.focus();
      syncUndoState();
    }

    // 智能编辑后统一刷新：行号、预览、脏标记
    function afterSmartEdit() {
      updateLineNumbers();
      renderPreview();
      ctx.onEditorInput();
    }

    // 应用 SmartKeys 返回的编辑描述；优先 execCommand 以保留撤销栈
    function applySmartEdit(edit) {
      if (!edit) return;
      var from = edit.from;
      var to = edit.to;
      var insert = edit.insert || '';
      if (from === to && !insert) {
        textarea.setSelectionRange(edit.selStart, edit.selEnd);
        return;
      }
      markUndo();
      var applied = false;
      textarea.focus();
      textarea.setSelectionRange(from, to);
      if (document.execCommand) {
        try {
          applyingEdit = true;
          applied = insert
            ? document.execCommand('insertText', false, insert)
            : document.execCommand('delete');
        } catch (err) {
          applied = false;
        }
        applyingEdit = false;
      }
      if (!applied) textarea.setRangeText(insert, from, to, 'end');
      textarea.setSelectionRange(edit.selStart, edit.selEnd);
      afterSmartEdit();
      syncUndoState();
    }

    // 普通行 Shift+Tab：删除光标前最多一个 tabSize 的行首缩进
    function removeLeadingIndent(pos) {
      var value = textarea.value;
      var lineStart = value.lastIndexOf('\n', pos - 1) + 1;
      var spaces = /[ \t]+$/.exec(value.slice(lineStart, pos));
      if (!spaces) return;
      var remove = Math.min(spaces[0].length, ctx.settings.tabSize || 2);
      applySmartEdit({
        from: pos - remove, to: pos, insert: '',
        selStart: pos - remove, selEnd: pos - remove
      });
    }

    function wrap(before, after, placeholder) {
      var start = textarea.selectionStart;
      var end = textarea.selectionEnd;
      var selected = textarea.value.slice(start, end) || placeholder;
      insertText(before + selected + after, before.length, before.length + selected.length);
    }

    function prefixLine(prefix) {
      var start = textarea.selectionStart;
      var lineStart = textarea.value.lastIndexOf('\n', start - 1) + 1;
      markUndo();
      textarea.setRangeText(prefix, lineStart, lineStart, 'end');
      updateLineNumbers();
      textarea.focus();
      syncUndoState();
    }

    // 双向同步：程序化设置 scrollTop 也会派发 scroll 事件。
    // 用「刚写进去的期望值」识别这种回声并忽略，比定时解锁更稳（不会来回弹）。
    var echoScroll = null;
    // goto 跳转后的短暂锁定窗口：阻止预览区双向同步把 textarea 滚回去
    var scrollLockUntil = 0;
    function scrollOtherTo(target, top) {
      target.scrollTop = Math.max(0, top);
      // 浏览器会按可滚动范围钳制，读回来才是真实落点
      var stamp = { el: target, top: target.scrollTop };
      echoScroll = stamp;
      setTimeout(function () {
        if (echoScroll === stamp) echoScroll = null;
      }, 150);
    }

    // 这次 scroll 事件是不是我们自己写进去那次造成的？
    function isEchoScroll(target) {
      if (!echoScroll || echoScroll.el !== target) return false;
      if (Math.abs(target.scrollTop - echoScroll.top) > 1) return false;
      echoScroll = null;
      return true;
    }

    function syncScroll() {
      if (mode !== 'split' || !isPreviewSyncOn()) return;
      if (Date.now() < scrollLockUntil) return;
      if (isEchoScroll(textarea)) return;
      var max = textarea.scrollHeight - textarea.clientHeight;
      if (max <= 0) return;
      var previewMax = preview.scrollHeight - preview.clientHeight;
      if (previewMax <= 0) return;
      scrollOtherTo(preview, (textarea.scrollTop / max) * previewMax);
    }

    // 预览方向反过来带动源码（IDEA 式双向联动）
    function syncScrollFromPreview() {
      if (mode !== 'split' || !isPreviewSyncOn()) return;
      if (Date.now() < scrollLockUntil) return;
      if (isEchoScroll(preview)) return;
      var max = preview.scrollHeight - preview.clientHeight;
      if (max <= 0) return;
      var textMax = textarea.scrollHeight - textarea.clientHeight;
      if (textMax <= 0) return;
      scrollOtherTo(textarea, (preview.scrollTop / max) * textMax);
      // 行号与高亮层跟随源码滚动，避免只有文字在动
      lineNumbers.scrollTop = textarea.scrollTop;
      syncHighlightScroll();
    }

    // 大文档预览：实测 20 万字符整篇渲染约 1.1s，不能每次按键都跑。
    // 策略：源码模式只刷新轻量大纲；切到分栏/预览时才真正渲染；编辑时停止输入 1 秒再渲染。
    var PREVIEW_DEBOUNCE = 400;
    var PREVIEW_DEBOUNCE_BIG = 1000;
    var BIG_DOC_CHARS = 60000;
    var previewTimer = null;
    var previewDeferTimer = null;

    function isBigDoc() {
      return !!active && (docChars > BIG_DOC_CHARS || docLines > 2000);
    }

    // 切视图/打开文档时把整篇渲染推迟到下一帧之后，先让界面画出来再算
    function deferPreview() {
      if (previewDeferTimer) clearTimeout(previewDeferTimer);
      previewDeferTimer = setTimeout(function () {
        previewDeferTimer = null;
        if (active) renderPreview();
      }, 50);
    }

    function renderPreviewSoon() {
      if (!active) return;
      if (!isBigDoc()) { renderPreview(); return; }
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(function () {
        previewTimer = null;
        // 源码模式下预览区不可见，只需要更新大纲
        if (mode === 'source') renderOutlineOnly();
        else renderPreview();
      }, PREVIEW_DEBOUNCE_BIG);
    }

    // 大文档源码模式的大纲刷新：只扫标题行，不生成 HTML
    function renderOutlineOnly() {
      if (!active) { outlineList.innerHTML = ''; outlineEmpty.hidden = false; return; }
      var toc = Markdown.outline ? Markdown.outline(textarea.value) : [];
      renderOutline(toc);
      syncOutlineFromSource();
    }

    function renderPreview() {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      if (previewDeferTimer) { clearTimeout(previewDeferTimer); previewDeferTimer = null; }
      if (!active) { outlineList.innerHTML = ''; outlineEmpty.hidden = false; return; }
      // 大文档的源码模式完全跳过整篇渲染，否则每次改字都要付出 1 秒级代价
      if (mode === 'source' && isBigDoc()) { renderOutlineOnly(); return; }
      var result = Markdown.render(textarea.value);
      // 大纲始终由正文 Markdown 生成；源码模式只跳过预览区域渲染
      if (mode !== 'source') {
        preview.innerHTML = result.html || '<p class="muted">' + ctx.t('editor.placeholder') + '</p>';
        hydrateImages();
      }
      renderOutline(result.toc);
      syncOutlineFromPreview();
      syncOutlineFromSource();
    }

    function resolveAsset(src) {
      var value = String(src || '');
      while (value.indexOf('../') === 0) value = value.slice(3);
      if (value.indexOf('./') === 0) value = value.slice(2);
      return value;
    }

    function hydrateImages() {
      Array.prototype.forEach.call(preview.querySelectorAll('img'), function (img) {
        var src = img.getAttribute('src') || '';
        if (!/(^|\/)assets\//.test(src) && src.indexOf('../') !== 0) return;
        var path = resolveAsset(src);
        if (assetCache[path] !== undefined) {
          if (assetCache[path]) img.src = assetCache[path];
          return;
        }
        assetCache[path] = null;
        ctx.getAssetDataUrl(path).then(function (url) {
          assetCache[path] = url;
          if (url) img.src = url;
        });
      });
    }

    function renderOutline(toc) {
      outlineList.innerHTML = '';
      outlineEmpty.hidden = toc.length > 0;
      toc.forEach(function (item, index) {
        var node = el('button', {
          type: 'button', class: 'outline-item lv' + Math.min(item.level, 6), text: item.text,
          dataset: { id: item.id, index: index },
          onClick: function () { jumpToHeading(item, index); }
        });
        outlineList.appendChild(node);
      });
      applyActiveOutline();
    }

    function applyActiveOutline() {
      Array.prototype.forEach.call(outlineList.querySelectorAll('.outline-item'), function (node) {
        var isActive = activeOutlineId
          ? node.dataset.id === activeOutlineId
          : Number(node.dataset.index) === activeOutlineIndex;
        node.classList.toggle('active', isActive);
      });
    }

    function headingLineAt(index) {
      var count = 0;
      var lines = textarea.value.split('\n');
      for (var i = 0; i < lines.length; i++) {
        if (!/^(#{1,6})\s+/.test(lines[i])) continue;
        if (count === index) return i;
        count++;
      }
      return -1;
    }

    function jumpToHeading(item, index) {
      activeOutlineId = item.id;
      activeOutlineIndex = index;
      applyActiveOutline();
      var target = mode !== 'source' ? preview.querySelector('[id="' + item.id + '"]') : null;
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      var line = headingLineAt(index);
      if (line < 0) return;
      var lines = textarea.value.split('\n');
      var pos = 0;
      for (var i = 0; i < line; i++) pos += lines[i].length + 1;
      textarea.focus();
      textarea.setSelectionRange(pos, pos + lines[line].length);
      // 折行开启时按视觉行数累计偏移，否则直接按行高计算
      var lineHeight = currentLineHeight();
      var offset = 0;
      if (isWordWrapOn()) {
        var rows = measureRows(lines);
        for (var k = 0; k < line && k < rows.length; k++) offset += rows[k] * lineHeight;
      } else {
        offset = line * lineHeight;
      }
      textarea.scrollTop = Math.max(0, offset - textarea.clientHeight / 2);
      lineNumbers.scrollTop = textarea.scrollTop;
      syncOutlineFromSource();
    }

    function syncOutlineFromPreview() {
      if (!active || mode === 'source') return;
      var headings = preview.querySelectorAll('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]');
      if (!headings.length) return;
      var previewTop = preview.getBoundingClientRect().top;
      var best = null;
      Array.prototype.forEach.call(headings, function (node) {
        var top = node.getBoundingClientRect().top - previewTop + preview.scrollTop;
        if (top <= preview.scrollTop + 48) best = node;
      });
      if (!best) best = headings[0];
      activeOutlineId = best.id;
      activeOutlineIndex = -1;
      applyActiveOutline();
    }

    // 滚动时每帧最多同步一次大纲：直接同步会在一次滚动事件里反复切分全文
    var outlineSourcePending = false;
    function scheduleOutlineFromSource() {
      if (outlineSourcePending) return;
      outlineSourcePending = true;
      requestAnimationFrame(function () {
        outlineSourcePending = false;
        syncOutlineFromSource();
      });
    }

    function syncOutlineFromSource() {
      if (!active || mode !== 'source') return;
      var value = textarea.value;
      var lines = value.split('\n');
      // 直接数光标前的换行，避免为前缀再复制一整份字符串
      var selection = Math.min(textarea.selectionStart, value.length);
      var line = 0;
      for (var c = 0; c < selection; c++) {
        if (value.charCodeAt(c) === 10) line++;
      }
      var count = -1;
      var bestIndex = -1;
      for (var i = 0; i <= line && i < lines.length; i++) {
        if (!/^(#{1,6})\s+/.test(lines[i])) continue;
        count++;
        bestIndex = count;
      }
      if (bestIndex < 0) return;
      var node = outlineList.querySelectorAll('.outline-item')[bestIndex];
      activeOutlineIndex = bestIndex;
      activeOutlineId = node ? node.dataset.id : null;
      applyActiveOutline();
    }

    function clearAssetCache() { assetCache = {}; }

    /** 当前光标位置：{line, col}，均从 1 开始 */
    function getCursor() {
      var value = textarea.value;
      var pos = Math.min(textarea.selectionStart == null ? 0 : textarea.selectionStart, value.length);
      var line = 1, lastBreak = -1;
      for (var i = 0; i < pos; i++) {
        if (value.charAt(i) === '\n') { line++; lastBreak = i; }
      }
      return { line: line, col: pos - lastBreak };
    }

    /** 跳到指定行/列（从 1 开始），列缺省为 1 */
    function goto(line, col) {
      var value = textarea.value;
      var lines = value.split('\n');
      var targetLine = Math.max(1, Math.min(lines.length, Math.floor(Number(line) || 1)));
      var targetCol = Math.max(1, Math.min(lines[targetLine - 1].length + 1, Math.floor(Number(col) || 1)));
      var offset = 0;
      for (var i = 0; i < targetLine - 1; i++) offset += lines[i].length + 1;
      offset += targetCol - 1;
      textarea.focus();
      textarea.setSelectionRange(offset, offset);
      if (ctx.onCursorChange) ctx.onCursorChange();
      // 目标行居中显示：按「视觉行」累计偏移，软换行时一个逻辑行可能占多行，
      // 不能用 logicalLine * lineHeight 估算，否则跳到远处会越跳越偏。
      var lineHeight = currentLineHeight();
      var wrapOn = isWordWrapOn();
      var rows = wrapOn ? measureRows(lines) : null;
      var visualOffset = 0;
      if (wrapOn) {
        for (var r = 0; r < targetLine - 1 && r < rows.length; r++) visualOffset += rows[r] * lineHeight;
      } else {
        visualOffset = (targetLine - 1) * lineHeight;
      }
      var rowHeight = wrapOn ? ((rows[targetLine - 1] || 1) * lineHeight) : lineHeight;
      var targetScroll = Math.max(0, visualOffset + rowHeight / 2 - textarea.clientHeight / 2);
      // 浏览器会在 setSelectionRange 后异步把光标滚入视口，可能覆盖下面的定位；
      // 用 rAF 延后一帧再居中，并在这段窗口内锁住预览区的反向滚动同步。
      scrollLockUntil = Date.now() + 300;
      function center() {
        textarea.scrollTop = targetScroll;
        lineNumbers.scrollTop = textarea.scrollTop;
        syncHighlightScroll();
      }
      center();
      if (window.requestAnimationFrame) window.requestAnimationFrame(center);
    }

    /** 当前正文统计：行数 / 字符数 / 字数 */
    function getStats() {
      var value = textarea.value || '';
      var lines = value.split('\n').length;
      var chars = value.length;
      // 中文逐字算，英文按空白分词，数字串算一个词
      var words = (value.match(/[\u4e00-\u9fa5]|[A-Za-z0-9_]+/g) || []).length;
      return { lines: lines, chars: chars, words: words };
    }

    return {
      getCursor: getCursor, goto: goto, getStats: getStats,
      root: root,
      open: open,
      clear: clear,
      getDraft: getDraft,
      setMode: setMode,
      mode: function () { return mode; },
      insertText: insertText,
      runCommand: runCommand,
      isFocused: isFocused,
      undo: undo,
      redo: redo,
      refreshHighlight: refreshHighlight,
      refreshToolbarHints: refreshToolbarHints,
      refreshSyncToggle: refreshSyncToggle,
      focus: function () { textarea.focus(); },
      renderPreview: renderPreview,
      refreshLineNumbers: refreshLineNumbers,
      setConflict: setConflict,
      updateDirty: updateDirty,
      clearAssetCache: clearAssetCache,
      textarea: textarea,
      titleInput: titleInput,
      tagsInput: tagsInput
    };
  }

  Features.Editor = { create: create };
})(window);
