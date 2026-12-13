# 可读预设 · `@local/dsh-readable-preset`

把 DSH 的 **AgentPreset** 从「只能在新建会话时选一次的 YAML 声明」变成「会话里可以随时读进来、装上去、再卸下来的东西」。

插件分两半：

- **Host 半**（`index.js`）：三个模型工具 + 一组供界面调用的 HTTP 入口，共用同一份操作实现。
- **Client 半**（`client.js`）：会话标题栏里、现有 AgentPreset 标签**右侧**的一个 `+`，以及加载后出现在再右侧的模式图标。

## 三个工具

| 工具 | 作用 |
|---|---|
| `list_agent_presets` | 列出配置里所有 AgentPreset：id、名称、描述、是否默认、是否可激活，以及**每个预设会组装出的工具清单**。它是全局工具，所以在一个「没有任何其它工具」的组装里也能用——空会话可以靠它自举。 |
| `load_agent_preset` | 像加载文件一样加载一个预设：把该预设的**声明全文（含 persona 提示词）作为工具结果交给模型**，把**提示词另作一条上下文注入**（见下节），同时把当前会话的组装切过去——目标预设有的工具打开、没有的工具关掉，persona 从下一步起接管系统提示词。 |
| `unload_agent_preset` | 卸掉当前加载的覆盖层，回到会话**记录的预设**。**提示词不管**：已经进入对话历史的提示词留在历史里，这里只撤能力；同时删掉覆盖层记录，重启后不再回放。 |

模型侧文案一律英文（反馈文本让模型当指令读更可靠）；界面文案走 Client 字典（中/英）。

每个工具都带一个**必填的 `description` 参数**（本工作区的合规规矩：说明这次调用是干什么的，≤500 字符、不允许换行），工具结果首行回显 `Purpose: …`。

## 加载时把预设的提示词注入上下文

`loadPreset` 在真正重绑组装之后，做三件事：

1. 用 `compositionInventory()` 确认目标预设**自己声明了 `@deepseek-ai/dsh-persona` 行**——否则装配出来的 persona 段落是**部署级的全局 persona**，不能当成「这个预设的提示词」注入。
2. 用 `systemPrompt.assemble({ agent, scope: agent })` 读该会话**重绑后**的提示词装配（`scope` 就是 agent——agent-loop 用 `createScope(loopCtx, this)` 把自己当 scope key），取 `deployment:persona-prefix` 与 `deployment:persona-suffix` 两段，按装配的 `variables` 插值掉 `{{model}}` 之类。
3. 用 `agent.inject(...)` 投递一条 **user 角色**消息，`source: { kind: 'readable-preset', form: 'notice', summary }`，正文是：

```
[readable-preset] Agent preset "<id>" (<name>) was loaded into this session, and its persona
prompt is delivered here as context. Read it as the mode you now run: …

<persona-prompt>
…prefix + suffix 全文…
</persona-prompt>
```

为什么不用工具结果代替：`agent.inject` 落成会话日志里的 `agent/inbox/spliced`，**在下一个被接纳的 step 进入上下文**，replay / fork 能重建、工具结果被修剪也不影响它；模型对 user 角色上下文当指令读，比把提示词塞在工具输出里更稳。会话空闲时注入不唤醒它（`inject` 不带 wakeup），等下一次有人说话才进上下文。

失败不抛：目标预设没有自己的 persona、提示词为空、装配读不出来、投递失败，都只在工具结果里写一行原因（声明全文仍在工具结果里）。提示词超过 60000 字符会截断并标注。

## 界面

会话标题栏 `conversation.session.header.actions` 槽位：

```
[AgentPreset 标签]  [+]  [模式图标]
```

- `+`：打开模式列表（名称 / 描述 / 工具数），点一项即加载。
- 模式图标：当前**运行时加载**的预设（与「会话记录的预设」不同时才出现）。点它即卸载；菜单头部也有「卸载」。
- 一个模式都没加载时只有 `+`。
- 宿主进程里没有这个会话（例如已归档）时整个控件不渲染。
- 列表浮层 **portal 到 `document.body`**：会话标题栏所在的标题簇带 `overflow: clip` 与渐隐遮罩（长标题淡出用），浮层若以 `position: fixed` 渲染在原地，会被裁成按钮下方一条几像素的细边——看起来「菜单是空的／一直加载中」，其实内容早已渲染。槽位文档也写明覆盖层必须 portal。缺少 `react-dom` 种子时自动退回原地渲染。
- **卸载也注入上下文**：`unload_agent_preset` 成功后往会话里插一条 notice（source 与加载时同一种），说明「模式 X 已卸载、现在是 Y」，并在 Y 声明了 persona 时附上**恢复后的 persona 提示词**（同样走 `systemPrompt.assemble` 读取、截断到上限）。这样历史里被加载模式的框架不会继续影响对话；被卸载模式的提示词本身只作为历史留在原处，不会被删改。
- **钩子必须写在早退之前**：组件里两个 `return null`（无 sessionId / 宿主说会话没加载）之后的任何 `useRef`/`useEffect` 都会造成「Rendered more hooks than during the previous render」——一旦 `/state` 有一次失败把 `unavailable` 翻过去，下一次渲染就抛错、整个槽位条目被清空，表现为「加号和胶囊有时整个消失」。1.3.3 已把全部钩子移到早退之前，并给 `glyphOf` / `description` 做了类型兜底。
- **快速连点只保留最后一次**：120ms 内的点击合并成一次请求；已有请求在飞时，新点击会替换待发送的那一个（不排队）。所以最终状态永远是你最后点的模式，中间的点击被覆盖而不是逐个执行。
- 浮层**不会因为会话滚动而关闭**：打开后它跟随 `+` 按钮重新定位，只有按钮滚出视口、点击外部、按 Esc 或切换模式成功时才关闭。之前它监听全局 `scroll` 就直接 `setOpen(false)`，于是模型每调用一次工具、聊天区自动滚到底，菜单就自己消失——现在只在锚点离屏时关闭。
- 组件被重新挂载时（会话更新可能触发）会恢复原来的展开状态：`open` 的种子取自模块级 `openSession`，否则一次重挂就会把面板吞掉。
- 浮层用 shipped 菜单材质，不自己拼颜色：`background: var(--dsw-specific-menu)`（半透明，`#fcfdfeb3` / 深色 `#303136a3`）+ `backdrop-filter: var(--dsw-menu-backdrop-filter)`（`blur(40px) saturate(150%)`）+ `box-shadow: var(--dsw-elevation-panel)`（含 0.5px elevation stroke），并带 `data-menu-material` 以让深色主题选对描边色。**少了 `backdrop-filter` 就只剩半透明底色，看着是「透明」而不是毛玻璃。**

