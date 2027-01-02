# 工具

三个工具共用同一组操作符号：`list_agent_presets`（只读名单）、`load_agent_preset`（在步骤边界加载能力覆盖层 + 追加 persona 上下文）、`unload_agent_preset`（在步骤边界移除覆盖层 + 追加撤回说明）。

## `list_agent_presets`

参数：`description`（必填，一句话说明为何需要名单，用于合规记录）。

输出 `text`：

- `Agent presets: N declared in this profile.`
- 当前会话的记录模式；若已覆盖则说明「recorded mode is X; its tool set is currently overlaid with the capabilities of Y. The recorded mode and system prompt are unchanged.」
- 若有 pending：`A pending request will overlay the capabilities of "Y" at the next step boundary.` 或 `A pending request will remove the capability overlay at the next step boundary.`
- 覆盖层语义说明（工具在步骤边界替换、从下一步起生效、同名工具保留基线实现、系统提示词不动、persona 追加尾部、记录模式不变、重新创建时重放、fork 不继承、PTC/PPTC 根不支持）。
- 每个模式一行：`- <id> — <name> [default|loaded|recorded|pending]: N tools`，随后描述与工具名清单。
- 结尾说明：步骤进行中的工具调用在该步结束时生效，**下一步**就声明新工具集（当前步骤保持自己的工具集）。

## `load_agent_preset`

参数：`id`（`list_agent_presets` 中的模式 id）、`description`（必填）。

行为：

1. `resolve(id)` 并校验可运行；已有覆盖层目标相同且无 pending → 返回「already in effect」。
2. 捕获/复用基线快照；异步准备目标工具定义、persona 文本、目标预设计算 scope（lease 由覆盖层持有）。
3. 边界（轮次之间，或同一轮内两步之间 `lastStepBoundary.kind === 'end'`）：立即同步应用工具覆盖并注入 persona 上下文，状态 `applied`。
   步骤运行中（最新步骤边界为 `start`）：只排程，状态 `scheduled`；该步结束的 `step/end` 同步应用并注入；`step/start`、`turn/end` 兜底。下一步的 `preStep` 重新捕获工具集并领取注入消息。
4. 返回文本包含：`applied at this step boundary` 或 `scheduled for the next step boundary (the current step keeps its current tool set)`、`Tools added` / `Tools removed` 列表、目标工具总数与清单、persona 是否（将）追加、持久化是否成功、以及目标预设的声明全文 `<agent-preset id="...">`。文本明确说明这是 tools-only overlay、从下一步起生效、同名工具保留基线实现、系统提示词与记录模式不变。

错误：未知/损坏预设、`id` 为空、基线或目标为 PTC/PPTC 根（`run_code`）→ 明确报错。

## `unload_agent_preset`

参数：`description`（必填）。

- 无覆盖层且无 pending → 无操作（`nothing`）。
- 有覆盖层/ pending → 在下一个步骤边界释放目标工具注册、`restrict`、guidance 阴影与原 lease；追加撤回说明（`At this step boundary, the capability overlay from Agent preset "X" was removed ... system prompt were never changed`）；删除持久化记录。
- 覆盖层活跃时模型回到会话记录模式的工具集（原工具与原 guidance 重新可见）。

## HTTP 端点（Client 菜单/状态）

- `GET /readable-preset/presets` — 只读名单（全部声明模式、工具数、默认/损坏）。
- `GET /readable-preset/state?sessionId=` — `{ok, baseline, current, loaded, pending, api:'overlay'}`。
- `GET /readable-preset/events?sessionId=` — SSE，初始快照 + 状态变化时推送同一状态 payload。
- `GET /readable-preset/token` — 一次性 token。
- `POST /readable-preset/apply`（header `x-dsh-readable-preset: token`）— `{sessionId, action:'load'|'unload', id?}`，与模型工具共用排队/步骤边界/覆盖层操作，响应返回 `result` 与 live state。
