/* 日期时间格式化：把各种来源的提交时间统一成 YYYY-MM-DD HH:mm:ss（本地时区）
 *
 * 兼容输入：
 *   - Date 对象
 *   - 数字 / 数字字符串（Unix 时间戳：秒或毫秒，自动识别）
 *   - ISO 8601 字符串（带 Z、带时区偏移、不带时区）
 *   - 常见变体：2026/1/2 3:04:05、2026-01-02 3:04、2026年1月2日 03:04:05
 * 解析失败时原样返回输入字符串，避免显示空白。
 */
(function (global) {
  'use strict';

  var App = global.App = global.App || {};

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /** 从各类输入解析出 Date；失败返回 null */
  function parseDate(value) {
    if (value == null || value === '') return null;
    if (value instanceof Date) return isNaN(value.getTime()) ? null : value;

    // 纯数字（或纯数字字符串）：按时间戳处理，自动识别秒 / 毫秒
    if (typeof value === 'number' || (typeof value === 'string' && /^\d{10,13}$/.test(value.trim()))) {
      var num = Number(value);
      if (!isFinite(num)) return null;
      // 10 位是秒，13 位是毫秒；11-12 位按毫秒（少见）
      var ms = num < 1e11 ? num * 1000 : num;
      var d = new Date(ms);
      return isNaN(d.getTime()) ? null : d;
    }

    if (typeof value !== 'string') return null;
    var s = value.trim();
    if (!s) return null;

    // 中文 / 斜杠格式先归一成 Date 能可靠解析的形式：
    //   2026/1/2 3:04:05 → 本地时间 2026-01-02 03:04:05
    //   2026年1月2日 03:04:05 → 本地时间
    // 注意：ISO 字符串（带 Z 或 ±hh:mm 时区）必须交给 new Date 解析以保留时区语义，
    // 因此这里只匹配「斜杠 / 中文」且末尾没有时区标记的格式。
    var m = s.match(/^(\d{4})[\/年](\d{1,2})[\/月](\d{1,2})日?[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
    if (m) {
      var year = +m[1], month = +m[2], day = +m[3];
      var hour = +m[4], minute = +m[5], second = m[6] ? +m[6] : 0;
      var local = new Date(year, month - 1, day, hour, minute, second);
      if (!isNaN(local.getTime())) return local;
    }

    // ISO 8601 / 其他 Date 可解析格式（含 Z 或 ±hh:mm 时区）
    var parsed = new Date(s);
    return isNaN(parsed.getTime()) ? null : parsed;
  }

  /**
   * 格式化为 YYYY-MM-DD HH:mm:ss（本地时区，24 小时制）。
   * 无法解析时返回原输入的字符串形式。
   */
  function formatDateTime(value) {
    var d = parseDate(value);
    if (!d) return value == null ? '' : String(value);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  App.DateTime = { parseDate: parseDate, format: formatDateTime };
})(typeof window !== 'undefined' ? window : globalThis);
