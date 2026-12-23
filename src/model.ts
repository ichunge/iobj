import {
  Field,
  defineFields,
  isFieldClass,
  isModelClass,
  type FieldConstructor,
  type FieldOptions,
  type NormalizedFieldEntry,
} from './field.js';
import {
  ALL_STATUS_KEYS,
  STATUS_REDUCERS,
  StatusNode,
  batchNode,
  emitNodeEvent,
  isActiveNode,
  notifyNodeStateChange,
  setNodeStatus,
} from './status-node.js';
import {
  MODEL_CLASS_SYMBOL,
  type AggregatedStatusKey,
  type ApplyOptions,
  type ExternalErrorInput,
  type FieldValidationState,
  type SetValuesOptions,
  type ValidateOptions,
  type ValidateTrigger,
  type ValidationError,
  type ValidatorFn,
} from './types.js';
import { isPlainObject } from './utils/clone-diff.js';
import { ValidationRunner, routeErrorsByPath } from './utils/validation-helpers.js';
import {
  ValidateAdapter,
  ValidateAdapterError,
  normalizeValidationErrors,
} from './validate.js';

/** defineModel 模型级配置选项 */
export interface ModelOptions<TValues = Record<string, any>> {
  /** 模型级校验规则（Standard Schema / Zod 跨字段规则，按 path 自动分发错误到对应字段） */
  schema?: any;
  /** 配合 schema 使用的适配器名称，默认 'zod' */
  validatorAdapter?: string;
  /** 模型级自定义跨字段校验函数 */
  validator?: ValidatorFn<TValues, any, any>;
  /** 模型默认校验触发时机（子字段未显式指定时继承，默认 'change'） */
  validateOn?: ValidateTrigger;
  /** 聚合 isDirty / isTouched 时是否忽略 disabled / hidden 字段（默认 false） */
  ignoreInactiveDirty?: boolean;
}

/** 实例化 Model 时的运行时初始状态覆盖选项 */
export interface ModelInitOptions<TValues extends Record<string, any> = Record<string, any>> {
  name?: string;
  validateOn?: ValidateTrigger;
  validation?: Partial<Record<keyof TValues, Partial<FieldValidationState>>>;
  modified?: Partial<Record<keyof TValues, boolean>>;
  touched?: Partial<Record<keyof TValues, boolean>>;
  isValid?: boolean | undefined;
  isDirty?: boolean;
  isTouched?: boolean;
}

// ========== 深度 TypeScript 泛型推导工具类型 ==========

/** 从单个字段配置（简写值 / FieldOptions / Field 类 / 嵌套 Model 类 / Standard Schema）推导值类型 */
export type InferFieldValue<TDef> =
  TDef extends FieldConstructor<infer V, any>
    ? V
    : TDef extends ModelConstructor<infer MValues, any>
      ? MValues
      : TDef extends { defaultValue: () => infer R }
        ? R
        : TDef extends { defaultValue: infer D }
          ? D
          : TDef extends { rule: { readonly '~standard': { readonly types?: { readonly output: infer O } } } }
            ? O
            : TDef extends FieldOptions<infer V, any>
              ? V
              : TDef;

/** 从字段配置对象推导 Model.value / toJSON() 的完整数据类型 */
export type InferModelValues<TDefs extends Record<string, any>> = {
  [K in keyof TDefs]: InferFieldValue<TDefs[K]>;
};

/** 从字段配置对象推导 Model.fields 各字段实例类型 */
export type InferModelFields<
  TDefs extends Record<string, any>,
  TModel = any,
> = {
  [K in keyof TDefs]: TDefs[K] extends ModelConstructor<infer MValues, infer MFields>
    ? Model<MValues, MFields>
    : Field<InferFieldValue<TDefs[K]>, TModel>;
};

/** defineModel 返回的模型构造器类型 */
export interface ModelConstructor<
  TValues extends Record<string, any> = Record<string, any>,
  TFields extends Record<string, StatusNode> = Record<string, StatusNode>,
> {
  new (
    data?: Partial<TValues> | null,
    options?: ModelInitOptions<TValues>,
  ): Model<TValues, TFields>;
  readonly [MODEL_CLASS_SYMBOL]: true;
  readonly _modelName?: string;
  readonly _fieldEntries: readonly NormalizedFieldEntry[];
  readonly _modelOptions: ModelOptions<TValues>;
}

// ========== WeakMap 内部状态与模块级辅助函数 ==========

