import { Emitter } from './utils/emitter.js';
import {
  STATUS_NODE_SYMBOL,
  type AggregatedStatusKey,
  type StatusNodeEvents,
  type StatusSummary,
} from './types.js';

/** 可参与自底向上状态聚合的最小节点契约 */
export interface AggregatableNode {
  readonly isDirty: boolean;
  readonly isTouched: boolean;
  readonly isValidating: boolean;
  readonly isValid: boolean | undefined;
  readonly isDisabled?: boolean;
  readonly isHidden?: boolean;
}

/** 聚合计算附加选项 */
export interface AggregationOptions {
  /** 是否在聚合 isDirty / isTouched 时忽略 disabled / hidden 节点（默认 false） */
  ignoreInactiveDirty?: boolean;
  /** 容器自身的额外校验状态（如模型级跨字段规则） */
  selfValid?: boolean | undefined;
  /** 容器自身是否配置了额外校验规则 */
  hasSelfRule?: boolean;
  /** 容器自身是否正在校验 */
  selfValidating?: boolean;
}

/** 状态键到细粒度变更事件名的映射 */
export const STATUS_EVENT_MAP: Record<AggregatedStatusKey, keyof StatusNodeEvents> = {
  isDirty: 'modifiedChange',
  isTouched: 'touchedChange',
  isValidating: 'validatingChange',
  isValid: 'validChange',
};

/** 全部可聚合状态键列表 */
export const ALL_STATUS_KEYS: readonly AggregatedStatusKey[] = [
  'isDirty',
  'isTouched',
  'isValidating',
  'isValid',
];

/** 判断节点是否为活跃节点（非禁用且非隐藏） */
export function isActiveNode(node: AggregatableNode): boolean {
  return !node.isDisabled && !node.isHidden;
}

/**
 * 声明式状态归约器集合（自底向上冒泡聚合的核心规则）：
 * - isDirty / isTouched / isValidating: 布尔 OR 归约（任一子节点为 true → 父级为 true）
 * - isValid: 三态短路归约（false > undefined > true；空集合为 undefined，自动排除非活跃子节点）
 */
export const STATUS_REDUCERS = {
  isDirty(nodes: readonly AggregatableNode[], opts: AggregationOptions = {}): boolean {
    const list = opts.ignoreInactiveDirty ? nodes.filter(isActiveNode) : nodes;
    return list.some((n) => n.isDirty === true);
  },

  isTouched(nodes: readonly AggregatableNode[], opts: AggregationOptions = {}): boolean {
    const list = opts.ignoreInactiveDirty ? nodes.filter(isActiveNode) : nodes;
    return list.some((n) => n.isTouched === true);
  },

  isValidating(nodes: readonly AggregatableNode[], opts: AggregationOptions = {}): boolean {
    if (opts.selfValidating) return true;
    return nodes.some((n) => n.isValidating === true);
  },

  isValid(
    nodes: readonly AggregatableNode[],
    opts: AggregationOptions = {},
  ): boolean | undefined {
    const active = nodes.filter(isActiveNode);

    // 容器自身规则失败具有最高优先级
    if (opts.hasSelfRule && opts.selfValid === false) {
      return false;
    }

    if (active.length === 0) {
      return opts.hasSelfRule ? opts.selfValid : undefined;
    }

    if (active.some((n) => n.isValid === false)) {
      return false;
    }

    if (
      active.some((n) => n.isValid === undefined) ||
      (opts.hasSelfRule && opts.selfValid === undefined)
    ) {
      return undefined;
    }

    return true;
  },
} as const;

/** 判断任意对象是否为 StatusNode（Field / Model）实例 */
export function isStatusNode(val: unknown): val is StatusNode {
  return val !== null && typeof val === 'object' && STATUS_NODE_SYMBOL in val;
}

// ========== WeakMap 隔离节点内部状态 ==========

interface StatusNodeInternal {
  /** 节点级事件总线 */
  emitter: Emitter<StatusNodeEvents>;
  /** 节点是否已销毁 */
  destroyed: boolean;
  /** 状态递增版本号，用于驱动框架适配层和快照失效 */
  version: number;
  /** 缓存的状态摘要快照，保证 getSnapshot() 在无变更时返回同一引用 */
  snapshot: StatusSummary | null;
  /** 嵌套 batch() 调用深度 */
  batchDepth: number;
  /** 当前 batch 期间是否产生了需要合并派发的 stateChange */
  batchDirty: boolean;
}

/** 通过 WeakMap 隔离节点内部运行态，避免污染实例自身属性 */
const nodeStateMap = new WeakMap<StatusNode, StatusNodeInternal>();

function getNodeInternal(node: StatusNode): StatusNodeInternal {
  let state = nodeStateMap.get(node);
  if (!state) {
    state = {
      emitter: new Emitter<StatusNodeEvents>(),
      destroyed: false,
      version: 0,
      snapshot: null,
      batchDepth: 0,
      batchDirty: false,
    };
    nodeStateMap.set(node, state);
  }
  return state;
}

