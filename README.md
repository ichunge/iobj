# iobj

零运行时依赖、框架无关（Headless）、TypeScript 优先的通用状态与校验对象引擎（ESM）。

`iobj` 不局限于表单——它面向一切需要 **修改追踪（`isDirty`）、交互状态（`isTouched`）、异步安全校验（`isValid` / `isValidating`）与基线回滚/固化（`reset` / `commit`）** 的交互对象场景：Web 表单、配置/设置面板、草稿编辑与增量保存（`PATCH`）、前端领域模型校验等。

---

## 核心特性

- **零运行时依赖**：核心仅使用标准 ES2022 API，内置强类型多参数事件总线。
- **统一 `StatusNode` 自底向上聚合**：`isDirty`、`isTouched`、`isValidating`（布尔 OR 归约）与 `isValid`（三态 `false > undefined > true` 短路归约）共享统一冒泡协议，天然支持任意深度嵌套 `Model` 与 `Model[]` 集合。
- **原生支持 Standard Schema**：开箱兼容 Zod（v3.24+ / v4）、Valibot、ArkType，并支持通过 `registerValidateAdapter` 接入自定义校验库。
- **异步校验竞态防护**：内置自增版本号防乱序覆盖、`AbortSignal` 中止过期请求、字段级 `debounce` 防抖与 `isValidating` 聚合。
- **四元通用生命周期**：`validate()` / `apply(action, opts?)` / `commit()` / `reset(nextInitData?)`，支持增量提取 `getDirtyValues()` 与纯数据导出 `toJSON()`。
- **一等公民 TypeScript + 薄框架适配**：深度泛型推导 `value`、`fields`、`modified`、`touched`、`validation`，内置 `iobj/vue` 实现 Vue 3 零样板代码响应式集成。

---

## 安装

```bash
pnpm add iobj
# 或 npm / yarn
npm install iobj
```

可选同行依赖（按需安装）：

```bash
# 如使用 Zod / Valibot / ArkType 规则
pnpm add zod

# 如使用 Vue 3 薄适配层 (iobj/vue)
pnpm add vue
```

---

## 导出入口

`package.json` 提供以下规范化 ESM 子路径导出（均附带 `.d.ts` 类型定义）：

- `iobj`：全量核心导出（`defineModel`、`defineField`、`Model`、`Field`、`StatusNode`、`registerValidateAdapter` 等）
- `iobj/model`：`defineModel`、`Model`
- `iobj/field`：`defineField`、`defineFields`、`Field`
- `iobj/validate`：`ValidateAdapter`、`registerValidateAdapter`、`unregisterValidateAdapter` 等
- `iobj/vue`：`useModel`、`useField`、`toRawNode`（Vue 3 响应式薄适配层）

---

## 快速开始

### 1. 纯 Headless 用法（Vanilla / Node / 任意框架）

```ts
import { defineModel } from 'iobj'
import { z } from 'zod'

const User = defineModel(
  'User',
  {
    name: {
      defaultValue: '',
      format: (v: string) => v.trim(),
      rule: z.string().min(2, '至少 2 个字符'),
    },
    email: {
      defaultValue: '',
      rule: z.string().email('邮箱格式不正确'),
    },
    age: 18, // 原始值简写：等价于 { defaultValue: 18 }
  },
  {
    validateOn: 'change', // 'change' | 'touch' | 'touched' | 'manual'
  },
)

const user = new User({ name: 'Li' })

user.value.name = 'A'
await user.sync() // 等待微任务与在途异步校验全部完成

console.log(user.isDirty)          // true
console.log(user.modified.name)    // true
console.log(user.isValid)          // false
console.log(user.validation.name)  // { isValid: false, errors: [{ message: '至少 2 个字符', ... }], isValidating: false }

// 修正后通过 apply() 校验并应用变更
user.value.name = 'Alice'
user.value.email = 'alice@example.com'

await user.apply(
  async (data) => {
    // data 为纯对象（剥离 Proxy 与 getter/setter）
    console.log('脏字段增量:', user.getDirtyValues())
    await saveToServer(data)
  },
  { autoCommit: true }, // 执行成功后自动更新基线，isDirty 归零
)
```

### 2. Vue 3 零样板代码集成（`iobj/vue`）

```vue
<script setup lang="ts">
import { useModel } from 'iobj/vue'
import { User } from './user-model'

// 自动桥接 Core 变更到 Vue 响应式系统，组件卸载自动 destroy() 释放资源
const form = useModel(User)

const onSubmit = () =>
  form.apply(
    async (data) => {
      await api.saveUser(data)
    },
    { autoCommit: true },
  )
</script>

<template>
  <form @submit.prevent="onSubmit">
    <input v-model="form.value.name" @blur="form.fields.name.touch()" />
    <span v-if="form.validation.name.isValid === false">
      {{ form.validation.name.errors[0]?.message }}
    </span>

    <button type="submit" :disabled="form.isValidating || form.isPending">
      {{ form.isPending ? '保存中...' : '保存' }}
    </button>
    <button type="button" @click="form.reset()">重置</button>
  </form>
</template>
```

完整示例见 [demo/vue3-demo/src/index.vue](./demo/vue3-demo/src/index.vue)。

---

## 核心概念与进阶能力

### 统一状态聚合（`StatusNode`）

`Field` 与 `Model` 均继承 `StatusNode`，拥有一致的状态属性与自底向上冒泡规则：

