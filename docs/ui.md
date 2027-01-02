# 界面（会话模式菜单）

会话标题栏 `conversation.session.header.actions` 槽位，平台 AgentPreset 标签（order -10）右侧的 `+`（本插件 order -9）：

```
[AgentPreset 标签]  [+]
```

- 点 `+` 打开「会话模式」菜单：标题 + 模式数量、当前会话模式、提示语，然后列出**全部声明模式**（含平台选择器隐藏的 `standard` / `minimal`），每行有名称、描述、`当前`/`默认` 标签、工具数与动作标签。
- **会话仍可选**（会话摘要 `projectionValues.agentPresetSelectable === true`）：
  - 提示：「选择一个模式用于当前会话；首轮开始后模式固定。」
  - 行内动作标签「应用」；当前模式行禁用（不能重复选）。
  - 点选 → `ctx.remote.agentPresets.select(sessionId, id)`。成功关闭菜单；平台拒绝时菜单保留并在菜单内显示原因（例如 `agent-preset/locked`）。
- **会话模式已固定**（`agentPresetSelectable === false`，即已有轮次在记录的预设下开始）：
  - 提示：「当前会话的模式已固定；选择模式会新建任务并使用该模式。」
  - 行内动作标签「新建任务」；所有未损坏的模式都可点（含当前模式——再开一个同模式任务）。
  - 点选 → `ctx.uiWorkspace.startSession(undefined, { agentPreset: id })`，按当前/最近工作区打开新任务；当前会话不变，菜单关闭。
- 无记录模式但有历史轮次的会话（如导入的 DeepSeek 对话）：当前模式取 `ctx.remote.agentPresets.composed(sessionId)`；`agentPresetSelectable` 仍为 true，按「可选 → 应用到当前会话」处理。
- 名单加载：每次打开菜单请求 `GET /readable-preset/presets`；超时/失败显示错误与「重试」，不会停在「加载中」。

## 实现要点

- **数据来源是平台**：会话模式与可选性来自 `ctx.sessions` 的会话摘要（`projectionValues.agentPreset` / `agentPresetSelectable`）；选择走 `ctx.remote.agentPresets.select`；新建任务走 `ctx.uiWorkspace.startSession`。只有名单（全量声明 + 工具数）走本插件 Host 半的只读 GET。
- **没有轮询/SSE/胶囊**：不再有 `loaded` 覆盖层状态与卸载；会话存储更新时组件重新渲染，来源是平台的会话列表订阅。
- **portal 到 `document.body`**：标题簇带 `overflow: clip` 与渐隐遮罩，`position: fixed` 原地渲染会被裁成细边；`react-dom` 种子缺失时退回原地渲染。面板随按钮滚动/窗口缩放重新定位，点外部或按 Esc 关闭。
- **CSS**：`--dsw-specific-menu` + `--dsw-menu-backdrop-filter` + `--dsw-elevation-panel` 的菜单材质，其余用 `--dsw-alias-*` 令牌；深色主题沿用平台令牌，不写死主色。
- **键盘/可访问性**：`role="menu"`，行是 `role="menuitemradio"` + `aria-checked`；`+` 有 `aria-haspopup` / `aria-expanded` / `aria-label`；Esc 关闭。旧的 ArrowUp/Down/Home/End 焦点导航在当前精简重写中未保留。
