/**
 * 层数选择控件：滑块 + 预设按钮 + 重新生成。
 * 只负责收集用户意图，通过回调交给控制器，不直接触碰地图。
 */
import { el } from '../../core/dom.js';
import { Config } from '../../core/Config.js';

export class FloorSelector {
  constructor({ mount, onPreview, onCommit, onRegenerate }) {
    this.onPreview = onPreview;
    this.onCommit = onCommit;
    this.onRegenerate = onRegenerate;
    this.cfg = Config.map;
    this._build(mount);
  }

  _build(mount) {
    const c = this.cfg;
    this.range = el('input', {
      type: 'range',
      min: c.minLayer,
      max: c.maxLayer,
      value: c.defaultLayer,
    });
    this.val = el('span', { class: 'val' }, String(c.defaultLayer));
    this.range.addEventListener('input', () => {
      const n = +this.range.value;
      this.val.textContent = n;
      this._markPreset(null);
      this.onPreview(n);
    });

    this.presetWrap = el('div', { class: 'presets' });
    c.presets.forEach((n) => {
      const b = el('button', { text: `${n} 层`, dataset: { n: String(n) } });
      b.addEventListener('click', () => {
        this.setValue(n);
        this._markPreset(n);
        this.onCommit(n);
      });
      this.presetWrap.appendChild(b);
    });
    this._markPreset(c.defaultLayer);

    const regen = el('button', { class: 'regen', text: '↻ 重新生成' });
    regen.addEventListener('click', () => this.onRegenerate());

    const group = el('div', { class: 'group' }, [
      el('label', { text: '层数' }),
      this.range,
      this.val,
    ]);
    mount.appendChild(group);
    mount.appendChild(this.presetWrap);
    mount.appendChild(regen);
  }

  setValue(n) {
    this.range.value = n;
    this.val.textContent = n;
  }

  _markPreset(n) {
    this.presetWrap?.querySelectorAll('button').forEach((b) =>
      b.classList.toggle('on', +b.dataset.n === n)
    );
  }
}
