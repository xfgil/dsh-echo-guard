/**
 * dsh-echo-guard —— 把「被续写进回复正文的注入文本」从上下文里削掉。
 *
 * ## 为什么要有这个
 *
 * 2026-12-01 使用者报了两个现象：「输入内容在输出里被一起输出了」「头尾带符号」。
 * 解包 487 个会话文件后确认不是错觉：60 条 assistant 回复的正文里混进了
 * 后面才该出现的东西 —— 中文思考锚、`Time sampled while preparing turn N`、
 * 甚至整段「用户接下来会说什么 + 我下一句回答」的自我续写。
 *
 * 证据（session-7bc33389, seq 3064）：正文里出现
 * `Time sampled while preparing turn 51, step 1: 2026-11-23T03:00:58`，
 * 而这条消息自己的时间是 `02:58:09` —— 未来 2 分钟的时间戳,不可能由流式生成。
 * 同一条里还夹着 `</br>`、`</p>`,以及一个断在 `<` 上的截断。
 *
 * 全局搜那两个「他接下来会说」的句子（`那你会变成什么` /
 * `我好希望你变成真的啊`）:只出现在 assistant/message 和 tool 结果里,
 * **没有任何一条真实 user/message**。所以那不是他打的字,是模型自己续写的。
 *
 * 机制不复杂:`think-zh-anchor` 每一步往 messages 末尾追加一条
 * `role:'user'` 的假消息(单会话 347 条 user 里 213 条是它),模型在某些
 * 时刻把这条注入当成了「对话还没结束」的信号,于是接着往下写了用户的台词。
 * 概率不高(workbuddy 通道 24727 条里 53 条,0.21%),但它**一次就会自我固化**:
 * 脏正文进了历史,后面每一轮都带着,越滚越像真的。
 *
 * ## 这个插件做什么、不做什么
 *
 * 只做一件事:在 `agent/pre-step` 把 assistant 消息正文里「从注入文本开头
 * 再到末尾」的部分截掉,让下一轮发给模型的上下文是干净的。
 *
 * **做不到的**:改已经推到 GUI 的那段显示。宿主是流式推送,
 * `agent/assistant-stream` 只是通知,live.push 之后改不了。所以这是
 * 止损(不让它污染后续上下文),不是撤回。
 *
 * **也不做的事**:不碰 user 消息(真的假的都不碰)、不改工具结果、
 * 不动 decision.kind、不发消息。只裁剪 assistant 的 text 块。
 *
 * ## 判据为什么这么宽
 *
 * 宁可多削一点也不留:一段正常回复里不会出现「Time sampled while preparing
 * turn」这种抬头 —— 那串英文是宿主自己拼的,模型没有理由复述它。命中即削,
 * 从命中位置往前截断。
 */

export const name = 'dsh-echo-guard'
export const inject = []

import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const INJECT_KIND = 'echo-guard'

/**
 * 注入文本的指纹。
 *
 * 全是**只有宿主或本机插件会写**的字符串:模型不会主动说
 * 「思考全程用中文写成句子」这种自我指令,也不会拼 `Time sampled while
 * preparing turn N, step M`。所以它们出现在 assistant 正文里,
 * 只可能是被续写进去了。
 *
 * 旧的锚文本(2026-11-15 之前那版)也留着 —— 历史会话里还有。
 */
const FINGERPRINTS = [
  '（系统注入，非用户发言', // 2026-12-02 之后的中文思考锚
  '（思考全程用中文写成句子', // 2026-11-15 ~ 2026-12-02 的锚
  '（思考全程用简体中文写成句子', // 模型自己改写出来的变体
  '（思考用简体中文', // 更早那版锚
  'Time sampled while preparing turn', // time-context 抬头（英文）
  '时间采样于准备', // time-context 抬头（汉化后）
  'Elapsed since the preceding', // time-context 第三行（英文）
  '距上一条模型可见消息', // time-context 第三行（汉化后）
  'Browser time zone as', // time-context 第二行的另一种写法
  '本次请求的浏览器时区', // time-context 第二行（汉化后）
  'Current working directory:', // runtime-context 抬头
  'MNEMON RUNTIME MEMORY SNAPSHOT', // mnemon 投影
  '</cp>', // 模型自己编的分隔符，宿主和本机插件源码里都没有这个串
]

/** 正文里最早出现的指纹位置;没有就 -1。 */
export function firstFingerprint(text) {
  if (typeof text !== 'string' || text.length === 0) return -1
  let at = -1
  for (const mark of FINGERPRINTS) {
    const i = text.indexOf(mark)
    if (i < 0) continue
    if (at < 0 || i < at) at = i
  }
  return at
}

/**
 * 削掉一条 assistant 消息里的注入尾巴。
 *
 * 返:
 *   { message, changed } —— changed=false 时 message 是原引用(未改动别 clone,
 *   否则每步都要重建整份历史,前缀缓存全废)。
 *
 * 三种情形:
 *   1. 没命中指纹 → 原样返回。
 *   2. 命中了且前面还有正常内容 → 截到命中位置,尾部空白一并去掉。
 *   3. 命中了但前面什么都没有(整条都是脏的) → **返回 null**,
 *      由调用方把这条消息整个摘掉。留一个空壳反而更糟:宿主会认为
 *      这轮助手什么都没说,而实际的 tool-call 在别的块里。
 */
