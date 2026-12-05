/* 本地桩验证：推送计划纯逻辑（批量切分 + 冲突判定） */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/push-plan.js'), 'utf8');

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
vm.runInContext(SRC, sandbox, { filename: 'js/push-plan.js' });
const { chunk, classifyConflicts, groupAssets } = sandbox.App.PushPlan;

console.log('\n[1] chunk：按批切分');
eq(chunk([], 100).length, 0, '空列表不产生批次');
eq(chunk([1, 2, 3], 100).map(b => b.length), [3], '不足一批时整批返回');
eq(chunk(Array.from({ length: 100 }, (_, i) => i), 100).map(b => b.length), [100], '正好 100 个是一批');
eq(chunk(Array.from({ length: 250 }, (_, i) => i), 100).map(b => b.length), [100, 100, 50], '250 个切成 100/100/50');
check(chunk(Array.from({ length: 250 }, (_, i) => i), 100)[2][0] === 200, '批次顺序保持原顺序');
eq(chunk([1, 2, 3], 0).map(b => b.length), [3], 'size 为 0 时退化为整批');
eq(chunk([1, 2, 3], -5).map(b => b.length), [3], 'size 为负时退化为整批');
eq(chunk([1, 2, 3], NaN).map(b => b.length), [3], 'size 非法时退化为整批');

console.log('\n[2] classifyConflicts：冲突判定矩阵');
const mk = (p, sha, op) => ({ path: p, op: op || 'update', doc: { sha: sha || null } });

// 全新文件：本地没有 sha，远端也没有
eq(classifyConflicts([mk('new.md', null)], {}).length, 0, '全新文件直接推送');

// 内容一致：远端 sha 与本地记录相同
eq(classifyConflicts([mk('same.md', 'A1')], { 'same.md': 'A1' }).length, 0, 'sha 一致视为无冲突');

// 远端被改：sha 不同
const c1 = classifyConflicts([mk('changed.md', 'A1')], { 'changed.md': 'B2' });
eq(c1.length, 1, '远端 sha 不同 → 冲突');
eq(c1[0].path, 'changed.md', '冲突项路径正确');

// 远端已删除：本地有 sha，远端没有该路径
eq(classifyConflicts([mk('gone.md', 'A1')], {}).length, 1, '远端已删除但本地有 sha → 冲突');

// 远端新建同路径：本地没有 sha，远端有
eq(classifyConflicts([mk('collide.md', null)], { 'collide.md': 'C3' }).length, 1, '远端已存在同路径新文件 → 冲突');

// 双方都没有 sha（远端条目 sha 为空）
eq(classifyConflicts([mk('empty.md', null)], { 'empty.md': null }).length, 0, '双方都无 sha 视为新文件');

// 删除操作：sha 一致时允许删除
eq(classifyConflicts([mk('del.md', 'A1', 'delete')], { 'del.md': 'A1' }).length, 0, '删除且 sha 一致 → 允许');
// 删除操作：远端已被别人改过
eq(classifyConflicts([mk('del.md', 'A1', 'delete')], { 'del.md': 'B2' }).length, 1, '删除但远端已改 → 冲突');

// 远端状态未知（tree 被截断且回查失败）
eq(classifyConflicts([mk('unknown.md', 'A1')], {}).length, 1, '未知且本地有 sha → 保守按冲突');
eq(classifyConflicts([mk('unknown-new.md', null)], {}).length, 0, '未知且本地无 sha → 按新文件推送');

// 原型链安全：路径恰好是 Object 原型属性时不能被误判为「已存在」
eq(classifyConflicts([mk('constructor', null)], {}).length, 0, 'constructor 路径不被原型属性误判');
eq(classifyConflicts([mk('toString', 'A1')], {}).length, 1, 'toString 路径按未知处理');

// 空值防御
eq(classifyConflicts(null, {}).length, 0, 'items 为 null 时返回空数组');
eq(classifyConflicts([{ path: '' }], {}).length, 0, '缺 path 的项被忽略');
eq(classifyConflicts([mk('a.md', 'A1')], null).length, 1, 'shas 为 null 时按未知处理');

console.log('\n[3] 混合场景：一次判定多个文件');
const items = [
  mk('clean.md', 'A1'),
  mk('dirty.md', 'A2'),
  mk('fresh.md', null),
  mk('collide.md', null),
  mk('deleted-remote.md', 'A5', 'delete')
];
const shas = { 'clean.md': 'A1', 'dirty.md': 'B2', 'collide.md': 'C1' };
const conflicts = classifyConflicts(items, shas);
eq(conflicts.map(c => c.path), ['dirty.md', 'collide.md', 'deleted-remote.md'], '只挑出真正需要处理的三项');


console.log('\n[4] groupAssets：数量与字节双上限');
function asset(p, kb) { return { path: p, bytes: new Uint8Array(kb * 1024) }; }
const ONEMB_KB = 1024;
const MB = 1024 * 1024;
eq(groupAssets([], 10, 6 * MB).length, 0, '空列表不产生批次');
eq(groupAssets([asset('a.png', 10), asset('b.png', 10), asset('c.png', 10)], 2, 6 * MB).map(b => b.length),
   [2, 1], '数量上限 2：3 个小文件切成 2+1');
const sizeBatches = groupAssets(
  [asset('a.png', ONEMB_KB), asset('b.png', ONEMB_KB), asset('c.png', ONEMB_KB), asset('d.png', ONEMB_KB)],
  100, 2 * MB
);
eq(sizeBatches.map(b => b.length), [2, 2], '字节上限 2MB：每个 1MB，两个一批');
check(sizeBatches.every(b => b.reduce((sum, it) => sum + it.bytes.length, 0) <= 2 * MB),
  '每一批的总字节都不超过预算');
const big = groupAssets([asset('huge.zip', 8 * ONEMB_KB), asset('small.png', 1)], 10, 6 * MB);
eq(big.map(b => b.length), [1, 1], '单个超预算的文件单独成批，不放永远上不去');
check(big[0][0].path === 'huge.zip', '超预算文件仍保留顺序');
const order = groupAssets([asset('1.png', 1), asset('2.png', 1), asset('3.png', 1)], 1, 6 * MB);
eq(order.map(b => b[0].path), ['1.png', '2.png', '3.png'], '批次之间保持原顺序');
eq(groupAssets([asset('a.png', 1), asset('b.png', 1)], 0, 0).map(b => b.length), [2],
   '上限非法时退化为整批');
const custom = groupAssets([{ path: 'x', size: 5 }, { path: 'y', size: 6 }], 10, 10, it => it.size);
eq(custom.map(b => b.length), [1, 1], '支持自定义称重函数');

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);
