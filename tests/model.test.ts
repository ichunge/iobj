import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { defineField, defineModel } from '../src/index.js';

describe('Model core, StatusNode aggregation & P0 regressions', () => {
  it('does not crash after reset() when validating a single field (P0-1)', async () => {
    const M = defineModel({
      f1: { defaultValue: '', rule: z.string().min(2) },
      f2: { defaultValue: '', rule: z.string().min(2) },
    });
    const m = new M();
    await m.validate();
    expect(m.isValid).toBe(false);

    m.reset();
    // reset 后保持一致结构
    expect(m.validation.f1).toEqual({ isValid: undefined, errors: [], isValidating: false });
    expect(m.validation.f2).toEqual({ isValid: undefined, errors: [], isValidating: false });

    // 修改并只校验 f1，绝不抛出 TypeError
    m.value.f1 = 'hello';
    await m.sync();
    expect(m.validation.f1.isValid).toBe(true);
    expect(m.validation.f2.isValid).toBeUndefined();
    expect(m.isValid).toBeUndefined();
  });

  it('reuses a Field class under different keys without name collision (P0-7)', async () => {
    const Email = defineField('email', {
      defaultValue: '',
      rule: z.string().email('邮箱格式不正确'),
    });

    const Contact = defineModel({
      primaryEmail: Email,
      backupEmail: Email,
    });

    const c = new Contact();
    expect(c.fields.primaryEmail.name).toBe('primaryEmail');
    expect(c.fields.backupEmail.name).toBe('backupEmail');

    c.value.primaryEmail = 'primary@example.com';
    await c.sync();
    expect(c.modified.primaryEmail).toBe(true);
    expect(c.modified.backupEmail).toBe(false);
    expect(c.validation.primaryEmail.isValid).toBe(true);
    expect(c.validation.backupEmail.isValid).toBeUndefined();

    c.value.backupEmail = 'backup@example.com';
    await c.sync();
    expect(c.isValid).toBe(true);
  });

  it('aggregates isDirty, isTouched, isValidating, and isValid uniformly via StatusNode', async () => {
    const M = defineModel({
      a: {
        defaultValue: '1',
        validator: async (v: string) => {
          await new Promise((r) => setTimeout(r, 20));
          return v.length > 0;
        },
      },
      b: { defaultValue: '2', rule: z.string().min(1) },
    });

    const m = new M();
    expect(m.isDirty).toBe(false);
    expect(m.isTouched).toBe(false);
    expect(m.isValidating).toBe(false);
    expect(m.isValid).toBeUndefined();

    m.fields.a.touch();
    expect(m.isTouched).toBe(true);
    expect(m.touched.a).toBe(true);
    expect(m.touched.b).toBe(false);

    const p = m.validate();
    expect(m.isValidating).toBe(true);
    await p;
    expect(m.isValidating).toBe(false);
    expect(m.isValid).toBe(true);
  });

  it('supports cross-field deps revalidation without infinite loops', async () => {
    const M = defineModel({
      password: { defaultValue: '', rule: z.string().min(4) },
      confirmPassword: {
        defaultValue: '',
        deps: ['password'],
        validator: (val: string, { model }: { model?: any }) => {
          if (val !== model?.value.password) throw new Error('两次密码不一致');
          return true;
        },
      },
    });

    const m = new M();
    m.value.password = '123456';
    m.value.confirmPassword = '123456';
    await m.sync();
    expect(m.isValid).toBe(true);

    // 修改 password 应自动重新校验 confirmPassword
    m.value.password = '654321';
    await m.sync();
    expect(m.validation.confirmPassword.isValid).toBe(false);
    expect(m.validation.confirmPassword.errors[0].message).toBe('两次密码不一致');
    expect(m.isValid).toBe(false);
  });

  it('supports model-level schema with path-based error routing and model.errors', async () => {
    const Range = defineModel(
      {
        start: { defaultValue: 10 },
        end: { defaultValue: 5 },
      },
      {
        schema: z
          .object({ start: z.number(), end: z.number() })
          .refine((d) => d.end >= d.start, {
            message: '结束值不能小于开始值',
            path: ['end'],
          }),
      },
    );

    const r = new Range();
    await expect(r.validate()).resolves.toBe(false);
    expect(r.isValid).toBe(false);
    expect(r.validation.end.isValid).toBe(false);
    expect(r.validation.end.errors[0].message).toBe('结束值不能小于开始值');

    r.value.end = 20;
    await expect(r.validate()).resolves.toBe(true);
    expect(r.isValid).toBe(true);
    expect(r.validation.end.errors).toEqual([]);
  });

  it('supports apply() workflow with concurrency guard, touchAll, autoCommit, and onInvalid', async () => {
    const M = defineModel(
      {
        name: { defaultValue: '', rule: z.string().min(2, '太短') },
      },
      { validateOn: 'manual' },
    );

    const m = new M();
    const onInvalid = vi.fn();
    const action = vi.fn(async (data: { name: string }) => {
      await new Promise((r) => setTimeout(r, 30));
      return `saved:${data.name}`;
    });

    // 非法时不执行 action，并触发 onInvalid
    const invalidRes = await m.apply(action, { onInvalid });
    expect(invalidRes).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
    expect(onInvalid).toHaveBeenCalledWith(m);
    expect(m.isTouched).toBe(true);
    expect(m.applyCount).toBe(1);

    // 修正后并发调用 apply()，第二次应被 isPending 拦截
    m.value.name = 'Alice';
    const p1 = m.apply(action, { autoCommit: true });
    expect(m.isPending).toBe(true);
    const p2 = m.apply(action);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('saved:Alice');
    expect(r2).toBeUndefined();
    expect(action).toHaveBeenCalledTimes(1);
    expect(m.isPending).toBe(false);
    expect(m.isDirty).toBe(false); // autoCommit 生效
  });

  it('supports toJSON(), getDirtyValues(), setValues(), and dynamic disabled/hidden fields', async () => {
    const M = defineModel({
      type: { defaultValue: 'personal' as 'personal' | 'company' },
      name: { defaultValue: 'Alice', rule: z.string().min(2) },
      companyCode: {
        defaultValue: '',
        hidden: (model: any) => model?.value.type !== 'company',
        rule: z.string().min(5, '企业代码至少 5 位'),
      },
    });

    const m = new M();
    // companyCode 隐藏时不阻断校验
    await expect(m.validate()).resolves.toBe(true);
    expect(m.isValid).toBe(true);

    // 切换为 company 后 companyCode 激活
    m.value.type = 'company';
    await expect(m.validate()).resolves.toBe(false);
    expect(m.validation.companyCode.isValid).toBe(false);

    m.setValues({ companyCode: 'ACME01' });
    await m.sync();
    expect(m.getDirtyValues()).toEqual({ type: 'company', companyCode: 'ACME01' });
    expect(m.toJSON()).toEqual({ type: 'company', name: 'Alice', companyCode: 'ACME01' });
  });

  it('supports nested Models (value patch, status bubbling, reset, commit, toJSON, getDirtyValues)', async () => {
    const Address = defineModel({
      city: { defaultValue: 'Beijing', rule: z.string().min(2) },
      zip: { defaultValue: '100000', rule: z.string().regex(/^\d{6}$/) },
    });

    const User = defineModel({
      name: { defaultValue: 'Alice', rule: z.string().min(2) },
      address: Address,
    });

    const u = new User();
    expect(u.value.address.city).toBe('Beijing');

    // 直接对嵌套模型赋对象不会破坏嵌套 Model 代理
    u.value.address = { city: 'S', zip: 'bad' };
    await u.sync();
    expect(u.isDirty).toBe(true);
    expect(u.modified.address).toBe(true);
    expect(u.isValid).toBe(false);
    expect(Array.isArray(u.validation.address.errors)).toBe(true);
    expect(u.validation.address.errors.length).toBeGreaterThan(0);

    u.value.address.city = 'Shanghai';
    u.value.address.zip = '200000';
    await u.validate();
    expect(u.isValid).toBe(true);
    expect(u.getDirtyValues()).toEqual({ address: { city: 'Shanghai', zip: '200000' } });
    expect(u.toJSON()).toEqual({
      name: 'Alice',
      address: { city: 'Shanghai', zip: '200000' },
    });

    u.reset();
    expect(u.value.address.city).toBe('Beijing');
    expect(u.isDirty).toBe(false);
    expect(u.isValid).toBeUndefined();
  });

  it('bubbles status from an array of Model instances up to parent Model', async () => {
    const Item = defineModel({
      title: { defaultValue: '', rule: z.string().min(1, '标题必填') },
    });
    const Order = defineModel({
      items: {
        defaultValue: () => [new Item({ title: 'Book' })],
      },
    });

    const order = new Order();
    await expect(order.validate()).resolves.toBe(true);
    expect(order.isDirty).toBe(false);

    // 修改数组内某个子 Model 的字段，自动冒泡到 order.isDirty & order.isValid
    order.value.items[0].value.title = '';
    await order.sync();
    expect(order.isDirty).toBe(true);
    expect(order.isValid).toBe(false);

    // 新增一个子 Model
    order.value.items.push(new Item({ title: 'Pen' }));
    order.value.items[0].value.title = 'Notebook';
    await order.validate();
    expect(order.isValid).toBe(true);
    expect(order.toJSON()).toEqual({
      items: [{ title: 'Notebook' }, { title: 'Pen' }],
    });
  });

  it('handles null initial data safely and supports external setErrors / clearErrors', () => {
    const M = defineModel({ email: { defaultValue: '' } });
    const m = new M(null);
    expect(m.value.email).toBe('');

    m.setErrors({ email: '服务端报错' });
    expect(m.isValid).toBe(false);
    expect(m.validation.email.errors[0].message).toBe('服务端报错');

    m.clearErrors('external');
    expect(m.validation.email.errors).toEqual([]);
    expect(m.isValid).toBeUndefined();
  });
});
