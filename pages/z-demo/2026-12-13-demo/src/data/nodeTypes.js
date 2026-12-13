/**
 * 节点类型注册表：新增节点类型只需在此登记。
 * color/glyph 为显示元数据，weight 为默认生成权重。
 * 生成算法与渲染层都读取此表，扩展节点类型无需改动核心逻辑。
 */
export const NodeTypes = {
  battle:   { name: '普通战斗', glyph: '⚔', color: 'var(--c-battle)', weight: 42 },
  elite:    { name: '精英战斗', glyph: '☠', color: 'var(--c-elite)', weight: 12 },
  shop:     { name: '商店',     glyph: '$', color: 'var(--c-shop)', weight: 9 },
  rest:     { name: '休息营火', glyph: '♨', color: 'var(--c-rest)', weight: 12 },
  treasure: { name: '宝箱',     glyph: '◆', color: 'var(--c-treasure)', weight: 10 },
  event:    { name: '未知事件', glyph: '?', color: 'var(--c-event)', weight: 15 },
  boss:     { name: '层主·首领', glyph: '♛', color: 'var(--c-boss)', weight: 0 },
};

const spawnable = Object.entries(NodeTypes).filter(([, t]) => t.weight > 0);
const totalWeight = spawnable.reduce((s, [, t]) => s + t.weight, 0);

/**
 * 按权重随机取一个节点类型。
 * @param {Record<string, number>} weights 可选的自定义权重表；不传时沿用注册表默认值（向后兼容）。
 */
export function pickType(weights) {
  if (weights) {
    const entries = Object.entries(weights).filter(([, w]) => Number(w) > 0);
    const total = entries.reduce((s, [, w]) => s + Number(w), 0);
    if (total > 0) {
      let r = Math.random() * total;
      for (const [key, w] of entries) {
        r -= Number(w);
        if (r <= 0) return key;
      }
      return entries[0][0];
    }
  }
  let r = Math.random() * totalWeight;
  for (const [key, t] of spawnable) {
    r -= t.weight;
    if (r <= 0) return key;
  }
  return spawnable[0][0];
}

/** 供外部扩展：注册新节点类型（demo 阶段预留）。 */
export function registerType(key, def) {
  NodeTypes[key] = { weight: 0, ...def };
}
