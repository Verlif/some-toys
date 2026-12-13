/**
 * 轻量事件总线：解耦模块间通信。
 * 模块只依赖事件名，不相互持有引用，便于替换/扩展。
 */
export class EventBus {
  constructor() {
    this._handlers = new Map();
  }

  on(type, fn) {
    if (!this._handlers.has(type)) this._handlers.set(type, new Set());
    this._handlers.get(type).add(fn);
    return () => this.off(type, fn);
  }

  off(type, fn) {
    this._handlers.get(type)?.delete(fn);
  }

  emit(type, payload) {
    this._handlers.get(type)?.forEach((fn) => fn(payload));
  }
}
