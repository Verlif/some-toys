/* 目录树的行拍平与窗口计算（纯函数，便于单测）
 *
 * 侧边栏在万级文件时不能把整棵树建成 DOM：这里把嵌套树按「文件夹行 + 文件行」
 * 拍平成一维数组（折叠的文件夹跳过其子树），再由 visibleRange 按滚动位置算出
 * 当前只需要渲染的行区间。
 */
(function (window) {
  'use strict';

  var App = window.App = window.App || {};

  function byPath(a, b) {
    return a.path.localeCompare(b.path);
  }

  /**
   * 把 buildTree() 产出的嵌套树拍平成行。
   * @param {object} tree 根节点 { children: {name: node}, files: [] }
   * @param {object} collapsed 已折叠的文件夹路径集合 { 'a/b': true }
   * @returns {Array<{key, kind, path, depth, node?, file?}>}
   */
  function flatten(tree, collapsed) {
    var rows = [];
    var folded = collapsed || {};
    if (!tree) return rows;
    function walk(node, depth) {
      Object.keys(node.children || {}).sort(function (a, b) { return a.localeCompare(b); }).forEach(function (name) {
        var child = node.children[name];
        rows.push({ key: 'f:' + child.path, kind: 'folder', path: child.path, depth: depth, node: child });
        if (!folded[child.path]) walk(child, depth + 1);
      });
      (node.files || []).slice().sort(byPath).forEach(function (file) {
        rows.push({
          key: (file.asset ? 'a:' : 'd:') + file.path,
          kind: file.asset ? 'asset' : 'doc',
          path: file.path,
          depth: depth,
          file: file
        });
      });
    }
    walk(tree, 0);
    return rows;
  }

  /** 平铺列表（搜索结果）也复用同一套窗口渲染 */
  function rowsFromFiles(files) {
    return (files || []).map(function (file) {
      return {
        key: (file.asset ? 'a:' : 'd:') + file.path,
        kind: file.asset ? 'asset' : 'doc',
        path: file.path,
        depth: 0,
        file: file
      };
    });
  }

  /**
   * 按滚动位置算需要渲染的行区间 [start, end)。
   * 行高必须固定，否则窗口边界会和真实布局漂移。
   */
  function visibleRange(scrollTop, viewportHeight, rowHeight, count, overscan) {
    if (!count || !rowHeight) return { start: 0, end: 0 };
    var pad = overscan || 0;
    var first = Math.floor(Math.max(0, scrollTop || 0) / rowHeight);
    var visible = Math.ceil((viewportHeight || rowHeight) / rowHeight) + 1;
    var start = Math.max(0, first - pad);
    if (start >= count) start = count - 1; // 滚动超出末尾时钳到最后一个可见行
    var end = Math.min(count, first + visible + pad);
    if (end <= start) end = Math.min(count, start + 1);
    return { start: start, end: end };
  }

  App.TreePlan = { flatten: flatten, rowsFromFiles: rowsFromFiles, visibleRange: visibleRange };
})(window);
