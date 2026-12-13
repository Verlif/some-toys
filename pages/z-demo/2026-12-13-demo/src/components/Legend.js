/** 图例组件：根据节点类型注册表渲染，新增类型自动出现。 */
import { NodeTypes } from '../data/nodeTypes.js';
import { el } from '../core/dom.js';

export class Legend {
  constructor(mount) {
    this.mount = mount;
  }

  render() {
    const items = Object.entries(NodeTypes)
      .filter(([, t]) => t.weight > 0 || t.name.includes('首领'))
      .map(([, t]) =>
        el('span', {}, [
          el('i', { style: `background:${t.color}` }),
          document.createTextNode(t.name),
        ])
      );
    this.mount.innerHTML = '';
    items.forEach((i) => this.mount.appendChild(i));
  }
}
