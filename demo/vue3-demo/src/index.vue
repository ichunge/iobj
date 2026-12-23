<script lang="ts">
import { z } from 'zod'
import { defineModel } from 'iobj'

// 模拟异步重名检查（支持 AbortSignal 取消过期请求）
const checkNameAvailable = async (name: string, signal: AbortSignal) => {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, 350)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    })
  })
  if (name.toLowerCase() === 'admin') {
    throw new Error('用户名 "admin" 已被占用')
  }
}

export const UserModel = defineModel(
  'User',
  {
    name: {
      defaultValue: '',
      format: (v: string) => v.trim(),
      debounce: 250,
      validator: async (val: string, { signal }) => {
        if (val.length < 2) throw new Error('姓名至少 2 个字符')
        await checkNameAvailable(val, signal)
        return true
      },
    },
    email: {
      defaultValue: '',
      format: (v: string) => v.trim().toLowerCase(),
      rule: z
        .string()
        .email('请输入有效邮箱')
        .refine((v) => v.endsWith('@gmail.com'), '必须是 Gmail 邮箱'),
    },
    password: {
      defaultValue: '',
      rule: z.string().min(6, '密码至少 6 位'),
    },
    confirmPassword: {
      defaultValue: '',
      deps: ['password'],
      validator: (val: string, { model }) => {
        if (!val) throw new Error('请再次输入密码')
        if (val !== model?.value.password) throw new Error('两次输入的密码不一致')
        return true
      },
    },
    age: {
      defaultValue: null as number | null,
      parse: (v: unknown) => (v === '' || v === null || v === undefined ? null : Number(v)),
      rule: z
        .number({ invalid_type_error: '请输入数字' })
        .int('必须是整数')
        .positive('必须是正整数'),
    },
    tags: {
      defaultValue: ['vue'],
      rule: z
        .array(z.string().min(1, '标签不能为空'))
        .min(1, '至少添加 1 个标签'),
    },
  },
  {
    // 默认仅在已交互后或提交校验时提示，避免首次输入满屏红字
    validateOn: 'touched',
  },
)
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useModel } from 'iobj/vue'

// 零样板代码：无需手写 reactive({}) 或 Object.assign
const form = useModel(UserModel)
const savedSnapshot = ref<Record<string, unknown> | null>(null)

const addTag = () => form.value.tags.push('')
const removeTag = (index: number) => form.value.tags.splice(index, 1)

const onSubmit = async () => {
  await form.apply(
    async (data) => {
      // 模拟异步提交保存
      await new Promise((r) => setTimeout(r, 300))
      savedSnapshot.value = data
    },
    { autoCommit: true }, // 成功后自动更新基线，isDirty 归零
  )
}

const statusClass = computed(() => {
  if (form.isValidating) return 'status-validating'
  if (form.isValid === undefined) return 'status-pending'
  return form.isValid ? 'status-valid' : 'status-invalid'
})

const statusText = computed(() => {
  if (form.isValidating) return '校验中...'
  if (form.isValid === undefined) return '待验证'
  return form.isValid ? '有效' : '无效'
})
</script>

