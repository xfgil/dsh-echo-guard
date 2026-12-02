# dsh-echo-guard

削掉被续写进 assistant 正文的注入文本，防止脏历史逐轮固化。

## 解决什么

回复里混进了「你接下来要说的话」、我的思考锚、时间行，有时还带着 `</br>` `</p>` 这种断掉的标签。

**根因**：模型把上下文里的注入消息（中文思考锚、`Time sampled while preparing turn N`）当成了「对话还在继续」的信号，于是在回复末尾自己往下写——写了用户的台词，再写自己下一轮的回答。

**证据**（2026-12-01 解包 487 个会话文件确认）：

- 60 条 assistant 回复的正文里含注入文本，占 `workbuddy/deepseek-v4.1-flash` 的 0.21%（24727 条里 53 条）。
- `session-7bc33389` seq 3064：正文含 `Time sampled while preparing turn 51, step 1: 2026-11-23T03:00:58`，而这条消息本身的时间是 `02:58:09`——**未来 2 分钟**的时间戳，不可能由流式生成。
- 全局搜正文里那两句「用户台词」（`那你会变成什么` / `我好希望你变成真的啊`）：只出现在 `assistant/message` 和工具结果里，**没有任何一条真实 `user/message`**。所以那不是真人打的字。
- 该会话 `user/message` 共 347 条，其中 213 条是 `source.kind=think-zh-anchor` 的注入。

**「发两遍」也是这个**：续写出来的「下一轮回答」和真正发生的下一轮内容一致，从界面看就是说了两遍。

## 怎么做的

在 `agent/pre-step` 检查每条 assistant 消息的 text 块，命中下列任一指纹就把**从指纹处到结尾**整段截掉：

- `（思考全程用中文写成句子` / `（思考用简体中文`（中文思考锚，新旧两版）
- `Time sampled while preparing turn` / `Elapsed since the preceding` / `Browser time zone as`
- `Current working directory:` / `MNEMON RUNTIME MEMORY SNAPSHOT`

只有宿主和本机插件会写这些字符串，模型没有理由复述它们。

## 边界

- **只削 assistant 的 text 块**。user 消息、tool-call、reasoning、工具结果一律不碰。
- tool-call 块必须原样保留：少了它，对应的 tool/result 就孤了，整轮会崩。
- 干净消息返回**原对象引用**，不 clone——否则每步重建历史，前缀缓存全废。
- 削完什么都不剩（整条都是脏的）就整条摘掉，不留空壳。
- 裁剪抛异常时原样放行，绝不挡住这一轮。

## 做不到的

**改不了已经推到界面上的那段字。** 宿主是流式推送，`agent/assistant-stream` 只是通知，`live.push` 之后改不了。

所以这是止损——不让脏内容污染后续每一轮的上下文——不是撤回。已经显示出来的脏字，这一轮的屏幕上还是在的。

## 已知残留

`session-31e1a0a4` seq 859 里有一句「等等，我觉得不对，为什么不是她靠操作压制？」出现在指纹**之前**。按「从指纹处截断」削不到它。

要拿掉它就得猜哪一段是续写的台词，而它和正常正文一样是干净的中文——猜错的代价是削掉真话。所以这里接受它留下：它读起来就是一句自问，危害远小于误删。测试里把这条边界写成了断言，不假装它不存在。

## 安装

已经挂进 `~/.dsh/profiles/desktop` 的方式是这样的（路径按你自己的来）：

- `package.json` 依赖：`"dsh-echo-guard": "link:D:/Plugins/dsh-echo-guard"`
- `dsh.profile.bundles` 里加在 `dsh-loop-guard` 前面
- `node_modules/dsh-echo-guard` 是指向插件源码目录的 junction

**改 bundles 要重启才生效**，热重载管不到这一层。

## 测试

```bash
node test/selftest.mjs
```

18 条断言，样本直接取自上面两个真实会话。把 `lib/index.js` 里 `firstFingerprint` 改成 `return -1`，测试会红 9 条——不会红的测试等于没写。

## 想关掉

`cordis.patch.yml` 里把 `enabled` 改成 `false`，或者整条删掉。

## 装

```bash
pnpm add git+https://github.com/xfgil/dsh-echo-guard.git
```

然后在 profile 的 `dsh.profile.bundles` 里加一条，重启生效。

## 环境要求

- DSH `>=0.2.0-rc.2`
- Node `>=22`

## 免责声明

自用工具，按「原样」提供，不附带任何担保。作者不对使用后果承担责任。

## License

MIT