## 语义与边界

- **加载是真的切换组装，但只是覆盖层**：`recompose` 会重绑该会话的 preset scope，所以工具与系统提示词都会变；但**不写 `agent-preset/selected`**，会话自己记录的预设、`session_info`、会话标题栏里的 AgentPreset 标签全都保持原样。DSH 自带的切换入口用「会话是否已开始」挡掉了重绑，本插件有意绕过——这正是它的用途。工具增删由 agent loop 自己写进 `developer/message` 的 `tool-addition` / `tool-removal`，模型会被告知。
- **覆盖层跨重启存活，靠插件自己的记录**：加载成功后把 `sessionId → presetId` 写进 `$DSH_HOME/plugin-data/dsh-readable-preset.json`（原子写：临时文件 + rename；写失败不影响本次切换，只注明重启会回到会话预设）。会话再次被创建时——包括重启后的 resume——`agent/created` 监听器把覆盖层重新 `recompose` 回去。该事件是 **serial 且被 await** 的，输入会等它完成，所以覆盖层在第一步之前就已就位，不会先跑一步旧模式。卸载会删掉这条记录，重启后不再回放。
- **为什么不用会话日志**：写 `agent-preset/selected` 的确能让宿主自己恢复，但那等于把加载变成「换主模式」——标题栏、`session_info`、恢复路径都会认这个新预设，卸载也只能再写一条回去。覆盖层记在插件侧，主模式始终干净。
- **loaded 是推导出来的**：`当前组装 !== 会话记录的预设` 即为已加载。界面每 5 秒读一次这个三字段的廉价状态，因为加载也可能来自模型工具。
- **基线用 `agentPreset` 投影**（起始值取自会话头，再被合法选择推进），不用 `header.agentPreset`：会话在首轮前合法换过预设后，会话头就不准了。
- **工具清单来自注册表**：用 `acquireScope` 借到该预设的作用域，再 `tools.schemas(scope)`（DSH 0.3 起改名为 `tools.getAll(scope)`，插件按能力探测两代 API）读出「跑这个预设时能看到的工具」——含全局工具，不含 PTC 的 `run_code` 之外的特例处理。

## 安装 / 卸载

```powershell
# 安装（需要 Full access 或审批）
plugin_manager install_bundle  target = D:\Projects\Deepseek_Harness_Workspace\dsh_plugins\dsh-readable-preset
```

行 id 为 `readable-preset`。卸载用 `plugin_manager remove_bundle`，目标包名 `@local/dsh-readable-preset`。

## 依赖

只用 Host 已有服务，没有第三方依赖：

- `tools`、`agentPresets`、`agents`、`sessionProjections`、`systemPrompt`、`webServer`（Host 半）
- `slots`、`locale`（Client 半）

## 已知限制

- 覆盖层按 **session id** 记忆：从别的会话 fork 出来的新会话不会继承覆盖层（fork 后按自己的记录跑）；被删掉的会话在记录文件里会留一行，`agent/created` 时发现预设不可用会自动丢弃。
- 注入的是**目标预设自己声明的 persona**；没有 persona 行、或只靠部署级 persona 的预设不注入（否则会把宿主自己的模板当成模式的提示词）。
- 注入发生在加载那一刻；之后再换预设会再注入一条，历史里的旧提示词不会被撤回（这是「加载」而非「改设定」）。
- 工具清单与模型看到的一致，但预设声明里的 `disabled: !!js` 条件在 `tools.schemas` 里已经按运行时求值，文本工具清单里不再标注条件。
- 标题栏空间有限：预设很多时 `+` 与图标仍只占两个 20px 方格，列表在浮层里滚动。
- 名单请求最多等 15 秒：超时或失败时浮层里显示错误与「重试」，不会停在「加载中」。
