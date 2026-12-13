/**
 * 应用入口：组装核心、组件与各模块，管理主页 / 配置页 / 游戏页的切换。
 * 这里是唯一的"接线"位置，业务模块之间不互相引用。
 */
import { Config } from './core/Config.js';
import { EventBus } from './core/EventBus.js';
import { Store } from './core/Store.js';
import { Tooltip } from './components/Tooltip.js';
import { Legend } from './components/Legend.js';
import { FloorSelector } from './modules/floor/FloorSelector.js';
import { HomeView } from './modules/home/HomeView.js';
import { SetupView } from './modules/setup/SetupView.js';
import { MapGenerator } from './modules/map/MapGenerator.js';
import { MapView } from './modules/map/MapView.js';
import { MapController } from './modules/map/MapController.js';

const bus = new EventBus();
const store = new Store({ layerCount: Config.map.defaultLayer, weights: null, model: null, selectedId: null });
const tooltip = new Tooltip();

const views = {
  home: document.getElementById('view-home'),
  setup: document.getElementById('view-setup'),
  game: document.getElementById('view-game'),
};

/** 切换视图：hidden 属性控制显隐，避免重复创建地图控制器。 */
function show(name) {
  Object.entries(views).forEach(([key, node]) => {
    node.hidden = key !== name;
  });
}

const controller = new MapController({
  store,
  bus,
  generator: new MapGenerator(),
  view: new MapView({
    mount: document.getElementById('map-viewport'),
    tooltip,
    onSelect: (id) => controller.select(id),
  }),
});

new FloorSelector({
  mount: document.getElementById('toolbar'),
  onPreview: (n) => controller.generate(n, store.get('weights')),
  onCommit: (n) => controller.generate(n, store.get('weights')),
  onRegenerate: () => controller.regenerate(),
});

new Legend(document.getElementById('legend')).render();

// HUD：随推进状态更新进度显示
const hudCurrent = document.getElementById('hud-current');
const hudCount = document.getElementById('hud-count');
store.subscribe((state) => {
  const p = state.progress;
  if (!p) return;
  const total = state.model ? state.model.layerCount : 0;
  hudCurrent.textContent = `第 ${p.currentLayer + 1} / ${total} 层`;
  hudCount.textContent = `已通过 ${p.passedIds.length} 个节点`;
});

const home = new HomeView({
  mount: views.home,
  onNewGame: () => show('setup'),
  onContinue: () => show('game'),
});

new SetupView({
  mount: views.setup,
  onBack: () => show('home'),
  onStart: ({ layers, weights }) => {
    store.set({ layerCount: layers, weights });
    controller.generate(layers, weights);
    home.setHasSave(true);
    show('game');
  },
});

document.getElementById('btn-game-home').addEventListener('click', () => {
  home.setHasSave(!!store.get('model'));
  show('home');
});

// 默认进入主页，不再自动预生成地图
show('home');
