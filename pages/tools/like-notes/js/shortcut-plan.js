/* 快捷键：键位规范化 / 事件匹配 / 平台化展示。
 * 存进设置的键位统一写成 'mod+alt+shift+<key>' 形式：
 *   mod 在 Windows/Linux 上是 Ctrl，在 macOS 上是 ⌘（两者互不区分，方便跨平台同步配置）。
 * 绑定的空字符串表示这个动作不设置快捷键（即用户主动关闭）。 */
(function (global) {
  'use strict';
  var App = global.App = global.App || {};

  // 所有可绑定动作：id 与编辑器命令、全局动作一一对应
  var DEFS = [
    { id: 'save', i18n: 'shortcut.save', scope: 'global', def: 'mod+s' },
    { id: 'palette', i18n: 'shortcut.palette', scope: 'global', def: 'mod+shift+p' },
    { id: 'toggleMode', i18n: 'shortcut.toggleMode', scope: 'global', def: 'mod+shift+m' },
    { id: 'undo', i18n: 'shortcut.undo', scope: 'editor', def: 'mod+z' },
    { id: 'redo', i18n: 'shortcut.redo', scope: 'editor', def: 'mod+shift+z' },
    { id: 'bold', i18n: 'shortcut.bold', scope: 'editor', def: 'mod+b' },
    { id: 'italic', i18n: 'shortcut.italic', scope: 'editor', def: 'mod+i' },
    { id: 'inlineCode', i18n: 'shortcut.inlineCode', scope: 'editor', def: 'mod+e' },
    { id: 'codeBlock', i18n: 'shortcut.codeBlock', scope: 'editor', def: 'mod+shift+e' },
    { id: 'link', i18n: 'shortcut.link', scope: 'editor', def: 'mod+shift+k' },
    { id: 'heading', i18n: 'shortcut.heading', scope: 'editor', def: 'mod+shift+h' },
    { id: 'quote', i18n: 'shortcut.quote', scope: 'editor', def: 'mod+shift+q' },
    { id: 'ul', i18n: 'shortcut.ul', scope: 'editor', def: 'mod+shift+8' },
    { id: 'ol', i18n: 'shortcut.ol', scope: 'editor', def: 'mod+shift+7' },
    { id: 'task', i18n: 'shortcut.task', scope: 'editor', def: 'mod+shift+9' },
    { id: 'table', i18n: 'shortcut.table', scope: 'editor', def: 'mod+shift+t' },
    { id: 'hr', i18n: 'shortcut.hr', scope: 'editor', def: 'mod+shift+-' }
  ];

  var DEF_MAP = {};
  DEFS.forEach(function (def) { DEF_MAP[def.id] = def; });

  // e.code → 规范化键名；用物理键位可以避开 macOS 上 Option+字母 产生特殊字符的问题
  var CODE_KEYS = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
    Period: '.', Slash: '/', Backquote: '`', Space: 'space',
    Enter: 'enter', Escape: 'esc', Tab: 'tab', Backspace: 'backspace',
    Delete: 'delete', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown', Insert: 'insert'
  };

  // e.key → 规范化键名（拿不到 e.code 时的兜底）
  var KEY_ALIASES = {
    ' ': 'space', spacebar: 'space', escape: 'esc', esc: 'esc',
    arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
    del: 'delete', return: 'enter', '+': '-'
  };

  var KEY_LABELS = {
    space: 'Space', esc: 'Esc', enter: 'Enter', tab: 'Tab', backspace: 'Backspace',
    delete: 'Delete', up: '↑', down: '↓', left: '←', right: '→', home: 'Home',
    end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert'
  };

  function isMac() {
    try {
      var nav = global.navigator || {};
      var platform = String(nav.platform || '');
      if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
      return /mac os x|macintosh/i.test(String(nav.userAgent || ''));
    } catch (err) {
      return false;
    }
  }

  function keyFromCode(code) {
    if (!code) return null;
    var letter = /^Key([A-Z])$/.exec(code);
    if (letter) return letter[1].toLowerCase();
    var digit = /^Digit(\d)$/.exec(code);
    if (digit) return digit[1];
    var numpad = /^Numpad(\d)$/.exec(code);
    if (numpad) return numpad[1];
    var fn = /^F(\d{1,2})$/.exec(code);
    if (fn) return 'f' + fn[1];
    var named = CODE_KEYS[code];
    return named || null;
  }

  function normalizeKey(raw) {
    var key = String(raw == null ? '' : raw).trim();
    if (!key) return null;
    var lower = key.toLowerCase();
    if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
    if (key.length === 1) return key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(KEY_LABELS, lower)) return lower;
    if (/^f\d{1,2}$/.test(lower)) return lower;
    return null;
  }

  // 把用户输入（Ctrl+Alt+B、mod+shift+p、⌘⇧P 之类）转成规范写法；非法返回 null，空串仍表示「未绑定」
  function normalize(spec) {
    if (spec == null) return '';
    var text = String(spec).trim();
    if (!text) return '';
    var tokens = text.replace(/⌘/g, 'mod+').replace(/⌥/g, 'alt+').replace(/⇧/g, 'shift+')
      .split('+').map(function (part) { return part.trim(); }).filter(function (part) { return part.length > 0; });
    if (!tokens.length) return '';
    var mods = { mod: false, alt: false, shift: false };
    var key = null;
    tokens.forEach(function (token, index) {
      var lower = token.toLowerCase();
      if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command' ||
          lower === 'meta' || lower === 'super' || lower === 'mod') {
        mods.mod = true;
      } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
        mods.alt = true;
      } else if (lower === 'shift') {
        mods.shift = true;
      } else if (index === tokens.length - 1) {
        key = normalizeKey(token);
      } else {
        return null;
      }
    });
    if (!key) return null;
    return join(mods, key);
  }

  function join(mods, key) {
    var parts = [];
    if (mods.mod) parts.push('mod');
    if (mods.alt) parts.push('alt');
    if (mods.shift) parts.push('shift');
    parts.push(key);
    return parts.join('+');
  }

  function readEvent(e) {
    if (!e) return null;
    var rawKey = String(e.key || '');
    if (rawKey === 'Control' || rawKey === 'Shift' || rawKey === 'Alt' || rawKey === 'Meta' ||
        rawKey === 'AltGraph' || rawKey === 'CapsLock') {
      return null;
    }
    var key = keyFromCode(e.code) || normalizeKey(rawKey);
    if (!key) return null;
    return {
      mods: { mod: !!(e.ctrlKey || e.metaKey), alt: !!e.altKey, shift: !!e.shiftKey },
      key: key
    };
  }

  // 从键盘事件得到规范键位；纯可打印字符且没有修饰键时返回 null（避免捕获普通打字）
  function fromEvent(e) {
    var info = readEvent(e);
    if (!info) return null;
    var barePrintable = !info.mods.mod && !info.mods.alt && !info.mods.shift && info.key.length === 1;
    if (barePrintable) return null;
    return join(info.mods, info.key);
  }

  function matches(e, spec) {
    var info = readEvent(e);
    if (!info) return false;
    var normalized = normalize(spec);
    if (!normalized) return false;
    return join(info.mods, info.key) === normalized;
  }

  function formatKey(key) {
    if (KEY_LABELS[key]) return KEY_LABELS[key];
    if (key.length === 1) return key.toUpperCase();
    return key.toUpperCase();
  }

  // 展示用：Windows/Linux 为 Ctrl+Alt+K，macOS 为 ⌘⌥K
  function format(spec, mac) {
    var normalized = normalize(spec);
    if (!normalized) return '';
    var macStyle = mac === undefined ? isMac() : !!mac;
    var parts = normalized.split('+');
    var key = parts.pop();
    var out = [];
    if (parts.indexOf('mod') >= 0) out.push(macStyle ? '⌘' : 'Ctrl');
    if (parts.indexOf('alt') >= 0) out.push(macStyle ? '⌥' : 'Alt');
    if (parts.indexOf('shift') >= 0) out.push(macStyle ? '⇧' : 'Shift');
    out.push(formatKey(key));
    return out.join(macStyle ? '' : '+');
  }

  // 合并用户覆盖与默认值：'' 表示用户把这个动作关掉了
  function resolve(settings) {
    var custom = (settings && settings.shortcuts) || {};
    var result = {};
    DEFS.forEach(function (def) {
      if (Object.prototype.hasOwnProperty.call(custom, def.id)) {
        var value = normalize(custom[def.id]);
        result[def.id] = value == null ? def.def : value;
      } else {
        result[def.id] = def.def;
      }
    });
    return result;
  }

  // 找出重复绑定，返回 [{ spec, ids: [...] }]
  function conflicts(bindings) {
    var seen = {};
    Object.keys(bindings || {}).forEach(function (id) {
      var spec = bindings[id];
      if (!spec) return;
      if (!seen[spec]) seen[spec] = [];
      seen[spec].push(id);
    });
    return Object.keys(seen).filter(function (spec) { return seen[spec].length > 1; })
      .map(function (spec) { return { spec: spec, ids: seen[spec] }; });
  }

  function defById(id) {
    return DEF_MAP[id] || null;
  }

  App.ShortcutPlan = {
    DEFS: DEFS,
    defById: defById,
    normalize: normalize,
    fromEvent: fromEvent,
    matches: matches,
    format: format,
    resolve: resolve,
    conflicts: conflicts,
    isMac: isMac
  };
})(window);