interface ModelInternalState {
  /** 模型定义期配置 */
  options: ModelOptions<any>;
  /** apply() 是否正在异步执行中（并发互斥锁） */
  isPending: boolean;
  /** apply() 累计调用次数 */
  applyCount: number;
  /** 模型级规则未匹配到具体字段的错误 */
  modelErrors: ValidationError[];
  /** 通过 setModelErrors() 注入的模型级外部错误 */
  externalModelErrors: ValidationError[];
  /** 模型级规则最近一次校验结果（未校验为 undefined） */
  modelRuleValid: boolean | undefined;
  /** 模型级规则是否正在校验中 */
  modelValidating: boolean;
  /** 模型级异步校验竞态调度器 */
  runner: ValidationRunner;
  /** 模型级 schema 适配器 */
  adapter?: ValidateAdapter;
  /** 模型级自定义函数校验器 */
  validatorFn?: ValidatorFn<any, any, any>;
  /** 所有子节点的事件取消订阅函数集合，用于 destroy() 彻底释放 */
  unsubs: Array<() => void>;
  /** 字段反向依赖图：sourceField -> 依赖它的字段名集合 */
  depGraph: Map<string, Set<string>>;
  /** 正在重检中的依赖字段集合，防止循环依赖导致无限递归 */
  revalidatingDeps: Set<string>;
}

/** 模型内部运行态 WeakMap，保持 Model 实例属性精简 */
const modelStateMap = new WeakMap<Model<any, any>, ModelInternalState>();

function getModelState(model: Model<any, any>): ModelInternalState {
  return modelStateMap.get(model)!;
}

function getModelChildren(model: Model<any, any>): StatusNode[] {
  return Object.values(model.fields as Record<string, StatusNode>);
}

/** 构造传递给 STATUS_REDUCERS 的聚合上下文选项 */
function getAggregationOptions(state: ModelInternalState) {
  const hasModelRule = Boolean(state.adapter || state.validatorFn);
  return {
    ignoreInactiveDirty: state.options.ignoreInactiveDirty,
    hasSelfRule: hasModelRule || state.externalModelErrors.length > 0,
    selfValid: state.externalModelErrors.length > 0 ? false : state.modelRuleValid,
    selfValidating: state.modelValidating,
  };
}

/** 将单个子节点状态同步到 model.modified / model.touched / model.validation 镜像表 */
function syncChildStateMirror(model: Model<any, any>, key: string, child: StatusNode): void {
  model.modified[key] = child.isDirty;
  model.touched[key] = child.isTouched;
  model.validation[key] = {
    isValid: child.isValid,
    errors: child instanceof Model ? child.getAllErrors() : (child as Field).errors,
    isValidating: child.isValidating,
  };
}

/** 通过统一 StatusNode 归约器批量重算模型级聚合状态 */
function recomputeModelStatus(
  model: Model<any, any>,
  state: ModelInternalState,
  keys: readonly AggregatedStatusKey[],
): void {
  const children = getModelChildren(model);
  const opts = getAggregationOptions(state);

  batchNode(model, () => {
    for (const key of keys) {
      if (key === 'isDirty') {
        setNodeStatus(model, 'isDirty', STATUS_REDUCERS.isDirty(children, opts));
      } else if (key === 'isTouched') {
        setNodeStatus(model, 'isTouched', STATUS_REDUCERS.isTouched(children, opts));
      } else if (key === 'isValidating') {
        setNodeStatus(model, 'isValidating', STATUS_REDUCERS.isValidating(children, opts));
      } else if (key === 'isValid') {
        setNodeStatus(model, 'isValid', STATUS_REDUCERS.isValid(children, opts));
      }
    }
  });
}

/** 触发声明了 deps: [sourceKey] 的关联字段重检（内置循环依赖保护） */
function triggerDependentFields(
  model: Model<any, any>,
  state: ModelInternalState,
  sourceKey: string,
): void {
  const dependents = state.depGraph.get(sourceKey);
  if (!dependents || dependents.size === 0) return;

  for (const depKey of dependents) {
    if (state.revalidatingDeps.has(depKey)) continue;
    const depField = (model.fields as Record<string, StatusNode>)[depKey];
    if (!(depField instanceof Field) || depField.isDisabled || depField.isHidden) continue;

    const trigger = depField.resolveValidateOn();
    if (depField.isTouched || depField.isValid !== undefined || trigger === 'change') {
      state.revalidatingDeps.add(depKey);
      void depField
        .validate()
        .catch(() => {})
        .finally(() => state.revalidatingDeps.delete(depKey));
    }
  }
}

