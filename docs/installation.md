# 安装与开发

## 要求

- DSH 0.2.x 或 0.3.x。工具注册表有两代 API（0.2 的 `tools.schemas()`、0.3 的 `tools.getAll()`），插件按能力探测，两代都能跑。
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

测试只用 `node:test`，不依赖宿主：`lib/tool-names.js` 是纯函数，测试覆盖两代注册表 API、去重排序与错误路径。
