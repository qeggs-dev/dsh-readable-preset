# 语义与边界（会话模式新范式）

## 模式是任务级属性

DSH 0.4.1（含 alpha.2）把 AgentPreset 当作**会话模式**：

- 注册表维护 `agentPreset` 投影（会话日志记录的预设）与 `agentPresetSelectable` 投影：`unrecorded`（没有记录模式）、`recorded`（有记录但还没有轮次在该模式下开始）、`started`（已在该模式下开始过一轮）。客户端看到的 `agentPresetSelectable` 是布尔视图：`state !== 'started'`。
- `agentPresets.select(agent, id)` 是唯一的选择 API：有轮次正在运行（`openTurnStartSeq !== null`），或 `agentPresetSelectable === 'started'` 时，以 `agent-preset/locked` 拒绝；允许时先绑定新组装、发 `tools/change`、再向会话日志追加 `agent-preset/selected`。没有记录模式的会话在任何轮次历史之后仍保持可选，直到有人记录了模式并在其下开始一轮。
- 0.4.1 已移除 `recompose`；没有运行时覆盖层可加载或卸载。旧运行时留下的插件覆盖层文件不再被读取。

## 插件做什么、不做什么

插件只**读**模式并帮助用户做任务级选择，不拥有任何写入通道：

- 模型工具 `list_agent_presets`：用 `agentPresets.list()` 读全部声明模式（包括选择器隐藏的 `standard`（`availability: legacy`）与 `minimal`（`availability: hidden`））、每个模式的工具名（`acquireScope` + `tools.schemas/getAll`）、默认标记；用 `presetForSession` / `composedPreset` 读当前会话模式。**只读**，没有切换能力。
- 客户端菜单：每次打开时 `GET /readable-preset/presets` 取全量名单（含隐藏模式与工具数）。会话状态来自平台 `ctx.sessions` 的会话摘要（`projectionValues.agentPreset` / `agentPresetSelectable`）。
  - `agentPresetSelectable === true` → 点选调用 `ctx.remote.agentPresets.select(sessionId, id)`，即平台的记录式选择；成功后下一轮请求的工具集与 persona 随模式变化。
  - 否则（会话模式已固定）→ 点选调用 `ctx.uiWorkspace.startSession(undefined, { agentPreset: id })`，按当前/最近工作区新建一个使用该模式的任务；当前会话不变。

## 为什么没有模型切换工具

模型工具只在轮次内执行。带记录模式的会话在第一轮 `turn/start` 时 `openTurnStartSeq` 非空、随后投影变为 `started`，所以 `select` 在工具执行时必然 `agent-preset/locked`。0.4.1 上「在运行中的会话里换模式」不是平台提供的可能，卖一个永远失败的工具只会误导模型。插件的答案是：**换模式 = 新任务**；由用户从标题栏菜单或平台自带的会话模式选择器操作。

## 为什么不再有 SSE / 覆盖层状态

旧插件的状态是「当前组装 ≠ 会话记录的预设」的覆盖层 loadedness，需要观察 `tools/change` / `agent-preset/selected` 并用 SSE 推给界面。新范式没有覆盖层：模式就是会话记录的模式，`agentPresetSelectable` 由平台投影给出、经会话列表公开给客户端。菜单只在打开时读一次名单，当前模式/可选性直接取自会话摘要；没有轮询、没有自建 token、没有写入用 HTTP 路由。

## 隐藏模式与默认选择器

- 平台选择器按 `availability` 隐藏 `standard`（`legacy`，除非 `legacyEnabled`）与 `minimal`（`hidden`）；`agentPresets.list()` 仍返回全部声明，本插件的菜单与 `list_agent_presets` 也列出全部，并在菜单里可直接选它们。
- `select` 不检查 `availability`，所以在可选会话上选隐藏模式是可行的；一旦模式固定同样会被 `agent-preset/locked` 拒绝。
- `cordis` 是 `standard` 的别名（没有显式 `cordis` 声明时由注册表规范化）；当前会话显示/记录的是规范化后的 `standard`。

## 已知边界

- 不支持 ≤0.4.0：`engines.dsh` 声明 `^0.4.1-alpha.2`，没有双代兼容代码。
- `list_agent_presets` 与名单位于 Host 进程；会话未加载到 Host 时（例如已归档）菜单不会渲染（平台槽位本身也不会给这个会话渲染标题栏）。
- 新建任务动作落到当前/最近工作区；没有工作区时平台会按自己的提示处理。
- 菜单里的 `+` 仍 portal 到 `document.body` 以避开标题簇的 `overflow: clip`（与旧实现相同；`react-dom` 种子缺失时退回原地渲染）。