<template>
  <div class="container">
    <h1>Vue 3 + iobj v3 表单示例</h1>

    <div class="status-bar">
      <span :class="['badge', form.isDirty ? 'dirty' : 'clean']">
        {{ form.isDirty ? '已修改' : '未修改' }}
      </span>
      <span :class="['badge', form.isTouched ? 'touched' : 'untouched']">
        {{ form.isTouched ? '已交互' : '未交互' }}
      </span>
      <span :class="['badge', statusClass]">
        {{ statusText }}
      </span>
    </div>

    <form @submit.prevent="onSubmit">
      <div class="field">
        <label>姓名（尝试输入 "admin" 测试异步防抖校验）</label>
        <input
          v-model="form.value.name"
          placeholder="至少 2 个字符"
          @blur="form.fields.name.touch()"
        />
        <div class="hint" v-if="form.validation.name.isValidating">检查用户名中...</div>
        <div class="errors" v-else-if="form.validation.name.isValid === false">
          <span v-for="(err, i) in form.validation.name.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="field">
        <label>邮箱</label>
        <input
          v-model="form.value.email"
          placeholder="必须是 @gmail.com"
          @blur="form.fields.email.touch()"
        />
        <div class="errors" v-if="form.validation.email.isValid === false">
          <span v-for="(err, i) in form.validation.email.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="field">
        <label>密码</label>
        <input
          v-model="form.value.password"
          type="password"
          placeholder="至少 6 位"
          @blur="form.fields.password.touch()"
        />
        <div class="errors" v-if="form.validation.password.isValid === false">
          <span v-for="(err, i) in form.validation.password.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="field">
        <label>确认密码（跨字段 deps 联动）</label>
        <input
          v-model="form.value.confirmPassword"
          type="password"
          placeholder="再次输入密码"
          @blur="form.fields.confirmPassword.touch()"
        />
        <div class="errors" v-if="form.validation.confirmPassword.isValid === false">
          <span v-for="(err, i) in form.validation.confirmPassword.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="field">
        <label>年龄</label>
        <input
          v-model="form.value.age"
          type="number"
          placeholder="正整数"
          @blur="form.fields.age.touch()"
        />
        <div class="errors" v-if="form.validation.age.isValid === false">
          <span v-for="(err, i) in form.validation.age.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="field">
        <label>标签</label>
        <div
          v-for="(_, index) in form.value.tags"
          :key="index"
          class="tag-row"
        >
          <input
            v-model="form.value.tags[index]"
            placeholder="标签名称"
            @blur="form.fields.tags.touch()"
          />
          <button type="button" class="btn-sm btn-remove" @click="removeTag(index)">×</button>
        </div>
        <button type="button" class="btn-sm" @click="addTag">+ 添加标签</button>
        <div class="errors" v-if="form.validation.tags.isValid === false">
          <span v-for="(err, i) in form.validation.tags.errors" :key="i">{{ err.message }}</span>
        </div>
      </div>

      <div class="actions">
        <button type="submit" :disabled="form.isValidating || form.isPending">
          {{ form.isPending ? '保存中...' : '校验并保存' }}
        </button>
        <button type="button" class="btn-reset" @click="form.reset()">重置</button>
      </div>
    </form>

    <pre class="debug">{{
      JSON.stringify(
        {
          isDirty: form.isDirty,
          isTouched: form.isTouched,
          isValidating: form.isValidating,
          isValid: form.isValid,
          isPending: form.isPending,
          applyCount: form.applyCount,
          dirtyValues: form.getDirtyValues(),
          savedSnapshot,
        },
        null,
        2,
      )
    }}</pre>
  </div>
</template>

<style scoped>
.container {
  max-width: 520px;
  margin: 2rem auto;
  font-family: system-ui, sans-serif;
}
.status-bar {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 1rem;
}
.badge {
  padding: 0.25rem 0.75rem;
  border-radius: 4px;
  font-size: 0.875rem;
}
.dirty { background: #fef3c7; color: #92400e; }
.clean { background: #d1fae5; color: #065f46; }
.touched { background: #dbeafe; color: #1e40af; }
.untouched { background: #f3f4f6; color: #4b5563; }
.status-pending { background: #e5e7eb; color: #374151; }
.status-validating { background: #fef9c3; color: #854d0e; }
.status-valid { background: #d1fae5; color: #065f46; }
.status-invalid { background: #fee2e2; color: #991b1b; }
.field {
  margin-bottom: 1rem;
}
.field label {
  display: block;
  margin-bottom: 0.25rem;
  font-weight: 500;
}
.field input {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  box-sizing: border-box;
}
.hint {
  color: #6b7280;
  font-size: 0.875rem;
  margin-top: 0.25rem;
}
.errors {
  color: #dc2626;
  font-size: 0.875rem;
  margin-top: 0.25rem;
}
.errors span {
  display: block;
}
.actions {
  display: flex;
  gap: 0.5rem;
}
button {
  background: #2563eb;
  color: white;
  padding: 0.5rem 1rem;
  border: none;
  border-radius: 4px;
  cursor: pointer;
}
button:hover:not(:disabled) {
  background: #1d4ed8;
}
button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.btn-reset {
  background: #6b7280;
}
.btn-reset:hover {
  background: #4b5563;
}
.tag-row {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}
.btn-sm {
  padding: 0.25rem 0.5rem;
  font-size: 0.875rem;
}
.btn-remove {
  background: #ef4444;
}
.btn-remove:hover {
  background: #dc2626;
}
.debug {
  margin-top: 2rem;
  padding: 1rem;
  background: #f3f4f6;
  border-radius: 4px;
  font-size: 0.75rem;
  overflow: auto;
}
</style>
