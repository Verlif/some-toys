/**
 * 地图控制器：连接状态、生成算法与视图，并处理选中联动。
 * 通过事件总线与外界通信，保持模块解耦。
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
    });
  }

  generate(layerCount, weights) {
    const model = this.generator.generate(layerCount, weights);
    this.store.set({ model, layerCount, selectedId: null });
    this.bus.emit('map:generated', model);
  }

  regenerate() {
    this.generate(this.store.get('layerCount'), this.store.get('weights'));
  }

  select(id) {
    this.store.set({ selectedId: id });
    this.bus.emit('node:selected', id);
  }
}
