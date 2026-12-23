import { defineModel } from 'iobj'
import { z } from 'zod'

const User = defineModel({
  name: { defaultValue: '', rule: z.string().min(2, '至少 2 个字符') },
  email: { defaultValue: '', rule: z.string().email('邮箱格式不正确') },
  age: { defaultValue: 0 },
})

const u = new User({ name: 'Li' })

u.value.name = 'A'
await u.sync() // 等待微任务与在途异步校验全部完成

console.log('u.isDirty:', u.isDirty)               // true
console.log('u.modified.name:', u.modified.name)   // true
console.log('u.isValid:', u.isValid)               // false
console.log('u.validation.name:', u.validation.name)
console.log('u.getDirtyValues():', u.getDirtyValues()) // { name: 'A' }