/** 响应任意子字段值变更：清理过期模型级错误、重算动态显隐聚合状态并触发 deps 联动 */
function handleChildValueChange(
  model: Model<any, any>,
  state: ModelInternalState,
  key: string,
  nextVal: unknown,
  prevVal: unknown,
): void {
  if (state.externalModelErrors.length > 0 || state.modelErrors.length > 0) {
    state.externalModelErrors = [];
    state.modelErrors = [];
  }
  if (model.hasModelRule && state.modelRuleValid !== undefined) {
    state.modelRuleValid = undefined;
  }
  recomputeModelStatus(model, state, ['isValid', 'isDirty', 'isTouched']);
  emitNodeEvent(model, 'valueChange', nextVal, prevVal, model);
  notifyNodeStateChange(model);
  triggerDependentFields(model, state, key);
}

/** 清空上一轮模型级规则按 path 路由到各字段的错误 */
function clearModelRoutedErrors(model: Model<any, any>): void {
  for (const [key, child] of Object.entries(model.fields as Record<string, StatusNode>)) {
    if (child instanceof Field) {
      child._setModelRoutedErrors([]);
      syncChildStateMirror(model, key, child);
    }
  }
}

/** 执行模型级跨字段 schema / validator，并按 path 将错误分发到对应字段或 model.errors */
async function runModelLevelValidation(
  model: Model<any, any>,
  state: ModelInternalState,
): Promise<boolean | undefined> {
  state.modelValidating = true;
  recomputeModelStatus(model, state, ['isValidating']);
  clearModelRoutedErrors(model);

  return state.runner.run(async (ticket) => {
    try {
      const snapshot = model.toJSON();
      const ctx = { model, signal: ticket.signal };
      if (state.adapter) {
        await state.adapter.validate(snapshot, ctx);
      }
      if (state.validatorFn) {
        const res = await state.validatorFn(snapshot, ctx);
        if (res === false) throw new Error('Validation failed');
      }

      if (ticket.isStale() || model.isDestroyed) return state.modelRuleValid;

      state.modelErrors = [];
      state.modelRuleValid = true;
      state.modelValidating = false;
      recomputeModelStatus(model, state, ['isValidating', 'isValid']);
      return true;
    } catch (err) {
      if (err instanceof ValidateAdapterError) {
        if (!ticket.isStale() && !model.isDestroyed) {
          state.modelValidating = false;
          recomputeModelStatus(model, state, ['isValidating']);
        }
        throw err;
      }
      if (ticket.isStale() || model.isDestroyed) return state.modelRuleValid;

      const fieldsRecord = model.fields as Record<string, StatusNode>;
      const issues = normalizeValidationErrors(err, 'validation');
      const { routedByField, unrouted } = routeErrorsByPath(
        issues,
        (k) => fieldsRecord[k] instanceof Field,
      );

      batchNode(model, () => {
        for (const [fieldKey, fieldIssues] of routedByField.entries()) {
          const target = fieldsRecord[fieldKey] as Field;
          target._setModelRoutedErrors(fieldIssues);
          syncChildStateMirror(model, fieldKey, target);
        }
        state.modelErrors = unrouted;
        state.modelRuleValid = false;
        state.modelValidating = false;
        recomputeModelStatus(model, state, ['isValidating', 'isValid']);
      });

      return false;
    }
  });
}

