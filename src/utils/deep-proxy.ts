import { RAW_SYMBOL, STATUS_NODE_SYMBOL } from '../types.js';
import { isPlainObject, sameValueZero, unwrapRaw } from './clone-diff.js';

/**
 * 判断对象是否适合递归代理：
 * 仅代理数组与纯对象，显式跳过 Date / RegExp / File / Blob / Map / Set / StatusNode / 类实例 / 冻结对象
 */
export function isProxyable(val: unknown): val is Record<PropertyKey, unknown> | unknown[] {
  if (val === null || typeof val !== 'object') return false;
  if (STATUS_NODE_SYMBOL in val) return false;
  if (!Object.isExtensible(val)) return false;
  return Array.isArray(val) || isPlainObject(val);
}

/**
 * 为数组或纯对象创建深度变更监听 Proxy
 */
export function createDeepProxy<T extends object>(
  target: T,
  onMutate: () => void,
): T {
  const rawTarget = unwrapRaw(target);
  if (!isProxyable(rawTarget)) {
    return rawTarget;
  }

  const proxyCache = new WeakMap<object, object>();

  const wrap = <U extends object>(obj: U): U => {
    const raw = unwrapRaw(obj);
    const existing = proxyCache.get(raw);
    if (existing) return existing as U;

    const proxy = new Proxy(raw, handler);
    proxyCache.set(raw, proxy);
    return proxy as U;
  };

  const handler: ProxyHandler<object> = {
    get(obj, prop, receiver) {
      if (prop === RAW_SYMBOL) {
        return obj;
      }

      const value = Reflect.get(obj, prop, receiver);

      if (isProxyable(value)) {
        // 遵守 JS Proxy 不变量：不可配置且不可写的属性必须返回原始值
        const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
        if (desc && !desc.configurable && !desc.writable) {
          return value;
        }
        return wrap(value);
      }

      return value;
    },

    has(obj, prop) {
      if (prop === RAW_SYMBOL) return true;
      return Reflect.has(obj, prop);
    },

    set(obj, prop, value, receiver) {
      const hadKey = Object.prototype.hasOwnProperty.call(obj, prop);
      const oldValue = (obj as Record<PropertyKey, unknown>)[prop];
      const rawValue = unwrapRaw(value);
      const result = Reflect.set(obj, prop, rawValue, receiver);
      if (result && (!hadKey || !sameValueZero(oldValue, rawValue))) {
        onMutate();
      }
      return result;
    },

    deleteProperty(obj, prop) {
      const hadKey = Object.prototype.hasOwnProperty.call(obj, prop);
      const result = Reflect.deleteProperty(obj, prop);
      if (result && hadKey) {
        onMutate();
      }
      return result;
    },
  };

  return wrap(rawTarget);
}

/**
 * 递归解包所有代理，返回纯数据副本
 */
export function toRawDeep<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  const raw = unwrapRaw(value);
  if (raw === null || typeof raw !== 'object') {
    return raw;
  }

  if (STATUS_NODE_SYMBOL in raw) {
    // 嵌套 Model 等状态节点如果实现了 toJSON() 则委托给它
    const maybeSerializable = raw as unknown as { toJSON?: () => unknown };
    if (typeof maybeSerializable.toJSON === 'function') {
      return maybeSerializable.toJSON() as T;
    }
    return raw;
  }

  if (seen.has(raw)) {
    return seen.get(raw) as T;
  }

  if (Array.isArray(raw)) {
    const out: unknown[] = [];
    seen.set(raw, out);
    for (let i = 0; i < raw.length; i++) {
      out[i] = toRawDeep(raw[i], seen);
    }
    return out as unknown as T;
  }

  if (isPlainObject(raw)) {
    const out: Record<string, unknown> = {};
    seen.set(raw, out);
    for (const key of Object.keys(raw)) {
      out[key] = toRawDeep(raw[key], seen);
    }
    return out as unknown as T;
  }

  return raw;
}
