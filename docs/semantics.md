# 语义与边界（能力覆盖层）

## 为什么不切模式

DSH 0.4.1 起，AgentPreset 是任务级**会话模式**：`agentPresetSelectable` 为 `unrecorded` / `recorded` / `started`，已有轮次在记录的预设下启动后 `agentPresets.select` 永久 `agent-preset/locked`；`recompose` 已移除。整棵预设切换会换掉系统提示词（persona、agent-instructions 等）和工具集，让下一请求与前缀缓存脱节。

本插件不改记录的模式，只做**作用域内工具覆盖**，并在轮次边界应用。

## 覆盖层做了什么

在 `agent/ctx` 这个 Agent 作用域上：

1. **捕获基线**（首次覆盖前）：`ctx.tools.getAll(agent)` 的可见工具；`systemPrompt.assemble({ session, scope: agent })` 里每个原工具 `guidance` 段的最终文本与顺序。
2. **准备目标**（异步，可在运行中做）：`agentPresets.resolve(id)` 规范化目标；`agentPresets.acquireScope(id)` 借到目标预设计算的 scope；`ctx.tools.getAll(lease.key)` 取目标预设可见的工具定义；`systemPrompt.assemble({ session, scope: lease.key })` 取 `deployment:persona-prefix` / `deployment:persona-suffix` 并插值出 persona 提示词。lease 由覆盖层持有，卸载/释放时归还。
3. **边界同步应用**（`applyCapability`）：
   - 把目标工具定义（去掉 `guidance`）通过 `agent.ctx.tools.register()` 注册到 Agent 作用域；
   - 用 `agent.ctx.tools.restrict({ deny: 基线工具中目标没有的名字 })` 隐藏原模式多出来的工具；
   - 把步骤 1 捕获的原模式 `guidance` 段用 `agent.ctx.systemPrompt.section()` 以相同 name/order/文本重新挂载（`interpolate:false`），这样隐藏/替换工具不会退休或改写这些系统提示词段；目标工具的 guidance 不出现。
4. **补发上下文**：`agent.inject(createUserMessage({ content: [text], source: { kind: 'readable-preset', form: 'notice', ... } }))`。内容是能力变化说明 + 目标 persona（`<persona-prompt>`）；它落成 `agent/inbox/spliced`，在边界后的下一步进入上下文。

因此：**系统提示词（persona、instructions 与原工具 guidance）逐段保持原样；只有模型可见的工具声明变了；persona 文案作为新内容追加在会话尾部。**

## 轮次边界

`atBoundary(ctx, agent)` 用 `ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq === null` 判断没有打开中的轮次。

- 空闲时请求：准备完成后若仍在边界，立即同步应用并注入。
- 运行中请求：只准备并排程（`pending`），不注册/不注入；在 `session/event` 的 `turn/end` 时同步应用；`turn/start` 作为兜底再检查一次。
- 同一会话的操作按队列串行（工具调用与菜单 POST 共用）。新的请求会取消旧的 pending（释放其 lease）；已应用覆盖层切换目标时先释放旧覆盖层再应用新的。
- 平台产生 `agent-preset/selected` 事件（`select` 成功）时，覆盖层与 pending 会被丢弃并忘记持久化记录：平台记录的新模式优先。

## 持久化

`$DSH_HOME/plugin-data/dsh-readable-preset.json` 现在是 `{"version":2,"sessions":{sessionId: presetId}}`；旧 version 1（运行时覆盖层时代）记录被忽略、不会复活。

覆盖层在应用时写入，卸载或平台选模式时删除。`agent/created`（含重启后恢复）若发现记录，会重新准备并应用**工具覆盖层**；persona 上下文已在会话日志里，不重复注入。fork 的子会话没有自己的记录，不继承覆盖层。预留的 `lease` 作用域在恢复时同样由覆盖层持有。

## 与平台模式选择的关系

- `load_agent_preset` 不改 `agent-preset/selected`，会话的记录模式、标题栏平台标签、`session_info.agentPreset` 保持不变——与旧插件覆盖层语义一致。
- 可以在仍可选的会话（首轮前/未记录模式的会话）上使用覆盖层；之后平台自己的 `select` 若成功，会盖掉覆盖层（见上）。
- 不提供 `switch_agent_preset`（preset-switch 插件已退役）。切记录模式仍只有平台选择器/新建任务。

## 为什么需要重新挂载原 guidance

`ctx.tools.register()` 会把工具的 `guidance` 一起注册成系统提示词段，且 guidance 段只在查看方作用域解析到该工具定义时渲染；`restrict` 或更近的同名定义会隐藏该段并写入退休提示。若直接按目标工具集增删，系统提示词会变。覆盖层因此：

- 目标工具去掉 `guidance` 后注册（不加新段）；
- 基线的 guidance 段用原文本在 Agent 作用域覆盖挂载（保持渲染文本不变）。

代价：原模式 guidance 可能提到已被隐藏的工具，而新工具没有自己的 guidance 提示。这是"不碰提示词（保缓存）"的直接结果；如果希望 guidance 跟随工具集变化，需要另一套策略（会修改系统提示词）。

## 已知限制

- 只支持**原生工具根**之间切换。基线或目标的可见工具里出现 `run_code`（PTC/PPTC 的程序化根）时，准备阶段就抛错并说明新建任务。
- 重新注册的目标工具是目标预设作用域里的 ToolDefinition 对象（复制去掉 guidance）。工具定义若依赖其注册作用域的私有服务，仍通过其原始 execute 闭包工作；目标预设的 scope 由 lease 保持挂载。
- 原模式的工具 guidance 保持原文；目标工具的 guidance 不注册（见上）。
- persona 上下文一旦追加就在历史中；卸载只能追加撤回说明，不能删旧消息。
- 覆盖层不改变记录模式；平台选择新会话模式会使覆盖层失效。fork/子会话不继承。
- 仍未支持 ≤0.4.0（`engines.dsh` 要求 `^0.4.1-alpha.2`）。
