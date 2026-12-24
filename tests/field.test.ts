import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { defineField } from '../src/index.js';

describe('Field core & P0 regressions', () => {
  it('isolates array/object defaultValue across multiple instances (P0-2)', async () => {
    const Tags = defineField('tags', { defaultValue: ['vue'] });
    const Profile = defineField('profile', { defaultValue: { city: 'Beijing' } });

    const t1 = new Tags();
    const t2 = new Tags();
    t1.value.push('react');
    await t1.sync();

    expect(t1.value).toEqual(['vue', 'react']);
    expect(t1.isDirty).toBe(true);
    expect(t2.value).toEqual(['vue']);
    expect(t2.isDirty).toBe(false);

    // 之后再新建的实例也不能被污染
    const t3 = new Tags();
    expect(t3.value).toEqual(['vue']);

    const p1 = new Profile();
    const p2 = new Profile();
    p1.value.city = 'Shanghai';
    await p1.sync();
    expect(p1.isDirty).toBe(true);
    expect(p2.value.city).toBe('Beijing');
    expect(p2.isDirty).toBe(false);
  });

  it('keeps errors as [] when field has no validator (P0-6)', async () => {
    const Note = defineField('note', { defaultValue: '' });
    const f = new Note();

    await expect(f.validate()).resolves.toBe(true);
    expect(f.isValid).toBe(true);
    expect(Array.isArray(f.errors)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('re-wraps deep proxy when reassigning a new array or object (P0-8)', async () => {
    const Tags = defineField('tags', { defaultValue: [] as string[] });
    const f = new Tags();

    f.value = ['a', 'b'];
    await f.sync();
    expect(f.isDirty).toBe(true);

    f.commit();
    expect(f.isDirty).toBe(false);

    // 重新赋值后的新数组依然保持代理能力
    f.value.push('c');
    await f.sync();
    expect(f.isDirty).toBe(true);
    expect(f.value).toEqual(['a', 'b', 'c']);
  });

  it('supports parse (on write), format (on touch by default or on change), and transform (on output)', () => {
    const Name = defineField('name', {
      defaultValue: '',
      format: (v: string) => v.trim(),
      transform: (v: string) => v.toUpperCase(),
    });
    const f = new Name();
    f.value = '  alice  ';
    // 默认 formatOn='touch'，输入过程中不吞空格
    expect(f.value).toBe('  alice  ');

    f.touch();
    expect(f.isTouched).toBe(true);
    expect(f.value).toBe('alice');
    expect(f.toOutputValue()).toBe('ALICE');

    const Code = defineField('code', {
      defaultValue: 'ab',
      format: (v: string) => v.toUpperCase(),
      formatOn: 'change',
    });
    const c = new Code();
    expect(c.value).toBe('AB');
    c.value = 'cd';
    expect(c.value).toBe('CD');

    const Num = defineField('num', {
      defaultValue: null as number | null,
      parse: (v: unknown) => (v === '' || v == null ? null : Number(v)),
    });
    const n = new Num();
    n.value = '42' as any;
    expect(n.value).toBe(42);
  });

  it('supports disabled, readonly, and hidden flags', async () => {
    const ReadonlyField = defineField('ro', { defaultValue: 'locked', readonly: true });
    const ro = new ReadonlyField();
    ro.value = 'changed';
    expect(ro.value).toBe('locked');

    const DisabledField = defineField('dis', {
      defaultValue: '',
      disabled: true,
      rule: z.string().min(3),
    });
    const dis = new DisabledField();
    await expect(dis.validate()).resolves.toBeUndefined();
    expect(dis.isValid).toBeUndefined();
  });

  it('emits events on reset() and commit() and supports reset(nextInitValue)', async () => {
    const F = defineField('email', {
      defaultValue: 'init@a.com',
      rule: z.string().email(),
    });
    const f = new F();
    const modifiedSpy = vi.fn();
    const validSpy = vi.fn();
    f.on('modifiedChange', modifiedSpy);
    f.on('validChange', validSpy);

    f.value = 'bad';
    await f.sync();
    expect(f.isDirty).toBe(true);
    expect(f.isValid).toBe(false);

    f.reset();
    expect(f.value).toBe('init@a.com');
    expect(f.isDirty).toBe(false);
    expect(f.isValid).toBeUndefined();
    expect(f.errors).toEqual([]);
    expect(modifiedSpy).toHaveBeenLastCalledWith(false, f);
    expect(validSpy).toHaveBeenLastCalledWith(undefined, f);

    f.value = 'next@b.com';
    await f.sync();
    expect(f.isDirty).toBe(true);
    f.commit();
    expect(f.isDirty).toBe(false);
    expect(f.initVal).toBe('next@b.com');

    f.reset('brand@new.com');
    expect(f.value).toBe('brand@new.com');
    expect(f.initVal).toBe('brand@new.com');
    expect(f.isDirty).toBe(false);
  });

  it('supports external errors (setErrors / clearErrors) and auto-clears on value change', async () => {
    const F = defineField('email', {
      defaultValue: 'a@b.com',
      rule: z.string().email(),
    });
    const f = new F();
    await f.validate();
    expect(f.isValid).toBe(true);

    f.setErrors('邮箱已被注册');
    expect(f.isValid).toBe(false);
    expect(f.errors).toEqual([
      expect.objectContaining({ message: '邮箱已被注册', source: 'external' }),
    ]);

    // 修改值后自动清除外部错误
    f.value = 'c@d.com';
    await f.sync();
    expect(f.isValid).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('respects constructor initOpts.isValid without being overwritten', () => {
    const F = defineField('x', { defaultValue: '' });
    const f = new F('', { isValid: true, isDirty: true, isTouched: true });
    expect(f.isValid).toBe(true);
    expect(f.isDirty).toBe(true);
    expect(f.isTouched).toBe(true);
  });
});
