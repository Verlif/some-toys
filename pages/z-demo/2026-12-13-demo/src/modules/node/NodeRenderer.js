/**
 * 节点视图组件：把一个节点数据渲染为 SVG <g>，并绑定交互。
 * 视觉样式由 CSS 类驱动（node-card / node-ring 等），切换主题无需改这里。
 */
import { NodeTypes } from '../../data/nodeTypes.js';
import { svgEl } from '../../core/dom.js';
import { Config } from '../../core/Config.js';

export class NodeRenderer {
  constructor({ tooltip, onSelect }) {
    this.tooltip = tooltip;
    this.onSelect = onSelect;
  }

  /** @returns {SVGGElement} */
  render(node) {
    const def = NodeTypes[node.type];
    const boss = node.type === 'boss';
    const S = boss ? 58 : 48;
    const R = boss ? Config.map.bossRadius : Config.map.nodeRadius;

    const g = svgEl('g', {
      class: 'node' + (boss ? ' boss' : ''),
      transform: `translate(${node.x},${node.y})`,
      'data-id': node.id,
      'data-layer': node.layer,
      style: `color:${def.color}`,
    });
    g.appendChild(svgEl('rect', { class: 'node-shadow', x: -S / 2 + 2, y: -S / 2 + 5, width: S, height: S, rx: 14 }));
    g.appendChild(svgEl('rect', { class: 'node-card', x: -S / 2, y: -S / 2, width: S, height: S, rx: 14 }));
    g.appendChild(svgEl('circle', { cx: 0, cy: -S / 2 - 2, r: 5, fill: def.color }));
    g.appendChild(svgEl('text', { class: 'glyph' }, def.glyph));
    g.appendChild(svgEl('text', { class: 'lbl', y: S / 2 + 17 }, def.name));

    g.addEventListener('mouseenter', (ev) => {
      this.tooltip.show(ev, `<b>${def.name}</b> &nbsp;·&nbsp; 第 ${node.layer + 1} 层`);
      g.classList.add('hover');
    });
    g.addEventListener('mousemove', (ev) => this.tooltip.move(ev));
    g.addEventListener('mouseleave', () => {
      this.tooltip.hide();
      g.classList.remove('hover');
    });
    g.addEventListener('click', () => this.onSelect(node.id));
    return g;
  }
}
