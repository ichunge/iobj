import {
  ALL_STATUS_KEYS,
  STATUS_REDUCERS,
  StatusNode,
  batchNode,
  emitNodeEvent,
  isStatusNode,
  notifyNodeStateChange,
  setNodeStatus,
} from './status-node.js';
import {
  FIELD_CLASS_SYMBOL,
  MODEL_CLASS_SYMBOL,
  type AggregatedStatusKey,
  type ExternalErrorInput,
  type ValidateOptions,
  type ValidateTrigger,
  type ValidationError,
  type ValidatorFn,
} from './types.js';
import { clone, isDiff, isPlainObject, sameValueZero, unwrapRaw } from './utils/clone-diff.js';
import { createDeepProxy, isProxyable, toRawDeep } from './utils/deep-proxy.js';
import {
  ValidationRunner,
  areErrorsEqual,
  isEmptyValue,
} from './utils/validation-helpers.js';
import {
  ValidateAdapter,
  ValidateAdapterError,
  normalizeValidationErrors,
} from './validate.js';

/** 支持静态布尔值或基于所属 Model 动态计算的控制标记 */
export type DynamicFlag<TModel = any> = boolean | ((model: TModel | undefined) => boolean);

/** defineField 字段定义配置 */
export interface FieldOptions<TValue = any, TModel = any> {
  /** 字段名称 */
  name?: string;
  /** 默认值（支持工厂函数；引用类型会在实例化时自动深拷贝隔离） */
  defaultValue?: TValue | (() => TValue);
  /** 写入 value 时立即执行的输入归一化函数 */
  parse?: (value: any) => TValue;
  /** 格式化函数（默认在 touch() 时执行，避免输入过程吞掉空格/负号等） */
  format?: (value: TValue) => TValue;
  /** format 触发时机：'touch'（默认）| 'change' | 'manual' */
  formatOn?: 'change' | 'touch' | 'manual';
  /** 输出 toJSON() / getRawValue() 时的数据转换函数 */
  transform?: (value: TValue) => any;
  /** 自定义校验函数，或已注册的校验适配器名称（如 'zod'） */
  validator?: ValidatorFn<TValue, TModel, Field<TValue, TModel>> | string;
  /** 校验规则对象（原生支持 Standard Schema / Zod / 自定义适配器规则） */
  rule?: any;
  /** 校验触发时机（不指定时继承所属 Model 配置，独立使用时默认 'change'） */
  validateOn?: ValidateTrigger;
  /** 自动校验防抖毫秒数（默认 0） */
  debounce?: number;
  /** 声明依赖的同级字段名；依赖值变化时自动重新校验当前字段 */
  deps?: readonly string[];
  /** 是否禁用（禁用时跳过校验且不阻塞 Model.isValid） */
  disabled?: DynamicFlag<TModel>;
  /** 是否只读（只读时通过 setter 赋值会被静默忽略） */
  readonly?: DynamicFlag<TModel>;
  /** 是否隐藏（隐藏时跳过校验且不阻塞 Model.isValid） */
  hidden?: DynamicFlag<TModel>;
  /** 自定义业务元信息（如 label、placeholder、控件配置等） */
  meta?: Record<string, any>;
}

/** 实例化 Field 时的运行时覆盖选项 */
export interface FieldInitOptions<TModel = any> {
  name?: string;
  model?: TModel;
  validateOn?: ValidateTrigger;
  isDirty?: boolean;
  isTouched?: boolean;
  isValid?: boolean | undefined;
  errors?: ValidationError[];
}

/** defineField 返回的字段构造器类型 */
export interface FieldConstructor<TValue = any, TModel = any> {
  new (initialValue?: TValue, opts?: FieldInitOptions<TModel>): Field<TValue, TModel>;
  readonly [FIELD_CLASS_SYMBOL]: true;
  readonly _fieldName?: string;
  readonly _options: FieldOptions<TValue, TModel>;
}

// ========== WeakMap 内部状态与模块级辅助函数 ==========

