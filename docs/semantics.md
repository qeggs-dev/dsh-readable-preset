# 语义与边界

## 加载是真的切换组装，但只是覆盖层

`recompose` 会重绑该会话的 preset scope，所以工具与系统提示词都会变；但**不写 `agent-preset/selected`**，会话自己记录的预设、`session_info`、会话标题栏里的 AgentPreset 标签全都保持原样。DSH 自带的切换入口用「会话是否已开始」挡掉了重绑，本插件有意绕过——这正是它的用途。工具增删由 agent loop 自己写进 `developer/message` 的 `tool-addition` / `tool-removal`，模型会被告知。

## 覆盖层跨重启存活，靠插件自己的记录

加载成功后把 `sessionId → presetId` 写进 `$DSH_HOME/plugin-data/dsh-readable-preset.json`（原子写：临时文件 + rename；写失败不影响本次切换，只注明重启会回到会话预设）。会话再次被创建时——包括重启后的 resume——`agent/created` 监听器把覆盖层重新 `recompose` 回去。该事件是 **serial 且被 await** 的，输入会等它完成，所以覆盖层在第一步之前就已就位，不会先跑一步旧模式。卸载会删掉这条记录，重启后不再回放。

## 为什么不用会话日志

写 `agent-preset/selected` 的确能让宿主自己恢复，但那等于把加载变成「换主模式」——标题栏、`session_info`、恢复路径都会认这个新预设，卸载也只能再写一条回去。覆盖层记在插件侧，主模式始终干净。

## loaded 是推导出来的

`当前组装 !== 会话记录的预设` 即为已加载。界面不再轮询：挂载后打开一条 `/readable-preset/events` 的 Server-Sent Events 流，连上先收到一份快照；之后 Host 在 `tools/change`、`agent-preset/selected`、`agent/disposed` 以及本插件加载/卸载之后重读这个三字段状态，**值变了才推**。因此加载来自模型工具或平台自己的预设选择时，界面也能立刻看到。

流空闲时每 25 秒写一行注释心跳。连接断了由浏览器按 `retry: 3000` 自动重连，重连即收到新快照；只有浏览器判定流已 CLOSED（不再自动重连）时，客户端才用一次性 3 秒定时器重开。没有 `EventSource` 的页面退回 `/readable-preset/state`：挂载时读一次，标签页重新可见/聚焦时再读一次，同样没有周期定时器。

## 基线用 `agentPreset` 投影

起始值取自会话头，再被合法选择推进；不用 `header.agentPreset`——会话在首轮前合法换过预设后，会话头就不准了。

## 工具清单来自注册表

用 `acquireScope` 借到该预设的作用域，再 `tools.schemas(scope)`（DSH 0.3 起改名为 `tools.getAll(scope)`）读出「跑这个预设时能看到的工具」。见 `lib/tool-names.js`。

0.3 起这个清单是**该作用域对模型可见的表面**：PTC 模式的预设只会列出 `run_code` 一个，那批内层工具是在程序里才拿到的。这不是 bug。

## 为什么不做「预设叠加」

DSH 里一个 Agent 只绑定一个预设修订：每张声明会建一棵自己的 Loader 子树（`dsh-agent-preset-registry` 的 `PresetTree`），`recompose(ctx, id)` 换的是整棵树；registry 的 README 也写明 override 「replaces the complete child list and does not automatically merge」。平台没有把两棵子树合并成一根的 API，所以「在当前预设上再叠一个」不是本插件少写了一步，而是没有可调的入口。

需要「在几个模式之间来回切」时，现在的做法已经够用：菜单里一次点击即切换（单覆盖层），不叠加。

**如果以后真要做叠加**，先记下的设计规则是：**系统提示词保持原样，只把新预设的 persona 提示词注入进上下文**，不重新挂载 persona 行。注意这是未来实现时的约束，不是当前行为——现在 `load_agent_preset` 会真的换 persona（`recompose` 重新绑定整棵树）。

可选的实现路径只有两条，代价都写在这里备查：

1. **合并成新声明**：按并集生成临时 bundle（`plugins` = A.rows ∪ B.rows）装进 profile，再 `recompose` 过去。能力是真叠加，但要写 profile、要 Full access 或审批，且每个新组合都会多出一个声明。
2. **运行时追加**：绕过 registry 把 B 的 row 挂进 A 的树，卸载时 dispose。不写 profile、可回退，但依赖 `cordis-plugin-loader` 的内部 `EntryTree`，跨版本会碎，也不走激活审计。

## 已知限制

- 覆盖层按 **session id** 记忆：从别的会话 fork 出来的新会话不会继承覆盖层（fork 后按自己的记录跑）；被删掉的会话在记录文件里会留一行，`agent/created` 时发现预设不可用会自动丢弃。
- 注入的是**目标预设自己声明的 persona**；没有 persona 行、或只靠部署级 persona 的预设不注入（否则会把宿主自己的模板当成模式的提示词）。
- 注入发生在加载那一刻；之后再换预设会再注入一条，历史里的旧提示词不会被撤回（这是「加载」而非「改设定」）。
- `disabled: !!js` 条件在注册表读取时已按运行时求值，文本工具清单里不再标注条件。
- 标题栏空间有限：预设很多时 `+` 与胶囊仍只占两个 20px 方格，列表在浮层里滚动。
- 名单请求最多等 15 秒：超时或失败时浮层里显示错误与「重试」，不会停在「加载中」。
