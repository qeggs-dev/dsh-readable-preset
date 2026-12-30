# 界面

会话标题栏 `conversation.session.header.actions` 槽位：

```
[AgentPreset 标签]  [+]  [模式胶囊]
```

- `+`：打开模式列表（名称 / 描述 / 工具数），点一项即加载。
- 模式胶囊：当前**运行时加载**的预设（与「会话记录的预设」不同时才出现；仅 ≤0.4.0 的覆盖层运行时）。点它即卸载；菜单头部也有「卸载」。
- **DSH 0.4.1+**：`select` 会把选择记入会话日志，`loaded` 通常为 false → 不出现胶囊与卸载（菜单头部没有卸载按钮）。菜单提示改为 select 语义（「会记录选择，首轮开始后预设锁定」），数据来自快照的 `api` 字段。
- 一个模式都没加载时只有 `+`。
- 宿主进程里没有这个会话（例如已归档）时整个控件不渲染。
- 状态是 Host 推来的：挂载即订阅一条 Server-Sent Events 流，收到快照才渲染胶囊；不用每 5 秒轮询 `/state`。见 [语义与边界 · loaded 是推导出来的](semantics.md#loaded-是推导出来的)。

## 浮层实现要点

- **portal 到 `document.body`**：会话标题栏所在的标题簇带 `overflow: clip` 与渐隐遮罩（长标题淡出用），浮层若以 `position: fixed` 渲染在原地，会被裁成按钮下方一条几像素的细边——看起来「菜单是空的／一直加载中」，其实内容早已渲染。槽位文档也写明覆盖层必须 portal。缺少 `react-dom` 种子时自动退回原地渲染。
- **不因会话滚动而关闭**：打开后它跟随 `+` 按钮重新定位，只有按钮滚出视口、点击外部、按 Esc 或切换模式成功时才关闭。旧实现监听全局 `scroll` 就直接关闭，于是模型每调用一次工具、聊天区自动滚到底，菜单就自己消失。
- **快速连点只保留最后一次**：120ms 内的点击合并成一次请求；已有请求在飞时，新点击会替换待发送的那一个（不排队）。最终状态永远是你最后点的模式。
- **重挂恢复展开**：组件被重新挂载时（会话更新可能触发）会恢复原来的展开状态——`open` 的种子取自模块级 `openSession`，否则一次重挂就会把面板吞掉。
- **钩子必须写在早退之前**：组件里两个 `return null`（无 sessionId / 宿主说会话没加载）之后的任何 `useRef`/`useEffect` 都会造成「Rendered more hooks than during the previous render」——一旦 `/state` 有一次失败把 `unavailable` 翻过去，下一次渲染就抛错、整个槽位条目被清空，表现为「加号和胶囊有时整个消失」。现已把全部钩子移到早退之前，并给 `glyphOf` / `description` 做了类型兜底。

## 配色

浮层用 shipped 菜单材质，不自己拼颜色：`background: var(--dsw-specific-menu)`（半透明，`#fcfdfeb3` / 深色 `#303136a3`）+ `backdrop-filter: var(--dsw-menu-backdrop-filter)`（`blur(40px) saturate(150%)`）+ `box-shadow: var(--dsw-elevation-panel)`（含 0.5px elevation stroke），并带 `data-menu-material` 以让深色主题选对描边色。**少了 `backdrop-filter` 就只剩半透明底色，看着是「透明」而不是毛玻璃。**

每行按预设 id 派生一个色相（`tintVars`），胶囊与字形块同色，浅色/深色下都走 `--dsw-alias-*` 令牌，不写死颜色。

## 键盘

`ArrowUp` / `ArrowDown` 移动焦点，`Home` / `End` 跳到首尾，`Enter` 加载，`Esc` 关闭。菜单项是 `role="menuitemradio"` 并带 `aria-checked`。
