# Chat 分层重构执行计划

让日常的 Chat 界面改动集中在展示组件里。会话、草稿和执行恢复继续由各自的状态所有者管理。Provider 指标沿现有 Agent 协议传递，复杂界面通过 Web 已有的模块弹窗打开。实施范围从 Chat 仓库开始，内核继续提供通用 Agent 接口。

## 执行进度

- [x] 拆分展示组件及浏览器入口。类型检查、构建和 77 项离线测试通过。
- [x] 提取会话装配及草稿逻辑。类型检查与构建通过，交互验证见最后一项。
- [x] 拆分持久化、执行恢复、渠道及应用入口。77 项离线测试通过。
- [x] 实现 Provider HUD 和消息用量。80 项离线测试通过，覆盖最新费用与最近有效 Context 快照的独立选择、切换 Context、Run 去重、混合用量和零值。
- [x] 完成宿主集成、浏览器和发布材料验证。9 项离线宿主集成通过。浏览器套件加载已登记的 Chat 与 File Viewer 页面制品，验证三种视口下的 HUD 和消息用量、无用量会话、会话切换及重载后的草稿恢复、发送，以及绝对路径和 `file://` 链接打开预览并定位行、关闭后回到原会话。Chat 的 58 个源码路径和 2 个制品摘要核对一致，页面 JS 为 75,253 字节。

## 1. 按职责拆分，保持行为一致

以当前 Chat 工作树为基线，先看 `git status --short` 和相关 diff。把已在工作树中的文件链接、目录选择及其他改动随原逻辑一起保留。

| 层 | 文件和动作 |
| --- | --- |
| 执行与存储 | 从 `state.ts` 提取 `engine/store.ts` 的 SQLite、会话、项目和内容存储，`engine/reconciler.ts` 的命令快照、执行恢复和事件合并，以及 `engine/channels.ts` 的渠道身份、请求及回执处理。沿用同一个 SQLite 连接和现有事务边界。先保持 `Store` 给入口和测试使用的接口，从调用方更新导入。 |
| 应用入口 | `index.ts` 保留工具分发和生命周期接线。将 Provider 列表、模型分页和默认选择收进 `provider-catalog.ts`，将运行观察循环与 Web 发布收进 `conversation-observer.ts`。工具名、参数、返回值和 Web 更新主题沿用当前契约。 |
| 前端装配 | 从 `chat.tsx` 提取 `controller/use-chat-session.ts` 和 `controller/use-draft-storage.ts`。会话 hook 管理路由、查询、Web 更新、乐观状态和原请求回执核对，草稿 hook 管理现有 `sessionStorage` 键、版本与附件。模型目录沿用现有查询，提取后有独立职责时再放入 `controller/use-provider-catalog.ts`。 |
| 展示与交互 | `ui/workbench.tsx` 组装侧栏、消息流、输入区和弹窗。按现有组件边界移动 `sidebar`、`composer-box`、`thread`、`tool-trace`、`model-picker` 和设置面板。继续使用原有布局、组件、样式、文案和交互，保留独立的 `directory-picker.tsx` 与文件链接路径。 |

浏览器入口接 Workbench。Workbench 调用 controller，展示组件通过 props 接收数据和动作。Controller 通过现有页面工具调用 Chat 服务端。展示组件可以持有展开、聚焦等短暂 UI 状态。新增文件以职责划分，文件行数随实际内容决定。

**执行顺序。** 先拆前端展示组件，再迁会话与草稿状态，最后拆后端存储、恢复和入口。逐块移动现有逻辑和更新调用方，沿用请求 key、草稿版本、Run 游标、已有重放行为及 QQ 回执契约。恢复继续在读回后核对当前 Run、操作 key 和游标。只有 Run 已结束、事件已排空、transcript 不再待定、停止请求已确认（如有）且无关联的未决操作时，才结算。

**验收。** 旧会话和项目可读，会话切换及重载能恢复草稿和附件，发送、补充消息和停止保持现有行为。重复请求沿用原回执，断线恢复后回复只结算一次，QQ 渠道状态与回复保持一致。文件链接仍打开 File Viewer，关闭后回到原对话。

