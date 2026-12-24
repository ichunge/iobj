export type EventMap = Record<string, any[]>;
export type EventListener<Args extends any[]> = (...args: Args) => void;

/**
 * 零依赖、强类型、支持多参数的轻量级事件总线
 */
export class Emitter<Events extends EventMap = EventMap> {
  /** 事件名 -> 监听器集合（Set 自动去重） */
  private readonly listeners = new Map<keyof Events, Set<EventListener<any>>>();

  /** 订阅事件，返回对应的取消订阅函数 */
  on<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => this.off(event, listener);
  }

  /** 取消指定事件监听；不传 listener 时清空该事件全部监听器 */
  off<K extends keyof Events>(event: K, listener?: EventListener<Events[K]>): void {
    if (!listener) {
      this.listeners.delete(event);
      return;
    }
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(event);
    }
  }

  /** 仅触发一次的事件订阅，触发前先自动解除监听 */
  once<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): () => void {
    const wrapped: EventListener<Events[K]> = (...args) => {
      off();
      listener(...args);
    };
    const off = this.on(event, wrapped);
    return off;
  }

  /** 派发事件并支持传递多个参数 */
  emit<K extends keyof Events>(event: K, ...args: Events[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    // 复制快照遍历，防止回调内执行 off() 导致后续监听器被跳过
    for (const fn of [...set]) {
      fn(...args);
    }
  }

  /** 清空全部事件监听器（用于节点销毁释放内存） */
  clear(): void {
    this.listeners.clear();
  }
}
