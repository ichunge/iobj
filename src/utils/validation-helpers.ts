import type { ValidationError } from '../types.js';
import { unwrapRaw } from './clone-diff.js';

/**
 * 判断字段值是否为空（用于 skipEmpty 选项：undefined / null / '' / 空数组视为“空”）
 */
export function isEmptyValue(value: unknown): boolean {
  const raw = unwrapRaw(value);
  if (raw === undefined || raw === null || raw === '') return true;
  if (Array.isArray(raw) && raw.length === 0) return true;
  return false;
}

/**
 * 深度比较两组标准化校验错误是否一致，避免相同错误重复触发 validChange 通知
 */
export function areErrorsEqual(
  a: readonly ValidationError[],
  b: readonly ValidationError[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].message !== b[i].message ||
      a[i].code !== b[i].code ||
      a[i].source !== b[i].source
    ) {
      return false;
    }
    const pathA = a[i].path;
    const pathB = b[i].path;
    if ((pathA?.length ?? 0) !== (pathB?.length ?? 0)) return false;
    if (pathA && pathB) {
      for (let j = 0; j < pathA.length; j++) {
        if (pathA[j] !== pathB[j]) return false;
      }
    }
  }
  return true;
}

/**
 * 将模型级校验错误按 path 首段分发：
 * - 命中已知字段名 → 归入 routedByField，挂载到对应字段
 * - 无 path 或未命中字段 → 归入 unrouted，保留在 model.errors 上
 */
export function routeErrorsByPath(
  issues: readonly ValidationError[],
  hasField: (key: string) => boolean,
): {
  routedByField: Map<string, ValidationError[]>;
  unrouted: ValidationError[];
} {
  const routedByField = new Map<string, ValidationError[]>();
  const unrouted: ValidationError[] = [];

  for (const issue of issues) {
    const firstSeg = issue.path?.[0];
    const fieldKey = firstSeg !== undefined ? String(firstSeg) : undefined;
    if (fieldKey && hasField(fieldKey)) {
      const list = routedByField.get(fieldKey) ?? [];
      list.push(issue);
      routedByField.set(fieldKey, list);
    } else {
      unrouted.push(issue);
    }
  }

  return { routedByField, unrouted };
}

/** 单次校验任务的竞态凭据 */
export interface ValidationRunTicket {
  /** 本次校验的递增版本号 */
  readonly seq: number;
  /** 可传递给 fetch 等异步操作的取消信号 */
  readonly signal: AbortSignal;
  /** 判断本次校验是否已被更新的校验或 cancel() 作废 */
  isStale(): boolean;
}

/**
 * 通用异步校验调度器（Field 与 Model 共用）：
 * 统一封装版本号防乱序覆盖、AbortController 取消、防抖定时器与在途 Promise 追踪
 */
export class ValidationRunner {
  /** 单调递增版本号，用于识别并丢弃过期的异步校验结果 */
  private _seq = 0;
  /** 当前最新在途校验对应的 AbortController */
  private _abortController: AbortController | null = null;
  /** 当前在途校验的 Promise，供 sync() 等待完成 */
  private _inFlight: Promise<any> | null = null;
  /** 当前防抖定时器句柄 */
  private _debounceTimer: ReturnType<typeof setTimeout> | null = null;

  get inFlight(): Promise<any> | null {
    return this._inFlight;
  }

  /** 当前是否存在尚未结束的异步校验 */
  get isRunning(): boolean {
    return this._inFlight !== null;
  }

  /** 清理尚未触发的防抖定时器 */
  clearDebounce(): void {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  /** 按指定延迟防抖调度一次校验触发 */
  scheduleDebounce(delay: number, fn: () => void): void {
    this.clearDebounce();
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      fn();
    }, delay);
  }

  /** 作废所有待执行防抖任务与在途异步校验（用于 reset / setErrors / destroy） */
  cancel(): void {
    this.clearDebounce();
    this._seq++;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._inFlight = null;
  }

  /** 启动新一轮受竞态保护的异步校验，自动中止上一轮在途请求 */
  run<T>(executor: (ticket: ValidationRunTicket) => Promise<T>): Promise<T> {
    this.clearDebounce();
    const seq = ++this._seq;
    this._abortController?.abort();
    const controller = new AbortController();
    this._abortController = controller;

    const ticket: ValidationRunTicket = {
      seq,
      signal: controller.signal,
      isStale: () => seq !== this._seq || controller.signal.aborted,
    };

    let task!: Promise<T>;
    task = executor(ticket).finally(() => {
      if (this._inFlight === task) {
        this._inFlight = null;
      }
      if (this._abortController === controller) {
        this._abortController = null;
      }
    });

    this._inFlight = task;
    return task;
  }

  /** 等待所有在途校验任务全部落定（处理链式连续触发的场景） */
  async waitAll(): Promise<void> {
    while (this._inFlight) {
      await this._inFlight;
    }
  }
}
