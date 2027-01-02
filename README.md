# 可读预设（能力覆盖层）

DSH 0.4.1 起，AgentPreset 是**会话模式**：已开始第一轮的会话记录的模式被平台锁住，换整棵预设会重写系统提示词并丢失缓存前缀。本插件因此不再切换会话模式，而是把另一个预设的**能力**作为覆盖层加载到当前会话：

- **只动工具，且只在轮次边界生效**：当前轮运行中请求的变更会排到 `turn/end`（`turn/start` 兜底）才应用，当前轮的工具集不变。应用时把目标预设的工具定义注册到该 Agent 的作用域，并用 `restrict` 隐藏原模式中目标没有的工具；下一轮起模型看到的是目标预设的工具集。
- **不碰系统提示词（保住缓存前缀）**：目标工具的 `guidance` 不注册；原模式的工具 `guidance` 段按原文本在 Agent 作用域重新挂载，避免隐藏/替换工具触发 guidance 改写或退休提示。persona / agent-instructions 等系统提示词段完全不动。
- **补发上下文注入**：目标预设的 persona 提示词通过 `agent.inject()` 作为新的 user 上下文追加到**会话尾部**（`agent/inbox/spliced`），在边界后的下一步进入上下文；不写系统提示词、不改历史。卸载时追加一条撤回说明。
- **记录的模式不变**：会话的 `agentPreset` 记录、平台标签、`session_info` 仍是原模式。覆盖层目标由插件记住（`$DSH_HOME/plugin-data/dsh-readable-preset.json` 的 version 2），`agent/created` 时重放工具覆盖层（persona 已在日志中，不重复注入）。fork / 子会话不继承覆盖层。
- **只支持原生工具根之间切换**：`run_code` 所在的程序化根（PTC/PPTC）不走此机制；从/到这类模式会得到明确错误并建议新建任务。

## 模型工具

| 工具 | 作用 |
|---|---|
| `list_agent_presets` | 只读名单：全部声明模式、各自工具数与工具名、默认/记录/已覆盖/pending 标记，以及当前会话的覆盖层状态。 |
| `load_agent_preset` | 准备目标预设（工具定义 + persona）并在下一个轮次边界应用工具覆盖 + 追加 persona 上下文；返回该预设的声明与工具增删。运行中调用 = 排程到本轮结束后。 |
| `unload_agent_preset` | 在下一个轮次边界移除工具覆盖并追加撤回说明；覆盖层已生效时模型回到记录模式的工具集。 |

## 标题栏菜单

模式 ID 后用括号显示可读名称（内置：`ptc（智能体模式）`、`chat（聊天模式）`、`standard（传统模式）`、`minimal（极简模式）`；自定义用声明里的 `name`）。菜单列出全部声明模式（含平台选择器隐藏的 `standard`/`minimal`）与工具数；点一项加载其能力，已加载时出现「已加载」胶囊（点击卸载）；pending 时菜单提示「已排程：在下一个轮次边界生效」。实现见 [docs/ui.md](docs/ui.md)。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：3 个模型工具、`/readable-preset/*` 端点、轮次边界排程、覆盖层持久化 |
| `lib/capability.js` | 工具覆盖层：基线快照、目标工具/persona 准备、只改工具的同步应用与释放 |
| `client.js` | Client 半：标题栏 `+` 菜单、已加载胶囊、SSE live state、模式可读名称 |
| `lib/state-hub.js` | live state 的 SSE 推送 hub |
| `lib/tool-names.js` | 纯函数：跨两代工具注册表 API 读工具名 |
| `test/` | `node --test` 单元测试 |
| `docs/` | 语义、工具、界面、安装说明 |

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id `readable-preset`。包声明 `engines.dsh = ^0.4.1-alpha.2`。详见 [docs/installation.md](docs/installation.md)。

## 文档

- [docs/installation.md](docs/installation.md) — 要求、安装/卸载、生效时机、开发
- [docs/tools.md](docs/tools.md) — 3 个工具的参数与结果
- [docs/ui.md](docs/ui.md) — 标题栏菜单、可读名称、胶囊/状态与实现要点
- [docs/semantics.md](docs/semantics.md) — 覆盖层语义、轮次边界、缓存/提示词边界、持久化与已知限制

## 开发

```bash
node --check index.js && node --check client.js && node --check lib/capability.js
node --test --test-isolation=none
```

## 许可证

[MIT](LICENSE) © 2026 Qeggs
