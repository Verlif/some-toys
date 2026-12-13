/**
 * 地图视图：负责把 model 渲染为 SVG。
 * 关键：SVG 宽度 = 模型宽度（层数越多越宽），放在可横向滚动的容器里；
 *      层号标签作为 SVG 的一部分绘制，因此会随地图一起横向滚动。
 */
import { svgEl, curvePath } from '../../core/dom.js';
import { NodeRenderer } from '../node/NodeRenderer.js';

export class MapView {
  constructor({ mount, tooltip, onSelect }) {
    this.mount = mount; // 滚动容器 .map-viewport
    this.renderer = new NodeRenderer({ tooltip, onSelect });
    this.svg = svgEl('svg', { id: 'map', preserveAspectRatio: 'xMinYMid meet' });
    this.mount.appendChild(this.svg);
  }

  render(model) {
    this.svg.setAttribute('viewBox', `0 0 ${model.width} ${model.height}`);
    // 固定像素宽度 → 超出容器时产生横向滚动；高度固定不缩放
    this.svg.setAttribute('width', model.width);
    this.svg.setAttribute('height', model.height);
    this.svg.innerHTML = '';

    this._drawColumnBands(model);
    this._drawLayerLabels(model);
    this._drawEdges(model);
    this._drawNodes(model);
  }

  _drawColumnBands(model) {
    const c = model.columnWidth;
    const band = svgEl('g', { class: 'col-bands' });
    model.layers.forEach((col, i) => {
      band.appendChild(
        svgEl('rect', {
          x: col[0].x - c / 2,
          y: 56,
          width: c,
          height: 500,
          rx: 12,
          class: 'col-band',
          'data-layer': i,
        })
      );
    });
    this.svg.appendChild(band);
  }

  _drawLayerLabels(model) {
    const g = svgEl('g', { class: 'col-labels' });
    model.layers.forEach((col, i) => {
      const label = i === 0 ? '起点' : i === model.layerCount - 1 ? '终点' : `第 ${i + 1} 层`;
      g.appendChild(svgEl('text', { x: col[0].x, y: 36, class: 'col-tag', 'data-layer': i }, label));
    });
    this.svg.appendChild(g);
  }

  _drawEdges(model) {
    const g = svgEl('g', { class: 'edges' });
    model.edges.forEach((e) => {
      const p = svgEl('path', {
        d: curvePath(model.byId[e.a], model.byId[e.b]),
        class: 'edge',
        'data-a': e.a,
        'data-b': e.b,
      });
      g.appendChild(p);
    });
    this.svg.appendChild(g);
  }

  _drawNodes(model) {
    const g = svgEl('g', { class: 'nodes' });
    model.layers.flat().forEach((node) => g.appendChild(this.renderer.render(node)));
    this.svg.appendChild(g);
  }

  /** 根据选中的节点更新高亮：出边=已走，入边=可达（仅预览）。 */
  setSelection(selectedId) {
    this.svg.querySelectorAll('.node').forEach((g) =>
      g.classList.toggle('sel', g.dataset.id === selectedId)
    );
    this.svg.querySelectorAll('.edge').forEach((p) => {
      p.classList.remove('walked', 'reach');
      if (!selectedId) return;
      if (p.dataset.a === selectedId) p.classList.add('walked');
      if (p.dataset.b === selectedId) p.classList.add('reach');
    });
  }

  /**
   * 根据推进进度更新视觉状态：
   * - 已通过层：列背景变暗、节点半透明；
   * - 当前可通过节点：加 passable 光晕；
   * - 已走过的路径边：加 traversed；
   * - 当前可从已通过节点出发的边：加 available。
   */
  setProgress(progress) {
    if (!progress) return;
    const passedLayer = progress.currentLayer; // 小于当前层的都属于"已通过层"
    const passedIds = new Set(progress.passedIds);
    const passableIds = new Set(progress.passableIds);

    this.svg.querySelectorAll('.col-band').forEach((r) => {
      r.classList.toggle('passed', +r.dataset.layer < passedLayer);
      r.classList.toggle('current', +r.dataset.layer === passedLayer);
    });
    this.svg.querySelectorAll('.col-tag').forEach((t) => {
      t.classList.toggle('passed', +t.dataset.layer < passedLayer);
      t.classList.toggle('current', +t.dataset.layer === passedLayer);
    });

    this.svg.querySelectorAll('.node').forEach((g) => {
      const layer = +g.dataset.layer;
      g.classList.toggle('passed-layer', layer < passedLayer);
      g.classList.toggle('passed-node', passedIds.has(g.dataset.id));
      g.classList.toggle('passable', passableIds.has(g.dataset.id));
    });

    const traversed = new Set(progress.traversedEdges);
    this.svg.querySelectorAll('.edge').forEach((p) => {
      p.classList.toggle('traversed', traversed.has(`${p.dataset.a}>${p.dataset.b}`));
      p.classList.toggle('available', passedIds.has(p.dataset.a) && passableIds.has(p.dataset.b));
    });
  }
}
