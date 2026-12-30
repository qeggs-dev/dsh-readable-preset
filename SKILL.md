---
name: dsh-readable-preset
description: 在运行中的 DSH 会话里读取、加载、卸载 AgentPreset，并在会话标题栏提供 + 与模式胶囊；用于把预设当作「可随时切换的模式」而不是新建会话时的一次性选择。
---

# 安装可读预设

## 1. 安装插件

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 必须是 `readable-preset`；装完重启 DSH（Host 半在宿主进程里被缓存）。

## 2. 验收（DSH ≤ 0.4.0 的覆盖层行为）

1. 打开任意会话，标题栏 AgentPreset 标签右侧出现 `+`（没有加载模式时只有 `+`）。
2. 点 `+`，浮层列出全部预设与各自工具数；点一项后出现模式胶囊，工具集与 persona 随之切换。
3. 让模型调用 `list_agent_presets`，结果里能看到「started as X … currently runs Y」。
4. 点胶囊卸载，回到会话记录的预设；会话标题栏的 AgentPreset 标签**全程不变**。
5. 重启 DSH 后，先前加载的模式应当仍然生效（覆盖层记录在 `$DSH_HOME/plugin-data/dsh-readable-preset.json`）。

> **DSH 0.4.1+**：`recompose` 已移除。load 走 `agentPresets.select`，把选择**记入 `agent-preset/selected`**（会话标签随它变）；只在会话首轮开始前允许，之后 `agent-preset/locked` 拒绝。没有胶囊、`unload_agent_preset` 不可用；重启按会话日志的记录（不是插件覆盖层）跑。验收改为：空会话在**标题栏菜单**里选预设成功（记录 `agent-preset/selected`、首次请求的工具与 persona 变化）；已开始会话的模型工具调用被 `agent-preset/locked` 拒绝并得到说明。模型工具在轮次内执行，不能作为带记录预设会话的首轮前入口。

## 3. 失败排查

- 控件整个不出现：确认宿主进程里有这个会话、且 `client.js` 已随页面加载（刷新页面）。
- 浮层显示「工具清单不可用」：工具注册表 API 不匹配，检查 DSH 版本是否在两代 API 之外。
- 重启后模式没恢复：看 `$DSH_HOME/plugin-data/dsh-readable-preset.json` 是否写入成功（写失败时工具结果里会注明）。
