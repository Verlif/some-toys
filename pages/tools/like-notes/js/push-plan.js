/* 推送计划：批量切分与冲突判定。纯函数、不碰 DOM 与网络，便于单独验证 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  var hasOwn = Object.prototype.hasOwnProperty;

  /** 按 size 切分，最后一批可以不足 size；size 非法时整批作为一批 */
  function chunk(list, size) {
    var out = [];
    if (!list || !list.length) return out;
    var step = Math.floor(Number(size));
    if (!isFinite(step) || step <= 0) {
      out.push(list.slice());
      return out;
    }
    for (var i = 0; i < list.length; i += step) out.push(list.slice(i, i + step));
    return out;
  }

  /**
   * 判定哪些待推项必须先走冲突流程。
   * items: [{ path, op, doc: { sha } }]
   * shas:  远端路径 → blob sha 的映射（键相对 rootDir）
   * 规则：
   *   - 远端没有该路径、本地也没有 sha → 全新文件，直接推
   *   - 远端 sha 与本地 sha 相同 → 正常推送
   *   - 其余情况（含远端已删、远端被改、远端新建同路径）→ 冲突
   */
  function classifyConflicts(items, shas) {
    var conflicts = [];
    (items || []).forEach(function (item) {
      if (!item || !item.path) return;
      var doc = item.doc || {};
      var localSha = doc.sha || null;
      var known = shas && hasOwn.call(shas, item.path);
      if (!known) {
        // 远端状态未知：本地有 sha 说明我们改过它，保守按冲突处理
        if (localSha) conflicts.push(item);
        return;
      }
      var remoteSha = shas[item.path] || null;
      if (!remoteSha && !localSha) return;
      if (remoteSha === localSha) return;
      conflicts.push(item);
    });
    return conflicts;
  }

  App.PushPlan = {
    chunk: chunk,
    classifyConflicts: classifyConflicts
  };
})(window);
