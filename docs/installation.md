# 安装与开发

## 要求

- DSH `^0.4.1-alpha.2`（`engines.dsh`）。
- 只使用当前运行时已有的公开 API：`ctx.tools.register/restrict/getAll`、`ctx.systemPrompt.assemble/section`、`ctx.agentPresets.resolve/acquireScope/readDocument/list/presetForSession`、`ctx.agents.turnBoundaryOf`、`ctx.session/event`、`ctx.webServer`。不调用 `agentPresets.select`，也不调用已移除的 `recompose`。
- 无第三方依赖；只用宿主已有服务。

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 是 `readable-preset`（`cordis.patch.yml`）。装好后标题栏出现 `+`。

## 卸载

`plugin_manager remove_bundle`，目标包名 `@local/dsh-readable-preset`。

## 生效时机

- **Host 半**（`index.js`）：改完要重启 DSH（插件模块在宿主进程里被缓存）。
- **Client 半**（`client.js`）：刷新页面即可。
- 覆盖层持久化文件 `$DSH_HOME/plugin-data/dsh-readable-preset.json` 已升到 `version: 2`；旧的 `version: 1` 运行时覆盖层记录会被忽略，不会在恢复时复活。重启后的会话会按 v2 记录重放工具覆盖层（persona 已追加在日志里，不重复注入）。

## 依赖的宿主服务

- Host 半：`tools`、`agentPresets`、`agents`、`sessionProjections`、`systemPrompt`、`webServer`。
- Client 半：`slots`、`locale`（`dsh.client.inject` 仍只声明 `@deepseek-ai/dsh-client-ui-conversation` 用于槽位顺序；不加载 Harness Client 包作为模块，只 `require('react')` / `react-dom` 种子）。

## 开发

```bash
node --check index.js
node --check client.js
node --check lib/capability.js
node --test --test-isolation=none
```

测试只用 `node:test`，不依赖宿主：

- `test/capability.test.js` — 剥离 guidance、persona 插值/提取、工具差集、PTC/PPTC 根拒绝、未知/损坏预设。
- `test/capability-overlay.test.js` — 宿主集成：空闲/两步之间立即应用时的工具覆盖（同名工具保留基线实现）+ guidance 阴影 + persona 尾部注入 + v2 持久化；步骤运行中排程到 `step/end`、下一步生效；`step/start` 兜底；通知经 `agent/pre-step` 的 `decision.messages` 在紧接的下一步投递（测试桩运行完整 pre-step waterfall，覆盖 reject/中止不消耗通知、旧通知被替换/丢弃）；卸载/平台选模式清除；列表状态文案。
- `test/client-menu.test.js` — Client 渲染：`id（可读名称）` 行、新提示语（步骤边界）、已加载胶囊/标签、待生效提示、SSE 状态驱动。
- `test/state-hub.test.js` / `test/tool-names.test.js` — SSE hub 与工具名读取。

## 实机验收要点（0.4.1-alpha.2）

- `list_agent_presets` 列出全部模式与当前状态；`load_agent_preset` 在步骤运行中返回排程，`step/end` 后下一步工具集变化（同名工具保留基线实现）；系统提示词段（persona/instructions/guidance）文本不变；该步开始时日志出现 `source.kind: "readable-preset"` 的 `user/message`（`[readable-preset]` 能力说明 + `<persona-prompt>`），随后 `request/header` 的工具集合已切换。
- `unload_agent_preset` 恢复记录模式的工具集并追加撤回说明；平台自己 `select` 新模式时覆盖层被丢弃。
- 菜单显示可读名称与 pending/loaded 状态；SSE 推送 `api:'overlay'`。
- 从/到 PTC/PPTC 模式的 load 得到明确错误，不再尝试切根。
