---
name: dsh-readable-preset
description: 在 DSH 0.4.1+ 的运行中会话上按步骤边界加载/卸载预设的能力覆盖层：只替换工具集（系统提示词与工具 guidance 保持不变），并把目标预设的 persona 追加到会话尾部作为新上下文。
---

# 可读预设（能力覆盖层）

## 1. 安装插件

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 必须是 `readable-preset`；包要求 DSH `^0.4.1-alpha.2`。装完重启 DSH（Host 半在宿主进程里被缓存）。刷新页面即可看到新的 Client 半。

## 2. 机制

- DSH 0.4.1 的会话模式记录被平台锁住（已开始第一轮的会话不能 `select`）；本插件不切换模式，只在 Agent 作用域上**覆盖工具集**：
  - 目标预设独有的工具定义注册到该 Agent（不带 `guidance`）；目标没有的原模式工具用 `restrict` 隐藏；
  - **同名工具保留基线实现**（目标定义可能依赖目标预设作用域的服务，而 Agent 在基线作用域执行）；
  - 目标工具的 `guidance` 不注入，原模式的 `guidance` 段按原文保留；内置 CUA 单独注册、随工具可见性变化的 `computer-use:dsh-cua` 段也按基线原文阴影挂载 → 系统提示词（含工具 guidance）逐段不变，前缀缓存不受 persona/instructions 影响；
  - 目标预设的 persona 提示词（连同能力变化说明）作为新的 user 上下文消息排队，由下一次 `agent/pre-step` 的 `decision.messages` 追加到会话尾部，并在 `step()` 开头被 agent loop 持久化为 `user/message`。
- 工具变更在**步骤边界**应用（每个模型步骤在开始时已捕获工具集）：步骤运行中调用会排到该步结束的 `step/end`（`step/start`、`turn/start`、`turn/end` 兜底）；**当前步骤工具集不变，下一步起生效**，不必等整轮结束。persona 上下文由同一次 `preStep` 的 decision 追加，与工具集在下一步同时生效。
- 不使用 `agent.inject()`：`step/end` 的监听器在 Session append 发布中（DSH 禁止重入 append），且下一次 `preStep` 在第一个 `await` 前已同步领取 `next-step` 队列，延后的 inject 会晚一步。改用平台 `plan-mode` 同款的 `agent/pre-step` waterfall，把排队通知加入 `decision.messages`；被 reject/中止的 pre-step 不消耗通知，每个会话只保留最新一条未投递通知。
- 会话记录的模式、平台标签、`session_info` 不变；覆盖层目标由插件存在 version 2 记录里，`agent/created` 时重放（persona 已在日志中，不重复注入）。fork/子会话不继承。
- `run_code` 的程序化根（PTC/PPTC）与原生工具根之间不能通过覆盖层相切，调用会得到明确错误并建议新建任务。

## 3. 验收

1. 任意会话标题栏 AgentPreset 标签右侧出现 `+`；菜单列出全部声明模式，行显示 `id（可读名称）`（如 `minimal（极简模式）`、`standard（传统模式）`、`ptc（智能体模式）`、`chat（聊天模式）`），并带工具数。
2. 步骤运行中调用 `load_agent_preset`（或点菜单）：工具集**当前步骤不变**，结果说「排程到下一个步骤边界」；`list_agent_presets` 显示 pending。收到 `step/end` 后，**下一步**（同一轮内）工具集变为目标预设的工具名集合（新增/移除；同名工具保留基线实现），系统提示词段不变；该步开始时会话日志出现 `source.kind: "readable-preset"` 的 `user/message`，含 `[readable-preset]` 能力说明与目标 persona 的 `<persona-prompt>`，紧接着的 `request/header` 工具数/名已变化。
3. `unload_agent_preset`（或点已加载胶囊）：下一个步骤边界恢复记录模式的工具集，并在紧接的那一步追加撤回说明（同样是 `readable-preset` 的 `user/message`）；`list_agent_presets` 不再显示 loaded/pending。
4. 会话记录的模式与平台标签全程不变；`agent-preset/selected` 不新增（除非平台自己选了新会话模式——那会丢弃覆盖层）。
5. 待边界期间调用 `unload` 或新 `load` 以最后一次为准；平台选择新会话模式会清除覆盖层。

## 4. 失败排查

- 控件不出现：确认 Host 进程里有这个会话、`client.js` 已随页面加载；刷新页面。
- 菜单一直「加载中」或显示失败：`GET /readable-preset/presets` 没有返回；检查 Host 半是否加载；菜单里有「重试」。
- `load_agent_preset` 报 PTC/PPTC 根错误：当前模式或目标模式使用程序化工具根（`run_code`），覆盖层不支持；新建使用该模式的任务。
- 覆盖层应用失败：看 DSH 日志里的 `readable-preset: could not apply the capability overlay ...`；通常是目标工具与 Agent 作用域已有注册重名，插件会回滚并保持原工具集。
- 某个目标独有的工具执行失败：该工具可能依赖目标预设作用域的服务；同名工具已保留基线实现，但目标独有工具未在真实宿主逐一验证，必要时别加载该预设或反馈工具名与报错。
