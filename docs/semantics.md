# 语义与边界（能力覆盖层）

## 为什么不切模式

DSH 0.4.1 起，AgentPreset 是任务级**会话模式**：`agentPresetSelectable` 为 `unrecorded` / `recorded` / `started`，已有轮次在记录的预设下启动后 `agentPresets.select` 永久 `agent-preset/locked`；`recompose` 已移除。整棵预设切换会换掉系统提示词（persona、agent-instructions 等）和工具集，让下一请求与前缀缓存脱节。

本插件不改记录的模式，只做**作用域内工具覆盖**，并在步骤边界应用。

## 覆盖层做了什么

在 `agent/ctx` 这个 Agent 作用域上：

1. **捕获基线**（首次覆盖前）：`ctx.tools.getAll(agent)` 的可见工具；`systemPrompt.assemble({ agent, session, scope: agent })` 里每个原工具 `guidance` 段的最终文本与顺序。传 `agent` 是为了让 `{{model}}`/`{{provider}}` 这类读 `context.agent` 的变量 provider 正确插值。
2. **准备目标**（异步，可在运行中的步骤里做）：`agentPresets.resolve(id)` 规范化目标；`agentPresets.acquireScope(id)` 借到目标预设计算的 scope；`ctx.tools.getAll(lease.key)` 取目标预设可见的工具定义；`systemPrompt.assemble({ agent, session, scope: lease.key })` 取 `deployment:persona-prefix` / `deployment:persona-suffix` 并插值出 persona 提示词。lease 由覆盖层持有，卸载/释放时归还。
3. **边界同步应用**（`applyCapability`）：
   - 只把**基线没有的同名工具**（目标独有）的定义去掉 `guidance` 后通过 `agent.ctx.tools.register()` 注册到 Agent 作用域；基线已有的同名工具**保留基线实现**（见「同名工具」）；
   - 用 `agent.ctx.tools.restrict({ deny: 基线工具中目标没有的名字 })` 隐藏原模式多出来的工具；
   - 把步骤 1 捕获的原模式 `guidance` 段用 `agent.ctx.systemPrompt.section()` 以相同 name/order/文本重新挂载（`interpolate:false`），这样隐藏/替换工具不会退休或改写这些系统提示词段；目标工具的 guidance 不出现。
4. **补发上下文**：边界应用时排队一条 user 上下文消息 `createUserMessage({ content: [text], source: { kind: 'readable-preset', form: 'notice', ... } })`，内容是能力变化说明 + 目标 persona（`<persona-prompt>`）。插件的 `agent/pre-step` waterfall 监听器在下一个被接受的步骤里把排队消息追加到 `decision.messages` 末尾；agent loop 在 `step()` 开头把每条 decision message 持久化为 `user/message`（追加到会话尾部）再构造请求。因此 persona 与切换后的工具集在**同一步**生效。

注入时机：`session/event` 的 `step/end` 监听器运行在 Session append 的发布区间内，DSH 的 SessionStore 以 `session append cannot reenter while another append is being published` 拒绝重入 append，所以在监听器里同步调用 `agent.inject()` 会抛错；只 catch 不重试会让 persona 注入静默丢失。把它排到微任务/下一 tick 也不够：agent loop 在追加 `step/end` 的同一个 async frame 里继续，下一次 `preStep()` 在第一个 `await` 之前就同步执行了 `inbox.claim('next-step')`，延后的 inject 只能被再下一步领取（实机表现为工具已在下一步切换，persona 却晚一步）。因此插件改用平台 `plan-mode` 同款的 `agent/pre-step` waterfall：边界只把通知排入 `runtime.notices`，下一步的 pre-step 把它加入 `decision.messages`，由 agent loop 在构造请求前持久化。被 reject 或 `signal.aborted` 的 pre-step 不消耗通知；每个会话只保留最新一条未投递通知（加载被撤回时旧 persona 通知被替换，平台 `agent-preset/selected` 或 agent 释放时清空）。

因此：**系统提示词（persona、instructions 与原工具 guidance）逐段保持原样；模型可见的工具声明按名字集合变为目标预设的（同名保留基线实现）；persona 文案作为新内容追加在会话尾部。**

## 步骤边界

平台在每个模型步骤开始时 `ToolStep.capture(tools, agent)` 固定该步向模型声明的工具集；步骤结束时在 `finally` 同步追加 `step/end`。`session/event` 的监听器在 append 时同步触发，因此：

`atBoundary(ctx, agent)` 读取 `ctx.agents.turnBoundaryOf(agent.session)`：

- `openTurnStartSeq === null`（轮次之间）→ 边界，可立即应用；
- 否则只有 `lastStepBoundary.kind === 'end'`（同一轮内两步之间）→ 边界，可立即应用；下一步的 `preStep` 会重新 capture，所以下一步即生效；
- 最新边界是 `start`（步骤运行中，包括正在执行工具调用时）→ 不能立即改，只排程。

行为：