interface FieldInternalState<TValue = any, TModel = any> {
  /** 字段定义期配置 */
  options: FieldOptions<TValue, TModel>;
  /** 从父 Model 继承的默认校验触发策略 */
  inheritedValidateOn?: ValidateTrigger;
  /** 当前字段值（数组或纯对象会自动包裹深度变更 Proxy） */
  value: TValue;
  /** 上一次微任务结算时的值快照，用于判断是否发生实质变更 */
  prevSnapshot: TValue;
  /** 字段自身校验器产生的错误 */
  validationErrors: ValidationError[];
  /** 通过 setErrors() 注入的外部/服务端错误 */
  externalErrors: ValidationError[];
  /** 模型级跨字段规则按 path 路由下来的错误 */
  modelErrors: ValidationError[];
  /** 是否已排队微任务，合并同一事件循环内的多次连续写入 */
  pendingMicrotask: boolean;
  /** 当前排队微任务的 Promise，供 validate()/sync() 等待而不死锁 */
  microtaskPromise: Promise<void> | null;
  /** 本轮微任务是否跳过自动校验（由 setValue({ validate: false }) 或 reset() 控制） */
  skipNextAutoValidate: boolean;
  /** 异步校验调度器（版本号竞态保护 + AbortController + 防抖） */
  runner: ValidationRunner;
  /** 自定义函数式校验器 */
  validatorFn?: ValidatorFn<TValue, TModel, Field<TValue, TModel>>;
  /** 基于规则对象的适配器校验器 */
  adapter?: ValidateAdapter;
  /** 若字段值为 StatusNode 数组（如 Model[]），保存所有子节点取消订阅函数 */
  childUnsubs: Array<() => void>;
}

/** 字段内部运行态 WeakMap，避免在 Field 实例上暴露过多私有属性 */
const fieldStateMap = new WeakMap<Field<any, any>, FieldInternalState<any, any>>();

function getFieldState<TValue, TModel>(
  field: Field<TValue, TModel>,
): FieldInternalState<TValue, TModel> {
  return fieldStateMap.get(field) as FieldInternalState<TValue, TModel>;
}

/** 计算静态或动态控制标记（disabled / readonly / hidden） */
function evalDynamicFlag<TModel>(
  flag: DynamicFlag<TModel> | undefined,
  model: TModel | undefined,
): boolean {
  return typeof flag === 'function' ? Boolean(flag(model)) : Boolean(flag);
}

/** 对输入值依次执行 parse 与（当 formatOn === 'change' 时的）format */
function applyInputTransforms<TValue>(
  val: any,
  opts: FieldOptions<TValue, any>,
): TValue {
  let result = opts.parse ? opts.parse(val) : val;
  if (opts.format && opts.formatOn === 'change') {
    result = opts.format(result);
  }
  return result;
}

/** 从数组字段值中提取所有 StatusNode 子节点（如 Model[] 场景） */
function getChildStatusNodes(value: unknown): StatusNode[] {
  const raw = unwrapRaw(value);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is StatusNode => isStatusNode(item));
}

function clearChildSubscriptions(state: FieldInternalState): void {
  for (const unsub of state.childUnsubs) unsub();
  state.childUnsubs = [];
}

/** 结合自身值变化与子 StatusNode 的脏状态重算当前字段 isDirty */
function recomputeDirty(field: Field, state: FieldInternalState): void {
  const valueDirty = isDiff(state.value, field.initVal);
  const childNodes = getChildStatusNodes(state.value);
  const childDirty = childNodes.length > 0 && STATUS_REDUCERS.isDirty(childNodes);
  setNodeStatus(field, 'isDirty', valueDirty || childDirty);
}

/** 当数组中的子 StatusNode 状态变化时，按统一归约规则冒泡更新当前 Field */
function recomputeFromChildren(
  field: Field,
  state: FieldInternalState,
  keys: readonly AggregatedStatusKey[] = ALL_STATUS_KEYS,
): void {
  const childNodes = getChildStatusNodes(state.value);
  if (childNodes.length === 0) return;

  batchNode(field, () => {
    for (const key of keys) {
      if (key === 'isDirty') {
        recomputeDirty(field, state);
      } else if (key === 'isTouched') {
        setNodeStatus(field, 'isTouched', field.isTouched || STATUS_REDUCERS.isTouched(childNodes));
      } else if (key === 'isValidating') {
        setNodeStatus(
          field,
          'isValidating',
          state.runner.isRunning || STATUS_REDUCERS.isValidating(childNodes),
        );
      } else if (key === 'isValid') {
        const childValid = STATUS_REDUCERS.isValid(childNodes);
        setNodeStatus(field, 'isValid', field.errors.length > 0 ? false : childValid);
      }
    }
  });
}

