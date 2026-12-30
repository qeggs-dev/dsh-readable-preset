# 安装与开发

## 要求

- DSH 0.2.x – 0.4.x。工具注册表有两代 API（0.2 的 `tools.schemas()`、0.3 的 `tools.getAll()`），插件按能力探测，两代都能跑。
- 预设切换 API 也有两代：≤ 0.4.0 用 `agentPresets.recompose(ctx, id)`（运行时覆盖层，可随时切换）；0.4.1 起 `recompose` 被移除，改用 `agentPresets.select(agent, id)`（记入会话日志，首轮之后 `agent-preset/locked`，没有覆盖层可卸）。`lib/preset-api.js` 按能力探测，当前 0.4.0-rc.1 仍走旧路径。
- 没有第三方依赖，只用宿主已有服务。

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id 是 `readable-preset`。装好后会话标题栏的 AgentPreset 标签右侧会出现 `+`。

## 卸载

`plugin_manager remove_bundle`，目标包名 `@local/dsh-readable-preset`。

## 生效时机

- **Host 半**（`index.js`）：改完要重启 DSH 才生效（插件模块在宿主进程里被缓存）。
- **Client 半**（`client.js`）：刷新页面即可；只有在同一 checkout 同时跑 `pnpm run dev:web` 时才会热更新。

## 依赖的宿主服务

- Host 半：`tools`、`agentPresets`、`agents`、`sessionProjections`、`systemPrompt`、`webServer`
- Client 半：`slots`、`locale`

## 开发

```bash
node --check index.js
node --test --test-isolation=none
```

测试只用 `node:test`，不依赖宿主：`lib/tool-names.js`、`lib/preset-api.js` 是纯函数；测试覆盖两代工具注册表 API、两代预设切换 API（select / locked / recompose fallback）、去重排序与错误路径。

## 0.4.1-alpha.1 之后要在实机回归的点

- 首轮未开始的会话 `load_agent_preset` 成功（`agent-preset/selected` 只记一条，`composedPreset` 与返回值一致）。
- 已开始 / 正在运行的会话被 `agent-preset/locked` 拒绝，工具与菜单都给出说明，状态不变。
- `unload_agent_preset` 在 0.4.1+ 返回说明性错误；菜单不再出现「已加载」胶囊，而有 select 提示文案。
- 升级时旧覆盖层记录被丢弃，不会尝试调用已不存在的 `recompose`。
