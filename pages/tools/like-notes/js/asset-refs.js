/* 资源引用统计：把文档正文里的图片/链接地址解析成仓库相对路径，再按资产聚合
 *
 * 文档里的地址是相对当前文档的（如 ../assets/x.png），所以必须结合文档路径解析；
 * 只认仓库内路径，data: / http(s): / // 这类外链一律忽略。
 */
(function (window) {
  'use strict';

  var App = window.App = window.App || {};

  var MD_LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'(][\s\S]*?)?\)/g;
  var HTML_ATTR = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

  /** 取出正文里所有可能是资源地址的字符串（markdown 链接 + HTML src/href） */
  function extractTargets(body) {
    var text = String(body || '');
    var targets = [];
    var match;
    MD_LINK.lastIndex = 0;
    while ((match = MD_LINK.exec(text))) targets.push(match[1]);
    HTML_ATTR.lastIndex = 0;
    while ((match = HTML_ATTR.exec(text))) targets.push(match[1] !== undefined ? match[1] : match[2]);
    return targets;
  }

  /** 把地址解析成仓库相对路径；外链、空值、越出仓库根的一律返回 '' */
  function resolveTarget(docPath, raw) {
    if (raw === null || raw === undefined) return '';
    var value = String(raw).trim();
    if (!value) return '';
    value = value.replace(/\\/g, '/');
    value = value.split('#')[0].split('?')[0];
    if (!value) return '';
    // data: / http: / https: / mailto: / // 开头都是外部资源
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return '';
    try { value = decodeURIComponent(value); } catch (e) { /* 保留原样 */ }
    var segments = [];
    if (value.charAt(0) !== '/') {
      var dir = String(docPath || '').split('/');
      dir.pop(); // 去掉文件名，只留所在目录
      dir.forEach(function (part) { if (part) segments.push(part); });
    }
    var escaped = false;
    value.split('/').forEach(function (part) {
      if (!part || part === '.') return;
      if (part === '..') {
        if (segments.length) segments.pop();
        else escaped = true; // 已经越过仓库根
        return;
      }
      segments.push(part);
    });
    if (escaped && !segments.length) return '';
    return segments.join('/');
  }

  /**
   * 统计每个资产的引用情况。
   * @param {Array<{path: string, body: string}>} docs
   * @param {Array<string>} assetPaths
   * @returns {Object<string, {count: number, docs: Object<string, number>}>}
   */
  function collect(docs, assetPaths) {
    var usage = {};
    var known = {};
    (assetPaths || []).forEach(function (path) {
      usage[path] = { count: 0, docs: {} };
      known[path] = true;
    });
    (docs || []).forEach(function (doc) {
      if (!doc) return;
      extractTargets(doc.body).forEach(function (raw) {
        var path = resolveTarget(doc.path, raw);
        if (!path || !known[path]) return;
        usage[path].count++;
        usage[path].docs[doc.path] = (usage[path].docs[doc.path] || 0) + 1;
      });
    });
    return usage;
  }

  /** 字节数转可读大小，列表里用 */
  function formatBytes(value) {
    var bytes = Number(value) || 0;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  App.AssetRefs = { extractTargets: extractTargets, resolveTarget: resolveTarget, collect: collect, formatBytes: formatBytes };
})(window);
