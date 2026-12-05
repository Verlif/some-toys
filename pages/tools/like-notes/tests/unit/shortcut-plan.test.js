/* shortcut-plan.js：键位规范化 / 事件匹配 / 平台化展示 / 覆盖与冲突 */
'use strict';
var path = require('path');
var vm = require('vm');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..');
var sandbox = { window: {}, console: console };
sandbox.global = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shortcut-plan.js'), 'utf8'), sandbox);
var Plan = sandbox.window.App.ShortcutPlan;

var passed = 0;
var failed = 0;
function check(ok, label, extra) {
  if (ok) { passed++; console.log('  PASS ' + label); }
  else { failed++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function ev(init) {
  return {
    key: init.key || '',
    code: init.code || '',
    ctrlKey: !!init.ctrlKey,
    metaKey: !!init.metaKey,
    altKey: !!init.altKey,
    shiftKey: !!init.shiftKey
  };
}

// ---- 定义表 ----
var ids = Plan.DEFS.map(function (def) { return def.id; });
check(new Set(ids).size === ids.length, '动作 id 不重复', ids.join(','));
check(Plan.DEFS.every(function (def) { return def.i18n && def.def && def.scope; }), '每个动作都有文案键、默认键位和作用域');
check(Plan.DEFS.every(function (def) { return Plan.normalize(def.def) === def.def; }), '默认键位已是规范写法');
var defaults = Plan.resolve(null);
check(Plan.conflicts(defaults).length === 0, '默认键位之间没有冲突', JSON.stringify(Plan.conflicts(defaults)));

// ---- 规范化 ----
check(Plan.normalize('Ctrl+Alt+B') === 'mod+alt+b', '大写与 Ctrl 别名被规范化', Plan.normalize('Ctrl+Alt+B'));
check(Plan.normalize('ctrl + alt + k') === 'mod+alt+k', '多余空格被忽略', Plan.normalize('ctrl + alt + k'));
check(Plan.normalize('⌘⇧P') === 'mod+shift+p', 'macOS 符号被识别', Plan.normalize('⌘⇧P'));
check(Plan.normalize('Cmd+Shift+M') === 'mod+shift+m', 'Cmd 等价于 mod', Plan.normalize('Cmd+Shift+M'));
check(Plan.normalize('Shift+8') === 'shift+8', '数字键保留', Plan.normalize('Shift+8'));
check(Plan.normalize('mod+-') === 'mod+-', '符号键可用', Plan.normalize('mod+-'));
check(Plan.normalize('Mod+Alt+Shift+K') === 'mod+alt+shift+k', '修饰键顺序固定为 mod/alt/shift');
check(Plan.normalize('') === '' && Plan.normalize(null) === '', '空值表示未绑定');
check(Plan.normalize('Ctrl+') === null, '缺少主键时返回 null');
check(Plan.normalize('Ctrl+NoSuchKey') === null, '未知键名返回 null');

// ---- 键盘事件 ----
check(Plan.fromEvent(ev({ key: 'b', code: 'KeyB', ctrlKey: true })) === 'mod+b', 'Ctrl+B 解析为 mod+b');
check(Plan.fromEvent(ev({ key: '∫', code: 'KeyB', altKey: true })) === 'alt+b', 'macOS Option 组合按物理键位识别');
check(Plan.fromEvent(ev({ key: 'Control', ctrlKey: true })) === null, '只按修饰键不产生绑定');
check(Plan.fromEvent(ev({ key: 'a', code: 'KeyA' })) === null, '裸字母不被捕获');
check(Plan.fromEvent(ev({ key: '!', code: 'Digit1', shiftKey: true })) === 'shift+1', 'Shift+1 用物理键位');
check(Plan.fromEvent(ev({ key: 'Escape', code: 'Escape', ctrlKey: true })) === 'mod+esc', 'Esc 可参与组合');
check(Plan.fromEvent(ev({ key: 's', code: 'KeyS', metaKey: true })) === 'mod+s', 'macOS ⌘ 与 Ctrl 归一');

// ---- 匹配 ----
var ctrlS = ev({ key: 's', code: 'KeyS', ctrlKey: true });
check(Plan.matches(ctrlS, 'mod+s') === true, 'Ctrl+S 命中 mod+s');
check(Plan.matches(ctrlS, 'Ctrl+S') === true, '用户写法也能命中');
check(Plan.matches(ev({ key: 's', code: 'KeyS', ctrlKey: true, shiftKey: true }), 'mod+s') === false, '多余的 Shift 不命中');
check(Plan.matches(ev({ key: 's', code: 'KeyS' }), 'mod+s') === false, '缺修饰键不命中');
check(Plan.matches(ctrlS, '') === false, '未绑定的动作永远不命中');

// ---- 展示 ----
check(Plan.format('mod+b', false) === 'Ctrl+B', 'Windows 展示 Ctrl+B', Plan.format('mod+b', false));
check(Plan.format('mod+shift+p', false) === 'Ctrl+Shift+P', '组合键按顺序展示', Plan.format('mod+shift+p', false));
check(Plan.format('mod+shift+p', true) === '⌘⇧P', 'macOS 展示符号', Plan.format('mod+shift+p', true));
check(Plan.format('alt+up', false) === 'Alt+↑', '方向键用箭头展示', Plan.format('alt+up', false));
check(Plan.format('', false) === '', '未绑定时展示空串');

// ---- 覆盖与冲突 ----
check(Plan.resolve({}).save === 'mod+s', '没有覆盖时用默认值');
check(Plan.resolve({ shortcuts: { bold: '' } }).bold === '', '空串表示用户关闭该动作');
check(Plan.resolve({ shortcuts: { bold: 'ctrl+alt+b' } }).bold === 'mod+alt+b', '覆盖值被规范化');
check(Plan.resolve({ shortcuts: { bold: 'bogus' } }).bold === 'mod+b', '非法覆盖回退默认值');
var dup = Plan.conflicts({ a: 'mod+b', b: 'mod+b', c: 'mod+i' });
check(dup.length === 1 && dup[0].spec === 'mod+b' && dup[0].ids.join(',') === 'a,b', '重复绑定被识别', JSON.stringify(dup));
check(Plan.conflicts({ a: '', b: '' }).length === 0, '未绑定的动作不算冲突');
check(Plan.defById('bold').scope === 'editor' && Plan.defById('save').scope === 'global', '作用域正确');
check(Plan.defById('nope') === null, '未知动作返回 null');

console.log('==== ' + passed + ' passed, ' + failed + ' failed ====');
process.exit(failed ? 1 : 0);