/** 实例化所有字段/嵌套子模型，绑定 value 代理属性、依赖图与统一状态冒泡监听 */
function initModelFields<TValues extends Record<string, any>>(
  model: Model<TValues, any>,
  state: ModelInternalState,
  entries: readonly NormalizedFieldEntry[],
  initData: Record<string, any>,
  options: ModelInitOptions<TValues>,
): Record<string, StatusNode> {
  const fieldsMap: Record<string, StatusNode> = {};
  const effectiveValidateOn = options.validateOn ?? state.options.validateOn;

  for (const entry of entries) {
    const key = entry.key;
    const val = initData[key];
    const initValidation = options.validation?.[key as keyof TValues];
    const initModified = options.modified?.[key as keyof TValues];
    const initTouched = options.touched?.[key as keyof TValues];

    const child: StatusNode = entry.isModel
      ? new (entry.ctor as ModelConstructor)(val, {
          name: key,
          validateOn: effectiveValidateOn,
          isDirty: initModified,
          isTouched: initTouched,
          isValid: initValidation?.isValid,
        })
      : new (entry.ctor as FieldConstructor)(val, {
          name: key,
          model,
          validateOn: effectiveValidateOn,
          isDirty: initModified,
          isTouched: initTouched,
          isValid: initValidation?.isValid,
          errors: initValidation?.errors,
        });

    fieldsMap[key] = child;
    syncChildStateMirror(model, key, child);

    // 构建字段反向依赖图
    if (child instanceof Field && child.deps.length > 0) {
      for (const depKey of child.deps) {
        let set = state.depGraph.get(depKey);
        if (!set) {
          set = new Set();
          state.depGraph.set(depKey, set);
        }
        set.add(key);
      }
    }

    // 绑定 model.value[key] 读写代理（嵌套 Model 赋值转为 setValues，避免覆盖其 value 容器）
    if (child instanceof Model) {
      Object.defineProperty(model.value, key, {
        enumerable: true,
        configurable: true,
        get: () => child.value,
        set: (nextVal: any) => {
          if (isPlainObject(nextVal)) child.setValues(nextVal);
        },
      });
    } else if (child instanceof Field) {
      Object.defineProperty(model.value, key, {
        enumerable: true,
        configurable: true,
        get: () => child.value,
        set: (nextVal: any) => {
          child.value = nextVal;
        },
      });
    }

    state.unsubs.push(
      child.on('statusChange', (statusKey) => {
        syncChildStateMirror(model, key, child);
        recomputeModelStatus(model, state, [statusKey]);
      }),
      child.on('valueChange', (nextVal, prevVal) => {
        handleChildValueChange(model, state, key, nextVal, prevVal);
      }),
      child.on('stateChange', () => {
        syncChildStateMirror(model, key, child);
        notifyNodeStateChange(model);
      }),
    );
  }

  return fieldsMap;
}

/**
 * 状态与校验对象聚合容器（支持任意深度嵌套 Model、跨字段校验与 apply 执行管线）
 */
export class Model<
  TValues extends Record<string, any> = Record<string, any>,
  TFields extends Record<string, StatusNode> = Record<string, StatusNode>,
