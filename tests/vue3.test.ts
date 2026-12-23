import { describe, it, expect } from 'vitest';
import { computed, effectScope, nextTick, watch, type ComputedRef } from 'vue';
import { z } from 'zod';
import { defineField, defineModel } from '../src/index.js';
import { toRawNode, useField, useModel } from '../src/vue/index.js';

describe('iobj/vue adapter (Vue 3 zero-boilerplate reactivity)', () => {
  it('reactively triggers watch and computed on sync & async state changes (isDirty, isValid, isValidating)', async () => {
    const User = defineModel({
      name: {
        defaultValue: 'Alice',
        validator: async (val: string) => {
          await new Promise((r) => setTimeout(r, 20));
          if (val.length < 2) throw new Error('Too short');
          return true;
        },
      },
      tags: { defaultValue: ['vue'] },
    });

    const scope = effectScope();
    let form!: ReturnType<typeof useModel<any, any>>;
    const dirtyHistory: boolean[] = [];
    const validHistory: Array<boolean | undefined> = [];
    let summary!: ComputedRef<string>;

    scope.run(() => {
      form = useModel(User);
      watch(
        () => form.isDirty,
        (v) => dirtyHistory.push(v),
      );
      watch(
        () => form.isValid,
        (v) => validHistory.push(v),
      );
      summary = computed(() => `${form.value.name}:${form.isDirty}:${form.isValid}`);
    });

    expect(summary.value).toBe('Alice:false:undefined');

    // 修改字段触发微任务 + 异步校验
    form.value.name = 'A';
    await form.sync();
    await nextTick();

    expect(dirtyHistory).toEqual([true]);
    expect(validHistory).toEqual([false]);
    expect(form.validation.name.errors[0].message).toBe('Too short');
    expect(summary.value).toBe('A:true:false');

    // 修正并校验
    form.value.name = 'Bob';
    await form.sync();
    await nextTick();
    expect(form.validation.name.isValid).toBe(true);

    // reset() 无需任何 Object.assign，Vue 立即响应式同步
    form.reset();
    await nextTick();
    expect(form.value.name).toBe('Alice');
    expect(form.isDirty).toBe(false);
    expect(form.isValid).toBeUndefined();
    expect(dirtyHistory).toEqual([true, false]);
    expect(summary.value).toBe('Alice:false:undefined');

    // scope 销毁自动清理内部 Model 资源
    const rawModel = toRawNode(form);
    expect(rawModel.isDestroyed).toBe(false);
    scope.stop();
    expect(rawModel.isDestroyed).toBe(true);
  });

  it('tracks array mutations and nested Model mutations reactively', async () => {
    const Child = defineModel({ title: 'hello' });
    const Parent = defineModel({
      child: Child,
      tags: { defaultValue: ['a'] },
    });

    const scope = effectScope();
    const tagLengths: number[] = [];
    const childTitles: string[] = [];

    const form = scope.run(() => {
      const f = useModel(Parent);
      watch(
        () => f.value.tags.length,
        (len) => tagLengths.push(len),
      );
      watch(
        () => f.value.child.title,
        (t) => childTitles.push(t),
      );
      return f;
    })!;

    form.value.tags.push('b');
    await nextTick();
    expect(tagLengths).toEqual([2]);

    form.value.child.title = 'world';
    await form.sync();
    await nextTick();
    expect(childTitles).toEqual(['world']);
    expect(form.isDirty).toBe(true);

    scope.stop();
  });

  it('does not destroy externally owned Model instance on scope dispose', () => {
    const M = defineModel({ x: 1 });
    const external = new M();

    const scope = effectScope();
    scope.run(() => {
      useModel(external);
    });
    scope.stop();

    expect(external.isDestroyed).toBe(false);
    external.destroy();
    expect(external.isDestroyed).toBe(true);
  });

  it('supports standalone useField reactively', async () => {
    const Email = defineField('email', {
      defaultValue: '',
      rule: z.string().email('无效邮箱'),
    });

    const scope = effectScope();
    const states: Array<boolean | undefined> = [];

    const field = scope.run(() => {
      const f = useField(Email);
      watch(
        () => f.isValid,
        (v) => states.push(v),
      );
      return f;
    })!;

    field.value = 'bad';
    await field.sync();
    await nextTick();
    expect(states).toEqual([false]);

    field.value = 'ok@example.com';
    await field.sync();
    await nextTick();
    expect(states).toEqual([false, true]);

    scope.stop();
  });
});
