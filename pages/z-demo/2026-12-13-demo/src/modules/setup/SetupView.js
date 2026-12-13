/**
 * 新建游戏配置页：层数 + 模块开关 + 权重滑块 + 实时占比。
 * 只收集配置意图，通过回调交给上层；不直接触碰地图模块。
 */
import { el } from '../../core/dom.js';
import { Config } from '../../core/Config.js';
import { NodeTypes } from '../../data/nodeTypes.js';

export class SetupView {
  constructor({ mount, onStart, onBack }) {
    this.onStart = onStart;
    this.onBack = onBack;
    this.entries = new Map(); // key -> { enabled, weight, enabledEl, weightEl, row }
    this._build(mount);
    this._refresh();
  }

  _build(mount) {
    const c = Config.map;
    const g = Config.game;

    // 顶部：返回 + 标题
    const back = el('button', { class: 'setup-back', text: '← 返回主页' });
    back.addEventListener('click', () => this.onBack());

    // 层数：滑块 + 预设
    this.layerRange = el('input', {
      type: 'range',
      min: c.minLayer,
      max: c.maxLayer,
      value: g.defaultLayers,
    });
    this.layerVal = el('span', { class: 'setup-layer-val', text: String(g.defaultLayers) });
    this.layerRange.addEventListener('input', () => {
      this.layerVal.textContent = this.layerRange.value;
      this._markPreset(+this.layerRange.value);
    });

    const presets = el('div', { class: 'setup-presets' });
    c.presets.forEach((n) => {
      const b = el('button', { text: `${n} 层`, dataset: { n: String(n) } });
      b.addEventListener('click', () => {
        this.layerRange.value = n;
        this.layerVal.textContent = n;
        this._markPreset(n);
      });
      presets.appendChild(b);
    });
    this._presetButtons = [...presets.querySelectorAll('button')];
    this._markPreset(g.defaultLayers);

    const layerCard = el('section', { class: 'setup-section' }, [
      el('h2', {}, [el('span', { class: 'step-no', text: '01' }), document.createTextNode(' 选择层数')]),
      el('div', { class: 'setup-layer-row' }, [
        el('label', { text: '地图层数' }),
        this.layerRange,
        this.layerVal,
      ]),
      presets,
    ]);

    // 模块列表
    this.list = el('div', { class: 'module-list' });
    Object.entries(NodeTypes).forEach(([key, def]) => {
      const defaultWeight = g.weights[key] ?? def.weight;
      const enabled = defaultWeight > 0;

      const enabledEl = el('input', { type: 'checkbox' });
      enabledEl.checked = enabled;

      const weightEl = el('input', {
        type: 'range',
        min: 0,
        max: g.weightMax,
        value: defaultWeight || 10,
      });

      const pctEl = el('span', { class: 'module-pct' });
      const barEl = el('i', { class: 'module-bar-fill' });
      const weightValEl = el('span', { class: 'module-weight-val' });

      const row = el('div', { class: 'module-row' + (enabled ? '' : ' off'), dataset: { key } }, [
        el('label', { class: 'module-toggle' }, [
          enabledEl,
          el('span', { class: 'module-swatch', style: `background:${def.color}` }),
          el('span', { class: 'module-name', text: def.name }),
        ]),
        el('span', { class: 'module-glyph', text: def.glyph }),
        el('div', { class: 'module-slider' }, [weightEl]),
        weightValEl,
        el('div', { class: 'module-share' }, [
          el('div', { class: 'module-bar' }, [barEl]),
          pctEl,
        ]),
      ]);

      enabledEl.addEventListener('change', () => {
        this.entries.get(key).enabled = enabledEl.checked;
        row.classList.toggle('off', !enabledEl.checked);
        weightEl.disabled = !enabledEl.checked;
        this._refresh();
      });
      weightEl.addEventListener('input', () => {
        this.entries.get(key).weight = +weightEl.value;
        this._refresh();
      });

      this.entries.set(key, {
        enabled,
        weight: defaultWeight || 10,
        enabledEl,
        weightEl,
        weightValEl,
        pctEl,
        barEl,
        row,
      });
      this.list.appendChild(row);
    });

    const moduleCard = el('section', { class: 'setup-section' }, [
      el('h2', {}, [el('span', { class: 'step-no', text: '02' }), document.createTextNode(' 选择模块与比重')]),
      el('div', { class: 'module-head' }, [
        el('span', { text: '出现' }),
        el('span', { text: '类型' }),
        el('span', { text: '权重' }),
        el('span', { text: '占比' }),
      ]),
      this.list,
      el('p', { class: 'setup-tip', text: '关闭开关即不让该模块出现在地图中；权重越高，出现越频繁。起点与终点同样按此配置生成。' }),
    ]);

    // 底部操作
    const startBtn = el('button', { class: 'setup-btn primary', text: '开始游戏 →' });
    startBtn.addEventListener('click', () => this.onStart(this.getConfig()));

    mount.appendChild(el('div', { class: 'setup-top' }, [
      back,
      el('h1', { class: 'setup-title', text: '新建游戏' }),
      el('p', { class: 'setup-sub', text: '配置这一局的层数与模块构成' }),
    ]));
    mount.appendChild(el('div', { class: 'setup-body' }, [layerCard, moduleCard]));
    mount.appendChild(el('div', { class: 'setup-actions' }, [startBtn]));
  }

  _markPreset(n) {
    this._presetButtons?.forEach((b) => b.classList.toggle('on', +b.dataset.n === n));
  }

  /** 按当前权重重算占比条与数值。 */
  _refresh() {
    const active = [...this.entries.values()].filter((e) => e.enabled);
    const total = active.reduce((s, e) => s + e.weight, 0);

    this.entries.forEach((e) => {
      const pct = e.enabled && total > 0 ? (e.weight / total) * 100 : 0;
      e.weightValEl.textContent = e.enabled ? String(e.weight) : '—';
      e.pctEl.textContent = `${pct.toFixed(0)}%`;
      e.barEl.style.width = `${pct}%`;
    });

  }

  /** @returns {{layers:number, weights:Record<string,number>}} */
  getConfig() {
    const weights = {};
    this.entries.forEach((e, key) => {
      weights[key] = e.enabled ? e.weight : 0;
    });
    return { layers: +this.layerRange.value, weights };
  }
}
