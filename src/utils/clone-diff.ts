import { RAW_SYMBOL, STATUS_NODE_SYMBOL } from '../types.js';

/**
 * 判断两个值是否相同（同值相等：NaN 等于 NaN，+0 等于 -0）
 */
export function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * 递归解包代理获取底层原始对象
 */
export function unwrapRaw<T>(val: T): T {
  let current: any = val;
  while (current !== null && typeof current === 'object') {
    const raw = current[RAW_SYMBOL];
    if (raw === undefined || raw === current) break;
    current = raw;
  }
  return current as T;
}

/**
 * 判断是否为纯对象（不含 Date / RegExp / File / Blob / Map / Set / 自定义类实例）
 */
export function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object') return false;
  if (STATUS_NODE_SYMBOL in val) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isStatusNodeObject(val: unknown): boolean {
  return val !== null && typeof val === 'object' && STATUS_NODE_SYMBOL in val;
}

function isBinaryLike(val: unknown): boolean {
  if (typeof File !== 'undefined' && val instanceof File) return true;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return true;
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) return true;
  return false;
}

/**
 * 安全深拷贝
 * - 支持循环引用（WeakMap）
 * - 正确克隆 Date / RegExp / Map / Set / Array / 纯对象
 * - 保留 File / Blob / StatusNode / 非纯类实例引用（不破坏为 `{}`）
 */
export function clone<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  const raw = unwrapRaw(value);
  if (raw === null || typeof raw !== 'object') {
    return raw;
  }

  if (isStatusNodeObject(raw) || isBinaryLike(raw) || raw instanceof Error) {
    return raw;
  }

  if (raw instanceof Date) {
    return new Date(raw.getTime()) as unknown as T;
  }

  if (raw instanceof RegExp) {
    const copy = new RegExp(raw.source, raw.flags);
    copy.lastIndex = raw.lastIndex;
    return copy as unknown as T;
  }

  if (seen.has(raw)) {
    return seen.get(raw) as T;
  }

  if (Array.isArray(raw)) {
    const copy: unknown[] = [];
    seen.set(raw, copy);
    for (let i = 0; i < raw.length; i++) {
      copy[i] = clone(raw[i], seen);
    }
    return copy as unknown as T;
  }

  if (raw instanceof Map) {
    const copy = new Map();
    seen.set(raw, copy);
    for (const [k, v] of raw.entries()) {
      copy.set(clone(k, seen), clone(v, seen));
    }
    return copy as unknown as T;
  }

  if (raw instanceof Set) {
    const copy = new Set();
    seen.set(raw, copy);
    for (const v of raw.values()) {
      copy.add(clone(v, seen));
    }
    return copy as unknown as T;
  }

  if (isPlainObject(raw)) {
    const copy: Record<string, unknown> = {};
    seen.set(raw, copy);
    for (const key of Object.keys(raw)) {
      copy[key] = clone(raw[key], seen);
    }
    return copy as unknown as T;
  }

  // 非纯对象（如自定义类实例、DOM 节点等）保留原引用
  return raw;
}

/**
 * 安全深度比较
 * - 正确处理 NaN、循环引用、Date（含 Invalid Date）、RegExp、Map、Set
 * - File / Blob / 非纯类实例按引用比较，不会因 Object.keys 为空误判相等
 */
export function deepEqual(
  a: unknown,
  b: unknown,
  seen = new WeakMap<object, WeakSet<object>>(),
): boolean {
  const rawA = unwrapRaw(a);
  const rawB = unwrapRaw(b);

  if (sameValueZero(rawA, rawB)) return true;

  if (
    rawA === null ||
    rawB === null ||
    typeof rawA !== 'object' ||
    typeof rawB !== 'object'
  ) {
    return false;
  }

  // StatusNode / File / Blob 等内置或实例对象按引用比较（走到此处说明引用不同）
  if (isStatusNodeObject(rawA) || isStatusNodeObject(rawB)) return false;
  if (isBinaryLike(rawA) || isBinaryLike(rawB)) return false;

  if (rawA instanceof Date && rawB instanceof Date) {
    return sameValueZero(rawA.getTime(), rawB.getTime());
  }
  if (rawA instanceof Date || rawB instanceof Date) return false;

  if (rawA instanceof RegExp && rawB instanceof RegExp) {
    return rawA.source === rawB.source && rawA.flags === rawB.flags;
  }
  if (rawA instanceof RegExp || rawB instanceof RegExp) return false;

  // 循环引用检查
  let comparedWith = seen.get(rawA);
  if (comparedWith?.has(rawB)) return true;
  if (!comparedWith) {
    comparedWith = new WeakSet();
    seen.set(rawA, comparedWith);
  }
  comparedWith.add(rawB);

  if (Array.isArray(rawA) && Array.isArray(rawB)) {
    if (rawA.length !== rawB.length) return false;
    for (let i = 0; i < rawA.length; i++) {
      if (!deepEqual(rawA[i], rawB[i], seen)) return false;
    }
    return true;
  }
  if (Array.isArray(rawA) || Array.isArray(rawB)) return false;

  if (rawA instanceof Map && rawB instanceof Map) {
    if (rawA.size !== rawB.size) return false;
    for (const [k, v] of rawA.entries()) {
      if (!rawB.has(k) || !deepEqual(v, rawB.get(k), seen)) return false;
    }
    return true;
  }
  if (rawA instanceof Map || rawB instanceof Map) return false;

  if (rawA instanceof Set && rawB instanceof Set) {
    if (rawA.size !== rawB.size) return false;
    const bValues = [...rawB.values()];
    for (const valA of rawA.values()) {
      if (rawB.has(valA)) continue;
      const matchedIdx = bValues.findIndex((valB) => deepEqual(valA, valB, seen));
      if (matchedIdx === -1) return false;
      bValues.splice(matchedIdx, 1);
    }
    return true;
  }
  if (rawA instanceof Set || rawB instanceof Set) return false;

  if (!isPlainObject(rawA) || !isPlainObject(rawB)) {
    return false;
  }

  const keysA = Object.keys(rawA);
  const keysB = Object.keys(rawB);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(rawB, key) ||
      !deepEqual(rawA[key], rawB[key], seen)
    ) {
      return false;
    }
  }

  return true;
}

export function isDiff(a: unknown, b: unknown): boolean {
  return !deepEqual(a, b);
}
