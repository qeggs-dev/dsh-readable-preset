# 工具

三个工具面向模型，文案一律英文（让模型当指令读更可靠）；界面文案走 Client 字典（中/英）。

每个工具都有一个**必填的 `description` 参数**：说明这次调用是干什么的，≤500 字符、不允许换行；工具结果首行回显 `Purpose: …`。

## 两代运行时的语义

- **DSH ≤ 0.4.0**：`load_agent_preset` 走 `agentPresets.recompose` —— 运行时覆盖层，不改会话记录的预设，可随时切换；`unload_agent_preset` 回到记录的预设，重启后由插件记录回放。
- **DSH 0.4.1+**：`recompose` 已移除。`load_agent_preset` 改调公开的 `agentPresets.select(agent, id)`：这是**记入会话日志的主预设选择**（`agent-preset/selected`），不是覆盖层。会话还有轮次在跑、或已有轮次在记录的预设下启动过时，注册表返回 `agent-preset/locked` —— 插件把拒绝转成可操作的错误说明（新开会话再用目标预设）。尚未开始的会话仍可用 `load_agent_preset` 切换。此版本没有可用的 `unload_agent_preset`（没有覆盖层可卸，调用返回说明错误）。`list_agent_presets` 会按当前运行时说明这些规则。

## `list_agent_presets`

列出配置里所有 AgentPreset：id、名称、描述、是否默认、是否可激活，以及**每个预设会组装出的工具清单**。它是全局工具，所以在一个「没有任何其它工具」的组装里也能用——空会话可以靠它自举。

参数：只有 `description`。

## `load_agent_preset`

（0.4.1+ 走 `select`，见上节；≤0.4.0 是运行时覆盖层。）

像加载文件一样加载一个预设：把该预设的**声明全文（含 persona 提示词）作为工具结果交给模型**，把**提示词另作一条上下文注入**（见下节），同时把当前会话的组装切过去——目标预设有的工具打开、没有的工具关掉，persona 从下一步起接管系统提示词。

参数：`id`（预设 id，与 `list_agent_presets` 的结果一致）、`description`。

## `unload_agent_preset`（仅 DSH ≤ 0.4.0）

卸掉当前加载的覆盖层，回到会话**记录的预设**。工具集与系统提示词 persona 一并回退，覆盖层记录被删除，重启后不再回放。

卸载同样会注入一条上下文：说明「模式 X 已卸载、现在是 Y」，并在 Y 自己声明了 persona 时附上**恢复后的 persona 提示词**。被卸载模式的提示词本身留在历史里，不删不改。

参数：只有 `description`。

## 加载时把预设的提示词注入上下文

`loadPreset` 在真正重绑组装之后，做三件事：

1. 用 `compositionInventory()` 确认目标预设**自己声明了 `@deepseek-ai/dsh-persona` 行**——否则装配出来的 persona 段落是**部署级的全局 persona**，不能当成「这个预设的提示词」注入。
2. 用 `systemPrompt.assemble({ agent, scope: agent })` 读该会话**重绑后**的提示词装配（`scope` 就是 agent——agent-loop 用 `createScope(loopCtx, this)` 把自己当 scope key），取 `deployment:persona-prefix` 与 `deployment:persona-suffix` 两段，按装配的 `variables` 插值掉 `{{model}}` 之类。
3. 用 `agent.inject(...)` 投递一条 **user 角色**消息，`source: { kind: 'readable-preset', form: 'notice', summary }`，正文是：

```
[readable-preset] Agent preset "<id>" (<name>) was loaded into this session, and its persona
prompt is delivered here as context. Read it as the mode you now run: …

<persona-prompt>
…prefix + suffix 全文…
</persona-prompt>
```

为什么不用工具结果代替：`agent.inject` 落成会话日志里的 `agent/inbox/spliced`，**在下一个被接纳的 step 进入上下文**，replay / fork 能重建、工具结果被修剪也不影响它；模型对 user 角色上下文当指令读，比把提示词塞在工具输出里更稳。会话空闲时注入不唤醒它（`inject` 不带 wakeup），等下一次有人说话才进上下文。

失败不抛：目标预设没有自己的 persona、提示词为空、装配读不出来、投递失败，都只在工具结果里写一行原因（声明全文仍在工具结果里）。提示词超过 60000 字符会截断并标注。

卸载路径复用同一套读取，只是提示词来自**恢复后**的预设；恢复的预设没有 persona 行时只发一句说明，不塞空块。
