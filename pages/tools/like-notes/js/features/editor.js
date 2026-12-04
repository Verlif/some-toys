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
    var textarea = el('textarea', {
      spellcheck: false, placeholder: ctx.t('editor.placeholder'),
      onInput: function () { if (applyingEdit) return; ctx.onEditorInput(); updateLineNumbers(); renderPreviewSoon(); },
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
        syncOutlineFromSource();
      }
    });
    textarea.setAttribute('data-i18n-placeholder', 'editor.placeholder');
    var preview = el('div', { class: 'markdown-body' });
    preview.addEventListener('scroll', syncOutlineFromPreview);
    textarea.addEventListener('keyup', syncOutlineFromSource);
    textarea.addEventListener('click', syncOutlineFromSource);
    var panes = el('div', { class: 'panes' }, [
      el('div', { class: 'pane pane-source' }, [
        el('div', { class: 'pane-header' }, [
          UI.icon('code'), withI18n(el('span', { text: ctx.t('editor.edit') }), 'editor.edit')
        ]),
        el('div', { class: 'pane-body' }, [lineNumbers, textarea])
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
    var header = el('div', { class: 'doc-header editor-head-row' }, [
      titleBlock,
      wrapToggle,
      el('div', { class: 'editor-view-switch' }, [modeSwitch])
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
    function buildToolbar() {
      var bar = el('div', { class: 'toolbar' });
      // 分组：行内格式 / 插入与块级结构，右侧文档操作由 .editor-actions 承载
      var groups = [
        [
          ['heading', 'editor.toolbar.heading', function () { prefixLine('## '); }],
          ['bold', 'editor.toolbar.bold', function () { wrap('**', '**', 'bold text'); }],
          ['italic', 'editor.toolbar.italic', function () { wrap('*', '*', 'italic text'); }],
          ['code', 'editor.toolbar.code', function () { wrap('`', '`', 'code'); }],
          ['link', 'editor.toolbar.link', function () { wrap('[', '](https://)', 'link text'); }],
          ['imagePlus', 'editor.toolbar.image', function () { if (ctx.images) ctx.images.pickFile(); }]
        ],
        [
          ['quote', 'editor.toolbar.quote', function () { prefixLine('> '); }],
          ['list', 'editor.toolbar.ul', function () { prefixLine('- '); }],
          ['listOrdered', 'editor.toolbar.ol', function () { prefixLine('1. '); }],
          ['task', 'editor.toolbar.task', function () { prefixLine('- [ ] '); }],
          ['table', 'editor.toolbar.table', function () { insertText('| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |'); }],
          ['codeBlock', 'editor.toolbar.codeblock', function () { insertText('```js\n\n```'); }],
          ['minus', 'editor.toolbar.hr', function () { insertText('\n---\n'); }]
        ]
      ];
      groups.forEach(function (group) {
        var box = el('div', { class: 'toolbar-group' });
        group.forEach(function (item) {
          var btn = UI.iconButton(item[0], {
            title: ctx.t(item[1]),
            onClick: function () { if (!active) return; item[2](); textarea.focus(); ctx.onEditorInput(); renderPreview(); }
          });
          btn.setAttribute('data-i18n-title', item[1]);
          box.appendChild(btn);
        });
        bar.appendChild(box);
      });
      return bar;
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
    // 记录「no-word-wrap」是否由超大文档强制加上，避免覆盖用户在设置里的选择
    var forcedNoWrap = false;

    function renderLineNumbersText(count, lineHeight) {
      if (lineNumbersMode !== 'text') { lineNumbers.innerHTML = ''; lineNumbersMode = 'text'; }
      var parts = new Array(count);
      for (var i = 0; i < count; i++) parts[i] = String(i + 1);
      lineNumbers.textContent = parts.join('\n');
      var cs = window.getComputedStyle(textarea);
      lineNumbers.style.paddingTop = (parseFloat(cs.paddingTop) || 16) + 'px';
      lineNumbers.style.lineHeight = lineHeight + 'px';
    }

    function renderLineNumbers(rows, lineHeight) {
      if (lineNumbersMode !== 'items') { lineNumbers.innerHTML = ''; lineNumbersMode = 'items'; }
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
      var lines = textarea.value.split('\n');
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
      // 大纲来自正文 Markdown，纯源码模式同样需要生成与刷新
      renderPreview();
      // 视图切换会改变源码区宽度（分栏/单栏），折行结果与行号高度需要重算
      refreshLineNumbers();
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
      updateLineNumbers();
      lineNumbers.scrollTop = 0;
      setConflict(doc);
      updateDirty();
      activeOutlineId = null;
      activeOutlineIndex = -1;
      renderPreview();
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
      textarea.setRangeText(text, start, end, 'end');
      if (startOffset !== undefined) textarea.selectionStart = start + startOffset;
      if (endOffset !== undefined) textarea.selectionEnd = start + endOffset;
      updateLineNumbers();
      textarea.focus();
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
      textarea.setRangeText(prefix, lineStart, lineStart, 'end');
      updateLineNumbers();
      textarea.focus();
    }

    function syncScroll() {
      if (mode !== 'split' || ctx.settings.previewSyncScroll === false) return;
      var max = textarea.scrollHeight - textarea.clientHeight;
      if (max <= 0) return;
      var ratio = textarea.scrollTop / max;
      preview.scrollTop = ratio * (preview.scrollHeight - preview.clientHeight);
    }

    // 超大文档的预览渲染代价很高：输入时先防抖，避免每次按键都重排整篇
    var PREVIEW_DEBOUNCE = 400;
    var previewTimer = null;
    function renderPreviewSoon() {
      if (lineCount(textarea.value) <= LINE_TEXT_THRESHOLD) { renderPreview(); return; }
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(function () {
        previewTimer = null;
        renderPreview();
      }, PREVIEW_DEBOUNCE);
    }

    function renderPreview() {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      if (!active) { outlineList.innerHTML = ''; outlineEmpty.hidden = false; return; }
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

    function syncOutlineFromSource() {
      if (!active || mode !== 'source') return;
      var line = textarea.value.slice(0, textarea.selectionStart).split('\n').length - 1;
      var lines = textarea.value.split('\n');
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

    return {
      root: root,
      open: open,
      clear: clear,
      getDraft: getDraft,
      setMode: setMode,
      mode: function () { return mode; },
      insertText: insertText,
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
