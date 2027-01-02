# 安装与开发

## 要求

- DSH `^0.4.1-alpha.2`（`engines.dsh`）。本版本按会话模式新范式重写：只有 `agentPresets.select`、没有 `recompose`/运行时覆盖层；使用平台 `ctx.remote.agentPresets`、`ctx.uiWorkspace.startSession` 与 `agentPresetSelectable` 投影。
- 不兼容 ≤0.4.0 的运行时覆盖层用法；旧版本会在加载时被 `engines.dsh` 拒绝。
- 没有第三方依赖，只用宿主已有服务。

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 是 `readable-preset`（`cordis.patch.yml` 的 `id`）。装好后会话标题栏的 AgentPreset 标签右侧出现 `+`。

## 卸载

`plugin_manager remove_bundle`，目标包名 `@local/dsh-readable-preset`。

## 生效时机

- **Host 半**（`index.js`）：改完要重启 DSH 才生效（插件模块在宿主进程里被缓存）。
- **Client 半**（`client.js`）：刷新页面即可。
- 从 1.x 升级到 2.0.0：Host 半必须重启；旧的 `load_agent_preset` / `unload_agent_preset` 工具会随新 Host 取消注册，旧 `$DSH_HOME/plugin-data/dsh-readable-preset.json` 覆盖层文件不再被读取（可保留或手工删除）。

## 依赖的宿主服务

- Host 半：`tools`、`agentPresets`、`webServer`。
- Client 半：`slots`、`locale`、`sessions`、`remote`、`remote:agentPresets`、`uiWorkspace`。
- Client 半的 `dsh.client.inject` 仍只声明 `@deepseek-ai/dsh-client-ui-conversation` 用于槽位顺序；不加载任何 Harness Client 包作为模块（只 `require('react')` / `react-dom` 种子）。

## 开发

```bash
node --check index.js
node --check client.js
node --test --test-isolation=none
```

测试只用 `node:test`，不依赖宿主：

- `test/mode-roster.test.js`：只注册只读工具与一个 GET 路由；`list_agent_presets` 新范式文案、全量声明、工具数/工具名、默认/当前标记、损坏模式、无记录模式时回退 `composedPreset`、`description`/agent 校验。
- `test/client-menu.test.js`：客户端不再含 EventSource/setInterval/胶囊/apply；可选会话走 `agentPresets.select`；已锁定会话走 `uiWorkspace.startSession`；拒绝原因保留在菜单；无记录会话读 `composed`；名单失败可重试。
- `test/tool-names.test.js`：`tools.schemas` / `tools.getAll` 两代工具名读取。

## 实机验收要点（0.4.1-alpha.2）

- 空/未开始会话：`+` 菜单列出全部模式；点选后 `agent-preset/selected` 出现，下一轮请求的工具集与 persona 变化。
- 已开始会话：菜单提示固定、点选打开新任务（`uiWorkspace.startSession`），当前会话记录不变。
- 模型工具清单里只有 `list_agent_presets`，不再有 `load_agent_preset` / `unload_agent_preset`。
- 旧覆盖层条目不再生效（插件不再读写覆盖层文件）。
