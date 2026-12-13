/** 悬浮提示组件：单例挂载，供节点视图复用。 */
export class Tooltip {
  constructor() {
    this.node = document.createElement('div');
    this.node.className = 'tip';
    document.body.appendChild(this.node);
  }

  show(evt, html) {
    this.node.innerHTML = html;
    this.node.style.opacity = '1';
    this.move(evt);
  }

  move(evt) {
    this.node.style.left = evt.clientX + 14 + 'px';
    this.node.style.top = evt.clientY + 14 + 'px';
  }

  hide() {
    this.node.style.opacity = '0';
  }
}