> extends StatusNode {
  readonly __model__ = true;
  static readonly __model__ = true;
  static readonly [MODEL_CLASS_SYMBOL] = true as const;

  /** 模型名称 */
  name: string;
  /** 数据代理视图（每个属性读写均透明映射至对应 Field 或嵌套 Model） */
  readonly value: TValues;
  /** 子字段/子模型实例映射表 */
  readonly fields: TFields;
  /** 各字段脏状态镜像映射 */
  readonly modified: Record<keyof TValues, boolean>;
  /** 各字段交互状态镜像映射 */
  readonly touched: Record<keyof TValues, boolean>;
  /** 各字段校验状态镜像映射（恒为 { isValid, errors, isValidating }） */
  readonly validation: Record<keyof TValues, FieldValidationState>;

  constructor(
    data?: Partial<TValues> | null,
    options: ModelInitOptions<TValues> = {},
  ) {
    super();
    const ctor = this.constructor as unknown as Partial<ModelConstructor<TValues, TFields>>;
    const modelOptions = ctor._modelOptions ?? {};
    this.name = options.name ?? ctor._modelName ?? '';

    const safeData: Record<string, any> =
      data !== null && data !== undefined && typeof data === 'object' ? data : {};

    const state: ModelInternalState = {
      options: modelOptions,
      isPending: false,
      applyCount: 0,
      modelErrors: [],
      externalModelErrors: [],
      modelRuleValid: undefined,
      modelValidating: false,
      runner: new ValidationRunner(),
      adapter:
        modelOptions.schema !== undefined
          ? new ValidateAdapter(modelOptions.validatorAdapter, modelOptions.schema)
          : undefined,
      validatorFn: modelOptions.validator,
      unsubs: [],
      depGraph: new Map(),
      revalidatingDeps: new Set(),
    };
    modelStateMap.set(this, state);

    const entries = ctor._fieldEntries ?? defineFields(safeData);
    const initData = ctor._fieldEntries ? safeData : {};

    this.value = {} as TValues;
    this.modified = {} as Record<keyof TValues, boolean>;
    this.touched = {} as Record<keyof TValues, boolean>;
    this.validation = {} as Record<keyof TValues, FieldValidationState>;
    this.fields = initModelFields(this, state, entries, initData, options) as TFields;

    const children = getModelChildren(this);
    const aggOpts = getAggregationOptions(state);
    this.isDirty =
      options.isDirty !== undefined ? options.isDirty : STATUS_REDUCERS.isDirty(children, aggOpts);
    this.isTouched =
      options.isTouched !== undefined
        ? options.isTouched
        : STATUS_REDUCERS.isTouched(children, aggOpts);
    this.isValidating = STATUS_REDUCERS.isValidating(children, aggOpts);
    this.isValid =
      options.isValid !== undefined ? options.isValid : STATUS_REDUCERS.isValid(children, aggOpts);
  }

  /** 是否正在执行 apply() 异步流程（可用于禁用按钮/防止重复提交） */
  get isPending(): boolean {
    return getModelState(this).isPending;
  }

  /** apply() 累计调用次数 */
  get applyCount(): number {
    return getModelState(this).applyCount;
  }

  /** 模型级（未路由至单个字段的跨字段/对象级）错误列表 */
  get errors(): ValidationError[] {
    const s = getModelState(this);
    return [...s.modelErrors, ...s.externalModelErrors];
  }

  /** 是否配置了模型级 schema 或 validator */
  get hasModelRule(): boolean {
    const s = getModelState(this);
    return Boolean(s.adapter || s.validatorFn);
  }

  /** 扁平汇总全部子字段错误与模型级错误 */
  getAllErrors(): ValidationError[] {
    const all: ValidationError[] = [];
    for (const child of getModelChildren(this)) {
      if (child instanceof Model) all.push(...child.getAllErrors());
      else if (child instanceof Field) all.push(...child.errors);
    }
    all.push(...this.errors);
    return all;
  }

  /** 单字段链式赋值 */
  set<K extends keyof TValues>(key: K, value: TValues[K]): this {
    this.value[key] = value;
    return this;
  }

  /** 批量赋值（合并为单次 stateChange 通知；传入 { dirty: false } 可同时更新基线） */
  setValues(partial: Partial<TValues>, opts: SetValuesOptions = {}): this {
    if (!partial || typeof partial !== 'object') return this;
    const state = getModelState(this);
    const commitAfter = opts.dirty === false;

    batchNode(this, () => {
      for (const [key, val] of Object.entries(partial)) {
        const child = (this.fields as Record<string, StatusNode>)[key];
        if (!child) continue;
        if (child instanceof Model && isPlainObject(val)) {
          child.setValues(val, opts);
        } else if (child instanceof Field) {
          child.setValue(val, { validate: opts.validate, commit: commitAfter });
        }
      }
      recomputeModelStatus(this, state, ALL_STATUS_KEYS);
    });
    return this;
  }

  /** 将全部子字段/子模型标记为已交互（touched） */
  touch(): this {
    const state = getModelState(this);
    batchNode(this, () => {
      for (const child of getModelChildren(this)) {
        if (child instanceof Model || child instanceof Field) child.touch();
      }
      recomputeModelStatus(this, state, ['isTouched']);
    });
    return this;
  }

  /**
   * 校验所有活跃子字段与模型级规则（v3 默认 force = true 全量校验，确保跨字段规则不漏检）
   */
  async validate(arg?: boolean | ValidateOptions): Promise<boolean | undefined> {
    const state = getModelState(this);
    const skipEmpty = typeof arg === 'boolean' ? arg : Boolean(arg?.skipEmpty);
    const force = typeof arg === 'boolean' ? true : arg?.force !== false;

    const childPromises: Array<Promise<boolean | undefined>> = [];
    for (const child of getModelChildren(this)) {
      if (!isActiveNode(child)) continue;

      if (child instanceof Model) {
        if (force || child.isValid === undefined || child.isValidating) {
          childPromises.push(child.validate({ skipEmpty, force }));
        }
      } else if (child instanceof Field) {
        if (force || child.isValid === undefined || child.isValidating) {
          childPromises.push(child.validate({ skipEmpty }));
        } else {
          // 跳过重检时仍需等待该字段待刷新的微任务与在途异步校验，防止返回过期 true
          childPromises.push(child.sync().then(() => child.isValid));
        }
      }
    }

    await Promise.all(childPromises);

    if (this.hasModelRule) {
      await runModelLevelValidation(this, state);
    }

    recomputeModelStatus(this, state, ALL_STATUS_KEYS);
    return this.isValid;
  }

  /**
   * 通用“校验并应用变更”执行管线：
   * touch → 全量 validate → isPending 防并发重入 → 执行 action(rawData, model) → 可选 autoCommit
   */
  async apply<TResult = void>(
    action: (data: TValues, model: this) => TResult | Promise<TResult>,
    options: ApplyOptions<this> = {},
  ): Promise<TResult | undefined> {
    const state = getModelState(this);
    if (state.isPending) return undefined;

    state.isPending = true;
    state.applyCount++;
    notifyNodeStateChange(this);

    try {
      if (options.touchAll !== false) this.touch();

      const valid = await this.validate({ force: true, skipEmpty: options.skipEmpty });
      if (valid !== true) {
        if (options.onInvalid) await options.onInvalid(this);
        return undefined;
      }

      const result = await action(this.toJSON(), this);
      if (options.autoCommit) this.commit();
      return result;
    } finally {
      state.isPending = false;
      notifyNodeStateChange(this);
    }
  }

  /** 按字段名批量注入外部/服务端错误 */
  setErrors(
    errorMap: Partial<Record<keyof TValues, ExternalErrorInput | ExternalErrorInput[]>>,
  ): this {
    const state = getModelState(this);
    batchNode(this, () => {
      for (const [key, errs] of Object.entries(errorMap)) {
        if (errs === undefined) continue;
        const child = (this.fields as Record<string, StatusNode>)[key];
        if (!child) continue;
        if (child instanceof Field) {
          child.setErrors(errs as ExternalErrorInput | ExternalErrorInput[]);
        } else if (child instanceof Model && isPlainObject(errs)) {
          child.setErrors(errs as any);
        }
      }
      recomputeModelStatus(this, state, ['isValid']);
    });
    return this;
  }

  /** 注入模型级外部错误 */
  setModelErrors(input: ExternalErrorInput | ExternalErrorInput[]): this {
    const state = getModelState(this);
    state.externalModelErrors = normalizeValidationErrors(
      Array.isArray(input) ? input : [input],
      'external',
    );
    if (state.externalModelErrors.length > 0) {
      state.modelRuleValid = false;
    }
    recomputeModelStatus(this, state, ['isValid']);
    notifyNodeStateChange(this);
    return this;
  }

  /** 清除全部子字段与模型级错误（可按来源过滤） */
  clearErrors(source?: 'validation' | 'external'): this {
    const state = getModelState(this);
    batchNode(this, () => {
      for (const child of getModelChildren(this)) {
        if (child instanceof Field || child instanceof Model) child.clearErrors(source);
      }
      if (!source || source === 'validation') {
        state.modelErrors = [];
        state.modelRuleValid = undefined;
      }
      if (!source || source === 'external') {
        state.externalModelErrors = [];
      }
      recomputeModelStatus(this, state, ['isValid']);
    });
    return this;
  }

  /**
   * 重置所有字段至初始基线（传入 nextInitData 时同步更新基线），
   * 并保证 model.validation[k] 维持一致的 { isValid, errors, isValidating } 结构
   */
  reset(nextInitData?: Partial<TValues>): this {
    const state = getModelState(this);
    state.runner.cancel();
    state.modelValidating = false;
    state.modelErrors = [];
    state.externalModelErrors = [];
    state.modelRuleValid = undefined;

    batchNode(this, () => {
      for (const [key, child] of Object.entries(this.fields as Record<string, StatusNode>)) {
        const nextVal =
          nextInitData && Object.prototype.hasOwnProperty.call(nextInitData, key)
            ? (nextInitData as Record<string, any>)[key]
            : undefined;
        if (child instanceof Model) child.reset(nextVal);
        else if (child instanceof Field) child.reset(nextVal);
        syncChildStateMirror(this, key, child);
      }

      setNodeStatus(this, 'isValidating', false);
      setNodeStatus(this, 'isDirty', false);
      setNodeStatus(this, 'isTouched', false);
      setNodeStatus(this, 'isValid', undefined);
    });
    return this;
  }

  /** 将当前所有字段值固化为新基线（isDirty 归零） */
  commit(opts: { isValid?: boolean | undefined } = {}): this {
    batchNode(this, () => {
      for (const [key, child] of Object.entries(this.fields as Record<string, StatusNode>)) {
        if (child instanceof Model) child.commit(opts);
        else if (child instanceof Field) child.commit();
        syncChildStateMirror(this, key, child);
      }
      setNodeStatus(this, 'isDirty', false);
      if (opts.isValid !== undefined) {
        setNodeStatus(this, 'isValid', opts.isValid);
      }
    });
    return this;
  }

  /** 导出剥离代理与 getter/setter 的纯数据对象（应用字段级 transform） */
  toJSON(): TValues {
    const out: Record<string, any> = {};
    for (const [key, child] of Object.entries(this.fields as Record<string, StatusNode>)) {
      if (child instanceof Model) out[key] = child.toJSON();
      else if (child instanceof Field) out[key] = child.toOutputValue();
    }
    return out as TValues;
  }

  /** toJSON() 的语义别名 */
  getRawValue(): TValues {
    return this.toJSON();
  }

  /** 仅提取发生过修改（isDirty === true）的字段，适合增量保存 / PATCH 请求 */
  getDirtyValues(): Partial<TValues> {
    const out: Record<string, any> = {};
    for (const [key, child] of Object.entries(this.fields as Record<string, StatusNode>)) {
      if (!child.isDirty) continue;
      if (child instanceof Model) out[key] = child.getDirtyValues();
      else if (child instanceof Field) out[key] = child.toOutputValue();
    }
    return out as Partial<TValues>;
  }

  /** 等待所有子字段及模型自身的微任务与在途异步校验全部完成 */
  async sync(): Promise<this> {
    const state = getModelState(this);
    await Promise.all(getModelChildren(this).map((child) => child.sync()));
    await state.runner.waitAll();
    recomputeModelStatus(this, state, ALL_STATUS_KEYS);
    return this;
  }

  /** 递归销毁所有子节点并清理监听与在途异步任务 */
  override destroy(): void {
    const state = getModelState(this);
    state.runner.cancel();
    state.modelValidating = false;
    for (const unsub of state.unsubs) unsub();
    state.unsubs.length = 0;
    for (const child of getModelChildren(this)) child.destroy();
    super.destroy();
  }
}

