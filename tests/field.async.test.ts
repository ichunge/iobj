import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { defineField, defineModel } from '../src/index.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Async validation, race protection, debounce & triggers (P0-3, P0-4, P0-10)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never deadlocks when validate() is called after assigning the same value or reverting in same tick (P0-3)', async () => {
    const F = defineField('name', {
      defaultValue: 'init',
      validator: async (v: string) => v.length >= 2,
    });
    const f = new F();

    // 写入与原值相同的值后立刻调用 validate()
    f.value = 'init';
    await expect(f.validate()).resolves.toBe(true);

    // 同 tick 内改了又改回原值后立刻调用 validate()
    f.value = 'changed';
    f.value = 'init';
    await expect(f.validate()).resolves.toBe(true);
  });

  it('discards out-of-order stale async validation across different ticks and aborts signal (P0-4)', async () => {
    const abortedValues: string[] = [];

    const F = defineField('username', {
      defaultValue: '',
      validator: async (val: string, { signal }) => {
        signal.addEventListener('abort', () => abortedValues.push(val));
        if (val === 'slow') {
          await delay(80);
          return false;
        }
        await delay(10);
        return true;
      },
    });

    const f = new F();

    // Tick 1: 发起慢请求
    f.value = 'slow';
    await delay(15); // 确保 tick 1 的微任务已启动且 slow 校验正在进行
    expect(f.isValidating).toBe(true);

    // Tick 2: 发起快请求，应取消 slow 请求并最终保持 fast 的结果
    f.value = 'fast';
    await f.sync();

    expect(abortedValues).toContain('slow');
    expect(f.isValidating).toBe(false);
    expect(f.isValid).toBe(true);

    // 等 slow 的定时器自然到期，确认它不会反向覆盖新结果
    await delay(90);
    expect(f.isValid).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('sync() waits for in-flight async validation to settle (P0-10)', async () => {
    const F = defineField('email', {
      defaultValue: '',
      validator: async (val: string) => {
        await delay(30);
        if (!val.includes('@')) throw new Error('Invalid');
        return true;
      },
    });
    const f = new F();

    f.value = 'bad';
    await f.sync();
    expect(f.isDirty).toBe(true);
    expect(f.isValidating).toBe(false);
    expect(f.isValid).toBe(false);
    expect(f.errors[0].message).toBe('Invalid');
  });

  it('model.validate() waits for / re-validates in-flight fields instead of returning stale true (P0-4)', async () => {
    const M = defineModel({
      name: {
        defaultValue: 'ok',
        validator: async (val: string) => {
          await delay(40);
          if (val === 'bad') throw new Error('Bad name');
          return true;
        },
      },
    });

    const m = new M();
    await m.validate();
    expect(m.isValid).toBe(true);

    // 修改为非法值，等微任务启动异步校验
    m.value.name = 'bad';
    await delay(10);
    expect(m.isValidating).toBe(true);

    // 即使 force: false，也不能跳过正在校验中的字段返回旧的 true
    const valid = await m.validate({ force: false });
    expect(valid).toBe(false);
    expect(m.isValid).toBe(false);
  });

  it('reset() cancels in-flight async validation so stale error never returns', async () => {
    const F = defineField('name', {
      defaultValue: 'init',
      validator: async (val: string) => {
        await delay(50);
        if (val === 'bad') throw new Error('Should be discarded');
        return true;
      },
    });

    const f = new F();
    f.value = 'bad';
    await delay(10);
    expect(f.isValidating).toBe(true);

    f.reset();
    expect(f.isValidating).toBe(false);
    expect(f.isValid).toBeUndefined();
    expect(f.errors).toEqual([]);

    await delay(60);
    expect(f.isValid).toBeUndefined();
    expect(f.errors).toEqual([]);
  });

  it('supports debounce on auto-validation and bypasses debounce on explicit validate()', async () => {
    vi.useFakeTimers();
    const validator = vi.fn(async (v: string) => v.length >= 3);
    const F = defineField('q', {
      defaultValue: '',
      debounce: 200,
      validator,
    });
    const f = new F();

    f.value = 'a';
    await Promise.resolve();
    vi.advanceTimersByTime(100);
    f.value = 'ab';
    await Promise.resolve();
    vi.advanceTimersByTime(100);
    f.value = 'abc';
    await Promise.resolve();

    // 尚未超过防抖时间，不触发校验
    expect(validator).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(200);
    await f.sync();
    expect(validator).toHaveBeenCalledTimes(1);
    expect(f.isValid).toBe(true);

    // 显式 validate() 立即执行并取消待定防抖
    f.value = 'x';
    await Promise.resolve();
    const res = await f.validate();
    expect(res).toBe(false);
    expect(validator).toHaveBeenCalledTimes(2);
  });

  it('supports validateOn triggers: change, touch, touched, manual', async () => {
    const vTouch = vi.fn(async (v: string) => v.length >= 2);
    const FTouch = defineField('a', { defaultValue: '', validateOn: 'touch', validator: vTouch });
    const f1 = new FTouch();
    f1.value = 'x';
    await f1.sync();
    expect(vTouch).not.toHaveBeenCalled();
    f1.touch();
    await f1.sync();
    expect(vTouch).toHaveBeenCalledTimes(1);
    expect(f1.isValid).toBe(false);

    const vTouched = vi.fn(async (v: string) => v.length >= 2);
    const FTouched = defineField('b', {
      defaultValue: '',
      validateOn: 'touched',
      validator: vTouched,
    });
    const f2 = new FTouched();
    f2.value = 'x';
    await f2.sync();
    expect(vTouched).not.toHaveBeenCalled();
    f2.touch();
    await f2.sync();
    expect(vTouched).toHaveBeenCalledTimes(1);
    expect(f2.isValid).toBe(false);
    f2.value = 'xy';
    await f2.sync();
    expect(vTouched).toHaveBeenCalledTimes(2);
    expect(f2.isValid).toBe(true);

    const vManual = vi.fn(async (v: string) => v.length >= 2);
    const FManual = defineField('c', { defaultValue: '', validateOn: 'manual', validator: vManual });
    const f3 = new FManual();
    f3.value = 'x';
    f3.touch();
    await f3.sync();
    expect(vManual).not.toHaveBeenCalled();
    await expect(f3.validate()).resolves.toBe(false);
    expect(vManual).toHaveBeenCalledTimes(1);
  });

  it('supports Zod async refine validation (e.g. remote uniqueness check)', async () => {
    const takenNames = new Set(['admin', 'root']);
    const usernameRule = z
      .string()
      .min(3, '用户名至少 3 个字符')
      .refine(
        async (val) => {
          await delay(25);
          return !takenNames.has(val.toLowerCase());
        },
        { message: '用户名已被占用' },
      );

    const Username = defineField('username', {
      defaultValue: '',
      rule: usernameRule,
    });
    const f = new Username();

    // 1. 同步规则阶段直接失败（不触发异步 refine）
    f.value = 'ab';
    await f.sync();
    expect(f.isValid).toBe(false);
    expect(f.errors[0].message).toBe('用户名至少 3 个字符');

    // 2. 异步 refine 失败（校验过程中 isValidating 为 true）
    f.value = 'admin';
    await delay(5);
    expect(f.isValidating).toBe(true);
    await f.sync();
    expect(f.isValidating).toBe(false);
    expect(f.isValid).toBe(false);
    expect(f.errors[0].message).toBe('用户名已被占用');

    // 3. 异步 refine 通过
    f.value = 'alice';
    await f.sync();
    expect(f.isValidating).toBe(false);
    expect(f.isValid).toBe(true);
    expect(f.errors).toEqual([]);
  });
});
