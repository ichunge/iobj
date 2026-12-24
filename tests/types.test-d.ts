import { describe, it, expectTypeOf } from 'vitest';
import { z } from 'zod';
import { defineField, defineModel, type FieldValidationState } from '../src/index.js';
import { useModel } from '../src/vue/index.js';

describe('TypeScript generic type inference', () => {
  it('infers Model value, fields, modified, touched, validation, toJSON, and getDirtyValues types', () => {
    const EmailField = defineField('email', {
      defaultValue: '',
      rule: z.string().email(),
    });

    const AddressModel = defineModel({
      city: 'Beijing',
      zip: { defaultValue: '100000' },
    });

    const UserModel = defineModel({
      name: { defaultValue: '' },
      age: 18,
      active: true,
      email: EmailField,
      address: AddressModel,
      tags: { defaultValue: () => ['a'] },
    });

    const u = new UserModel();

    expectTypeOf(u.value.name).toEqualTypeOf<string>();
    expectTypeOf(u.value.age).toEqualTypeOf<number>();
    expectTypeOf(u.value.active).toEqualTypeOf<boolean>();
    expectTypeOf(u.value.email).toEqualTypeOf<string>();
    expectTypeOf(u.value.address).toEqualTypeOf<{ city: string; zip: string }>();
    expectTypeOf(u.value.tags).toEqualTypeOf<string[]>();

    expectTypeOf(u.modified.name).toEqualTypeOf<boolean>();
    expectTypeOf(u.touched.age).toEqualTypeOf<boolean>();
    expectTypeOf(u.validation.email).toEqualTypeOf<FieldValidationState>();

    expectTypeOf(u.toJSON()).toEqualTypeOf<{
      name: string;
      age: number;
      active: boolean;
      email: string;
      address: { city: string; zip: string };
      tags: string[];
    }>();

    expectTypeOf(u.getDirtyValues()).toEqualTypeOf<
      Partial<{
        name: string;
        age: number;
        active: boolean;
        email: string;
        address: { city: string; zip: string };
        tags: string[];
      }>
    >();

    // Vue 适配层保持完全相同的泛型推导
    const reactiveUser = useModel(UserModel);
    expectTypeOf(reactiveUser.value.name).toEqualTypeOf<string>();
    expectTypeOf(reactiveUser.value.address.city).toEqualTypeOf<string>();
  });
});
