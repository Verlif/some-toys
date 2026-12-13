/** DOM/SVG 通用工具，供各视图组件复用。 */
export const SVG_NS = 'http://www.w3.org/2000/svg';

/** 创建 SVG 元素；text 非空时设为文本内容。 */
export function svgEl(tag, attrs = {}, text) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  return e;
}

/** 创建 HTML 元素；支持 class/text/html 便捷属性。 */
export function el(tag, attrs = {}, children) {
  const e = document.createElement(tag);
  for (const k in attrs) {
    if (k === 'class') e.className = attrs[k];
    else if (k === 'text') e.textContent = attrs[k];
    else if (k === 'html') e.innerHTML = attrs[k];
    else if (k === 'dataset') Object.assign(e.dataset, attrs[k]);
    else e.setAttribute(k, attrs[k]);
  }
  if (children != null && children !== '') {
    (Array.isArray(children) ? children : [children]).forEach((c) => {
      if (c == null) return;
      e.appendChild(typeof c === 'string' || typeof c === 'number'
        ? document.createTextNode(String(c))
        : c);
    });
  }
  return e;
}

/** 平滑贝塞尔连线：从 a 节点右缘到 b 节点左缘。 */
export function curvePath(a, b, r = 22) {
  const mx = (a.x + b.x) / 2;
  return `M ${a.x + r} ${a.y} C ${mx} ${a.y}, ${mx} ${b.y}, ${b.x - r} ${b.y}`;
}
