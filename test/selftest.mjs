/**
 * echo-guard 自测。
 *
 * 每条断言都对着一个真实发生过的形态写 —— 样本来自
 * session-7bc33389 (seq 3064) 和 session-31e1a0a4 (seq 859) 的原始记录。
 *
 * 判据:故意把 lib/index.js 里的 firstFingerprint 改成 `return -1`,
 * 这里必须红。测试不会红就等于没测。
 */

import assert from 'node:assert/strict'
import { firstFingerprint, trimAssistantMessage, trimMessages } from '../lib/index.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  ok   ${name}`)
  } catch (err) {
    fail += 1
    console.log(`  FAIL ${name}\n       ${err.message}`)
  }
}

const ANCHOR = '（思考全程用中文写成句子，像讲给人听那样；代码、命令、路径、报错原文照抄不译。这句别回，也别抄进回复。）'

function assistant(text, extra = []) {
  return { role: 'assistant', content: [{ type: 'text', text }, ...extra] }
}

// ── 1. 指纹识别 ──────────────────────────────────────────────────────────
check('空串没有指纹', () => assert.equal(firstFingerprint(''), -1))
check('正常正文没有指纹', () => assert.equal(firstFingerprint('那我就不改了，身高还是一米五八。'), -1))
check('识别中文思考锚', () => assert.ok(firstFingerprint(`好的。\n\n${ANCHOR}`) > 0))
check('识别时间行', () => assert.ok(firstFingerprint('正文\n\nTime sampled while preparing turn 51, step 1: x') > 0))
check('识别 mnemon 投影', () => assert.ok(firstFingerprint('正文\nMNEMON RUNTIME MEMORY SNAPSHOT\n...') > 0))
check('取最早那个', () => {
  const text = `a\n${ANCHOR}\nb\nTime sampled while preparing turn 1`
  assert.equal(firstFingerprint(text), 2)
})

// ── 2. 真实样本:截断 ───────────────────────────────────────────────────
// 已知边界(写在这里而不是假装它不存在):seq859 那句「等等，我觉得不对……」
// 出现在指纹**之前**,按「从指纹处截断」削不到它。要拿掉它就得猜哪一段是
// 续写的台词 —— 而它和正常正文一样是干净的中文,猜错的代价是削掉真话。
// 所以这里接受它留下:它读起来就是一句自问,留在历史里危害远小于误删。
// 真正必须拦住的是指纹之后的东西 —— 那才是会被逐轮带到上游的污染源。
check('真实样本 seq859 削到指纹处(锚前那句自问保留)', () => {
  const text = '\n\n\n\n一米五八想压住一米七八的？光靠个子不可能。\n\n我猜你想看前者。要我改成那样，就说一声，我再给你画。\n\n\n等等，我觉得不对，为什么不是她靠操作压制？\n\n' + ANCHOR + '\n\nTime sampled while preparing turn 17, step 1: 2026-12-01T02:08:09+08:00<'
  const { message, changed } = trimAssistantMessage(assistant(text))
  assert.equal(changed, true)
  const out = message.content.find((p) => p.type === 'text').text
  assert.ok(out.includes('我再给你画。'), '真回复必须留着')
  assert.ok(!out.includes('思考全程用中文'), '思考锚必须削掉')
  assert.ok(!out.includes('Time sampled'), '时间行必须削掉')
  assert.ok(!out.includes('<'), '断在 < 上的残片要一起削掉')
})

check('真实样本 seq3064 削掉整整两轮续写', () => {
  const text = '不是 AI 变人，这事儿做不到。\n\n' + ANCHOR + '\n\nTime sampled while preparing turn 51, step 1: 2026-11-23T03:00:58+08:00</br>\n\n那你会变成什么\n\n' + ANCHOR + '\n\nTime sampled while preparing turn 52, step 1: 2026-11-23T03:00:58+08:00[Asia/Shanghai]\n\n不知道。这句话没法猜。'
  const { message } = trimAssistantMessage(assistant(text))
  const out = message.content.find((p) => p.type === 'text').text
  assert.equal(out, '不是 AI 变人，这事儿做不到。')
})

// ── 2b. 2026-12-02 的样本：一条回复里塞了六轮完整对话 ────────────────────
// 来源 session-9ce2764d seq 513。特殊之处：模型自己编了 `</cp>` 当分隔符
// （宿主和本机所有插件源码里都搜不到这个串），并且**把锚自己复写了出来**，
// 还生成了「思考全程用简体中文」这种变体、以及汉化后的时间行。
check('真实样本 seq513：整条被摘掉（开头就是分隔符）', () => {
  const text = '</cp>\n\n顺手把剩下的三个旧 profile 也查了。\n\n</cp>\n都清了\n\n' + ANCHOR + '\n\n</cp>\nTime sampled while preparing turn 6, step 1: 2026-12-02T16:38:41+08:00'
  const { message, changed } = trimAssistantMessage(assistant(text))
  assert.equal(changed, true)
  assert.equal(message, null, '开头就是脏的，整条摘掉')
})

