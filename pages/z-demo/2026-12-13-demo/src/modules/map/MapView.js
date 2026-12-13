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
    model.layers.forEach((col) => {
      band.appendChild(
        svgEl('rect', {
          x: col[0].x - c / 2,
          y: 56,
          width: c,
          height: 500,
          rx: 12,
          class: 'col-band',
        })
      );
    });
    this.svg.appendChild(band);
  }

  _drawLayerLabels(model) {
    const g = svgEl('g', { class: 'col-labels' });
    model.layers.forEach((col, i) => {
      const label = i === 0 ? '起点' : i === model.layerCount - 1 ? '终点' : `第 ${i + 1} 层`;
      g.appendChild(svgEl('text', { x: col[0].x, y: 36, class: 'col-tag' }, label));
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

  /** 根据选中的节点更新高亮：出边=已走，入边=可达。 */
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
}
