# 界面

会话标题栏 `conversation.session.header.actions` 槽位：平台 AgentPreset 标签（order -10）右侧是 `+`（本插件 order -9）以及已加载时的模式胶囊。

```
[AgentPreset 标签]  [+]  [已加载胶囊]
```

- `+` 打开模式菜单：标题 + 数量、提示语、每个声明模式一行。
- **模式行显示 `id（可读名称）`**：内置 `ptc（智能体模式）`、`chat（聊天模式）`、`standard（传统模式）`、`minimal（极简模式）`（英文 Agent Mode / Chat mode / Legacy mode / Minimal mode）；其他模式若声明的 `name` 与 `id` 不同则显示 `id（name）`，否则只显示 `id`（中文界面用 `（）`）。行内还有描述、工具数、`默认`/`会话模式`/`已加载`/`待生效` 标签。
- 点一项：向 `/readable-preset/apply` 发送 `load`。若当前步骤正在运行（最新步骤边界为 `start`），立即返回的是 pending（行显示「待生效」，提示「已排程：在下一个步骤边界生效。」）；该步 `step/end` 时应用，下一步生效，SSE 推送 loaded 状态。轮次之间或两步之间点选则立即应用（`applied`）。
- 已加载时出现胶囊（显示 `当前覆盖模式 = id（名称）`），点胶囊或菜单头部的「卸载」发送 `unload`；pending 时上传卸载同样等到边界。
- 提示语：空闲未覆盖 → 「能力在步骤边界切换；系统提示词不变，persona 追加到会话尾部。」；已覆盖 → 「能力已覆盖：系统提示词未改，persona 已追加到会话尾部。」；pending → 「已排程：在下一个步骤边界生效。」；操作中 → `applying`。
- 当前运行中模式的 `data-active` 行和勾选标记来自 live state 的 `current`；`baseline`（记录模式）行有「会话模式」标签；覆盖层目标行有「已加载」标签。

## 实现要点

- **状态**：`live = {status, baseline, current, loaded, pending, error, api:'overlay'}`；挂载时打开 `/readable-preset/events` 的 SSE 流（初始快照 + 变化时推送），无 EventSource 时退回一次 `/state` 读取与 focus 刷新；无周期轮询。`/apply` 响应也会更新 `live`。
- **portal 到 `document.body`**：标题簇带 `overflow: clip` 与渐隐遮罩，原地 `position: fixed` 会被裁成细边；缺少 `react-dom` 种子时退回原地渲染。菜单跟随按钮滚动/缩放，点外部或 Esc 关闭；快速连点合并为最后一次（与覆盖层「新请求取消旧 pending」一致）。
- **模式名称**：客户端字典 `namePtc/nameChat/nameStandard/nameMinimal` 与内置模式的本地化显示名一致；自定义模式用 roster 的 `name`。`modeLabel()` 生成显示文本。
- **CSS**：`--dsw-specific-menu` + `--dsw-menu-backdrop-filter` + `--dsw-elevation-panel` 菜单材质，其余用 `--dsw-alias-*` 令牌。
- **键盘/可访问性**：行是 `role="menuitemradio"` + `aria-checked`，方向键/Home/End 移焦点，Enter 选择，Esc 关闭；`+` 有 `aria-haspopup`/`aria-expanded`/`aria-label`。
- **宿主未加载该会话**时控件不渲染（`live.status === 'unavailable'`）。

## 不做什么

- 不改平台标题栏的 AgentPreset 标签（记录模式不变）。
- 没有「应用模式 = 换会话模式」；换成另一套工具+persona 的**完整模式**请用平台的会话模式选择器或新建任务；本插件是工具能力覆盖层。
