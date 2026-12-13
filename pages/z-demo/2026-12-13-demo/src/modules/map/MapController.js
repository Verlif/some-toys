/**
 * 地图控制器：连接状态、生成算法与视图，并处理选中联动与层数推进。
 * 通过事件总线与外界通信，保持模块解耦。
 *
 * 推进规则：
 * - 从第 1 层开始，该层全部节点为"可通过"；
 * - 点击可通过节点 → 记为已通过，推进到下一层，新的可通过节点为该节点连向下一层的节点；
 * - 点击其他节点 → 仅预览高亮，不改变推进状态；
 * - 重新生成地图 → 推进状态重置。
 */
export class MapController {
  constructor({ store, generator, view, bus }) {
    this.store = store;
    this.generator = generator;
    this.view = view;
    this.bus = bus;

    this.store.subscribe((state) => {
      if (state.model && state.model !== this._renderedModel) {
        this.view.render(state.model);
        this._renderedModel = state.model;
      }
      this.view.setSelection(state.selectedId);
      this.view.setProgress(state.progress);
    });
  }

  generate(layerCount, weights) {
    const model = this.generator.generate(layerCount, weights);
    const progress = this._initialProgress(model);
    this.store.set({ model, layerCount, progress, selectedId: null });
    this.bus.emit('map:generated', model);
  }

  regenerate() {
    this.generate(this.store.get('layerCount'), this.store.get('weights'));
  }

  /** 初始进度：停在第 1 层，第一层全部节点可通过。 */
  _initialProgress(model) {
    return {
      currentLayer: 0,
      passedIds: [],
      passableIds: (model.layers[0] || []).map((n) => n.id),
      traversedEdges: [],
    };
  }

  /**
   * 点击节点：命中可通过节点则推进，否则仅预览。
   * @param {string} id 节点 id
   * @param {boolean} previewOnly 为 true 时强制只预览（预留给外部，如 HUD 按钮）
   */
  select(id, previewOnly = false) {
    const state = this.store.get();
    const progress = state.progress;

    if (!previewOnly && progress && progress.passableIds.includes(id)) {
      this._pass(id, state.model, progress);
      return;
    }

    this.store.set({ selectedId: id });
    this.bus.emit('node:selected', { id, passed: false });
  }

  /** 通过节点：记录路径、推进层数、计算下一批可通过节点。 */
  _pass(id, model, progress) {
    const nextLayer = model.byId[id].layer + 1;
    const passableIds = model.edges
      .filter((e) => e.a === id && model.byId[e.b]?.layer === nextLayer)
      .map((e) => e.b);
    const traversedEdges = [
      ...progress.traversedEdges,
      ...model.edges.filter((e) => e.a === id && passableIds.includes(e.b)).map((e) => `${e.a}>${e.b}`),
    ];
    const newProgress = {
      currentLayer: nextLayer,
      passedIds: [...progress.passedIds, id],
      passableIds,
      traversedEdges,
    };

    this.store.set({ progress: newProgress, selectedId: id });
    this.bus.emit('node:passed', { id, progress: newProgress });
  }
}
