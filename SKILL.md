---
name: dsh-readable-preset
description: 读取 DSH 的会话模式（AgentPreset）并在会话标题栏提供模式菜单：会话仍可选时把模式应用到当前会话，模式已固定时以该模式新建任务。
---

# 可读预设（会话模式）

## 1. 安装插件

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 必须是 `readable-preset`；包要求 DSH `^0.4.1-alpha.2`。装完重启 DSH（Host 半在宿主进程里被缓存）。刷新页面即可看到新的 Client 半。

## 2. 新范式

- 模式是**任务级**属性：`agentPresetSelectable` 为 `unrecorded` / `recorded` / `started`；首轮在记录的预设下 `turn/start` 后变为 `started`，之后永久固定。
- 平台只有 `agentPresets.select`，**没有**运行时覆盖层（`recompose` 已移除）；`unload_agent_preset` 这类概念不存在。
- 本插件不再提供 `load_agent_preset` / `unload_agent_preset` 模型工具。模型只有只读的 `list_agent_presets`。

## 3. 验收

1. 任意会话的标题栏 AgentPreset 标签右侧出现 `+`；点开列出全部声明模式（含 `standard` / `minimal` 等被选择器隐藏的模式）与工具数。
2. **仍可选的会话**（新任务、或尚无记录模式的会话）：菜单提示「选择一个模式用于当前会话；首轮开始后模式固定」。点一项 → 走平台 `agentPresets.select`，会话日志出现 `agent-preset/selected`；下一轮请求的工具集与 persona 随模式变化。
3. **模式已固定的会话**（首轮已开始）：菜单提示「当前会话的模式已固定；选择模式会新建任务并使用该模式」。点一项 → 通过 `uiWorkspace.startSession({ agentPreset })` 打开一个使用该模式的新任务；当前会话不变。
4. 让模型调用 `list_agent_presets`：返回全部声明模式、工具数/工具名、默认与当前模式；结果明确说明该工具只读、模式在首轮后固定。工具清单中没有 `load_agent_preset` / `unload_agent_preset`。

## 4. 失败排查

- 控件不出现：确认 Host 进程里有这个会话、`client.js` 已随页面加载；刷新页面。
- 菜单一直「加载中」或显示失败：`GET /readable-preset/presets` 没有返回；检查 Host 半是否加载、`webServer` 是否可用；菜单里有「重试」。
- 点选后提示被拒绝：把提示当作平台 `agentPresets.select` 的原始原因（例如 `agent-preset/locked`——会话在菜单打开期间已开始首轮）。之后菜单会按新状态显示「新建任务」分支。
- 版本不兼容：DSH 0.4.1-alpha.2 以下没有本插件用的会话模式 API；本包用 `engines.dsh` 拒绝加载。