/** 同步绑定数组内所有 StatusNode 元素的状态冒泡监听 */
function syncChildSubscriptions(field: Field, state: FieldInternalState): void {
  clearChildSubscriptions(state);
  const childNodes = getChildStatusNodes(state.value);
  if (childNodes.length === 0) return;

  for (const child of childNodes) {
    const offStatus = child.on('statusChange', (key) => {
      recomputeFromChildren(field, state, [key]);
    });
    const offState = child.on('stateChange', () => {
      notifyNodeStateChange(field);
    });
    state.childUnsubs.push(offStatus, offState);
  }
}

/** 为可代理的数组或纯对象包裹深度监听 Proxy，内置类型（Date/File 等）直接原样返回 */
function wrapFieldValue<TValue>(
  field: Field<TValue, any>,
  state: FieldInternalState<TValue, any>,
  val: TValue,
): TValue {
  if (!isProxyable(val)) return val;
  return createDeepProxy(val as unknown as object, () => {
    if (field.isDestroyed) return;
    syncChildSubscriptions(field, state);
    emitNodeEvent(field, 'valueChange', state.value, state.prevSnapshot, field);
    notifyNodeStateChange(field);
    scheduleFieldChange(field, state);
  }) as unknown as TValue;
}

/**
 * 微任务批处理调度：
 * 将同一事件循环内的多次连续赋值合并为一次脏检查与自动校验触发
 */
function scheduleFieldChange(field: Field, state: FieldInternalState): void {
  if (field.isDestroyed || state.pendingMicrotask) return;
  state.pendingMicrotask = true;

  state.microtaskPromise = new Promise<void>((resolve) => {
    queueMicrotask(() => {
      state.pendingMicrotask = false;
      state.microtaskPromise = null;

      if (field.isDestroyed) {
        resolve();
        return;
      }

      const skipAuto = state.skipNextAutoValidate;
      state.skipNextAutoValidate = false;

      const changedFromPrev = isDiff(state.prevSnapshot, state.value);
      recomputeDirty(field, state);

      if (!changedFromPrev) {
        resolve();
        return;
      }

      state.prevSnapshot = clone(state.value);

      if (!skipAuto) {
        const trigger = field.resolveValidateOn();
        const shouldAutoValidate =
          trigger === 'change' || (trigger === 'touched' && field.isTouched);

        if (shouldAutoValidate) {
          const delay = state.options.debounce ?? 0;
          if (delay > 0) {
            state.runner.scheduleDebounce(delay, () => {
              if (!field.isDestroyed) {
                void field.validate().catch(() => {});
              }
            });
          } else {
            void field.validate().catch(() => {});
          }
        } else if (field.isValid !== undefined) {
          // 非自动校验模式下值已变更，重置过期校验结果避免展示旧错误
          batchNode(field, () => {
            const hadErrors = state.validationErrors.length > 0;
            state.validationErrors = [];
            setNodeStatus(field, 'isValid', undefined, hadErrors);
          });
        }
      }

      resolve();
    });
  });
}

/** 统一的字段值写入入口：处理转换、重套代理、清理外部错误并触发变更事件与微任务调度 */
function writeFieldValue<TValue>(
  field: Field<TValue, any>,
  state: FieldInternalState<TValue, any>,
  next: TValue,
  skipAutoValidate: boolean,
): void {
  const prevValue = state.value;
  const rawNext = applyInputTransforms(unwrapRaw(next), state.options);

  state.value = wrapFieldValue(field, state, rawNext);
  syncChildSubscriptions(field, state);

  // 值变化时自动清除过期的外部错误与模型路由错误
  if (state.externalErrors.length > 0 || state.modelErrors.length > 0) {
    const prevAll = field.errors;
    state.externalErrors = [];
    state.modelErrors = [];
    const nextAll = field.errors;
    if (nextAll.length === 0 && field.isValid === false && !areErrorsEqual(prevAll, nextAll)) {
      setNodeStatus(field, 'isValid', undefined, true);
    }
  }

  state.skipNextAutoValidate = skipAutoValidate;
  emitNodeEvent(field, 'valueChange', state.value, prevValue, field);
  notifyNodeStateChange(field);
  scheduleFieldChange(field, state);
}

/**
 * 原子字段状态节点（所有内部调度状态均隔离在 WeakMap 中，保持实例结构极致轻量）
 */
export class Field<TValue = any, TModel = any> extends StatusNode {
  readonly __field__ = true;

