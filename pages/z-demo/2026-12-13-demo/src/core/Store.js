/**
 * 极简状态容器：集中保存应用状态，变更时通知订阅者。
 * 后续可替换为更完整的响应式实现而不影响调用方。
 */
export class Store {
  constructor(initial = {}) {
    this.state = { ...initial };
    this._subs = new Set();
  }

  get(key) {
    return key === undefined ? this.state : this.state[key];
  }

  set(patch) {
    Object.assign(this.state, patch);
    this._subs.forEach((fn) => fn(this.state));
  }

  subscribe(fn) {
    this._subs.add(fn);
    return () => this._subs.delete(fn);
  }
}
