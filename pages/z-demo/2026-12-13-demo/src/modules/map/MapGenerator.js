/**
 * 地图生成算法（纯逻辑，无 DOM 依赖）。
 * - 每层固定横向间距，层数越多画布越宽 → 由视图层负责横向滚动
 * - 相邻层就近连线，并保证下层每个节点至少有一条入边（连通性）
 * - 每个节点类型都按传入权重表随机（含起点与终点），权重为 0 的类型不会出现
 */
import { Config } from '../../core/Config.js';
import { pickType } from '../../data/nodeTypes.js';

export class MapGenerator {
  constructor(config = Config.map) {
    this.cfg = config;
  }

  /**
   * @param {number} layerCount 层数
   * @param {Record<string, number>} weights 各节点类型权重；不传时沿用注册表默认值
   * @returns {{layers, edges, byId, width, height, columnWidth, layerCount}}
   */
  generate(layerCount, weights) {
    const c = this.cfg;
    const n = Math.max(2, layerCount);
    const width = c.paddingX * 2 + (n - 1) * c.columnWidth;
    const layers = [];

    for (let i = 0; i < n; i++) {
      const count =
        i === 0 || i === n - 1
          ? 1
          : c.minBranchPerLayer +
            Math.floor(Math.random() * (c.maxBranchPerLayer - c.minBranchPerLayer + 1));
      const arr = [];
      for (let j = 0; j < count; j++) {
        const base = count === 1 ? c.height / 2 : c.top + (c.bottom - c.top) * (j / (count - 1));
        const y = count === 1 ? base : base + (Math.random() * 24 - 12);
        arr.push({
          id: `${i}-${j}`,
          layer: i,
          row: j,
          x: c.paddingX + i * c.columnWidth,
          y,
          // 起点/终点同样按权重随机，未勾选的类型不会被抽到
          type: pickType(weights),
        });
      }
      layers.push(arr);
    }

    const edges = [];
    const link = (a, b) => {
      if (!edges.some((e) => e.a === a.id && e.b === b.id)) edges.push({ a: a.id, b: b.id });
    };
    for (let i = 0; i < n - 1; i++) {
      const cur = layers[i];
      const nxt = layers[i + 1];
      cur.forEach((a) => {
        const sorted = [...nxt].sort((p, q) => Math.abs(p.y - a.y) - Math.abs(q.y - a.y));
        link(a, sorted[0]);
        if (sorted[1] && Math.random() < c.branchChance) link(a, sorted[1]);
      });
      nxt.forEach((b) => {
        if (!edges.some((e) => e.b === b.id)) {
          const near = [...cur].sort((p, q) => Math.abs(p.y - b.y) - Math.abs(q.y - b.y))[0];
          link(near, b);
        }
      });
    }

    const byId = {};
    layers.flat().forEach((node) => (byId[node.id] = node));
    return { layers, edges, byId, width, height: c.height, columnWidth: c.columnWidth, layerCount: n };
  }
}
