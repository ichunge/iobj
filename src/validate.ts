import type {
  StandardSchemaIssue,
  StandardSchemaV1,
  ValidationError,
  ValidatorContext,
} from './types.js';

export const DEFAULT_VALIDATOR = 'zod';

export type AdapterValidateFn = (
  value: unknown,
  rule: any,
  ctx?: ValidatorContext,
) => unknown | Promise<unknown>;

/**
 * 内部校验配置错误（例如指定了未注册的适配器名），不应被吞没为业务校验失败
 */
export class ValidateAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidateAdapterError';
  }
}

/**
 * 校验失败专用内部包装，携带已解析的标准化错误列表
 */
export class NormalizedValidationError extends Error {
  readonly issues: ValidationError[];

  constructor(issues: ValidationError[]) {
    super(issues[0]?.message ?? 'Validation failed');
    this.name = 'NormalizedValidationError';
    this.issues = issues;
  }
}

/**
 * 判断规则对象是否实现了 Standard Schema v1 规范
 */
export function isStandardSchema(rule: unknown): rule is StandardSchemaV1 {
  return (
    rule !== null &&
    (typeof rule === 'object' || typeof rule === 'function') &&
    '~standard' in rule &&
    typeof (rule as StandardSchemaV1)['~standard']?.validate === 'function'
  );
}

function normalizePath(
  path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>,
): ReadonlyArray<PropertyKey> | undefined {
  if (!Array.isArray(path) || path.length === 0) return undefined;
  return path.map((seg) =>
    seg !== null && typeof seg === 'object' && 'key' in seg ? seg.key : seg,
  );
}

function fromStandardIssues(issues: ReadonlyArray<StandardSchemaIssue>): ValidationError[] {
  return issues.map((issue) => ({
    message: issue.message,
    path: normalizePath(issue.path),
    source: 'validation',
    raw: issue,
  }));
}

/**
 * 将各种校验库抛出的异常统一规范化为 ValidationError[]
 */
export function normalizeValidationErrors(
  error: unknown,
  source: 'validation' | 'external' = 'validation',
): ValidationError[] {
  if (error instanceof NormalizedValidationError) {
    return error.issues.map((item) => ({ ...item, source: item.source ?? source }));
  }

  if (Array.isArray(error)) {
    return error.map((item) => {
      if (typeof item === 'string') {
        return { message: item, source, raw: item };
      }
      if (item && typeof item === 'object' && 'message' in item) {
        const obj = item as Record<string, unknown>;
        return {
          message: String(obj.message),
          code: typeof obj.code === 'string' ? obj.code : undefined,
          path: normalizePath(obj.path as any),
          source: (obj.source as 'validation' | 'external') ?? source,
          raw: obj.raw ?? item,
        };
      }
      return { message: String(item), source, raw: item };
    });
  }

  // ZodError (v3/v4) 或含 issues 数组的对象
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray((error as any).issues)) {
    return (error as { issues: any[] }).issues.map((issue) => ({
      message: String(issue?.message ?? 'Validation failed'),
      code: typeof issue?.code === 'string' ? issue.code : undefined,
      path: normalizePath(issue?.path),
      source,
      raw: issue,
    }));
  }

  if (error instanceof Error) {
    return [{ message: error.message || 'Validation failed', source, raw: error }];
  }

  if (typeof error === 'string') {
    return [{ message: error, source, raw: error }];
  }

  if (error && typeof error === 'object' && 'message' in error) {
    const obj = error as Record<string, unknown>;
    return [
      {
        message: String(obj.message),
        code: typeof obj.code === 'string' ? obj.code : undefined,
        path: normalizePath(obj.path as any),
        source,
        raw: error,
      },
    ];
  }

  return [{ message: error == null ? 'Validation failed' : String(error), source, raw: error }];
}

/**
 * 执行 Standard Schema v1 校验
 */
export async function runStandardSchema(
  schema: StandardSchemaV1,
  value: unknown,
): Promise<unknown> {
  const result = await schema['~standard'].validate(value);
  if (result.issues && result.issues.length > 0) {
    throw new NormalizedValidationError(fromStandardIssues(result.issues));
  }
  return 'value' in result ? result.value : value;
}

const adapters = new Map<string, AdapterValidateFn>();

// 默认适配器：优先走 Standard Schema v1（兼容 Zod v3.24+/v4、Valibot、ArkType），回退 Zod v3 parseAsync
adapters.set(DEFAULT_VALIDATOR, async (value, rule) => {
  if (isStandardSchema(rule)) {
    return runStandardSchema(rule, value);
  }
  if (rule && typeof rule.parseAsync === 'function') {
    return rule.parseAsync(value);
  }
  if (rule && typeof rule.parse === 'function') {
    return rule.parse(value);
  }
  throw new ValidateAdapterError(
    `Rule passed to "${DEFAULT_VALIDATOR}" adapter does not implement Standard Schema or parseAsync()`,
  );
});

/**
 * 注册自定义校验适配器
 */
export function registerValidateAdapter(
  name: string,
  validate: AdapterValidateFn,
): typeof ValidateAdapter {
  ValidateAdapter.register(name, validate);
  return ValidateAdapter;
}

/**
 * 注销校验适配器
 */
export function unregisterValidateAdapter(name: string): boolean {
  return ValidateAdapter.unregister(name);
}

/**
 * 检查适配器是否已注册
 */
export function hasValidateAdapter(name: string): boolean {
  return ValidateAdapter.has(name);
}

/**
 * 校验器适配器类
 * - 动态查找 Map 注册表，支持运行时热覆盖
 * - validate() 始终为 async，杜绝二次调用同步崩溃与非 Promise 返回值问题
 */
export class ValidateAdapter {
  readonly name: string;
  readonly rule: unknown;

  constructor(name?: string, rule?: unknown) {
    this.name = name || DEFAULT_VALIDATOR;
    this.rule = rule;
  }

  async validate(value: unknown, ctx?: ValidatorContext): Promise<unknown> {
    if (this.rule === undefined || this.rule === null) {
      return true;
    }

    // 若用户未显式指定自定义适配器名且规则本身实现了 Standard Schema，则直接走标准协议
    if (this.name === DEFAULT_VALIDATOR && isStandardSchema(this.rule)) {
      return runStandardSchema(this.rule, value);
    }

    const validateFn = ValidateAdapter.get(this.name);
    if (!validateFn) {
      throw new ValidateAdapterError(`Validate adapter "${this.name}" is not registered`);
    }

    const res = await validateFn(value, this.rule, ctx);
    if (res === false) {
      throw new Error('Validation failed');
    }
    return res;
  }

  static register(name: string, validate: AdapterValidateFn): typeof ValidateAdapter {
    adapters.set(name, validate);
    return ValidateAdapter;
  }

  static unregister(name: string): boolean {
    return adapters.delete(name);
  }

  static has(name: string): boolean {
    return adapters.has(name);
  }

  static get(name: string): AdapterValidateFn | undefined {
    return adapters.get(name);
  }
}