## 2. 用现有事件实现 Provider HUD

- `agent.read` 已返回带序号的事件，Chat 已把它们合并进 active Run 和历史 Run。直接从 `run.events` 读取每个 Run 最新的 `usage`，在 `view-types.ts` 补齐现有事件载荷的类型，沿用原事件结构。Controller 将模型、可用的 Context 快照及费用估算交给 `ui/composer/provider-hud.tsx`，消息级用量交给 `ui/thread/message-footer.tsx`。展示派生值随查询计算。
- Context 使用 `contextTokens` 和 `contextWindow`，沿用已保存的 Run `contextId`，取当前执行上下文最近一次有数据的快照。切换执行上下文后，等新上下文有数据再显示。分母有效且占用已知时显示占比。实时探针见第 3 节。
- 消息级 Token 与费用只使用 `scope: 'run'` 的记录。会话费用按 Run ID 去重并累加增量。每个已结算 Run 都有增量且活跃 Run 已有数据时，显示会话估算。覆盖不完整时，有增量就标为「已知费用」，没有增量就省略费用。`scope: 'session'` 保留原义，费用按 Provider 上报的美元估算显示。
- HUD 和消息页脚使用装配层传来的 props，沿用 Web 的现有页面错误边界。遥测数据缺失时省略对应指标，发送流程依旧由会话 hook 管理。

**验收。** 用已有 Provider 事件夹具核对同一 Run 多条 `usage` 只取最新记录，`run` 与 `session` 混合时费用未重复累计，零费用与缺失值区分，缺少遥测的历史对话和远程会话仍可使用。查看输入区与消息页脚在窄屏的实际布局。

## 3. 按具体用例接扩展

- **实时 Context。** 需要实时详情时，先让 Chat 页面按需读取本会话活跃 Run 的 Pi `context@1`。入口沿用 Chat 已有的会话与 Run 归属查询，再使用 `agent.inspect({ runId, query: 'context', version: 1, args: {} })`。Pi 当前已声明该能力，Remote 的支持由 Remote 自己补齐。历史 Run 到这里仍用已有快照。
- **独立弹窗。** 用量详情出现独立页面需求时，从 HUD 传入打开弹窗的动作。沿用 File Viewer 的 `openModal({ module, id, props })` 路径，详细渲染由目标模块打包。弹窗前端调用自己登记的页面工具。若该工具需要读取 Chat 所拥有的 Run，目标模块后端调用 Chat 为本用例提供的只读工具，沿用 Chrona 工具授权和现有归属查询。用量详情消费同一份遥测。
- **Provider 专属参数。** 首个 Provider 声明实际可编辑字段后，在设置面板渲染这些字段，按 Provider 保存该会话的 `providerExtras`，发起 Run 时加到现有 `providerOptions`，由 Provider 校验其字段。`remoteCwd`、`model` 和 `thinking` 继续由原有流程提供。选项随原命令快照保存，重放沿用快照。
- **事件与快捷操作。** 首个归档或统计消费者接入时，通过现有 `events.register` 与 `events.emit` 发布 `run-settled`，以持久结算为触发点并复用稳定请求 key。消费者按业务需要读取最少字段，投递独立于 Chat 结算。第一个快捷操作通过对应组件的动作 prop 接入。多个消费者确实共享同一挂载契约时再提取注册逻辑。

第 1、2 节组成当前实施范围。第 3 节记录各用例的接线方式，按对应功能的实现需求推进。

## 4. 验证与交付

- 在 Chat 仓库执行 `bun run build` 和 `bun run test`。调整发布源码路径时同步 `chrona-material.json` 的源文件清单，构建后核对产物摘要。以 Web 的 256 KiB 页面 JavaScript 上限和实际构建大小核对包体。
- 后端拆分后，按 `README.md` 的现有入口运行离线宿主集成测试，验证正常工具入口与恢复链路。前端拆分和 HUD 完成后，复用已登记页面的浏览器检查，走一次发送、切换会话、草稿恢复和文件预览。核对 HUD 的正常与缺失数据状态。
- 按两个切片记录实际验证结果。需要升级时，通过 Chrona 原生应用生命周期工具提交版本，以激活回执为准。