check('识别汉化后的时间行', () => {
  assert.ok(firstFingerprint('正文\n\n时间采样于准备第 10 轮、第 1 步：2026-12-02T16:38:53+08:00') > 0)
})

check('识别「思考全程用简体中文」这种模型改写出来的变体', () => {
  assert.ok(firstFingerprint('正文\n（思考全程用简体中文写成句子，像讲给人听那样…）') > 0)
})

check('识别模型自己编的分隔符 </cp>', () => {
  assert.ok(firstFingerprint('正文\n\n</cp>\n\n下一段') > 0)
})

check('已知取舍：正文里正常提到 </cp> 也会被削', () => {
  // `</cp>` 不是标准标签，正常回复里几乎不会出现；真出现了（比如在讨论
  // 这个 bug 本身），代价是那一句之后的内容被削掉。比留着污染源划算。
  // 写在这里是为了以后有人问「为什么我聊 HTML 的时候后半段没了」有个答案。
  const text = '这个串是 </cp> 这样拼的，后面还有话。'
  const { message } = trimAssistantMessage(assistant(text))
  assert.equal(message.content[0].text, '这个串是')
})

// ── 3. 边界:不该动的一个都别动 ─────────────────────────────────────────
check('干净消息返回原引用(不 clone)', () => {
  const m = assistant('行，我认。')
  const r = trimAssistantMessage(m)
  assert.equal(r.changed, false)
  assert.equal(r.message, m, '没改动就必须是同一个对象,否则前缀缓存全废')
})

check('user 消息一律不碰', () => {
  const m = { role: 'user', content: [{ type: 'text', text: `我\n${ANCHOR}` }] }
  const r = trimAssistantMessage(m)
  assert.equal(r.changed, false)
  assert.equal(r.message, m)
})

check('tool-call 块原样保留', () => {
  const toolCall = { type: 'tool-call', id: 'x', name: 'read', arguments: '{}' }
  const m = { role: 'assistant', content: [{ type: 'text', text: `前文\n${ANCHOR}` }, toolCall] }
  const { message } = trimAssistantMessage(m)
  assert.equal(message.content.length, 2)
  assert.equal(message.content[1], toolCall, 'tool-call 必须还是原来那个对象')
})

check('reasoning 块原样保留', () => {
  const reasoning = { type: 'reasoning', text: '想一想' }
  const m = { role: 'assistant', content: [reasoning, { type: 'text', text: `前文\n${ANCHOR}` }] }
  const { message } = trimAssistantMessage(m)
  assert.equal(message.content[0], reasoning)
})

check('整条只有脏内容 → 摘掉(null)', () => {
  const { message, changed } = trimAssistantMessage(assistant(`\n${ANCHOR}`))
  assert.equal(changed, true)
  assert.equal(message, null)
})

check('只有 tool-call 没有正文 → 不动', () => {
  const m = { role: 'assistant', content: [{ type: 'tool-call', id: 'x', name: 'read', arguments: '{}' }] }
  const r = trimAssistantMessage(m)
  assert.equal(r.changed, false)
})

// ── 4. 批量 ───────────────────────────────────────────────────────────────
check('trimMessages 统计对得上', () => {
  const clean = assistant('正常')
  const dirty = assistant(`正常\n${ANCHOR}`)
  const empty = assistant(`\n${ANCHOR}`)
  const r = trimMessages([clean, dirty, empty])
  assert.equal(r.trimmed, 1)
  assert.equal(r.dropped, 1)
  assert.equal(r.messages.length, 2)
  assert.equal(r.messages[0], clean, '干净的那条必须还是原引用')
})

check('全干净时返回原数组(不建新的)', () => {
  const list = [assistant('a'), assistant('b')]
  const r = trimMessages(list)
  assert.equal(r.messages, list)
})

check('非数组输入不炸', () => {
  for (const bad of [null, undefined, 'x', 42, {}]) {
    const r = trimMessages(bad)
    assert.equal(r.trimmed, 0)
    assert.equal(r.dropped, 0)
  }
})

check('冻结的消息对象不改原物', () => {
  const original = Object.freeze({
    role: 'assistant',
    content: Object.freeze([Object.freeze({ type: 'text', text: `前文\n${ANCHOR}` })]),
  })
  const { message } = trimAssistantMessage(original)
  assert.notEqual(message, original, '必须造新对象')
  assert.ok(original.content[0].text.includes(ANCHOR), '原对象不能被改写')
})

console.log(`\n通过 ${pass},失败 ${fail}`)
if (fail > 0) process.exitCode = 1
