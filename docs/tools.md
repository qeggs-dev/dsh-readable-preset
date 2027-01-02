# 工具

插件只注册一个模型工具：`list_agent_presets`（**只读**）。新范式下没有 `load_agent_preset` 或 `unload_agent_preset`。

## `list_agent_presets`

列出本 profile 声明的全部会话模式（含被平台选择器隐藏的 `standard` / `minimal`），每个模式的工具数与工具名、描述、默认标记，以及当前会话的模式与可选性。

参数：`description`（必填，一句话说明为何需要名单，用于合规记录）。

结果（`text`）：

```
Purpose: <description>

Agent modes declared in this profile: 5.
This session's mode is "standard".
A mode is the AgentPreset a task runs. It is chosen before the session's first turn; a turn started under a
recorded mode fixes it for the rest of the session, and the registry then refuses a switch with
agent-preset/locked. This tool only reads. To use a different mode, the user picks it from the session
header mode menu (or the session-mode picker): a session whose mode is not fixed yet takes the choice, and
a started session gets a new task in that mode.

- ptc — ptc [default]: 1 tools
  run_code
- standard — standard [current]: 215 tools
  ...
```

- 当前会话没有记录模式时，用 `agentPresets.composedPreset(agent.ctx)` 读它正在运行的组装，并在文本里注明「记录里还没有模式」。
- 记录与组装都读不到时写 `This session runs no recorded or composed mode.`。
- 激活失败的模式写 `UNAVAILABLE (<诊断>)`，不会让工具抛错。

### 为什么没有切换工具

模型工具只在轮次内执行；带记录模式的会话在首轮 `turn/start` 时即 `agent-preset/locked`。把一次注定失败的选择暴露给模型没有意义。换模式是用户动作：菜单或平台选择器在会话仍可选时调用 `agentPresets.select`；会话已固定时用「以此模式新建任务」（`uiWorkspace.startSession({ agentPreset })`）。

## Host 端只读名单路由

`GET /readable-preset/presets`（非 GET 返回 405）返回：

```json
{ "ok": true, "presets": [{ "id": "minimal", "name": "minimal", "description": "", "isDefault": false, "toolCount": 182 }] }
```

包含全部声明模式（隐藏的也在内），供标题栏菜单显示。读失败时 `{ "ok": false, "error": "..." }`，菜单显示失败与「重试」。这是只读路由；没有 token/apply/events/state 之类的写入或推送通道。