  /** 字段名称（在 Model 中始终与对象 key 对齐） */
  name: string;
  /** 基线初始值（用于脏检查与 reset 恢复，与当前值引用隔离） */
  initVal: TValue;
  /** 所属父 Model 实例（独立使用时为 undefined） */
  model: TModel | undefined;
  /** 自定义扩展元信息 */
  readonly meta: Record<string, any>;
  /** 声明依赖的同级字段名列表 */
  readonly deps: readonly string[];

  constructor(
    initialValue?: TValue,
    initOpts: FieldInitOptions<TModel> = {},
    fieldOpts: FieldOptions<TValue, TModel> = {},
  ) {
    super();
    this.name = initOpts.name ?? fieldOpts.name ?? '';
    this.model = initOpts.model;
    this.meta = fieldOpts.meta ? clone(fieldOpts.meta) : {};
    this.deps = fieldOpts.deps ? [...fieldOpts.deps] : [];

    // 解析并深拷贝初始值，杜绝引用类型 defaultValue 在多实例间互相污染
    let resolved: any = initialValue;
    if (resolved === undefined) {
      const def = fieldOpts.defaultValue;
      resolved = typeof def === 'function' ? (def as () => TValue)() : clone(def);
    } else {
      resolved = clone(resolved);
    }
    resolved = applyInputTransforms(resolved, fieldOpts);
    this.initVal = clone(resolved);

    const state: FieldInternalState<TValue, TModel> = {
      options: fieldOpts,
      inheritedValidateOn: initOpts.validateOn,
      value: resolved,
      prevSnapshot: clone(resolved),
      validationErrors:
        initOpts.errors && initOpts.errors.length > 0
          ? normalizeValidationErrors(initOpts.errors)
          : [],
      externalErrors: [],
      modelErrors: [],
      pendingMicrotask: false,
      microtaskPromise: null,
      skipNextAutoValidate: false,
      runner: new ValidationRunner(),
      validatorFn: typeof fieldOpts.validator === 'function' ? fieldOpts.validator : undefined,
      adapter:
        typeof fieldOpts.validator === 'string' || fieldOpts.rule !== undefined
          ? new ValidateAdapter(
              typeof fieldOpts.validator === 'string' ? fieldOpts.validator : undefined,
              fieldOpts.rule,
            )
          : undefined,
      childUnsubs: [],
    };
    fieldStateMap.set(this, state);
    state.value = wrapFieldValue(this, state, resolved);

    if (initOpts.isDirty !== undefined) this.isDirty = initOpts.isDirty;
    if (initOpts.isTouched !== undefined) this.isTouched = initOpts.isTouched;
    if (initOpts.isValid !== undefined) this.isValid = initOpts.isValid;

    syncChildSubscriptions(this, state);
  }

  /** 当前是否处于禁用态 */
  get isDisabled(): boolean {
    return evalDynamicFlag(getFieldState(this).options.disabled, this.model);
  }

  /** 当前是否处于只读态 */
  get isReadonly(): boolean {
    return evalDynamicFlag(getFieldState(this).options.readonly, this.model);
  }

  /** 当前是否处于隐藏态 */
  get isHidden(): boolean {
    return evalDynamicFlag(getFieldState(this).options.hidden, this.model);
  }

  /** 当前有效错误集合（合并字段校验错误、模型路由错误与外部错误） */
  get errors(): ValidationError[] {
    const s = getFieldState(this);
    return [...s.validationErrors, ...s.modelErrors, ...s.externalErrors];
  }

  /** 是否配置了校验函数或规则适配器 */
  get hasValidator(): boolean {
    const s = getFieldState(this);
    return Boolean(s.validatorFn || s.adapter);
  }

  /** 当前字段值 */
  get value(): TValue {
    return getFieldState(this).value;
  }

  set value(next: TValue) {
    if (this.isReadonly) return;
    writeFieldValue(this, getFieldState(this), next, false);
  }

  /** 解析当前生效的校验触发策略（字段配置 > 父 Model 配置 > 默认 'change'） */
  resolveValidateOn(): ValidateTrigger {
    const s = getFieldState(this);
    return s.options.validateOn ?? s.inheritedValidateOn ?? 'change';
  }

