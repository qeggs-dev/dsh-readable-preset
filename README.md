# 可读预设 · `@local/dsh-readable-preset`

把 DSH 的 **AgentPreset** 从「只能在新建会话时选一次的 YAML 声明」变成「会话里随时读进来、装上去、再卸下来的东西」。

## 能力

- **读**：`list_agent_presets` 列出全部预设与它们各自会组装出的工具清单；全局工具，空会话也能用来自举。
- **装**：`load_agent_preset` 像加载文件一样把预设的声明全文交给模型，把 persona 提示词**注入上下文**，并当场切换工具集与系统提示词。
- **卸**（DSH ≤ 0.4.0）：`unload_agent_preset` 回到会话记录的预设，同样注入一条「已卸载、回到哪个模式」的上下文。
- **界面**：会话标题栏 AgentPreset 标签右侧的 `+` 与模式胶囊，支持键盘操作、毛玻璃浮层、连点只取最后一次。
- **跨重启**（≤ 0.4.0）：加载是运行时覆盖层，记录在插件自己的存储里，重启后按记录回放；**不改写会话自己记录的预设**。
- **DSH 0.4.1+ 的语义变化**：注册表移除了 `recompose`，改用公开的 `agentPresets.select(agent, id)`——选择会**记入会话日志**（`agent-preset/selected`），且只在会话尚未开始第一轮之前允许；有轮次在跑、或已有轮次在记录的预设下启动过时会以 `agent-preset/locked` 拒绝。所以 0.4.1+ 的 load 是「主预设选择」而不是覆盖层，首轮后不能切换，`unload_agent_preset` 也不可用。插件按能力探测兼容两代，见 [docs/semantics.md](docs/semantics.md)。

## 结构

| 文件 | 职责 |
|---|---|
| `index.js` | Host 半：三个模型工具、覆盖层存储、注入、HTTP 入口 |
| `client.js` | Client 半：标题栏控件与浮层 |
| `lib/tool-names.js` | 纯函数：跨两代工具注册表 API 读工具名 |
| `lib/preset-api.js` | 纯函数：`select` / `recompose` 能力探测与 `locked` / `not-found` 分类 |
| `test/` | `node --test` 单元测试 |
| `cordis.patch.yml` | profile 行：`readable-preset` → 本包 |

## 安装

```
plugin_manager install_bundle  target = <本仓库目录>
```

行 id `readable-preset`。详细要求与卸载见 [docs/installation.md](docs/installation.md)。

## 快速开始

```
list_agent_presets  description = "看看有哪些模式"
load_agent_preset   id = "minimal"  description = "切到轻量模式"
unload_agent_preset description = "回到原模式"
```

界面侧：点 `+` 选一个模式即可加载；点胶囊卸载（仅 ≤0.4.0 的运行时覆盖层）。

> DSH 0.4.1+：`load_agent_preset` 走 `select`（记入会话记录的预设，不再是覆盖层）。**首轮前真正可用的入口是标题栏菜单**（宿主 `apply`）；模型工具只在轮次内执行，对带记录预设的会话首轮 `turn/start` 时已锁定，调用会收到 `agent-preset/locked` 的可操作拒绝。此时没有胶囊，`unload_agent_preset` 不可用。

## 文档

- [docs/installation.md](docs/installation.md) — 要求、安装/卸载、生效时机、开发
- [docs/tools.md](docs/tools.md) — 三个工具的参数与结果、提示词注入机制
- [docs/ui.md](docs/ui.md) — 标题栏控件、浮层实现要点、配色与键盘
- [docs/semantics.md](docs/semantics.md) — 两代切换 API（recompose 覆盖层 / 0.4.1 select 锁定）、跨重启、边界与已知限制

## 开发

```bash
node --check index.js && node --check client.js
node --test --test-isolation=none
```

## 许可证

[MIT](LICENSE) © 2026 Qeggs
