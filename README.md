# 可读预设（会话模式）

DSH 0.4.1 起，AgentPreset 是**会话模式**：一个任务在首轮开始前选定模式，首轮 `turn/start` 之后模式固定，平台只有记录式的 `agentPresets.select`，没有运行时覆盖层。

本插件因此改成**只读 + 任务级选择**：

- **模式清单（只读）**：模型工具 `list_agent_presets` 列出全部声明模式（含被平台选择器隐藏的 `standard` / `minimal`）、每个模式的工具数/工具名、默认标记，以及当前会话的模式。
- **标题栏菜单（`+`）**：会话仍可选（`agentPresetSelectable === true`）时，点选模式会通过平台的 `agentPresets.select` **应用到当前会话**；会话模式已固定（首轮已开始）时，提示「选择模式会新建任务」，点选会通过 `uiWorkspace.startSession({ agentPreset })` **以该模式新建任务**。
- **不再提供**：`load_agent_preset` / `unload_agent_preset` 模型工具、运行时覆盖层文件、模式胶囊/卸载、SSE 状态流、自建 token/apply 写入通道、persona 提示词注入。

模型工具只在轮次内执行，而带记录模式的会话在首轮开始时就已锁定，所以「切换模式」在 0.4.1+ 是用户/宿主侧的动作，不是模型能代劳的事情；本插件不再暴露永远会失败的工具。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：`list_agent_presets` 工具、只读 `GET /readable-preset/presets` 名单 |
| `client.js` | Client 半：标题栏 `+` 菜单，按 `agentPresetSelectable` 选「应用到当前会话」或「新建任务」 |
| `lib/tool-names.js` | 纯函数：跨两代工具注册表 API 读工具名 |
| `test/` | `node --test` 单元测试 |
| `docs/` | 语义、工具、界面、安装说明 |
| `cordis.patch.yml` | profile 行：`readable-preset` → 本包 |

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id `readable-preset`。包声明 `engines.dsh = ^0.4.1-alpha.2`（按会话模式范式重写，不支持旧版覆盖层）。详细见 [docs/installation.md](docs/installation.md)。

## 文档

- [docs/installation.md](docs/installation.md) — 要求、安装/卸载、生效时机、开发
- [docs/tools.md](docs/tools.md) — `list_agent_presets` 的参数与结果
- [docs/ui.md](docs/ui.md) — 标题栏菜单与两种分支
- [docs/semantics.md](docs/semantics.md) — 会话模式语义、为什么不再有切换工具、边界

## 开发

```bash
node --check index.js && node --check client.js
node --test --test-isolation=none
```

## 许可证

[MIT](LICENSE) © 2026 Qeggs