  /** 带选项的受控赋值（支持跳过自动校验、忽略只读或赋值后直接 commit） */
  setValue(
    next: TValue,
    opts: { validate?: boolean; force?: boolean; commit?: boolean } = {},
  ): this {
    if (!opts.force && this.isReadonly) return this;
    writeFieldValue(this, getFieldState(this), next, opts.validate === false);
    if (opts.commit) this.commit();
    return this;
  }

  /**
   * 标记字段已被交互（表单场景通常在 blur 时调用）：
   * 更新 isTouched，按 formatOn 触发格式化，
   * 并在 validateOn === 'touch' 或（'touched' 且尚未校验）时触发校验
   */
  touch(): this {
    const state = getFieldState(this);
    batchNode(this, () => {
      setNodeStatus(this, 'isTouched', true);
      if (state.options.format && (state.options.formatOn ?? 'touch') === 'touch') {
        this.formatValue();
      }
    });
    const trigger = this.resolveValidateOn();
    if (trigger === 'touch' || (trigger === 'touched' && this.isValid === undefined)) {
      void this.validate();
    }
    return this;
  }

  /** 显式执行 format 格式化函数并更新当前值 */
  formatValue(): this {
    const state = getFieldState(this);
    if (!state.options.format) return this;
    const raw = unwrapRaw(state.value);
    const formatted = state.options.format(raw);
    if (!sameValueZero(raw, formatted)) {
      writeFieldValue(this, state, formatted, false);
    }
    return this;
  }

  /** 输出脱敏后的纯数据值（解包代理并应用 transform） */
  toOutputValue(): any {
    const state = getFieldState(this);
    const raw = toRawDeep(state.value);
    return state.options.transform ? state.options.transform(raw) : raw;
  }

  /** 注入外部/服务端错误（下一次值变更时自动清除） */
  setErrors(input: ExternalErrorInput | ExternalErrorInput[]): this {
    const state = getFieldState(this);
    const normalized = normalizeValidationErrors(
      Array.isArray(input) ? input : [input],
      'external',
    );
    state.runner.cancel();

    batchNode(this, () => {
      const prevAll = this.errors;
      state.externalErrors = normalized;
      const nextAll = this.errors;
      const changed = !areErrorsEqual(prevAll, nextAll);

      if (nextAll.length > 0) {
        setNodeStatus(this, 'isValid', false, changed);
      } else if (this.isValid === false) {
        setNodeStatus(this, 'isValid', undefined, changed);
      } else if (changed) {
        notifyNodeStateChange(this);
      }
    });
    return this;
  }

  /** 清除错误（可按 'validation' | 'external' 来源过滤） */
  clearErrors(source?: 'validation' | 'external'): this {
    const state = getFieldState(this);
    batchNode(this, () => {
      const prevAll = this.errors;
      if (!source || source === 'validation') {
        state.validationErrors = [];
        state.modelErrors = [];
      }
      if (!source || source === 'external') {
        state.externalErrors = [];
      }
      const nextAll = this.errors;
      const changed = !areErrorsEqual(prevAll, nextAll);
      if (nextAll.length === 0 && this.isValid === false) {
        setNodeStatus(this, 'isValid', undefined, changed);
      } else if (changed) {
        notifyNodeStateChange(this);
      }
    });
    return this;
  }

  /** @internal 接收模型级跨字段规则按 path 路由下来的错误 */
  _setModelRoutedErrors(errors: ValidationError[]): void {
    const state = getFieldState(this);
    batchNode(this, () => {
      const prevAll = this.errors;
      state.modelErrors = errors;
      const nextAll = this.errors;
      const changed = !areErrorsEqual(prevAll, nextAll);

      if (nextAll.length > 0) {
        setNodeStatus(this, 'isValid', false, changed);
      } else if (changed) {
        if (
          this.isValid === false &&
          state.validationErrors.length === 0 &&
          state.externalErrors.length === 0
        ) {
          setNodeStatus(this, 'isValid', this.hasValidator ? undefined : true, true);
        } else {
          notifyNodeStateChange(this);
        }
      }
    });
  }