- 轮次之间或两步之间请求：准备完成后若仍在边界，立即同步应用工具覆盖并把通知排入队列；下一次 pre-step 把通知加入该步 messages（若此刻空闲，则等下一次唤醒的 pre-step）。
- 步骤运行中请求：只准备并排程（`pending`），不注册/不改提示词/不排队通知，当前步骤继续用它开始时捕获的工具集；在 `session/event` 的 **`step/end`** 时同步应用工具覆盖并把通知排入队列；下一步的 `preStep` 重新 capture 工具集，pre-step waterfall 把通知追加到 `decision.messages`，随后在 `step()` 开头写成 `user/message`。`step/start`、`turn/start`、`turn/end` 仅作兜底再检查一次（若兜底在 `step/start` 才触发，已捕获的当前步不变，下一步才看到变化）。
- 同一会话的操作按队列串行（工具调用与菜单 POST 共用）。新的请求会取消旧的 pending（释放其 lease）；已应用覆盖层切换目标时先释放旧覆盖层再应用新的。
- 平台产生 `agent-preset/selected` 事件（`select` 成功）时，覆盖层与 pending 会被丢弃并忘记持久化记录：平台记录的新模式优先。

## 同名工具

目标预设的工具定义可能在创建时捕获目标预设作用域里的服务（真实例子：`minimal` 的持久终端 `pwsh` 依赖目标作用域挂载的服务）。如果把它注册到仍运行在基线作用域（如 `standard`）的 Agent 上并替换同名基线工具，工具调用会失败（实测错误为 `PTY shell exited during startup`）。

因此覆盖层对**基线已有的工具名一律保留基线实现/描述**，只注册目标独有的工具、隐藏目标没有的工具。可见工具名集合仍与目标预设一致，但同名工具的行为是基线的。目标独有工具是目标作用域里的定义对象（复制去掉 guidance）；其作用域由 lease 保持挂载。

## 持久化

`$DSH_HOME/plugin-data/dsh-readable-preset.json` 现在是 `{"version":2,"sessions":{sessionId: presetId}}`；旧 version 1（运行时覆盖层时代）记录被忽略、不会复活。

覆盖层在应用时写入，卸载或平台选模式时删除。`agent/created`（含重启后恢复）若发现记录，会重新准备并应用**工具覆盖层**；persona 上下文已在会话日志里，不重复注入。fork 的子会话没有自己的记录，不继承覆盖层。预留的 `lease` 作用域在恢复时同样由覆盖层持有。

## 与平台模式选择的关系

- `load_agent_preset` 不改 `agent-preset/selected`，会话的记录模式、标题栏平台标签、`session_info.agentPreset` 保持不变——与旧插件覆盖层语义一致。
- 可以在仍可选的会话（首轮前/未记录模式的会话）上使用覆盖层；之后平台自己的 `select` 若成功，会盖掉覆盖层（见上）。
- 不提供 `switch_agent_preset`（preset-switch 插件已退役）。切记录模式仍只有平台选择器/新建任务。

## 为什么需要重新挂载原 guidance

`ctx.tools.register()` 会把工具的 `guidance` 一起注册成系统提示词段，且 guidance 段只在查看方作用域解析到该工具定义时渲染；`restrict` 或更近的同名定义会隐藏该段并写入退休提示。若直接按目标工具集增删，系统提示词会变。覆盖层因此：

- 目标独有的工具去掉 `guidance` 后注册（不加新段）；
- 基线的 guidance 段用原文本在 Agent 作用域覆盖挂载（保持渲染文本不变）；
- 不挂在工具定义 `guidance` 上、但会随工具可见性变化的独立动态说明段也按基线渲染文本做阴影挂载。当前显式纳入的是内置 dsh-cua 的 `computer-use:dsh-cua`：它在预设作用域单独注册，`cua_run_code`/`skill` 可见时是短指针，被 `restrict` 隐藏后会切成完整说明，导致平台发出 `The following replaces the earlier instructions from computer-use:dsh-cua` 的 `system/message` 更新（实机往返中曾观察到）。把它连同 order/文本快照并重新挂载后，`standard ↔ minimal` 往返中 `system/message` 不再出现。

代价：原模式 guidance 可能提到已被隐藏的工具，而新工具没有自己的 guidance 提示。这是"不碰提示词（保缓存）"的直接结果；如果希望 guidance 跟随工具集变化，需要另一套策略（会修改系统提示词）。

## 已知限制

- 只支持**原生工具根**之间切换。基线或目标的可见工具里出现 `run_code`（PTC/PPTC 的程序化根）时，准备阶段就抛错并说明新建任务。
- **同名工具不切换实现**：目标预设与基线同名的工具保留基线实现与描述（见「同名工具」）。仅目标独有的工具会被新增，目标没有的工具会被移除。
- 目标独有工具沿用目标预设作用域里的 ToolDefinition 对象（复制去掉 guidance），执行时仍由原始闭包工作，目标作用域的 lease 保持挂载；但它们运行在 Agent 的基线作用域里，依赖目标作用域服务的**目标独有**工具尚未在真实宿主逐一验证，可能失败。实机验证过的是 `standard → minimal` 场景（其同名 `pwsh` 问题已由保留基线实现解决）。
- 原模式的工具 guidance 及内置 `computer-use:dsh-cua` 动态段保持原文；目标工具的 guidance 不注册（见上）。其他第三方插件若注册了随工具可见性变化的独立 systemPrompt section（不是挂在工具定义上的 `guidance`），未纳入阴影名单，仍可能随工具集变化被平台改写；每遇到一个需要在基线快照中纳入。
- persona 上下文一旦追加就在历史中；卸载只能追加撤回说明，不能删旧消息。
- 覆盖层不改变记录模式；平台选择新会话模式会使覆盖层失效。fork/子会话不继承。
- 仍未支持 ≤0.4.0（`engines.dsh` 要求 `^0.4.1-alpha.2`）。