// ========== defineModel 重载（支持对象/数组形态与精确泛型推导） ==========

export function defineModel<TDefs extends Record<string, any>>(
  fields: TDefs,
  options?: ModelOptions<InferModelValues<TDefs>>,
): ModelConstructor<InferModelValues<TDefs>, InferModelFields<TDefs>>;

export function defineModel<TDefs extends Record<string, any>>(
  name: string,
  fields: TDefs,
  options?: ModelOptions<InferModelValues<TDefs>>,
): ModelConstructor<InferModelValues<TDefs>, InferModelFields<TDefs>>;

export function defineModel(
  fields: readonly any[],
  options?: ModelOptions<Record<string, any>>,
): ModelConstructor<Record<string, any>, Record<string, StatusNode>>;

export function defineModel(
  name: string,
  fields: readonly any[],
  options?: ModelOptions<Record<string, any>>,
): ModelConstructor<Record<string, any>, Record<string, StatusNode>>;

/**
 * 定义可复用的 Model 类
 * 支持 defineModel(fields, opts?) 与 defineModel(name, fields, opts?)
 */
export function defineModel(
  nameOrFields: string | Record<string, any> | readonly any[],
  fieldsOrOptions?: Record<string, any> | readonly any[] | ModelOptions<any>,
  maybeOptions?: ModelOptions<any>,
): ModelConstructor<any, any> {
  const isNamed = typeof nameOrFields === 'string';
  const modelName = isNamed ? nameOrFields : undefined;
  const fieldsCfg = isNamed
    ? ((fieldsOrOptions as Record<string, any> | readonly any[]) ?? {})
    : (nameOrFields ?? {});
  const modelOptions = isNamed
    ? (maybeOptions ?? {})
    : ((fieldsOrOptions as ModelOptions<any>) ?? {});

  const entries = defineFields(fieldsCfg);

  class DefinedModel extends Model<any, any> {
    static readonly [MODEL_CLASS_SYMBOL] = true as const;
    static readonly _modelName = modelName;
    static readonly _fieldEntries = entries;
    static readonly _modelOptions = modelOptions;
  }

  if (modelName) {
    Object.defineProperty(DefinedModel, 'name', { value: modelName });
  }

  return DefinedModel as unknown as ModelConstructor<any, any>;
}

export { isFieldClass, isModelClass };
export default defineModel;
