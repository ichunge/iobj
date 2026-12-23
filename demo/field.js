import { defineField } from 'iobj'
import { z } from 'zod'

const Email = defineField('email', {
  defaultValue: '',
  format: (v) => String(v ?? '').trim(),
  rule: z.string().email('邮箱格式不正确'),
})

const f = new Email('  a@b.com ')
f.touch() // 默认 formatOn='touch'，touch() 时触发格式化
await f.validate()
console.log('f.value:', f.value)       // 'a@b.com'
console.log('f.isDirty:', f.isDirty)   // true
console.log('f.isValid:', f.isValid)   // true
console.log('f.errors:', f.errors)     // []