| 状态 | 类型 | 聚合规则 |
| :--- | :--- | :--- |
| `isDirty` | `boolean` | 任一子节点为 `true` → `true`，否则 `false` |
| `isTouched` | `boolean` | 任一子节点为 `true` → `true`，否则 `false` |
| `isValidating` | `boolean` | 任一子节点或模型自身在校验中 → `true` |
| `isValid` | `boolean \| undefined` | 优先级 `false > undefined > true`（自动排除 `disabled` / `hidden` 子节点） |

### 字段配置（`defineField`）

```ts
import { defineField } from 'iobj'

const Username = defineField('username', {
  defaultValue: '',
  parse: (v) => String(v ?? ''),        // 写入时立即执行
  format: (v) => v.trim(),              // 默认在 touch() 时执行（可用 formatOn: 'change' 改写）
  transform: (v) => v.toLowerCase(),    // toJSON() / getDirtyValues() 输出时执行
  validateOn: 'touched',                // 'change' | 'touch' | 'touched' | 'manual'
  debounce: 250,                        // 自动校验防抖（毫秒）
  deps: ['otherField'],                 // 关联字段变化时自动重检
  disabled: (model) => false,           // 支持布尔值或动态计算函数
  readonly: false,
  hidden: false,
  validator: async (val, { model, field, signal }) => {
    // 可直接将 signal 传给 fetch，旧请求会自动 abort
    const res = await fetch(`/api/check?name=${val}`, { signal })
    if (!res.ok) throw new Error('用户名已存在')
    return true
  },
})
```

### 跨字段校验与模型级规则

```ts
import { defineModel } from 'iobj'
import { z } from 'zod'

// 方式 1：字段 deps + 上下文 { model }
const PasswordForm = defineModel({
  password: { defaultValue: '', rule: z.string().min(6) },
  confirmPassword: {
    defaultValue: '',
    deps: ['password'],
    validator: (val: string, { model }) => {
      if (val !== model?.value.password) throw new Error('两次密码不一致')
      return true
    },
  },
})

// 方式 2：Model 级 schema（按 issue.path 自动分发错误至对应字段，无 path 错误挂载到 model.errors）
const DateRange = defineModel(
  { start: 10, end: 5 },
  {
    schema: z.object({ start: z.number(), end: z.number() }).refine((d) => d.end >= d.start, {
      message: '结束值不能小于开始值',
      path: ['end'],
    }),
  },
)
```

### 嵌套模型与数组字段

- **嵌套 `Model`**：`defineModel({ address: AddressModel })` 支持 `user.value.address = { city: 'Shanghai' }` 局部赋值而不破坏代理，`isDirty` / `isTouched` / `isValidating` / `isValid` 自动向上冒泡，`toJSON()`、`getDirtyValues()`、`reset()`、`commit()` 全链路联动。
- **数组字段**：数组字段值自动包裹深度代理，直接使用原生数组方法（`push` / `splice` 等）即可触发脏检查与校验；当数组元素为 `Model` 实例时，子模型状态同样自动冒泡到父模型。

### 外部/服务端错误注入

```ts
model.setErrors({ email: '该邮箱已被注册' })
model.setModelErrors('当前账户状态异常')
model.clearErrors('external') // 也可在字段下次编辑时自动清除
```

### 事件与 Headless 订阅层

```ts
const off1 = model.on('modifiedChange', (isDirty, node) => {})
const off2 = model.on('validChange', (isValid, node) => {})
const off3 = model.on('statusChange', (key, val, node) => {})

// 通用快照订阅（兼容 React useSyncExternalStore / 自定义 UI 桥接）
const unsub = model.subscribe(() => {
  const snap = model.getSnapshot()
  console.log(snap)
})

// 销毁释放所有监听器与在途定时器/请求
model.destroy()
```

### 自定义校验适配器

默认适配器优先识别 Standard Schema（`~standard`），其次兼容 Zod `parseAsync`。也可注册自定义适配器：

```ts
import { registerValidateAdapter, defineField } from 'iobj'

registerValidateAdapter('custom', async (value, rule) => {
  return rule(value) // 返回 false 或 throw 均视为校验失败
})

const F = defineField('x', {
  validator: 'custom',
  rule: (v: string) => {
    if (!v) throw new Error('必填')
  },
})
```

---

## v2 → v3 迁移指南（Breaking Changes）

1. **统一错误字段与结构**：
   - `Field` 错误数组属性名由 `field.validation` 改为 **`field.errors`**（标准化为 `ValidationError[]`）；
   - `model.validation[k]` 结构统一为 **`{ isValid, errors, isValidating }`**，且 `model.reset()` 不再将其置为 `undefined`。
2. **`model.validate()` 默认全量校验**：
   - v3 默认 `force = true`（确保跨字段依赖与动态规则不漏检）；如需跳过已校验的静态字段，可显式传 `model.validate({ force: false })`。
3. **`format` 默认触发时机改为 `'touch'`**：
   - 避免输入过程中 `trim()` / `Number()` 吞掉空格或负号；如需旧版写入即格式化行为，请设置 `formatOn: 'change'` 或改用 `parse`。
4. **未注册适配器不再伪装为业务错误**：
   - 传入未注册的 `validator` 适配器名时将抛出 `ValidateAdapterError`；移除旧版 `throw null` 特殊穿透约定。
5. **导出路径规范化**：
   - 统一使用 `iobj`、`iobj/model`、`iobj/field`、`iobj/validate`、`iobj/vue`（移除了 `src/` 内部路径直引）。
6. **移除 `mitt` 依赖**：
   - 事件回调原生支持多参数（例如 `(isDirty, node)`），并新增 `off()`、`subscribe()`、`getSnapshot()`、`destroy()`。