  /**
   * 执行字段校验（内置防死锁、版本号防乱序覆盖与 AbortSignal 中止旧请求）
   */
  async validate(arg?: boolean | ValidateOptions): Promise<boolean | undefined> {
    const state = getFieldState(this);
    const skipEmpty = typeof arg === 'boolean' ? arg : Boolean(arg?.skipEmpty);

    state.runner.clearDebounce();
    if (state.microtaskPromise) {
      await state.microtaskPromise;
    }

    if (this.isDestroyed || this.isDisabled || this.isHidden) {
      return this.isValid;
    }
    if (skipEmpty && isEmptyValue(state.value)) {
      return this.isValid;
    }

    setNodeStatus(this, 'isValidating', true);

    return state.runner.run(async (ticket) => {
      let childValidResult: boolean | undefined = true;
      try {
        // 若数组元素为 StatusNode（如 Model[]），并行校验所有子节点
        const childNodes = getChildStatusNodes(state.value);
        if (childNodes.length > 0) {
          await Promise.all(
            childNodes.map((child) =>
              typeof (child as any).validate === 'function'
                ? (child as any).validate({ skipEmpty, force: true })
                : undefined,
            ),
          );
          if (ticket.isStale() || this.isDestroyed) return this.isValid;
          childValidResult = STATUS_REDUCERS.isValid(childNodes);
        }

        const rawVal = unwrapRaw(state.value);
        const ctx = { model: this.model, field: this, signal: ticket.signal };
        if (state.validatorFn) {
          const res = await state.validatorFn(rawVal, ctx);
          if (res === false) throw new Error('Validation failed');
        } else if (state.adapter) {
          await state.adapter.validate(rawVal, ctx);
        }

        if (ticket.isStale() || this.isDestroyed) return this.isValid;

        const prevAll = this.errors;
        state.validationErrors = [];
        const nextAll = this.errors;
        const errorsChanged = !areErrorsEqual(prevAll, nextAll);
        const finalValid =
          nextAll.length > 0
            ? false
            : childNodes.length > 0 && childValidResult !== true
              ? childValidResult
              : true;

        batchNode(this, () => {
          setNodeStatus(this, 'isValidating', false);
          setNodeStatus(this, 'isValid', finalValid, errorsChanged);
        });
        return this.isValid;
      } catch (err) {
        // 内部适配器配置错误直接抛出，不吞没为业务校验错误
        if (err instanceof ValidateAdapterError) {
          if (!ticket.isStale() && !this.isDestroyed) {
            setNodeStatus(this, 'isValidating', false);
          }
          throw err;
        }
        if (ticket.isStale() || this.isDestroyed) return this.isValid;

        const prevAll = this.errors;
        state.validationErrors = normalizeValidationErrors(err, 'validation');
        const errorsChanged = !areErrorsEqual(prevAll, this.errors);

        batchNode(this, () => {
          setNodeStatus(this, 'isValidating', false);
          setNodeStatus(this, 'isValid', false, errorsChanged);
        });
        return this.isValid;
      }
    });
  }

  /**
   * 重置字段状态与值到基线（传入 nextInitValue 时同步更新基线），并中止在途异步校验
   */
  reset(nextInitValue?: TValue): this {
    const state = getFieldState(this);
    state.runner.cancel();
    state.skipNextAutoValidate = true;

    const prevValue = state.value;
    if (nextInitValue !== undefined) {
      this.initVal = clone(applyInputTransforms(clone(nextInitValue), state.options));
    }

    const restored = clone(this.initVal);
    state.prevSnapshot = clone(restored);
    state.value = wrapFieldValue(this, state, restored);

    for (const child of getChildStatusNodes(state.value)) {
      if (typeof (child as any).reset === 'function') (child as any).reset();
    }
    syncChildSubscriptions(this, state);

    const hadErrors = this.errors.length > 0;
    state.validationErrors = [];
    state.externalErrors = [];
    state.modelErrors = [];

    batchNode(this, () => {
      setNodeStatus(this, 'isValidating', false);
      setNodeStatus(this, 'isDirty', false);
      setNodeStatus(this, 'isTouched', false);
      setNodeStatus(this, 'isValid', undefined, hadErrors);
      if (isDiff(prevValue, state.value)) {
        emitNodeEvent(this, 'valueChange', state.value, prevValue, this);
        notifyNodeStateChange(this);
      }
    });
    return this;
  }

  /** 将当前值固化为新基线（isDirty 重置为 false） */
  commit(): this {
    const state = getFieldState(this);
    for (const child of getChildStatusNodes(state.value)) {
      if (typeof (child as any).commit === 'function') (child as any).commit();
    }
    this.initVal = clone(state.value);
    state.prevSnapshot = clone(state.value);
    setNodeStatus(this, 'isDirty', false);
    return this;
  }

