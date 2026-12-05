/* 撤销/重做：编辑器的快照栈。
 * 为什么不用浏览器原生撤销栈：工具栏命令与缩进走 textarea.setRangeText()，
 * 这条路不进原生撤销栈，还会把原有的撤销链打断（一用工具栏 Ctrl+Z 就失效）。
 * 这里自己记录「改动前」的文本与光标，一次撤销退一步，重做可反向恢复。 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  var DEFAULT_LIMIT = 100;                 // 最多保留 100 步
  var DEFAULT_MAX_CHARS = 4 * 1024 * 1024; // 快照总字符封顶，防止超大文档吃光内存
  var DEFAULT_COALESCE_MS = 500;           // 连续输入合并成一步的时间窗

  function cloneState(state) {
    if (!state) return null;
    var text = String(state.text == null ? '' : state.text);
    var start = state.start == null ? 0 : Number(state.start) || 0;
    var end = state.end == null ? start : Number(state.end) || 0;
    if (start < 0) start = 0;
    if (end < 0) end = 0;
    if (start > text.length) start = text.length;
    if (end > text.length) end = text.length;
    return { text: text, start: start, end: end };
  }

  function create(options) {
    options = options || {};
    var limit = options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;
    var maxChars = options.maxChars > 0 ? options.maxChars : DEFAULT_MAX_CHARS;
    var coalesceMs = options.coalesceMs >= 0 ? options.coalesceMs : DEFAULT_COALESCE_MS;

    var undoStack = [];
    var redoStack = [];
    var totalChars = 0;
    var lastAt = 0;

    function trim() {
      while (undoStack.length && (undoStack.length > limit || totalChars > maxChars)) {
        totalChars -= undoStack.shift().text.length;
      }
    }

    function push(state) {
      undoStack.push(state);
      totalChars += state.text.length;
      trim();
    }

    /** 清空全部记录，并把当前状态作为新的起点 */
    function reset(state) {
      undoStack = [];
      redoStack = [];
      totalChars = 0;
      lastAt = 0;
      return cloneState(state);
    }

    /**
     * 记录一步「改动前」的状态。
     * @param {object} state  改动发生前的 {text,start,end}
     * @param {object} opts   {force:true 强制单独成步；now: 当前时间戳（测试注入）}
     * @returns {boolean} 是否真的入栈
     */
    function record(state, opts) {
      var prev = cloneState(state);
      if (!prev) return false;
      opts = opts || {};
      var now = opts.now == null ? Date.now() : Number(opts.now) || 0;
      // 连续输入合并：同一个时间窗内只保留窗口开始前的那一份状态
      if (!opts.force && lastAt && now - lastAt < coalesceMs) {
        lastAt = now;
        return false;
      }
      // 与栈顶完全相同的快照没有意义（比如只剩光标移动）
      var top = undoStack[undoStack.length - 1];
      if (top && top.text === prev.text && top.start === prev.start && top.end === prev.end) {
        lastAt = now;
        return false;
      }
      push(prev);
      redoStack = [];
      lastAt = now;
      return true;
    }

    /** 撤销：传入当前状态，返回要恢复到的状态；没有可撤销步骤时返回 null */
    function undo(current) {
      if (!undoStack.length) return null;
      var target = undoStack.pop();
      totalChars -= target.text.length;
      var snapshot = cloneState(current);
      if (snapshot) redoStack.push(snapshot);
      lastAt = 0;
      return target;
    }

    /** 重做：传入当前状态，返回要恢复到的状态；没有可重做步骤时返回 null */
    function redo(current) {
      if (!redoStack.length) return null;
      var target = redoStack.pop();
      var snapshot = cloneState(current);
      if (snapshot) push(snapshot);
      lastAt = 0;
      return target;
    }

    /** 新编辑发生后，重做栈必须失效（浏览器语义一致） */
    function dropRedo() {
      redoStack = [];
    }

    return {
      reset: reset,
      record: record,
      undo: undo,
      redo: redo,
      dropRedo: dropRedo,
      canUndo: function () { return undoStack.length > 0; },
      canRedo: function () { return redoStack.length > 0; },
      size: function () { return undoStack.length; },
      redoSize: function () { return redoStack.length; }
    };
  }

  App.UndoPlan = { create: create };
})(window);
