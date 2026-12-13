/**
 * 主页视图：游戏默认入口。
 * 只提供导航意图（新建游戏 / 继续游戏），通过回调交给上层切换页面。
 */
import { el } from '../../core/dom.js';

export class HomeView {
  constructor({ mount, onNewGame, onContinue }) {
    this.onNewGame = onNewGame;
    this.onContinue = onContinue;
    this._build(mount);
  }

  _build(mount) {
    const newBtn = el('button', { class: 'home-btn primary', text: '＋ 新建游戏' });
    newBtn.addEventListener('click', () => this.onNewGame());

    const actions = [newBtn];

    // 已有存档（地图）时才显示继续游戏入口
    this.continueBtn = el('button', { class: 'home-btn ghost', text: '▶ 继续上次游戏' });
    this.continueBtn.addEventListener('click', () => this.onContinue());
    this.continueBtn.hidden = true;
    actions.push(this.continueBtn);

    const panel = el('section', { class: 'home-card' }, [
      el('div', { class: 'home-eyebrow', text: 'ROGUELIKE · MAP DEMO' }),
      el('h1', { class: 'home-title' }, [
        document.createTextNode('高塔之路'),
        el('span', { text: ' · 路线爬塔' }),
      ]),
      el('p', { class: 'home-desc', text: '选择层数与模块比重，生成属于你的登塔路线。每一次配置，都是一局新的冒险。' }),
      el('div', { class: 'home-actions' }, actions),
      el('div', { class: 'home-meta' }, [
        el('span', { text: '模块化配置' }),
        el('span', { text: '权重驱动生成' }),
        el('span', { text: '横向路线地图' }),
      ]),
    ]);

    mount.appendChild(el('div', { class: 'home-bg' }));
    mount.appendChild(panel);
  }

  setHasSave(hasSave) {
    this.continueBtn.hidden = !hasSave;
  }
}
