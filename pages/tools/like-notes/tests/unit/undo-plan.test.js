/* 本地桩验证：撤销/重做快照栈（合并窗口、栈上限、重做失效、光标钳制） */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/undo-plan.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(a === e, label, 'expected ' + e + ' got ' + a);
}

const sandbox = { window: {}, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'js/undo-plan.js' });
const create = sandbox.App.UndoPlan.create;
const st = (text, start, end) => ({ text, start: start == null ? text.length : start, end: end == null ? text.length : end });

console.log('\n[1] 初始状态');
let p = create();
check(p.canUndo() === false, '新建栈没有可撤销步骤');
check(p.canRedo() === false, '新建栈没有可重做步骤');
eq(p.undo(st('abc')), null, '空栈撤销返回 null');
eq(p.redo(st('abc')), null, '空栈重做返回 null');

console.log('\n[2] 单项撤销与重做');
p = create({ coalesceMs: 0 });
p.reset(st('abc'));
p.record(st('abc'), { now: 100 });
const back = p.undo(st('abcd'));
eq(back.text, 'abc', '撤销回到改动前文本');
check(p.canUndo() === false, '撤销一次后栈空');
const forward = p.redo(st('abc'));
eq(forward.text, 'abcd', '重做回到撤销前文本');
check(p.canRedo() === false, '重做一次后重做栈空');

console.log('\n[3] 连续输入合并成一步');
p = create({ coalesceMs: 500 });
p.reset(st('a'));
p.record(st('a'), { now: 1000 });
p.record(st('ab'), { now: 1200 });   // 窗口内，合并
p.record(st('abc'), { now: 1400 });  // 仍在上次记录后 500ms 内？1400-1200=200，合并
eq(p.size(), 1, '窗口内连续输入只记一步');
p.record(st('abca'), { now: 2000 }); // 距上次 600ms，另起一步
eq(p.size(), 2, '超过合并窗口后另起一步');
eq(p.undo(st('abcab')).text, 'abca', '撤销先退到最近一步之前');

console.log('\n[4] 强制成步（程序化编辑）');
p = create({ coalesceMs: 500 });
p.reset(st('x'));
p.record(st('x'), { now: 1000 });
p.record(st('xy'), { force: true, now: 1100 });
eq(p.size(), 2, 'force 不受合并窗口影响，单独成步');

console.log('\n[5] 相同快照去重');
p = create({ coalesceMs: 0 });
p.reset(st('same'));
p.record(st('same'), { now: 1 });
p.record(st('same'), { now: 2 });
eq(p.size(), 1, '与栈顶完全相同的快照不重复入栈');

console.log('\n[6] 步数上限');
p = create({ limit: 3, coalesceMs: 0 });
p.reset(st('0'));
for (let i = 1; i <= 5; i++) p.record(st('t' + i), { now: i * 1000 });
eq(p.size(), 3, '栈最多保留 limit 步');
const first = p.undo(st('t6'));
eq(first.text, 't5', '撤销从最近的开始');
eq(p.undo(st(first.text)).text, 't4', '再撤销一步回到 t4');
eq(p.undo(st('t4')).text, 't3', '再撤销一步回到 t3');
eq(p.undo(st('t3')), null, '超出上限的旧步骤被丢弃');

console.log('\n[7] 字符总量上限');
p = create({ maxChars: 10, coalesceMs: 0 });
p.reset(st('0123456789'));
p.record(st('aaaaa'), { now: 1 });   // 5 字符
p.record(st('bbbbbbbbbb'), { now: 2 }); // 10 字符 → 总量 15 超限，丢最旧
eq(p.size(), 1, '超字符上限时丢弃最旧快照');
eq(p.undo(st('cccccccccc')).text, 'bbbbbbbbbb', '保留的是较新的快照');

console.log('\n[8] 新编辑清空重做栈');
p = create({ coalesceMs: 0 });
p.reset(st('v1'));
p.record(st('v1'), { now: 1 });
p.undo(st('v2'));
check(p.canRedo() === true, '撤销后可以重做');
p.record(st('v2'), { now: 2 });
check(p.canRedo() === false, '发生新编辑后重做栈清空');

console.log('\n[9] reset 清空全部并把当前状态作为起点');
p = create({ coalesceMs: 0 });
p.reset(st('old'));
p.record(st('old'), { now: 1 });
p.reset(st('new'));
check(p.canUndo() === false, 'reset 后没有可撤销步骤');
check(p.canRedo() === false, 'reset 后没有可重做步骤');

console.log('\n[10] 光标钳制与防御');
p = create({ coalesceMs: 0 });
p.reset(st('abc'));
p.record({ text: 'abc', start: 99, end: -5 }, { now: 1 });
const clamped = p.undo(st('abcdef'));
eq({ start: clamped.start, end: clamped.end }, { start: 3, end: 0 }, '光标越界会被钳制到文本长度内');
p = create();
p.reset(null);
p.record(null, { now: 1 });
check(p.canUndo() === false, '空状态不会被记录');
p.record({ text: 12345 }, { now: 2 });
eq(p.undo(st('x')).text, '12345', '非字符串文本被安全转成字符串');

console.log('\n[11] 快照与外部对象隔离');
p = create({ coalesceMs: 0 });
p.reset(st('a'));
const src = st('a');
p.record(src, { now: 1 });
src.text = 'mutated';
eq(p.undo(st('ab')).text, 'a', '入栈时做了克隆，外部修改不影响快照');

console.log('\n[12] dropRedo');
p = create({ coalesceMs: 0 });
p.reset(st('a'));
p.record(st('a'), { now: 1 });
p.undo(st('ab'));
p.dropRedo();
check(p.canRedo() === false, 'dropRedo 可以单独清空重做栈');

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
