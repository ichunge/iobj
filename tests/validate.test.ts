import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import {
  ValidateAdapter,
  ValidateAdapterError,
  defineField,
  hasValidateAdapter,
  isStandardSchema,
  normalizeValidationErrors,
  registerValidateAdapter,
  unregisterValidateAdapter,
  type StandardSchemaV1,
} from '../src/index.js';

describe('ValidateAdapter & Standard Schema (P0-5 regressions)', () => {
  afterEach(() => {
    unregisterValidateAdapter('custom-sync');
    unregisterValidateAdapter('hot-swap');
  });

  it('works reliably on 2nd+ calls even when rule is omitted (no non-async overwrite bug)', async () => {
    const F = defineField('x', { validator: 'zod' });
    const f = new F('hello');

    await expect(f.validate()).resolves.toBe(true);
    await expect(f.validate()).resolves.toBe(true);
    await expect(f.validate()).resolves.toBe(true);
  });

  it('catches synchronous throws on both 1st and 2nd+ calls in custom adapters', async () => {
    registerValidateAdapter('custom-sync', (val, rule) => {
      if (val !== rule) throw new Error('mismatch');
      return true;
    });

    const F = defineField('code', { validator: 'custom-sync', rule: 'OK' });
    const f = new F('BAD');

    await expect(f.validate()).resolves.toBe(false);
    expect(f.errors[0].message).toBe('mismatch');

    await expect(f.validate()).resolves.toBe(false);
    expect(f.errors[0].message).toBe('mismatch');

    f.value = 'OK';
    await expect(f.validate()).resolves.toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('supports hot re-registering an adapter without duplicate accumulation', async () => {
    registerValidateAdapter('hot-swap', () => {
      throw new Error('v1');
    });
    expect(hasValidateAdapter('hot-swap')).toBe(true);

    const F = defineField('x', { validator: 'hot-swap', rule: {} });
    const f = new F('a');
    await f.validate();
    expect(f.errors[0].message).toBe('v1');

    // 重新注册同名适配器，已有字段立即生效
    registerValidateAdapter('hot-swap', () => true);
    await expect(f.validate()).resolves.toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('throws ValidateAdapterError instead of swallowing unregistered adapter as validation error', async () => {
    const F = defineField('x', { validator: 'nonexistent-adapter', rule: {} });
    const f = new F('val');

    await expect(f.validate()).rejects.toBeInstanceOf(ValidateAdapterError);
    expect(f.isValidating).toBe(false);
  });

  it('natively supports Standard Schema v1 (e.g. Valibot / ArkType / Zod v3.24+)', async () => {
    const customStandardSchema: StandardSchemaV1<string, string> = {
      '~standard': {
        version: 1,
        vendor: 'custom-lib',
        validate(value) {
          if (typeof value !== 'string' || value.length < 3) {
            return {
              issues: [{ message: 'At least 3 chars', path: [{ key: 'username' }] }],
            };
          }
          return { value };
        },
      },
    };

    expect(isStandardSchema(customStandardSchema)).toBe(true);

    const F = defineField('username', {
      defaultValue: '',
      rule: customStandardSchema,
    });
    const f = new F('ab');

    await expect(f.validate()).resolves.toBe(false);
    expect(f.errors).toEqual([
      expect.objectContaining({
        message: 'At least 3 chars',
        path: ['username'],
        source: 'validation',
      }),
    ]);

    f.value = 'alice';
    await expect(f.validate()).resolves.toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('validates with Zod schemas and normalizes Zod issues', async () => {
    const adapter = new ValidateAdapter('zod', z.string().email('Invalid email'));
    await expect(adapter.validate('ok@example.com')).resolves.toBe('ok@example.com');
    await expect(adapter.validate('bad')).rejects.toThrow();

    const errs = normalizeValidationErrors('plain error');
    expect(errs).toEqual([{ message: 'plain error', source: 'validation', raw: 'plain error' }]);
  });
});
