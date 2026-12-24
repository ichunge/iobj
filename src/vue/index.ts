import { getCurrentScope, onScopeDispose, shallowRef, type ShallowRef } from 'vue';
import type { Field, FieldConstructor, FieldInitOptions } from '../field.js';
import type { Model, ModelConstructor, ModelInitOptions } from '../model.js';
import { StatusNode, isStatusNode } from '../status-node.js';
import { isPlainObject } from '../utils/clone-diff.js';

const VUE_RAW_NODE = Symbol.for('iobj.vue.rawNode');

export interface UseModelOptions<TValues extends Record<string, any> = Record<string, any>>
  extends ModelInitOptions<TValues> {
  /** 作用域销毁（组件卸载）时是否自动调用 model.destroy()，默认 true */
  autoDestroy?: boolean;
}

export interface UseFieldOptions<TModel = any> extends FieldInitOptions<TModel> {
  /** 作用域销毁（组件卸载）时是否自动调用 field.destroy()，默认 true */
  autoDestroy?: boolean;
}

function shouldWrapForVue(val: unknown): val is object {
  if (val === null || typeof val !== 'object') return false;
  if (isStatusNode(val)) return true;
  if (Array.isArray(val)) return true;
  if (isPlainObject(val)) return true;
  return false;
}

/**
 * 为 StatusNode（Model / Field）创建轻量 Vue 3 响应式桥接代理：
 * - 读取任意状态、value、validation、modified、touched、fields 或深层数组/纯对象属性时自动收集依赖
 * - 写入 value 直接透传给 Core，Core 触发 stateChange 后递增 version 驱动 Vue 精确更新
 * - 彻底解决原方案中微任务修改原始对象绕过 Vue Proxy 以及 reset() 需手动 Object.assign 的问题
 */
function createVueReactiveBridge<T extends object>(
  root: T,
  version: ShallowRef<number>,
): T {
  const proxyCache = new WeakMap<object, object>();

  const wrap = <U extends object>(target: U): U => {
    const existing = proxyCache.get(target);
    if (existing) return existing as U;

    const proxy = new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === VUE_RAW_NODE) {
          return obj;
        }

        // 建立 Vue 响应式依赖
        void version.value;

        const val = Reflect.get(obj, prop, obj);

        if (typeof val === 'function') {
          // 数组的迭代器绑定到 proxy，使 v-for 遍历对象元素时仍具备响应式追踪
          if (prop === Symbol.iterator && Array.isArray(obj)) {
            return val.bind(receiver);
          }
          return val.bind(obj);
        }

        if (shouldWrapForVue(val)) {
          const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
          if (desc && !desc.configurable && !desc.writable) {
            return val;
          }
          return wrap(val);
        }

        return val;
      },

      set(obj, prop, value) {
        return Reflect.set(obj, prop, value, obj);
      },

      deleteProperty(obj, prop) {
        return Reflect.deleteProperty(obj, prop);
      },

      has(obj, prop) {
        void version.value;
        return Reflect.has(obj, prop);
      },

      ownKeys(obj) {
        void version.value;
        return Reflect.ownKeys(obj);
      },
    });

    proxyCache.set(target, proxy);
    return proxy;
  };

  return wrap(root);
}

/**
 * 从 useModel / useField 返回的桥接对象中提取底层原始 Model / Field 实例
 */
export function toRawNode<T extends StatusNode>(proxy: T): T {
  if (proxy && typeof proxy === 'object' && VUE_RAW_NODE in proxy) {
    return (proxy as unknown as Record<symbol, T>)[VUE_RAW_NODE];
  }
  return proxy;
}

/**
 * 在 Vue 3 中以零样板代码方式使用 Model：
 * - 自动桥接 stateChange 到 Vue 响应式系统（v-model / watch / computed / reset / 异步校验全链路自动响应）
 * - 在组件卸载或 effectScope 销毁时自动取消订阅并释放资源
 */
export function useModel<
  TValues extends Record<string, any>,
  TFields extends Record<string, StatusNode>,
>(
  ModelClassOrInstance: ModelConstructor<TValues, TFields> | Model<TValues, TFields>,
  initialData?: Partial<TValues> | null,
  options: UseModelOptions<TValues> = {},
): Model<TValues, TFields> {
  const { autoDestroy = true, ...initOptions } = options;
  const isExistingInstance = isStatusNode(ModelClassOrInstance);
  const instance = isExistingInstance
    ? (ModelClassOrInstance as Model<TValues, TFields>)
    : new (ModelClassOrInstance as ModelConstructor<TValues, TFields>)(initialData, initOptions);

  const version = shallowRef(0);
  const stop = instance.subscribe(() => {
    version.value++;
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stop();
      // 传入外部已有实例时默认不自动 destroy，避免意外破坏外部状态
      if (!isExistingInstance && autoDestroy) {
        instance.destroy();
      }
    });
  }

  return createVueReactiveBridge(instance, version);
}

/**
 * 在 Vue 3 中以零样板代码方式使用单个 Field
 */
export function useField<TValue = any, TModel = any>(
  FieldClassOrInstance: FieldConstructor<TValue, TModel> | Field<TValue, TModel>,
  initialValue?: TValue,
  options: UseFieldOptions<TModel> = {},
): Field<TValue, TModel> {
  const { autoDestroy = true, ...initOptions } = options;
  const isExistingInstance = isStatusNode(FieldClassOrInstance);
  const instance = isExistingInstance
    ? (FieldClassOrInstance as Field<TValue, TModel>)
    : new (FieldClassOrInstance as FieldConstructor<TValue, TModel>)(initialValue, initOptions);

  const version = shallowRef(0);
  const stop = instance.subscribe(() => {
    version.value++;
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stop();
      if (!isExistingInstance && autoDestroy) {
        instance.destroy();
      }
    });
  }

  return createVueReactiveBridge(instance, version);
}