function flushStateChange(node: StatusNode, state: StatusNodeInternal): void {
  state.version++;
  state.snapshot = null;
  state.emitter.emit('stateChange', node);
}

/** @internal 批量更新上下文：将嵌套的多次状态修改合并为单次 stateChange 通知 */
export function batchNode<T>(node: StatusNode, fn: () => T): T {
  const state = getNodeInternal(node);
  state.batchDepth++;
  try {
    return fn();
  } finally {
    state.batchDepth--;
    if (state.batchDepth === 0 && state.batchDirty) {
      state.batchDirty = false;
      flushStateChange(node, state);
    }
  }
}

/** @internal 通知订阅方节点状态发生变化（处于 batch 内时延迟到批次结束合并触发） */
export function notifyNodeStateChange(node: StatusNode): void {
  const state = getNodeInternal(node);
  if (state.destroyed) return;
  if (state.batchDepth > 0) {
    state.batchDirty = true;
    return;
  }
  flushStateChange(node, state);
}

/** @internal 更新单个状态位，仅在值变化或 forceEmit 时派发细粒度事件与 statusChange */
export function setNodeStatus<K extends AggregatedStatusKey>(
  node: StatusNode,
  key: K,
  nextValue: StatusSummary[K],
  forceEmit = false,
): boolean {
  const changed = node[key] !== nextValue;
  if (!changed && !forceEmit) return false;

  (node as Record<AggregatedStatusKey, boolean | undefined>)[key] = nextValue;
  const state = getNodeInternal(node);
  state.emitter.emit(STATUS_EVENT_MAP[key], nextValue as never, node);
  state.emitter.emit('statusChange', key, nextValue, node);
  notifyNodeStateChange(node);
  return true;
}

/** @internal 通过节点内部事件总线派发自定义事件 */
export function emitNodeEvent<K extends keyof StatusNodeEvents>(
  node: StatusNode,
  event: K,
  ...args: StatusNodeEvents[K]
): void {
  getNodeInternal(node).emitter.emit(event, ...args);
}

/**
 * 统一状态节点基类（Field 与 Model 的共同父类）
 * 提供四大聚合状态、事件订阅、快照查询（兼容 useSyncExternalStore / Vue 适配层）与销毁生命周期
 */
export abstract class StatusNode {
  readonly [STATUS_NODE_SYMBOL] = true;

  /** 是否相对基线发生修改 */
  isDirty = false;
  /** 是否已被交互/访问 */
  isTouched = false;
  /** 是否正在执行异步校验 */
  isValidating = false;
  /** 三态校验结果：undefined（未校验）| true（通过）| false（失败） */
  isValid: boolean | undefined = undefined;

  constructor() {
    getNodeInternal(this);
  }

  /** 状态递增版本号 */
  get version(): number {
    return getNodeInternal(this).version;
  }

  /** 是否已调用 destroy() 释放 */
  get isDestroyed(): boolean {
    return getNodeInternal(this).destroyed;
  }

  /** 订阅节点事件，返回取消订阅函数 */
  on<K extends keyof StatusNodeEvents>(
    event: K,
    listener: (...args: StatusNodeEvents[K]) => void,
  ): () => void {
    return getNodeInternal(this).emitter.on(event, listener);
  }

  /** 取消节点事件订阅 */
  off<K extends keyof StatusNodeEvents>(
    event: K,
    listener?: (...args: StatusNodeEvents[K]) => void,
  ): void {
    getNodeInternal(this).emitter.off(event, listener);
  }

  /** 一次性订阅节点事件 */
  once<K extends keyof StatusNodeEvents>(
    event: K,
    listener: (...args: StatusNodeEvents[K]) => void,
  ): () => void {
    return getNodeInternal(this).emitter.once(event, listener);
  }

  /** 订阅节点任意状态或值变更（供 Vue/React 等框架适配层桥接） */
  subscribe(listener: () => void): () => void {
    return getNodeInternal(this).emitter.on('stateChange', () => listener());
  }

  /** 返回当前状态摘要的稳定引用快照 */
  getSnapshot(): StatusSummary {
    const state = getNodeInternal(this);
    if (!state.snapshot) {
      state.snapshot = {
        isDirty: this.isDirty,
        isTouched: this.isTouched,
        isValidating: this.isValidating,
        isValid: this.isValid,
      };
    }
    return state.snapshot;
  }

  /** 等待所有排队微任务与在途异步校验全部完成 */
  abstract sync(): Promise<this>;

  /** 销毁节点，清空所有事件监听并阻止后续异步副作用 */
  destroy(): void {
    const state = getNodeInternal(this);
    state.destroyed = true;
    state.emitter.clear();
  }
}
