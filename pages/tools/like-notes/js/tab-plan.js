/* 标签页排序与数量上限的纯函数（便于单测）
 *
 * 约定：
 *   - order: 路径数组，表示标签的显示顺序（固定栏和非固定栏共用一份顺序）
 *   - pinned: 已固定的路径集合（数组）
 *   - meta:   { [path]: { lastOpened: <毫秒时间戳> } }
 *   - limit(pinnedCount, unpinnedCount): 裁剪后保留的路径集合
 */
(function (window) {
  'use strict';

  var App = window.App = window.App || {};

  function indexOf(list, path) {
    return list.indexOf(path);
  }

  /**
   * 按数量上限裁剪标签。
   * 分别统计固定 / 非固定，超出时淘汰「最后打开时间」最早且非活动的标签。
   * @returns {{kept: string[], removed: string[]}}
   */
  function enforceLimits(order, pinned, meta, limits, activePath) {
    var pinnedSet = pinned || [];
    var maxPinned = Math.max(0, Number(limits && limits.pinned) || 0);
    var maxUnpinned = Math.max(0, Number(limits && limits.unpinned) || 0);
    var info = {};
    order.forEach(function (path) {
      info[path] = {
        pinned: pinnedSet.indexOf(path) >= 0,
        last: (meta && meta[path] && Number(meta[path].lastOpened)) || 0
      };
    });
    var removed = [];
    function evict(type, max) {
      var group = order.filter(function (p) {
        return info[p] && info[p].pinned === type && removed.indexOf(p) < 0;
      });
      if (group.length <= max) return;
      // 候选按最后打开时间升序；活动标签、无 meta 的标签放最后淘汰
      group.sort(function (a, b) {
        var aa = info[a], bb = info[b];
        if (a === activePath) return 1;
        if (b === activePath) return -1;
        if (aa.last === 0 && bb.last !== 0) return 1;
        if (bb.last === 0 && aa.last !== 0) return -1;
        return aa.last - bb.last;
      });
      var count = group.length - max;
      for (var i = 0; i < count; i++) removed.push(group[i]);
    }
    evict(true, maxPinned);
    evict(false, maxUnpinned);
    var kept = order.filter(function (p) { return removed.indexOf(p) < 0; });
    return { kept: kept, removed: removed };
  }

  /**
   * 把 path 从 oldIndex 移到 target 相对位置（before=true 插到 target 前，否则后）。
   * 返回新的顺序数组；path 不在 order 中时先追加。
   */
  function reorder(order, path, target, before) {
    var next = order.slice();
    var from = next.indexOf(path);
    if (from < 0) return next.concat([path]); // 新标签追加到末尾
    next.splice(from, 1);
    var at = target ? next.indexOf(target) : -1;
    if (at < 0) return next.concat([path]);
    next.splice(before ? at : at + 1, 0, path);
    return next;
  }

  /** 在 order 中删除路径 */
  function remove(order, paths) {
    var set = paths || [];
    return order.filter(function (p) { return set.indexOf(p) < 0; });
  }

  App.TabPlan = {
    enforceLimits: enforceLimits,
    reorder: reorder,
    remove: remove
  };
})(window);
