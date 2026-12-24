export const STATUS_NODE_SYMBOL = Symbol.for('iobj.statusNode');
export const FIELD_CLASS_SYMBOL = Symbol.for('iobj.fieldClass');
export const MODEL_CLASS_SYMBOL = Symbol.for('iobj.modelClass');
export const RAW_SYMBOL = Symbol.for('iobj.raw');

/**
 * 统一的校验错误结构
 */
export interface ValidationError {
  message: string;
  code?: string;
  path?: ReadonlyArray<PropertyKey>;
  source?: 'validation' | 'external';
  raw?: unknown;
}

/**
 * 校验触发时机策略
 * - change: 值变化时自动校验
 * - touch: 标记已交互（touch）时校验
 * - touched: 首次交互（touch）时校验，之后随值变化自动校验
 * - manual: 仅在显式调用 validate() / apply() 时校验
 */
export type ValidateTrigger = 'change' | 'touch' | 'touched' | 'manual';

/**
 * 节点可向上聚合的四类核心状态键
 */
export type AggregatedStatusKey = 'isDirty' | 'isTouched' | 'isValidating' | 'isValid';

/**
 * 单个字段在 Model.validation 中的映射结构
 */
export interface FieldValidationState {
  isValid: boolean | undefined;
  errors: ValidationError[];
  isValidating: boolean;
}

/**
 * 通用状态快照接口（Field 与 Model 共享）
 */
export interface StatusSummary {
  isDirty: boolean;
  isTouched: boolean;
  isValidating: boolean;
  isValid: boolean | undefined;
}

/**
 * 校验函数上下文
 */
export interface ValidatorContext<TModel = any, TField = any> {
  model?: TModel;
  field?: TField;
  signal: AbortSignal;
}

/**
 * 自定义校验函数
 */
export type ValidatorFn<TValue = any, TModel = any, TField = any> = (
  value: TValue,
  ctx: ValidatorContext<TModel, TField>,
) => unknown | Promise<unknown>;

/**
 * Standard Schema v1 规范接口（原生兼容 Zod v3.24+/v4、Valibot、ArkType 等）
 * @see https://standardschema.dev/
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
  };
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

/**
 * 校验调用选项
 */
export interface ValidateOptions {
  skipEmpty?: boolean;
  force?: boolean;
}

/**
 * 批量赋值选项
 */
export interface SetValuesOptions {
  /** 是否同时更新基线（为 false 时等效于赋值后自动 commit） */
  dirty?: boolean;
  /** 是否按当前触发策略触发校验（默认 true） */
  validate?: boolean;
}

/**
 * Model.apply() 执行选项
 */
export interface ApplyOptions<TModel = any> {
  /** 回调执行成功后自动调用 commit() 更新基线（默认 false） */
  autoCommit?: boolean;
  /** 执行校验前先将所有字段标记为 touched（默认 true） */
  touchAll?: boolean;
  /** 透传给 validate() 的 skipEmpty */
  skipEmpty?: boolean;
  /** 校验未通过时的回调 */
  onInvalid?: (model: TModel) => void | Promise<void>;
}

/**
 * 外部错误输入格式（支持字符串或 ValidationError）
 */
export type ExternalErrorInput = string | ValidationError;

/**
 * 状态节点事件集合
 */
export interface StatusNodeEvents {
  [key: string]: any[];
  statusChange: [key: AggregatedStatusKey, value: boolean | undefined, node: any];
  modifiedChange: [isDirty: boolean, node: any];
  touchedChange: [isTouched: boolean, node: any];
  validatingChange: [isValidating: boolean, node: any];
  validChange: [isValid: boolean | undefined, node: any];
  valueChange: [value: any, prevValue: any, node: any];
  stateChange: [node: any];
}