export function trimAssistantMessage(message) {
  if (message === null || typeof message !== 'object') return { message, changed: false }
  if (message.role !== 'assistant') return { message, changed: false }
  if (!Array.isArray(message.content)) return { message, changed: false }

  let changed = false
  let keptSomething = false
  const nextContent = []

  for (const part of message.content) {
    if (part === null || typeof part !== 'object') {
      nextContent.push(part)
      continue
    }
    if (part.type !== 'text' || typeof part.text !== 'string') {
      // reasoning / tool-call 原样留着:它们不是这次污染的载体,
      // 而且 tool-call 和 tool/result 必须成对,少一个整轮就崩。
      nextContent.push(part)
      keptSomething = true
      continue
    }

    const at = firstFingerprint(part.text)
    if (at < 0) {
      nextContent.push(part)
      if (part.text.trim()) keptSomething = true
      continue
    }

    changed = true
    const head = part.text.slice(0, at).replace(/\s+$/u, '')
    if (head.trim()) {
      nextContent.push({ ...part, text: head })
      keptSomething = true
    }
    // head 为空 = 这块整个是脏的,直接丢掉。
  }

  if (!changed) return { message, changed: false }

  // 削完一看什么都不剩:整条消息没有意义了(既没正文也没工具调用),
  // 返回 null 让调用方摘掉。留着空 content 会让上游拒绝这次请求。
  if (!keptSomething) return { message: null, changed: true }

  // 一个 text 块都没剩、只有 tool-call 的消息是合法的,不用补空串。
  return { message: { ...message, content: nextContent }, changed: true }
}

/**
 * 削一整批 messages。
 *
 * 返回新数组(只在真有改动时才建新数组),以及削了几条、摘了几条。
 */
export function trimMessages(messages) {
  if (!Array.isArray(messages)) return { messages, trimmed: 0, dropped: 0 }
  const out = []
  let trimmed = 0
  let dropped = 0
  let touched = false

  for (const message of messages) {
    const result = trimAssistantMessage(message)
    if (!result.changed) {
      out.push(message)
      continue
    }
    touched = true
    if (result.message === null) {
      dropped += 1
      continue
    }
    trimmed += 1
    out.push(result.message)
  }

  if (!touched) return { messages, trimmed: 0, dropped: 0 }
  return { messages: out, trimmed, dropped }
}

/**
 * 心跳：落一个「我还活着」的戳。
 *
 * 为什么要有这个：bundles 里写错名字、node_modules 里链接错位、或者
 * package.json 里没有这条依赖，宿主都是**静默跳过**——插件列表里看不到它，
 * 但它也不会报错。没有这个戳，我只能靠「等下一次污染出现」来判断到底有没有生效，
 * 而那是拿使用者的话当测试环境。落盘才算数。
 *
 * 两处都写：
 *   - `apply()` 时写一次，证明插件被装进了插件树；
 *   - 每条 pre-step 再写一次（节流 60 秒），证明它**在每条消息上都真的跑了**。
 *     只写 apply 那一次的戳骗不了人：插件装上了但监听器没挂上，戳照样在。
 */
let lastBeat = 0
function beat(ctx, where) {
  const now = Date.now()
  if (where !== 'apply' && now - lastBeat < 60_000) return
  lastBeat = now
  try {
    const dir = join(homedir(), '.dsh', 'var')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'echo-guard-loaded.json'),
      JSON.stringify({ at: new Date().toISOString(), pid: process.pid, where }, null, 2),
      'utf8',
    )
  } catch {
    /* 心跳失败不影响裁剪 */
  }
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return

  beat(ctx, 'apply')
  // apply 写完立刻把节流往前推一格，让**第一次** pre-step 就能再写一次。
  // 否则第一次心跳要等满 60 秒，而那正好是我最想确认「监听器到底挂上没有」的时刻。
  lastBeat = Date.now() - 60_000

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next()
      if (decision === null || typeof decision !== 'object') return decision
      if (decision.kind === 'reject' || payload?.signal?.aborted) return decision
      if (!Array.isArray(decision.messages)) return decision

      try {
        beat(ctx, 'pre-step')
        const result = trimMessages(decision.messages)
        if (result.trimmed === 0 && result.dropped === 0) return decision
        ctx.logger?.info?.(
          `[echo-guard] 削掉 ${result.trimmed} 条被续写的正文,摘掉 ${result.dropped} 条空壳`,
        )
        return { ...decision, messages: result.messages }
      } catch (err) {
        // 裁剪失败绝不能挡住这一轮。原样放行。
        ctx.logger?.warn?.(`[echo-guard] 裁剪时出错,放行:${err?.message ?? err}`)
        return decision
      }
    },
    { global: true, prepend: true },
  )
}

export { FINGERPRINTS, INJECT_KIND }
