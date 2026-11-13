# 可读预设 · `@local/dsh-readable-preset`

把 DSH 的 **AgentPreset** 从「只能在新建会话时选一次的 YAML 声明」变成「会话里可以随时读进来、装上去、再卸下来的东西」。

插件分两半：

- **Host 半**（`index.js`）：三个模型工具 + 一组供界面调用的 HTTP 入口，共用同一份操作实现。
- **Client 半**（`client.js`）：会话标题栏里、现有 AgentPreset 标签**右侧**的一个 `+`，以及加载后出现在再右侧的模式图标。

## 三个工具

| 工具 | 作用 |
|---|---|
| `list_agent_presets` | 列出配置里所有 AgentPreset：id、名称、描述、是否默认、是否可激活，以及**每个预设会组装出的工具清单**。它是全局工具，所以在一个「没有任何其它工具」的组装里也能用——空会话可以靠它自举。 |
| `load_agent_preset` | 像加载文件一样加载一个预设：把该预设的**声明全文（含 persona 提示词）作为工具结果交给模型**，同时把当前会话的组装切过去——目标预设有的工具打开、没有的工具关掉，persona 从下一步起接管系统提示词。 |
| `unload_agent_preset` | 卸掉当前加载的预设，回到会话**记录中**的预设。**提示词不管**：已经进入对话历史的提示词留在历史里，这里只撤能力（工具与 persona 回到记录的模式）。 |

模型侧文案一律英文（反馈文本让模型当指令读更可靠）；界面文案走 Client 字典（中/英）。

## 界面

会话标题栏 `conversation.session.header.actions` 槽位：

```
[AgentPreset 标签]  [+]  [模式图标]
```

- `+`：打开模式列表（名称 / 描述 / 工具数），点一项即加载。
- 模式图标：当前**运行时加载**的预设（会话头里记录的那个是「起始预设」，两者不同时才出现）。点它即卸载；菜单头部也有「卸载」。
- 一个模式都没加载时只有 `+`。
- 宿主进程里没有这个会话（例如已归档）时整个控件不渲染。
- 列表浮层 **portal 到 `document.body`**：会话标题栏所在的标题簇带 `overflow: clip` 与渐隐遮罩（长标题淡出用），浮层若以 `position: fixed` 渲染在原地，会被裁成按钮下方一条几像素的细边——看起来「菜单是空的／一直加载中」，其实内容早已渲染。槽位文档也写明覆盖层必须 portal。缺少 `react-dom` 种子时自动退回原地渲染。
- 浮层用 shipped 菜单材质，不自己拼颜色：`background: var(--dsw-specific-menu)`（半透明，`#fcfdfeb3` / 深色 `#303136a3`）+ `backdrop-filter: var(--dsw-menu-backdrop-filter)`（`blur(40px) saturate(150%)`）+ `box-shadow: var(--dsw-elevation-panel)`（含 0.5px elevation stroke），并带 `data-menu-material` 以让深色主题选对描边色。**少了 `backdrop-filter` 就只剩半透明底色，看着是「透明」而不是毛玻璃。**

## 语义与边界

- **加载是真的切换组装**：`recompose` 会重绑该会话的 preset scope，所以工具与系统提示词都会变。DSH 自带的切换入口用「会话是否已开始」挡掉了这件事，本插件有意绕过——这正是它的用途。工具增删由 agent loop 自己写进 `developer/message` 的 `tool-addition` / `tool-removal`，模型会被告知。
- **不写会话日志**：插件不追加 `agent-preset/selected`。判断「记录中的预设」用的是 `agentPreset` **投影**（起始值取自会话头，再被每一次合法切换推进），所以：
  - 新会话在发第一条消息前从 collab 换成 cordis，是**合法切换**，不会被误判成「已加载」；
  - 运行时加载不写事件，投影保持不动，卸载因此总能精确回到那个值；
  - 代价是加载状态不跨进程存活——重启后会话按投影记录的预设重新组装，等于自动卸载。
- **loaded 是推导出来的，不是存的**：`当前组装 !== 投影记录的预设` 即为已加载。界面每 5 秒读一次这个三字段的廉价状态，因为加载也可能来自模型工具。
- **不要用会话头当基线**：`header.agentPreset` 是创建时的值，会话在首轮前合法换过预设后它就不准了（本机当前会话即 collab→cordis 的例子）。
- **工具清单来自注册表**：用 `acquireScope` 借到该预设的作用域，再 `tools.schemas(scope)` 读出「跑这个预设时能看到的工具」——含全局工具，不含 PTC 的 `run_code` 之外的特例处理。

## 安装 / 卸载

```powershell
# 安装（需要 Full access 或审批）
plugin_manager install_bundle  target = D:\Projects\Deepseek_Harness_Workspace\dsh-readable-preset
```

行 id 为 `readable-preset`。卸载用 `plugin_manager remove_bundle`，目标包名 `@local/dsh-readable-preset`。

## 依赖

只用 Host 已有服务，没有第三方依赖：

- `tools`、`agentPresets`、`agents`、`webServer`（Host 半）
- `slots`、`locale`（Client 半）

## 已知限制

- 加载不跨进程存活（见上）。
- 工具清单与模型看到的一致，但预设声明里的 `disabled: !!js` 条件在 `tools.schemas` 里已经按运行时求值，文本工具清单里不再标注条件。
- 标题栏空间有限：预设很多时 `+` 与图标仍只占两个 20px 方格，列表在浮层里滚动。
- 名单请求最多等 15 秒：超时或失败时浮层里显示错误与「重试」，不会停在「加载中」。
