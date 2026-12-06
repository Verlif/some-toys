/* 文件资源管理器：目录树、标签筛选、搜索、拖拽移动与右键菜单 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};
  var Features = App.Features = App.Features || {};
  var UI = App.UI;
  var el = UI.el;

  function create(ctx, mount) {
    // bodyHits: 路径 -> { snippet }，只存命中的摘要，正文不常驻内存
    // collapsed: 已折叠的文件夹路径。以前靠 .tree-children.hidden 记状态，拍平渲染后必须单独存
    var state = { query: '', bodyHits: {}, searchToken: 0, searchCache: [], collapsed: {} };
    // 虚拟滚动：只渲染视口内的行。行高必须固定，否则窗口边界会和真实布局漂移
    var view = { rows: [], rowH: 30, start: -1, end: -1 };
    var ROW_H = 30;
    var ROW_H_SNIPPET = 44; // 搜索摘要要占两行
    var OVERSCAN = 8;
    var searchTimer = null;
    var SEARCH_DEBOUNCE = 180;
    var SEARCH_CACHE_LIMIT = 6;
    var SEARCH_PROGRESS_STEP = 200;
    var SEARCH_RENDER_INTERVAL = 400;
    var searchInput = UI.input({
      placeholder: ctx.t('explorer.searchPlaceholder'),
      onInput: function (e) {
        var value = e.target.value.trim().toLowerCase();
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          searchTimer = null;
          state.query = value;
          if (!value) {
            state.searchToken++; // 清空关键字时取消还跑着的正文扫描
            state.bodyHits = {};
            hideProgress();
          }
          renderTree();
          if (value) searchBodies(value);
        }, SEARCH_DEBOUNCE);
      }
    });
    searchInput.setAttribute('data-i18n-placeholder', 'explorer.searchPlaceholder');
    var treeHost = el('div', { class: 'tree' });
    // 从操作系统拖入文件：落在文件夹上进入该文件夹，落在空白处进入根目录，落在文件上进入同级目录
    treeHost.addEventListener('dragover', function (e) {
      if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    });
    treeHost.addEventListener('drop', function (e) {
      handleFilesDrop(e, '');
    });
    var progressLine = el('div', { class: 'search-progress', hidden: true });
    var heading = el('h2', { text: ctx.t('explorer.title') });
    heading.setAttribute('data-i18n', 'explorer.title');
    var header = el('div', { class: 'sidebar-header' }, [
      el('div', { class: 'sidebar-heading' }, [
        heading,
        el('div', { class: 'sidebar-tools' }, [
          withI18n(UI.iconButton('filePlus', { small: true, title: ctx.t('explorer.newDoc'), onClick: function () { ctx.createDoc(''); } }), 'explorer.newDoc'),
          withI18n(UI.iconButton('folderPlus', { small: true, title: ctx.t('explorer.newFolder'), onClick: function () { ctx.createFolder(''); } }), 'explorer.newFolder'),
          withI18n(UI.iconButton('download', { small: true, title: ctx.t('explorer.exportAll'), onClick: function () { ctx.exportAll(); } }), 'explorer.exportAll'),
          withI18n(UI.iconButton('upload', { small: true, title: ctx.t('explorer.importAll'), onClick: function () { ctx.importAll(); } }), 'explorer.importAll'),
          withI18n(UI.iconButton('refresh', { small: true, title: ctx.t('header.sync'), onClick: function () { ctx.syncNow(); } }), 'header.sync')
        ])
      ]),
      el('div', { class: 'sidebar-search' }, [UI.icon('search'), searchInput]),
      progressLine
    ]);
    var root = el('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: '0' } }, [
      header,
      el('div', { class: 'sidebar-scroll' }, [treeHost])
    ]);
    mount.innerHTML = '';
    mount.appendChild(root);

    // 滚动时只换窗口里的那几十行；用 rAF 合并同一帧内的多次滚动事件
    var scroller = root.querySelector('.sidebar-scroll');
    var rafId = 0;
    function scheduleWindow() {
      if (rafId) return;
      var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
      rafId = raf(function () { rafId = 0; renderWindow(); });
    }
    if (scroller) scroller.addEventListener('scroll', scheduleWindow, { passive: true });
    window.addEventListener('resize', scheduleWindow);
    // 侧边栏宽度/高度变化（移动端展开、窗口缩放）后要按新视口重算窗口
    if (scroller && typeof window.ResizeObserver === 'function') {
      new window.ResizeObserver(function () { scheduleWindow(); }).observe(scroller);
    }

    function withI18n(node, key) {
      node.setAttribute('data-i18n-title', key);
      return node;
    }

    function basename(path) {
      // 文件树以真实文件名为准（含 .md），编辑器标题只用于标签页与正文展示
      return String(path).split('/').pop();
    }

    function hasFiles(e) {
      return !!(e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0);
    }

    // 拖入文件夹时递归读取目录项，给每个文件标记相对路径以保留原有层级
    function collectDroppedFiles(e) {
      var items = e.dataTransfer && e.dataTransfer.items ? Array.prototype.slice.call(e.dataTransfer.items) : [];
      var entries = items.map(function (item) {
        return item && item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      }).filter(Boolean);
      if (!entries.length) {
        return Promise.resolve(Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []).map(function (file) {
          file.__dropPath = file.webkitRelativePath || file.name || 'file';
          return file;
        }));
      }
      var files = [];
      function walk(entry, prefix) {
        return new Promise(function (resolve) {
          if (entry.isFile) {
            entry.file(function (file) {
              file.__dropPath = prefix + (file.name || entry.name || 'file');
              files.push(file);
              resolve();
            }, function () { resolve(); });
          } else if (entry.isDirectory) {
            var reader = entry.createReader();
            function readBatch() {
              reader.readEntries(function (batch) {
                if (!batch.length) { resolve(); return; }
                Promise.all(batch.map(function (child) { return walk(child, prefix + entry.name + '/'); }))
                  .then(function () { readBatch(); }, function () { resolve(); });
              }, function () { resolve(); });
            }
            readBatch();
          } else {
            resolve();
          }
        });
      }
      return Promise.all(entries.map(function (entry) { return walk(entry, ''); })).then(function () { return files; });
    }

    function handleFilesDrop(e, target) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      collectDroppedFiles(e).then(function (files) {
        if (files.length) ctx.uploadFiles(files, target, true);
      });
    }

    function dirname(path) {
      var i = String(path).lastIndexOf('/');
      return i < 0 ? '' : path.slice(0, i);
    }

    function matches(doc) {
      if (!state.query) return true;
      // 正文不常驻内存：先只匹配元数据，命中不了的再看全文搜索的结果表
      if (state.bodyHits[doc.path]) return true;
      var hay = [doc.title, doc.path, (doc.tags || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(state.query) >= 0;
    }

    // 全文搜索：标题/标签先在内存里即时命中，正文再流式分片扫描；
    // 扫到一半就把已有结果画出来，用户改关键字时立刻放弃旧扫描。
    function searchBodies(query) {
      var token = ++state.searchToken;
      var storage = ctx.storage;
      var cached = cachedHits(query);
      if (cached) {
        state.bodyHits = cached;
        hideProgress();
        renderTree();
        return;
      }
      if (!storage || !storage.scan) return;
      var hits = {};
      var scanned = 0;
      var lastDraw = 0;
      state.bodyHits = hits;
      showProgress(0);
      storage.scan('docBodies', function (record) {
        if (token !== state.searchToken) return false; // 关键字变了，剩下的不用再读
        scanned++;
        var body = String(record.body || '');
        if (body.toLowerCase().indexOf(query) >= 0) hits[record.path] = { snippet: snippetOf(body, query) };
        if (scanned % SEARCH_PROGRESS_STEP === 0) {
          var now = Date.now();
          if (now - lastDraw >= SEARCH_RENDER_INTERVAL) {
            lastDraw = now;
            showProgress(scanned);
            renderTree();
          }
        }
        return true;
      }).then(function () {
        // 用户又改了关键字：丢弃这次的结果，避免旧结果覆盖新搜索
        if (token !== state.searchToken || state.query !== query) return;
        state.bodyHits = hits;
        rememberHits(query, hits);
        hideProgress();
        renderTree();
      }).catch(function () {
        if (token === state.searchToken) hideProgress();
      });
    }

    function snippetOf(body, query) {
      var plan = App.SearchPlan;
      return plan && plan.makeSnippet ? plan.makeSnippet(body, query, 90) : '';
    }

    function showProgress(count) {
      progressLine.hidden = false;
      progressLine.textContent = ctx.t('explorer.searching', { count: count });
    }

    function hideProgress() {
      progressLine.hidden = true;
      progressLine.textContent = '';
    }

    function cachedHits(query) {
      for (var i = 0; i < state.searchCache.length; i++) {
        if (state.searchCache[i].query === query) return state.searchCache[i].hits;
      }
      return null;
    }

    function rememberHits(query, hits) {
      state.searchCache = state.searchCache.filter(function (entry) { return entry.query !== query; });
      state.searchCache.unshift({ query: query, hits: hits });
      if (state.searchCache.length > SEARCH_CACHE_LIMIT) state.searchCache.length = SEARCH_CACHE_LIMIT;
    }

    function buildTree() {
      var assets = (ctx.assets ? ctx.assets() : []).filter(matches);
      var docs = ctx.store.list().filter(matches);
      var folderSet = {};
      (ctx.folders || []).forEach(function (path) { folderSet[path] = true; });
      docs.concat(assets).forEach(function (file) {
        var parts = String(file.path).split('/');
        parts.pop();
        var prefix = '';
        parts.forEach(function (part) {
          prefix = prefix ? prefix + '/' + part : part;
          folderSet[prefix] = true;
        });
      });
      var rootNode = { name: '', path: '', children: {}, files: [] };
      Object.keys(folderSet).sort().forEach(function (path) {
        var node = rootNode;
        path.split('/').forEach(function (part) {
          if (!node.children[part]) node.children[part] = { name: part, path: (node.path ? node.path + '/' : '') + part, children: {}, files: [] };
          node = node.children[part];
        });
      });
      docs.forEach(function (doc) {
        var node = rootNode;
        var parts = String(doc.path).split('/');
        parts.pop();
        parts.forEach(function (part) { node = node.children[part] || node; });
        node.files.push(doc);
      });
      assets.forEach(function (asset) {
        var node = rootNode;
        var parts = String(asset.path).split('/');
        parts.pop();
        parts.forEach(function (part) { node = node.children[part] || node; });
        node.files.push({ path: asset.path, asset: true, mime: asset.mime });
      });
      return rootNode;
    }

    function renderTree() {
      var assets = (ctx.assets ? ctx.assets() : []).map(function (a) {
        return { path: a.path, asset: true, mime: a.mime };
      }).filter(matches);
      var docs = ctx.store.list().filter(matches);
      var files = docs.concat(assets);
      var hasFolders = (ctx.folders || []).length > 0;
      if (!files.length && (state.query || !hasFolders)) {
        view.rows = [];
        treeHost.innerHTML = '';
        treeHost.style.height = '';
        treeHost.appendChild(UI.empty('search', state.query ? ctx.t('explorer.noMatch') : ctx.t('explorer.empty')));
        return;
      }
      // 搜索时平铺命中结果，平时按折叠状态拍平整棵树；两种都把行交给窗口渲染
      if (state.query) {
        files.sort(function (a, b) { return a.path.localeCompare(b.path); });
        view.rows = App.TreePlan.rowsFromFiles(files);
      } else {
        view.rows = App.TreePlan.flatten(buildTree(), state.collapsed);
      }
      view.rowH = state.query ? ROW_H_SNIPPET : ROW_H;
      view.start = -1;
      view.end = -1;
      treeHost.style.height = (view.rows.length * view.rowH) + 'px';
      renderWindow(true);
      // 首次渲染时容器可能还没完成布局（clientHeight 为 0），下一轮按真实高度再算一次窗口
      setTimeout(function () { renderWindow(); }, 0);
    }

    // 只把 [start, end) 这些行插进 DOM：绝对定位 + 行号算 top，行高固定所以不会漂
    function renderWindow(force) {
      if (!view.rows.length) return; // 空状态提示由 renderTree 负责，别被滚动事件清掉
      var range = App.TreePlan.visibleRange(
        scroller ? scroller.scrollTop : 0,
        scroller ? scroller.clientHeight : 0,
        view.rowH,
        view.rows.length,
        OVERSCAN
      );
      if (!force && range.start === view.start && range.end === view.end) return;
      view.start = range.start;
      view.end = range.end;
      // 清空期间容器高度会短暂归零，浏览器可能把 scrollTop 钳到 0，重画完要放回去
      var keepScroll = scroller ? scroller.scrollTop : 0;
      treeHost.innerHTML = '';
      for (var i = range.start; i < range.end; i++) {
        var row = view.rows[i];
        var item = row.kind === 'folder' ? folderRow(row) : (row.kind === 'asset' ? assetNode(row.file) : docNode(row.file));
        item.style.position = 'absolute';
        item.style.left = '0';
        item.style.right = '0';
        item.style.top = (i * view.rowH) + 'px';
        item.style.height = view.rowH + 'px';
        // 行内缩进与 CSS 的 --tree-indent（14px）保持一致，引导线才能与箭头对齐
        item.style.paddingLeft = (7 + row.depth * 14) + 'px';
        // 层级指引线按深度递给 CSS（::before 画竖线），让文件夹归属一眼可见
        item.style.setProperty('--depth', row.depth);
        treeHost.appendChild(item);
      }
      if (scroller && scroller.scrollTop !== keepScroll) scroller.scrollTop = keepScroll;
    }

    function folderRow(row) {
      var node = row.node;
      var folded = !!state.collapsed[node.path];
      var toggle = el('span', { class: 'tree-toggle', text: folded ? '▸' : '▾' });
      var item = el('div', { class: 'tree-item', dataset: { path: node.path, type: 'folder' } }, [
        toggle, UI.icon('folder'), el('span', { class: 'tree-label', text: node.name }),
        folderMeta(node),
        el('span', { class: 'tree-actions' }, [
          UI.iconButton('more', { small: true, title: ctx.t('common.rename'), onClick: function (e) { e.stopPropagation(); folderMenu(e, node); } })
        ])
      ]);
      item.addEventListener('click', function () {
        if (state.collapsed[node.path]) delete state.collapsed[node.path];
        else state.collapsed[node.path] = true;
        renderTree();
      });
      item.addEventListener('contextmenu', function (e) { e.preventDefault(); folderMenu(e, node); });
      item.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (hasFiles(e)) e.dataTransfer.dropEffect = 'copy';
        item.classList.add('drop-target');
      });
      item.addEventListener('dragleave', function () { item.classList.remove('drop-target'); });
      item.addEventListener('drop', function (e) {
        e.preventDefault();
        e.stopPropagation();
        item.classList.remove('drop-target');
        if (hasFiles(e)) {
          handleFilesDrop(e, node.path);
          return;
        }
        var path = e.dataTransfer.getData('text/plain');
        if (path && path.indexOf(node.path + '/') !== 0) ctx.moveDoc(path, node.path + '/' + path.split('/').pop());
      });
      return item;
    }

    function folderMeta(node) {
      var meta = el('span', { class: 'tree-meta' });
      // 只统计直接子项：子文件夹数量 + 直属文件数量，不递归，且为 0 时不显示
      var folderCount = Object.keys(node.children).length;
      var fileCount = node.files.length;
      if (folderCount) {
        var f = el('span', { class: 'tree-meta-item', title: ctx.t('explorer.folderCount') });
        f.appendChild(UI.icon('folder'));
        f.appendChild(el('span', { text: String(folderCount) }));
        meta.appendChild(f);
      }
      if (fileCount) {
        var d = el('span', { class: 'tree-meta-item', title: ctx.t('explorer.fileCount') });
        d.appendChild(UI.icon('file'));
        d.appendChild(el('span', { text: String(fileCount) }));
        meta.appendChild(d);
      }
      return meta;
    }

    function nameStatusClass(doc) {
      var status = ctx.docStatus ? ctx.docStatus(doc.path) : 'synced';
      if (status === 'dirty') return ' doc-name-dirty';
      // 关闭自动同步（或离线）时，已保存待同步不需要特殊颜色
      if (status === 'pending' && ctx.settings.autoSync !== false && !(ctx.offline && ctx.offline())) return ' doc-name-pending';
      return '';
    }

    function docNode(doc) {
      var label = el('span', { class: 'tree-label' + nameStatusClass(doc), text: basename(doc.path) });
      if (doc.conflict) label.appendChild(UI.badge(ctx.t('editor.conflict'), 'warn'));
      var text = el('div', { class: 'tree-text' }, [label]);
      var hit = state.query ? state.bodyHits[doc.path] : null;
      if (hit && hit.snippet) text.appendChild(el('span', { class: 'tree-snippet', text: hit.snippet }));
      var item = el('div', {
        class: 'tree-item' + (ctx.activePath && ctx.activePath() === doc.path ? ' active' : ''),
        dataset: { path: doc.path, type: 'doc' }, draggable: true,
        onClick: function () { ctx.openDoc(doc.path); },
        onContextmenu: function (e) { e.preventDefault(); docMenu(e, doc); },
        onDragstart: function (e) { e.dataTransfer.setData('text/plain', doc.path); e.dataTransfer.effectAllowed = 'move'; }
      }, [
        UI.icon('file'), text,
        el('span', { class: 'tree-actions' }, [
          UI.iconButton('more', { small: true, title: ctx.t('common.rename'), onClick: function (e) { e.stopPropagation(); docMenu(e, doc); } })
        ])
      ]);
      item.addEventListener('dragover', function (e) {
        if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
      });
      item.addEventListener('drop', function (e) {
        if (!hasFiles(e)) return;
        handleFilesDrop(e, dirname(doc.path));
      });
      return item;
    }

    function assetNode(asset) {
      var name = basename(asset.path);
      var image = /^image\//.test(asset.mime || '') || /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);
      var item = el('div', {
        class: 'tree-item asset-item',
        dataset: { path: asset.path, type: 'asset' },
        onClick: function () { ctx.previewAsset(asset.path); },
        onContextmenu: function (e) { e.preventDefault(); assetMenu(e, asset); }
      }, [
        UI.icon(image ? 'image' : 'file'),
        el('span', { class: 'tree-label', text: name }),
        el('span', { class: 'tree-actions' }, [
          UI.iconButton('more', { small: true, title: ctx.t('explorer.previewAsset'), onClick: function (e) { e.stopPropagation(); assetMenu(e, asset); } })
        ])
      ]);
      item.addEventListener('dragover', function (e) {
        if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
      });
      item.addEventListener('drop', function (e) {
        if (!hasFiles(e)) return;
        handleFilesDrop(e, dirname(asset.path));
      });
      return item;
    }

    function folderMenu(e, node) {
      UI.menu([
        { label: ctx.t('explorer.newDoc'), iconName: 'filePlus', i18n: 'explorer.newDoc', onSelect: function () { ctx.createDoc(node.path); } },
        { label: ctx.t('explorer.newFolder'), iconName: 'folderPlus', i18n: 'explorer.newFolder', onSelect: function () { ctx.createFolder(node.path); } },
        { label: ctx.t('explorer.renameFolder'), iconName: 'edit', i18n: 'explorer.renameFolder', onSelect: function () { ctx.renameFolder(node.path); } },
        { separator: true },
        { label: ctx.t('explorer.exportFolder'), iconName: 'download', i18n: 'explorer.exportFolder', onSelect: function () { ctx.exportFolder(node.path); } },
        { label: ctx.t('explorer.importFolder'), iconName: 'upload', i18n: 'explorer.importFolder', onSelect: function () { ctx.importFolder(node.path); } },
        { separator: true },
        { label: ctx.t('explorer.deleteFolder'), iconName: 'trash', danger: true, i18n: 'explorer.deleteFolder', onSelect: function () { ctx.deleteFolder(node.path); } }
      ], e.clientX, e.clientY);
    }

    function docMenu(e, doc) {
      UI.menu([
        { label: ctx.t('editor.rename'), iconName: 'edit', i18n: 'editor.rename', onSelect: function () { ctx.renameDoc(doc.path); } },
        { label: ctx.t('explorer.move'), iconName: 'folder', i18n: 'explorer.move', onSelect: function () { ctx.moveDocPrompt(doc.path); } },
        { label: ctx.t('editor.history'), iconName: 'history', i18n: 'editor.history', onSelect: function () { ctx.showHistory(doc.path); } },
        { label: ctx.t('explorer.downloadDoc'), iconName: 'download', i18n: 'explorer.downloadDoc', onSelect: function () { ctx.downloadDoc(doc.path); } },
        { separator: true },
        { label: ctx.t('explorer.delete'), iconName: 'trash', danger: true, i18n: 'explorer.delete', onSelect: function () { ctx.deleteDoc(doc.path); } }
      ], e.clientX, e.clientY);
    }

    function assetMenu(e, asset) {
      UI.menu([
        { label: ctx.t('explorer.previewAsset'), iconName: 'eye', i18n: 'explorer.previewAsset', onSelect: function () { ctx.previewAsset(asset.path); } },
        { label: ctx.t('explorer.downloadAsset'), iconName: 'download', i18n: 'explorer.downloadAsset', onSelect: function () { ctx.downloadAsset(asset.path); } },
        { label: ctx.t('explorer.deleteAsset'), iconName: 'trash', danger: true, i18n: 'explorer.deleteAsset', onSelect: function () { ctx.deleteAsset(asset.path); } }
      ], e.clientX, e.clientY);
    }

    function refresh() {
      // 折叠状态已存在 state.collapsed 里，这里只需要保住滚动位置
      var scrollTop = scroller ? scroller.scrollTop : 0;
      renderTree();
      if (scroller) scroller.scrollTop = scrollTop;
    }
    refresh();

    return {
      root: root,
      refresh: refresh,
      focusSearch: function () { searchInput.focus(); },
      setQuery: function (value) { state.query = String(value || '').toLowerCase(); searchInput.value = value || ''; renderTree(); }
    };
  }

  Features.Explorer = { create: create };
})(window);