  /** 等待所有排队微任务与在途异步校验全部完成 */
  async sync(): Promise<this> {
    const state = getFieldState(this);
    if (state.microtaskPromise) {
      await state.microtaskPromise;
    } else {
      await new Promise<void>((resolve) => queueMicrotask(resolve));
    }
    await state.runner.waitAll();
    return this;
  }

  /** 释放定时防抖、取消在途请求并解除全部事件监听 */
  override destroy(): void {
    const state = getFieldState(this);
    state.runner.cancel();
    clearChildSubscriptions(state);
    super.destroy();
  }
}

/**
 * 定义可复用的 Field 类（支持 defineField(name, opts) 与 defineField(opts)）
 */
export function defineField<TValue = any, TModel = any>(
  nameOrExisting: string | FieldConstructor<TValue, TModel> | FieldOptions<TValue, TModel>,
  options?: FieldOptions<TValue, TModel>,
): FieldConstructor<TValue, TModel> {
  if (
    typeof nameOrExisting === 'function' &&
    (FIELD_CLASS_SYMBOL in nameOrExisting || MODEL_CLASS_SYMBOL in nameOrExisting)
  ) {
    return nameOrExisting as FieldConstructor<TValue, TModel>;
  }

  const fieldName = typeof nameOrExisting === 'string' ? nameOrExisting : nameOrExisting.name;
  const fieldOpts: FieldOptions<TValue, TModel> =
    typeof nameOrExisting === 'string'
      ? { ...options, name: nameOrExisting }
      : { ...nameOrExisting };

  class DefinedField extends Field<TValue, TModel> {
    static readonly [FIELD_CLASS_SYMBOL] = true as const;
    static readonly _fieldName = fieldName;
    static readonly _options = fieldOpts;

    constructor(initialValue?: TValue, initOpts: FieldInitOptions<TModel> = {}) {
      super(initialValue, initOpts, fieldOpts);
    }
  }

  if (fieldName !== undefined) {
    Object.defineProperty(DefinedField, 'name', { value: fieldName });
  }

  return DefinedField as unknown as FieldConstructor<TValue, TModel>;
}

/** 规范化后的字段注册条目 */
export interface NormalizedFieldEntry {
  key: string;
  ctor: FieldConstructor | (new (...args: any[]) => StatusNode);
  isModel: boolean;
}

/** 判断值是否为 defineField 定义的字段类 */
export function isFieldClass(val: unknown): val is FieldConstructor {
  return typeof val === 'function' && FIELD_CLASS_SYMBOL in val;
}

/** 判断值是否为 defineModel 定义的模型类 */
export function isModelClass(val: unknown): val is new (...args: any[]) => StatusNode {
  return typeof val === 'function' && MODEL_CLASS_SYMBOL in val;
}

/**
 * 将对象或数组形态的字段定义规范化为统一条目列表，支持原始值简写、配置对象、复用 Field 类与嵌套 Model 类
 */
export function defineFields(
  fieldsCfg: Record<string, any> | readonly any[] = {},
): NormalizedFieldEntry[] {
  const entries: NormalizedFieldEntry[] = [];

  if (Array.isArray(fieldsCfg)) {
    for (const item of fieldsCfg) {
      if (typeof item === 'string') {
        entries.push({ key: item, ctor: defineField(item, {}), isModel: false });
      } else if (isFieldClass(item)) {
        entries.push({ key: item._fieldName ?? item.name, ctor: item, isModel: false });
      } else if (isModelClass(item)) {
        entries.push({ key: (item as any)._modelName ?? item.name, ctor: item, isModel: true });
      } else if (isPlainObject(item)) {
        const key = String(item.name ?? '');
        entries.push({ key, ctor: defineField(key, item), isModel: false });
      }
    }
    return entries;
  }

  for (const [key, rawCfg] of Object.entries(fieldsCfg)) {
    if (isModelClass(rawCfg)) {
      entries.push({ key, ctor: rawCfg, isModel: true });
    } else if (isFieldClass(rawCfg)) {
      // 保留映射 key，实例化时通过 initOpts.name 赋予实际字段名，避免复用同名冲突
      entries.push({ key, ctor: rawCfg, isModel: false });
    } else if (isPlainObject(rawCfg)) {
      entries.push({ key, ctor: defineField(key, rawCfg), isModel: false });
    } else {
      entries.push({ key, ctor: defineField(key, { defaultValue: rawCfg }), isModel: false });
    }
  }

  return entries;
}

export default defineField;
