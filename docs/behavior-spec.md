# Chat 预期表现表

> **规范依据**：[Chrona 预期表现表规范](../../Chrona/docs/specs/README.md)。只描述外部可观测行为；后续测试标题应引用 `[CHAT-NNN]`。

- **模块 / 子系统**：`chat`
- **仓库位置**：`chrona-module-chat`
- **ID 前缀**：`CHAT`
- **最近核对**：2026-12-05（HEAD `0c63da6903282f0ac93fe3e397077db20a732cbc`，含核对时已有未提交工作树改动）。

本次静态核对当前工作树的源码、合同和测试断言，未运行测试、构建或浏览器。`tested` 表示该条正反例已有具体自动化断言，此次尚无通过证据；`implemented` 表示已有实现但整条缺少对应自动化断言；`planned` 表示已有明确目标但尚未实现。无 `verified` 条目。现有测试标题尚未关联行为 ID。

---

## 1. 职责范围与非目标

- **职责范围**：管理 Chat 私有会话、工作目录和项目、草稿、图片、模型偏好、工具选择、执行与恢复、交付回执、渠道会话和经授权的观察事实；以 Web 注册的 `chat/main` 工作区提供交互。31 个工具的公开合同见 [module.config.ts](../module.config.ts)，入口见 [index.ts](../index.ts)。除 `settings`、`agent-hook-scope`、`attachment-content` 直接返回合同对象，其余成功工具结果以 `{json: string}` 携带业务数据。
- **明确非目标（Out of Scope）**：内核 Agent 准入、队列、配额、权限、Provider 执行及审批由内核和 Provider 负责；Web 负责鉴权、外壳和注册页面资源；Mind 负责学习和反馈产生，QQ 负责实际消息投递，Author 管理应用材料与提交。Chat 保留可核对事实与交互入口。
- **工作树事实**：私有存储默认学习关闭；当前激活入口对尚无任何范围选择的安装开启后续事实观察，保留已有显式选择。`[CHAT-039]` 已验证实际激活行为。`module.json` 的工具说明仍写「默认关闭」，未说明激活前后的区别。当前 `observation-scope` 工具声明了 `readOnly: true`，入口实际也接受范围修改；此合同差异需后续核对宿主行为。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| CHAT-001 | Chat 激活，Web 已绑定 | 收到可重复的 `register` 事件 | 注册 `main`，`layout=workspace`，标题 Chat，并绑定本应用附件读取入口与工具 | Web 未绑定时激活失败 | Integration `web-registration.bun.test.ts`（`[CHAT-001]`，检查真实激活注册的工作页、附件入口、工具及 Web 未绑定时的失败） | `tested` |
| CHAT-002 | owner 查看真实 Provider 和工具 | `catalog` | 返回 `providers/tools/configs/projects`，可传 `deferModels` 后用 `modelsFor` 与 `providerHash` 分节点读取，支持项目模型的同主机节点携带项目路径，重开选择器时刷新过期目录并保留显式选择，分页发现 Provider、可委派工具及模型思考强度，离线节点可辨识 | 无效模型响应、重复游标或读取失败提供警告；模型目录最多 50 页；不存在的能力不虚构 | `API` `observation-scope.bun.test.ts`（`[CHAT-002]`，验证真实工具入口的 Provider/工具分页、精确目标、离线环境、模型目录边界、重复游标和单项失败隔离） | `tested` |
| CHAT-003 | 存在多会话 | `list` | 返回摘要、消息数及等待/运行/错误状态，置顶优先，随后按更新时间降序 | 空列表返回空；摘要省去完整消息、草稿、附件及执行记录 | `API` `observation-scope.bun.test.ts`（`[CHAT-003]`，真实入口验证空列表、置顶和时间排序、消息数、三种执行状态及精简投影） | `tested` |
| CHAT-004 | owner 新建会话 | `create(requestKey, ...)` | 稳定 key 生成可持久核对的会话，可同时保存选定模型与思考强度，同 key 返回原会话；允许通用、项目或临时目录会话 | 空或超长 key、工具模式变更、已删除会话旧 key、同时选择项目和目录均拒绝 | `API` `observation-scope.bun.test.ts`（`[CHAT-004]`，真实入口验证三种会话创建、冲突和权限、SQLite 重开后原请求与已删拒绝） | `tested` |
| CHAT-005 | 大量可用工具 | 默认工具选择及保存原工具列表 | 默认保留全部发现的可委派工具；用户明确手选即使列表不变也切换为手动 | 不可委派工具不进入默认列表 | Unit `reconcile.bun.test.ts` — `default tools retain every available tool across a large catalog`、`saving an unchanged tool list explicitly switches to manual selection` | `tested` |
| CHAT-006 | 持有人配置新会话默认 Provider | `settings` 读取或校验候选，完整代际发布后按事件参数生效 | 列出在线、离线和已移除的偏好，仅影响新会话。自动模式仅一个可用对话 Provider 时自动选择 | 直接写入、委派操作、无效 ID 和选择未注册提供方被拒绝。校验不改变当前选择 | `API` `observation-scope.bun.test.ts`（`[CHAT-006]`） | `tested` |
| CHAT-007 | 已选择本机或远端 Provider | `browse-directories` | 返回该节点目录、根和规范化当前路径，支持隐藏目录选项 | 非用户操作、Provider 不存在、离线、不支持目录或返回无效时报错 | `API` `observation-scope.bun.test.ts`（`[CHAT-007]`，通过工具转发本机和远端目录请求，验证规范路径、隐藏项、根目录及五类拒绝） | `tested` |
| CHAT-008 | 可访问目录或已有目录绑定的会话 | `project` list/create/update/remove | 保存按节点和目录标识的项目；同目录临时会话自动归组，可置顶、归档、设置默认 Provider/模型/工具；确认删除仅解除归组，可选归档会话 | 重复活动项目复用；不同节点的默认 Provider、非法名称/默认工具、未确认删除拒绝 | `API` `observation-scope.bun.test.ts`（`[CHAT-008]`，真实项目入口验证四种操作、按节点区分同路径、同节点复用、默认值、自动归组及两种解除方式） | `tested` |
| CHAT-009 | 会话绑定项目或临时路径 | `create` 后发消息 | 选择该节点可用 Provider，项目默认配置用于后续执行，工作目录随所选节点提交 | 节点离线或不匹配时保留草稿，拒绝启动；归档项目不可用于新建 | `API` `observation-scope.bun.test.ts`（`[CHAT-009]`，归档项目无法新建、项目默认设置、断线/错节点保留草稿、正确节点收到工作目录）；`Integration` `host-agent.integration.test.ts`（本机与远端工作目录、内核 Run） | `tested` |
| CHAT-010 | 会话已有草稿 | `draft` 保存文本 | 完整用户文本可再次读取 | 长文本完整保留 | Unit `reconcile.bun.test.ts` — `draft saves the complete user text` | `tested` |
| CHAT-011 | 多窗口或需切换下一轮配置 | `draft(id,patch,revision)` | 当前 revision 保存草稿和下一轮 Provider、模型、思考强度、工具；revision 推进 | 过期 revision 拒绝覆盖，重复工具、无效设置与非用户工具设置拒绝 | `API` `observation-scope.bun.test.ts`（`[CHAT-011]`，验证版本递增与冲突、无效配置和执行代理拒绝、新任务使用已保存配置） | `tested` |
| CHAT-012 | 现有会话使用工具确认策略 | 保存会话确认偏好并 `execute send` | 默认确认等待一天，支持较短确认时间，保存每工具确认偏好随下一轮传入内核；原工具目标保持不变，由内核核对实际确认声明 | 非整数分钟的确认时间拒绝 | Unit `context-admission.bun.test.ts` — `existing conversations default to a day and forward saved per-tool preferences to the kernel`、`Author preparation skips confirmation while submit and other applications keep their policy`（断言仅工具目标原样传递）、`a conversation can save a shorter tool confirmation timeout` | `tested` |
| CHAT-013 | 新会话首次提交文本或显式命名 | `execute send` 或 `edit` title | 标题采用首条已提交文本，显式重命名持续有效 | 后续消息不覆盖显式名称 | Unit `context-admission.bun.test.ts` — `Chat titles use the first submitted text and preserve explicit renames` | `tested` |
| CHAT-014 | 会话存在 | `edit` pinned/archived/title；`edit` newContext | 更新摘要和历史可见性；确认切换上下文保留消息并显式提示旧 Provider 上下文不会续接 | 名称或标记无效、仍有执行/未确认请求、未确认切换拒绝 | `API` `observation-scope.bun.test.ts`（`[CHAT-014]`，真实工具入口验证元数据、确认与执行限制、历史保留和下一次请求不用旧上下文） | `tested` |
| CHAT-015 | 用户准备删除会话 | `delete` | 确认后删除会话及本会话图片，撤回共享观察 | 未确认、仍有活动执行或待核对操作拒绝；原创建请求不可复活已删会话 | `API` `observation-scope.bun.test.ts`（`[CHAT-015]`，验证确认和执行限制、图片实际删除、观察撤回、其他会话保留及旧 key 拒绝） | `tested` |
| CHAT-016 | 待发送图片 | `upload` | 接受 PNG/JPEG/GIF/WebP，识别内容格式，每张至多 2 MiB，待发最多 10 张 | 空图片、超限、格式不匹配、PDF 拒绝；无效图片不进入草稿附件 | API `web-registration.bun.test.ts`（`[CHAT-016]`，覆盖四种格式、大小和数量上限，以及拒绝后保留草稿附件） | `tested` |
| CHAT-017 | PNG 待发及页面已注册 | `upload`、`attachment-content` | 恰好 2 MiB 的 PNG 可上传并原样读取 | 空、超限拒绝且不变更附件及 revision | API `web-registration.bun.test.ts` — `Chat upload and registered preview accept exactly 2 MiB and reject empty or larger images` | `tested` |
| CHAT-018 | 有待发送附件及预览引用 | `detach`、`attachment-content`、带原附件的 `execute send` | Agent 文件引用指向 `images` 内容树中的实际文件，同会话可读取图片，移除后不可读取，过期发送引用被明确拒绝且保留草稿 | 非本会话、无效引用、已移除图片均拒绝，过期发送不启动 Agent | API `web-registration.bun.test.ts` — `Chat attachment preview is conversation-bound and detach invalidates a saved send reference`；Browser `../chrona-module-web/integration/chat-recovery.browser-test.ts`（`[JOURNEY-004]`，原附件字节及错误 Chat 对话标识拒绝，工作区预览引用的独立浏览器会话拒绝另见 `WEB-036`） | `tested` |
| CHAT-019 | 已受理发送尚待核对并引用图片 | 恢复发送后读取或尝试移除 | 受理后图片随原消息进入历史，后续草稿保留 | 未确认发送仍引用的待发附件不能移除；历史图片保持可读 | Unit `reconcile.bun.test.ts`（`[CHAT-019]`，覆盖核对前拒绝移除、历史图片及较新草稿） | `tested` |
| CHAT-020 | 用户提交非空文本/受支持图片、Provider 可执行 | `execute kind=send` | 保存原提交事实和请求 key 后调用 Agent，快照保留文本、图片及设置；重复请求仅核对原意图 | 无 Provider、非对话能力、不支持图片、空消息、旧上下文版本或其他待确认请求时拒绝并显示错误 | `API` `observation-scope.bun.test.ts`（`[CHAT-020]`，核对 Agent 接收前保存原文本、图片和设置，能力/空输入/旧上下文/未知占用拒绝，同 key 仅核对原意图） | `tested` |
| CHAT-021 | 两次并发发送、Provider 准入查询延迟 | `execute send` | 同会话只保留一个活动 Run，之后的草稿编辑不被旧响应覆盖 | 其他提交被拒绝，不能额外启动 Run | Unit `context-admission.bun.test.ts` — `concurrent sends reserve one Run and provider preflight preserves draft edits` | `tested` |
| CHAT-022 | 发送结果因传输中断未知 | 按原 key 重试 `execute` | 原参数和 key 原样核对，消息只记录一次，之后的草稿保留 | 改动同 key 请求拒绝，不猜测再次提交新请求 | Unit `observations.bun.test.ts` — `retry after an uncertain dispatch reuses exact arguments and key, without querying Mind` | `tested` |
| CHAT-023 | 已有活动执行 | `execute kind=message` | 不同请求 key 的补充指令独立交给 Provider 处理，上一条回执未返回时仍可发送，接近 Agent 长度上限仍完整；待插入指令显示在输入区，收到可关联的 Provider 记录后在对应位置显示 | 不得截断空格和长文本 | Unit `context-admission.bun.test.ts` — `a supplement at the Agent length limit reaches the provider intact` | `tested` |
| CHAT-024 | 活动 Run 等待用户回答或停止 | `execute` answer/stop；有上下文时 revoke-tool-allowances | 将回答或停止指向原任务，将撤销指向原上下文，保存受理及核对状态 | 非用户决定、旧任务/上下文、无已知任务拒绝；停止未确认仍显示占用 | `API` `observation-scope.bun.test.ts`（`[CHAT-024]`，原任务回答、原上下文撤销、调用方与过期身份拒绝、未知停止保留占用及原 key 确认） | `tested` |
| CHAT-025 | 请求处于未知状态 | `read` 核对，`observe:true` 仅观测，`cached:true` 读取本地快照 | 普通读取可恢复既有请求，观测只读取执行，未知发送无 Run 时保持原状态；缓存读取供页面快速展示 | 读取失败留诊断；Run 暂时找不到时降低观测频率，保留原任务占用；观测不重发未知命令 | `API` `observation-scope.bun.test.ts`（`[CHAT-025]`，工具入口区分缓存、纯观测和普通读取，核对原 key 和参数，后台退避不阻塞其他会话）；`Unit` `reconcile.bun.test.ts`（原请求核对、无 Run 边界和观测退避） | `tested` |
| CHAT-026 | 停止已请求且还有未结外部效果 | 恢复、读取 | 等实际停止确认和外部效果收敛后才释放会话活动状态 | 确认取消保留执行事实，正文和侧栏不再将取消当成失败，未确认停止期间保留占用，升级后不额外启动 Run | Unit `reconcile.bun.test.ts` — `upgraded Chat releases a stopped run only after outstanding effects settle` | `tested` |
| CHAT-027 | 执行读取与草稿、配置、停止并发 | `read` 返回延迟分页或错误 | 读取结果与较新会话数据合并；每页先保留后续可读取记录 | 迟到游标不回退；失败保留并发草稿及停止请求 | Unit `reconcile.bun.test.ts` — `delayed read merges into the latest draft, settings, metadata, messages and operations`、`late same-run response cannot rewind a cursor advanced by another reader`、`each bounded page is merged and saved before the next await`、`read failure preserves concurrent draft and stop state` | `tested` |
| CHAT-028 | 多次读到重复执行记录、增量文本或终态 | `read` | 相同记录身份只合并一次，思考、正文和工具按 Provider 记录顺序逐段更新；完成项替换对应的流式项，终态归档一次 | 迟到部分文字不复活已完成消息；中断保留失败和可用记录 | Unit `reconcile.bun.test.ts` — `overlapping Run receipts merge once and repeated terminal reads preserve history`、`live text grows in the read response and leaves only the completed record in history`、`an interrupted run retains its failure and available transcript on subsequent reads`、`a delayed partial cannot reappear after a newer read saves the reply with the same cursor` | `tested` |
| CHAT-029 | 执行记录属于本会话 | `transcript-page` | 返回原 Run 的最多 50 条记录及后续游标，支持显式 available/expired/unsupported | 不属于本会话的 Run 返回 not_found；缺少分页响应报错 | API `observation-scope.bun.test.ts`（`[CHAT-029]`，原 Run 与跨会话边界、50 项分页与游标、过期、不支持及缺失响应） | `tested` |
| CHAT-030 | 有真实应用提交 receiptId | `delivery` 核对 | 以原回执关联候选、审批、版本成员、实际激活情况；页面身份和浏览器验收无证据时标未知 | 查询失败标回执核对未知，合并较新草稿，被删除会话不复活；模型文本不证明交付 | `API` `context-admission.bun.test.ts`（`[CHAT-030]`，工具 handler 核对原回执和审批 ID、逐成员版本匹配及验证激活状态、无页面和浏览器证据保持未知、读取失败、草稿并发合并和删除不复活）；`Browser` `../chrona-module-web/integration/author-upgrade.browser-test.ts`（`[CHAT-030]`，实际安装 Chat 和 Author，通过认证 HTTP 核对原审批、已激活成员、被拒绝成员及不存在回执） | `tested` |
| CHAT-031 | owner 或绑定 Mind 查询持久发送请求 | `request-status` | 按原请求标识返回是否记录、命令状态、原执行、终态/停止确认及是否产生回复 | 不存在或歧义显式返回 found=false；未共享会话对 Mind 不可见；不恢复或重放 | API `observation-scope.bun.test.ts` — `[CHAT-031]` 验证 owner 与绑定 Mind、拒绝其他调用方、隐私、缺失、歧义及无重放；Unit `reconcile.bun.test.ts` — `exact request status reads persisted evidence without replay and honors the sharing boundary` | `tested` |
| CHAT-032 | 活动应用以自身身份声明渠道能力并打开对话 | `settings` 校验、`channel-open` | 默认无工具。`channelTools` 在候选和代际事件中是 `module.tool` 字符串数组，默认 `[]`，设置视图仍显示为逗号分隔文本。`selected` 仅选取已准入且可委派的匹配工具。新会话按事件绑定的代际选择 Provider 和工具，同调用应用及 requestKey 重试保留原渠道、会话及工具选择 | 工具列表类型或名称无效、重复或超过 200 项时拒绝；未声明只读渠道能力、版本不符或无效 key 时拒绝；不同原渠道请求隔离 | API `observation-scope.bun.test.ts`（`[CHAT-032]`） | `tested` |
| CHAT-033 | 存在原 QQ 会话和请求 | `channel-send`、`channel-status`、`channel-record-notice` | 发送或补充消息按原请求核对；通知以原回执去重，状态返回原答复稳定 ID | 无属于该请求的记录返回 found=false，其他渠道的会话不可访问；同通知回执内容变更拒绝，通知乱序不重复执行 | Unit `reconcile.bun.test.ts` — `channel status settles the original reply once even when notices arrive out of order`（存储与恢复合同） | `tested` |
| CHAT-034 | QQ 渠道消息含引用，或渠道有通知回执 | 经渠道提交原消息并读取历史 | 保留原用户文本，通知留在历史中。QQ 引用随用户输入传递，见[设计契约](../../chrona-design/architecture.md#qq-引用) | 需要补查时使用本轮获准的 QQ 工具 | Unit `context-admission.bun.test.ts` 已覆盖原文本和通知历史。Integration 引用文本或标志随用户输入与获准补查（待补） | `planned` |
| CHAT-035 | QQ 渠道接收消息或通知 | `channel-send`、`channel-record-notice`、`channel-status` | 接受合法纯文本/图片消息及通知回执，可核对拒绝、未知、执行结束及补充请求 | 调用身份和会话归属不符拒绝或无记录；文本、引用、图片数及通知文本超限拒绝；未知渠道发送按原请求核对 | API `observation-scope.bun.test.ts`（`[CHAT-035]`，真实工具入口验证身份、会话、参数上限、图片原字节与预览归属、通知幂等、原发送 key 核对、补充指令和终态）；`[CHAT-036]` 覆盖文本及原引用 | `tested` |
| CHAT-036 | kernel 查询已提交 turn 的当前上下文范围 | `agent-hook-scope` | 已保存提交且当前授权的 turn 在 Agent 回执到达前即可返回绑定的 Mind 范围；原渠道可关联相应引用 | 非 kernel 拒绝，范围已收回、会话或 turn 不匹配无对应授权 | API `observation-scope.bun.test.ts` — `[CHAT-036]` 验证回执前读取、非 kernel 拒绝、会话或回合不符、撤回及原渠道引用 | `tested` |
| CHAT-037 | 绑定 Mind 查询渠道会话 | `channel-origin` | 当前授权且有原渠道时返回原渠道与授权标识 | 私密、排除或无原渠道返回 null，其他调用方拒绝 | API `observation-scope.bun.test.ts`（`[CHAT-037]`，绑定 Mind、隔离其他调用者及无权范围） | `tested` |
| CHAT-038 | 全新私有存储尚未激活 | `observation-scope` read，启用学习 | 初始关闭；启用后仅新提交的事实进入观察 | 不回扫历史、未发送草稿或开启前已有执行的迟到回复 | Unit `observations.bun.test.ts` — `learning is disabled by default; enabling never backscans history, drafts, or a pre-enable Run` | `tested` |
| CHAT-039 | 激活前没有范围选择，或 owner 曾明确选择 | 激活 Chat | 首次激活启用后续事实观察；已有显式选择保持 | 激活不回扫历史 | API `observation-scope.bun.test.ts` — `[CHAT-039]` 验证两类激活范围、重复激活、新提交和历史隔离 | `tested` |
| CHAT-040 | owner 已有范围版本 | `observation-scope` 修改、禁用、排除、设私密 | 变更采用当前版本，重复相同选择无新增事件 | 过期或缺省版本拒绝，保留原公共状态；关闭或撤回不复活旧内容 | Unit `observations.bun.test.ts` — `scope mutations require the current CAS revision and conflicts preserve the public state`；API `observation-scope.bun.test.ts` — `consent applies only to fresh submissions; no-op and stale mutations leave the feed unchanged`；参数化 `private retracts published facts and fences a Run reply from the old scope`、`excluded retracts published facts and fences a Run reply from the old scope`、`disabled retracts published facts and fences a Run reply from the old scope` | `tested` |
| CHAT-041 | 存在可共享的提交和已完成回复 | `observations` | 返回持久最终文本、分类操作结果和不透明附件引用 | 中间思考、原始事件、私有路径、原始错误细节、未完成文本不进入共享事实 | Unit `observations.bun.test.ts` — `only persisted final text and categorical operation outcomes are exposed, with opaque attachment refs` | `tested` |
| CHAT-042 | 观察读取及保存会话失败 | `observations`、`snapshot`、`observation-inventory` 或保存 | 读取仅返回持久事实，可核对前台执行、待命令和已确认终态；保存失败后原已公开事实及会话一致 | 不启动/恢复 Agent，未改变状态不增长事件；失败不发布未提交内容 | Unit `observations.bun.test.ts` — `observation reads never dispatch Agent work or reconcile a persisted pending operation`、`saved owner execution facts track pending, foreground and confirmed terminal state without leaking private data or growing unchanged feeds`、`save rolls back the main record and observation writes when the observation hook throws` | `tested` |
| CHAT-043 | 观察消费方续读，源 epoch 与游标有效 | `observations` 分页 | 稳定事件 ID、单调游标；重读同一页身份不变，超大 UTF-8 内容按界限标记截断且继续推进 | 错误/缺失 epoch、过期或超前游标显式 gap；无效游标拒绝 | Unit `observations.bun.test.ts` — `oversized UTF-8 feed advances its cursor; bounded snapshot pages reconstruct every byte exactly once`、`wrong/missing epochs and a cursor ahead return explicit gaps without content`、`thirty-day feed retention reports a gap and retains current objects for a snapshot rebuild`；API `observation-scope.bun.test.ts` — `generated feed resumes and replays preserve event identity and reject malformed cursors` | `tested` |
| CHAT-044 | 需要重建共享来源 | `observation-inventory`、`snapshot` | 固定 epoch/范围版本/高水位与对象版本，分页重建原 UTF-8 文本；新事实从高水位后增量读取 | 对象版本变化返回 revision_changed；重启、五分钟到期显式失效，撤回后旧 token 不可读 | Unit `observations.bun.test.ts` — `inventory token pins revisions and high water across edits and new objects; later facts remain incremental`、`oversized UTF-8 feed advances its cursor; bounded snapshot pages reconstruct every byte exactly once`、`reopening SQLite preserves epoch, event IDs and evidence, while inventory tokens expire`、`five-minute inventory expiry is explicit for both inventory and snapshot reads`；参数化 `excluded withdraws prior content, invalidates old tokens, and prevents replay or re-inclusion from reviving it`、`private withdraws prior content, invalidates old tokens, and prevents replay or re-inclusion from reviving it`、`deleted withdraws prior content, invalidates old tokens, and prevents replay or re-inclusion from reviving it`、`disabled withdraws prior content, invalidates old tokens, and prevents replay or re-inclusion from reviving it` | `tested` |
| CHAT-045 | 调用观察、清单与快照的有界查询 | 使用 limit/maxBytes | 每页不超过指定数量及 UTF-8 JSON 字节上限（最大 50 项、32768 字节） | 非整数或越界拒绝，元数据放不下时明确报错 | API `observation-scope.bun.test.ts`（`[CHAT-045]`，三个入口的数量、UTF-8 JSON 字节上限、参数拒绝及元数据下限）；Unit `observations.bun.test.ts` — `oversized UTF-8 feed advances its cursor; bounded snapshot pages reconstruct every byte exactly once` | `tested` |
| CHAT-046 | 已授权会话有 Mind 更新 | `read` | 原对话得到当前范围版本的可选更新，普通读取与 Mind 更新独立 | 未共享、撤回、迟到旧范围回复、超时或畸形响应不展示更新；短时重复读取复用待完成查询或退避后的空更新 | API `observation-scope.bun.test.ts` 验证旧范围回复；Unit `mind-updates.bun.test.ts`（`[CHAT-046]`，覆盖并发复用、请求期限、超时退避和响应校验） | `tested` |
| CHAT-047 | 存在执行用量及上下文快照 | 对话用量栏 | 每 Run 最新用量计一次，上下文按最新快照独立显示，零费用可见 | 活动执行缺少用量标覆盖不完整 | Unit `provider-telemetry.bun.test.ts` — `latest usage is counted once per Run and session totals do not inflate cost`、`Context uses the latest available snapshot independently of cost`、`zero cost remains visible and missing active usage makes coverage partial` | `tested` |
| CHAT-048 | 消息含本地文件路径或编码文件链接 | 打开文件入口 | 保留原路径和行范围，解析有效文件链接 | 非文件导航保持原行为，非法编码、控制字符或非本地文件 authority 拒绝 | Unit `file-links.bun.test.ts` — `file links preserve disk paths and select source lines`、`navigation and invalid links retain their existing behavior`、`encoded local file links round-trip paths and line ranges`、`file links reject foreign authorities, invalid escapes and control characters` | `tested` |
| CHAT-049 | Chat 已在 Web 会话中打开，存在后台更新 | 接收事件、切换会话或重新读取 | 更新指定会话及摘要，不替换较新 revision；当前回复可逐步增长 | Web 发布失败不等同执行失败，重读可核对原事实；晚到更新不污染其他会话 | `Browser` 局部 `../chrona-module-web/integration/chat-recovery.browser-test.ts`（`[JOURNEY-004]`，真实 SSE、并发会话、原 Run 渐进文本和重载后的消息、操作回执一致）；事件丢失和迟到 revision 专项待补 | `implemented` |
| CHAT-050 | 页面切换、重载、中断 | 编辑草稿、自动恢复、发送 | 按下标签立即反馈，正文与编辑目标同步切换，普通和长会话共用最近视图缓存（桌面五个、窄屏两个），已加载且仍打开的后台标签按最近访问顺序保留快照（最多 32 个，按序列化字符估算合计 64 MiB），即使视图已回收也先显示历史再同步，关闭或超限后恢复普通回收，后台按会话和执行序号合并输出，事件触发快照核对，不轮询或标已读，测量补偿不取消贴底，长历史虚拟化后仍可搜索和跳转，同一标签刷新或切回已上翻会话恢复阅读位置并可跳到最新，侧栏正文搜索优先定位最近匹配消息，贴底会话跟随最新，上翻后展开或收起已有记录不提示新消息；每会话保存本地输入、选区方向和输入框滚动位置；长会话发送首帧即恢复贴底并显示本地消息，桌面发送（含队列立即补充）或跳到最新后可继续打字，触屏不主动唤起键盘；距底部不足 24px 继续跟随；输入只更新编辑区，历史消息不随按键重新渲染；新会话首次发送或上传才创建；发送消息或补充指令立即滚到本栏底部并恢复跟随，再次上翻后回执和后续输出不抢位置；普通发送从创建会话起立即显示该份草稿和助手发送状态，确认后无内容时显示准备回复，执行及流式回复保留进度，离开末尾后提供跳回入口，暂停和断线停止动效，等待用户决定或发生错误时撤下加载提示；回执成功后按请求身份合并并清除该份草稿 | 明确失败恢复原草稿，请求未知显示核对原请求，后输入不被清除，已有活动执行可连续发送补充指令 | Browser 局部 `../chrona-module-web/chat-viewport.browser-test.ts` — `Chat preserves viewport, inline renderer, preview and conversation behavior`；`../chrona-module-web/integration/chat-recovery.browser-test.ts`（`[JOURNEY-004]`，首次发送/上传、重载恢复草稿及原发送回执）；完整创建未知与跨重载竞态待补 | `implemented` |
| CHAT-051 | 工作区绑定目录或 Provider | 选择模型/设置工具/切换项目 | 输入区始终显示思考档位和对话操作；弹窗模型选择按可折叠的提供商分组，工具可搜索筛选，设置保存用于下一轮；侧栏独立读取项目，在模型和工具目录返回前即可显示项目，支持项目与历史搜索、置顶、归档 | 目录节点不匹配、远端离线或模型不可用时保留历史和草稿，提示选择或重试 | `Browser` 局部 `../chrona-module-web/integration/chat-recovery.browser-test.ts`（`[JOURNEY-004]`，真实目录、项目创建及复用、目录请求挂起时侧栏仍显示项目、Provider 和模型选择）；工具筛选、键盘、多语言与离线状态待补 | `implemented` |
| CHAT-052 | 执行包含工具调用、结果或交互问题 | 阅读消息轨迹、展开详情、回答 | 每调用 ID 一条轨迹，标题直接显示工具名及单行摘要，生成中逐步更新可安全显示的参数和字符数，展开显示输出或错误，成功的编辑展示工具报告或调用所确认的修改；交互问题显示待决定动作，历史图片可预览 | 缺失结果仍保留调用；工具错误可辨识，内联扩展缺失时保持原显示；未知答复避免重复操作 | Browser 局部 `../chrona-module-web/chat-viewport.browser-test.ts` — `Chat preserves viewport, inline renderer, preview and conversation behavior`；`../chrona-module-web/integration/chat-recovery.browser-test.ts`（`[JOURNEY-004]`，真实 Run 工具轨迹展开、交互问题、原 Run 回复及附件）；完整配对/截断及异常状态待补；流式工具展示的分阶段验证见 §4.3 | `implemented` |
| CHAT-053 | 新会话、加载、失败、执行中/待决定、终态 | 打开和操作真实 Chat 页面 | 五态及主要操作符合第 4.1 节 | 读失败可重试，等待决定与后台执行可区分，终态显示真实结果 | Browser/Manual 待完整五态验收；现有页面实现见 [ui/workbench.tsx](../ui/workbench.tsx) | `implemented` |
| CHAT-054 | 已登记页面，桌面、平板、手机 | 按第 4.2 节在三视口操作 | 主操作可见且控件对齐，手机无横向滚动，侧栏按可用宽度自动收起与恢复，支持临时查看、固定、调宽及折叠状态提示 | 长消息、工具摘要、图片、弹窗、键盘交互及两种语言均保持可用 | Browser 局部 `../chrona-module-web/chat-viewport.browser-test.ts` — `Chat preserves viewport, inline renderer, preview and conversation behavior`；全状态三视口及截图待完整验收 | `implemented` |
| CHAT-055 | 两个独立会话，其中一个存在未知效果或未确认停止 | 在另一会话提交合法的新任务 | 未知占用仅保留原会话，其他会话在内核配额和准入允许时继续推进 | 原会话不能因重复操作突破占用；真实终态释放后可继续其下一轮，跨会话公平及硬预算由内核保证 | `API` `observation-scope.bun.test.ts`（`[CHAT-055]`，未知发送保留原占用、另一会话独立获准、原请求核对和终态后继续）。内核定向断言见 `../Chrona/packages/kernel/src/execution/v3-runtime.bun.test.ts`（独立上下文、队尾进度） | `tested` |
| CHAT-056 | 未授权会话已提交或原请求仍未知 | 后续启用学习、恢复原请求及补充指令 | 原提交身份与范围严格保持，后续新提交可按新范围观察，补充文本保持完整 | 原未授权请求不得因后续同意获得历史授权；已撤回范围不得重新加入旧事实 | Unit `context-admission.bun.test.ts` — `learning disabled by default never transmits submitted text or session to Mind`、`an admitted send binds its scope while running supplements keep their exact text`；参数化 `pending recovery cannot gain admission through later opt-in (initially false)`、`pending recovery cannot gain admission through later opt-in (initially true)`；API `observation-scope.bun.test.ts` — `consent applies only to fresh submissions; no-op and stale mutations leave the feed unchanged` | `tested` |
| CHAT-057 | owner 或已获准的 Agent 查询 Chat 历史 | `list` 传入一个或多个搜索参数 | 对标题、已存用户文本和已归档助手可见文本做大小写不敏感的子串匹配，支持中文；状态任选其一，其他条件同时满足。按更新时间或最后一个有文字的归档回复时间排序，时间相同按会话 ID 升序，返回有界分页 | 搜索不纳入草稿、活动输出或工具内容；无参数仍返回全部摘要，置顶优先。游标绑定有效查询，可变历史不提供快照；无效输入拒绝 | `API` `conversation-list.bun.test.ts`（`[CHAT-057]`，组合筛选、边界、分页、历史列表兼容） | `tested` |
| CHAT-058 | 会话有归档助手回复，或已有历史在升级后首次使用 | 查询列表或读取会话，已选对话在浏览器可见且最新输出进入视口时调用 `mark-read` | 有可见文字的归档回复产生未读，旧历史初始已读；只推进到请求所指的已归档输出，持久化且跨窗口不回退。已读事件刷新多个窗口的摘要，不改变更新时间和顺序 | 活动部分输出、仅工具、空回复、空失败和渠道通知不产生未读。读取、列表和后台核对不改变已读进度；隐藏窗口、弹窗遮挡的对话及滚动范围外输出不自动确认 | `API` `conversation-list.bun.test.ts`（`[CHAT-058]`，旧历史、归档、并发、重开数据库与调用权限）；`Browser` 真实 Web 切换可见状态、滚动、重载和登记的工具路由 | `tested` |
| CHAT-059 | 对话记录包含子代理投影 | 展开子代理并查看详情 | 同一批次的连续子代理聚合；工具开始后即可展开，收到中间输出和子代理进度时更新既有卡片，最终结果覆盖中间输出；详情可切换同批任务，展示状态、任务目标、步骤及 Markdown 摘要 | 待审批优先提示；连续普通工具默认整组展开，结果全部返回、思考或后续工具不触发收起，出现后续非空回答正文或整轮结束才自动收起；手动开合按轮次和工具组独立记忆，优先于自动规则，重新展开保持详情，历史摘要区分过程失败与缺失结果，每项保留状态和原轨迹；仅有对应能力的 Chrona 子代理提供会话和停止操作 | Unit `ui/thread/subagent.bun.test.ts`，三视口浏览器验收 | `tested` |
| CHAT-060 | 当前 Chat 父 Run 获得 `delegate` | 提交子任务，可指定工具子集和执行提供方 | 新后台会话继承原执行目录，默认继承提供方。内核按父 Run 实际工具绑定求交集并继承确认策略。默认深度上限 1，第一层去掉 `chat.delegate` | 缺少可信执行身份、Provider 未声明受限委派能力、子代理尝试再委派、工作节点或项目超出授权时拒绝 | `Integration` `host-agent.integration.test.ts`、`API` `delegation.bun.test.ts` | `tested` |
| CHAT-061 | 父 Run 多次或并发委派 | 调用 `delegate`，或重试同一调用 | 原调用保留同一持久回执。每父 Run 最多 6 个子代理，每父会话同时最多 4 个 | 配额不会因删除历史子会话而退回；改动原请求时拒绝 | `API` `delegation.bun.test.ts` | `tested` |
| CHAT-062 | 存在活动子 Run 或未确认的委派 | 停止原父 Run 或子 Run，或达到执行时限 | 按原身份保存并确认停止，后台恢复级联和超时停止。执行时限默认 300 秒，取值 300 至 1800 秒 | 传输中断后核对原受理结果；未知停止保留占用 | `API` `delegation.bun.test.ts` | `tested` |
| CHAT-063 | 已创建子会话 | 查询列表或历史，或按会话 ID 读取 | 列表和搜索隐藏子会话，按 ID 可独立打开。父 Run 可核对或停止自己的子代理，已绑定 Web 可停止指定子代理 | 父 Run 查询其他任务的子代理时不返回信息 | `API` `delegation.bun.test.ts` | `tested` |
| CHAT-065 | 用户在项目设置开启委派 | 父 Run 使用 `projectId`、`directory`、`nodeId`、`providerId` 或 `model` 指定目标 | 默认继承父节点与实际目录。同一 Provider 默认沿用父模型，切换 Provider 时使用目标默认模型。显式项目可选用其节点上的受限 Provider，项目内目录省略时使用项目根 | 未授权或归档项目、节点与 Provider 冲突、目录越界及不支持受限启动时拒绝。授权只能经用户项目设置修改 | `API` `delegation.bun.test.ts`（`[CHAT-065]`） | `tested` |
| CHAT-064 | 子 Run 等待审批 | 有界同步委派、读取父会话或其执行轨迹 | 返回等待状态和审批句柄，刷新父会话；父侧栏显示等待，步骤和文本有界 | 回调等待与后台执行时限独立，等待用尽可按句柄继续查状态 | `API` `delegation.bun.test.ts` | `tested` |
| CHAT-066 | 当前对话存在后台运行、排队、待审批或刚结束的子代理（含早期轮次异步子代理） | 主代理继续输出、滚动消息流或展开后台任务托盘 | 输入框正上方显示脱离滚动流的单行常驻后台任务托盘，顶部标题栏显示状态胶囊；托盘可向上展开查看实时进度、计时并执行停止、审批或定位到原消息；全部完成后转为可关闭完成提示 | 无活跃或未关闭完成提示时不占位；待审批置顶高亮并外露入口；计时器在终态或卸载时停止 | 详设见 [subagent-display-spec.md](subagent-display-spec.md)；Unit `ui/thread/subagent.bun.test.ts`，Browser `chrona-module-web/chat-viewport.browser-test.ts` | `tested` |
| CHAT-067 | 对话消息流包含单子代理或同轮连续派发的多个子代理 | 观察子代理从执行中、待审批到完成或失败的状态切换 | 同轮连续子代理（即使无 `batchId`）自动成组；运行中与待审批默认展开轻量实时进度与紧凑状态板，耗时实时更新；完成后自动收敛为单行结论，失败保留错误摘要；点击行直接打开详情，无双入口割裂 | 待审批按钮直接暴露在卡片外层；长标题与长进度不撑破窄屏布局 | 详设见 [subagent-display-spec.md](subagent-display-spec.md)；Unit `ui/thread/subagent.bun.test.ts`，Browser `chrona-module-web/chat-viewport.browser-test.ts` | `tested` |
| CHAT-068 | 用户查看子代理详情 | 在桌面端（`>=1024px`）或窄屏（`<1024px`）打开并切换子代理详情 | 桌面端以右侧非遮罩分栏并排展示（左侧主对话保持可滚动与输入），窄屏退化为覆盖 Sheet；支持顶部 Tab 切换同组/对话内后台任务；按「头部操作 → 待审批 → Markdown 摘要 → 按 `callId` 配对的执行轨迹 → 默认折叠的任务目标」展示 | `text` 步骤按 Markdown 渲染；缺失 `callId` 或流式未返回结果时仍安全展示单行工具状态 | 详设见 [subagent-display-spec.md](subagent-display-spec.md)；Unit `ui/thread/subagent.bun.test.ts`，Browser `chrona-module-web/chat-viewport.browser-test.ts` | `tested` |
| CHAT-069 | 用户独立打开子代理会话，或从存在后台子代理的父对话切换至其他对话 | 打开子会话或浏览左侧对话列表 | 独立子会话顶部显示「返回父对话」导航横幅并可一键返回；父对话自身空闲但仍有后台子代理处于 `running`/`waiting` 时，侧边栏父对话行保持对应运行或待审批状态指示 | 父对话已删除或不可访问时给出明确提示；子会话仍在侧栏列表中保持隐藏（遵循 `CHAT-063`） | 详设见 [subagent-display-spec.md](subagent-display-spec.md)；API `delegation.bun.test.ts`，Browser `chrona-module-web/chat-viewport.browser-test.ts` | `tested` |

---
| CHAT-073 | Web 对话输出超过 300 个增量，浏览器在执行中断线 | 重连 SSE 后继续观察 | 离线显示最后确认状态，恢复后补上断线期间的输出并显示完整终态；进行中不拉 Provider 转录 | 已应用增量不产生重复文本；终态获取一次转录 | `Browser` [chat-recovery.browser-test.ts](../../chrona-module-web/integration/chat-recovery.browser-test.ts)（`[CHAT-073]`，三种视口） | `tested` |
| CHAT-074 | 侧栏检索或筛选 | 输入已存正文，选择等待、运行、未读或异常 | 按条件分页并保留来源匹配，切换关键词丢弃旧结果，待答入口可定位问题 | 空结果不展示空项目，浏览结果不改变当前草稿 | Browser `integration/chat-interactions.browser-test.ts`，正文检索、延迟响应和跨标签等待 | `tested` |
| CHAT-075 | 输入框键入单行斜杠命令 | 键盘补全、确认或点选本地操作 | 打开对应界面，未绑定会话或当前不可用的操作显示说明 | 不创建 Run，输入法组词、路径和多行文本不触发，Esc 收起并保留文字 | Browser `integration/chat-interactions.browser-test.ts`、`chat-viewport.browser-test.ts` | `tested` |
| CHAT-076 | 桌面宽度至少 1024px | 新建、切换、固定、排序、关闭和恢复对话标签 | 桌面单栏由活动标签显示会话名，顶部显示项目或工作区。普通入口恢复主栏活动标签，明确新建与指定目标优先。刷新沿用当前窗口的标签，关闭再打开时按本机应用身份恢复标签顺序、固定、预览及选中项，不长期保存草稿正文、配置和阅读位置。切换只挂载一个编辑器。关闭不停止执行或删除对话 | 迟到的创建响应只关联原标签，已关闭标签不抢焦点。窄屏使用原会话抽屉 | Browser `integration/chat-interactions.browser-test.ts`、`chat-viewport.browser-test.ts` | `tested` |
| CHAT-077 | 已登记应用操作 | 在输入框或会话菜单打开弹窗 | 展示来源，用户确认后插入纯文本 | 目标会话不符、应用版本失效或草稿变化时不自动写入，取消不发送 | Browser `integration/chat-interactions.browser-test.ts` | `tested` |
| CHAT-078 | 会话有资源记录或文件链接 | 输入美元符号或词首 @，选择建议 | 只插入上报技能的调用文本或近期文件路径 | 不发起执行，不跨上下文借用记录，不读取文件正文 | Browser `integration/chat-interactions.browser-test.ts`（模拟资源事件） | `tested` |
| CHAT-080 | 活动 Run 支持 commands v1 | 输入 / 或 $，选择提供方命令、模板名或技能 | 目录绑定活动 Run，选择只写草稿，运行中可撤销下轮模型与思考设置 | 任务切换后不沿用旧目录，不自动发送或追加 | Browser `integration/chat-interactions.browser-test.ts` | `tested` |
| CHAT-081 | 普通 Web 对话正在运行 | 排队、编辑、上移、移除、立即补充、暂停或继续纯文本 | 服务端持久保存，正常完成后按版本领取，立即补充绑定当前 Run，拒绝时恢复原项并暂停，原键核对，保留新草稿 | 旧版本拒绝，停止、失败、断线、设置变化或结果不明时暂停后续项 | Unit reconcile.bun.test.ts，Browser integration/chat-recovery.browser-test.ts | tested |
| CHAT-093 | 会话已有 Provider 目录 | 空闲时选择斜杠命令并确认 | 保留来源，交给 Provider 按名执行 | 过期或未知命令不降级发给模型 | integration/chat-interactions.browser-test.ts | 新增 |
| CHAT-095 | 页面执行操作或保存设置 | `execute`、`draft` 指定 `receiptOnly: true` | 仅返回本次操作回执或草稿版本，页面保留已加载消息并用 `read` 刷新窗口。省略参数仍返回原会话视图 | 同 key 仍核对原请求，旧草稿版本仍拒绝，回执不夹带消息、执行轨迹或其他操作 | API `observation-scope.bun.test.ts`（`[CHAT-095]`） | `tested` |
| CHAT-094 | 自动或手动压缩 | 查看进展、摘要、展开历史和单条回复 | 仅收起边界之前的完整轮次 | 失败、取消或边界未知保留原文 | reconcile.bun.test.ts、integration/chat-interactions.browser-test.ts | 新增 |
| CHAT-092 | V1 升级 | 内核离线运行发行材料中的 migrate.ts | 在 `conversations` 私有树内转换并重开 V2，保留附件引用，不写入 `images` 内容树 | 非法库和版本拒绝，原始备份不变 | internal/migrate-chat.test.ts | tested |
| CHAT-091 | 新版私有数据库 | 追加、修改草稿、恢复、查历史及大正文 | SQL 按序号定位，跨重启版本稳定；仅写变更记录 | 事务失败不留半条消息，不自动转换旧库 | storage.bun.test.ts | tested |
| CHAT-090 | 长会话和超大工具结果 | 翻页、回到最新、断线补读 | 按窗口版本补齐变更，精简消息自动按序加载正文与工具轨迹，超大记录自动拼接，加载中保留预览，无手动分段阅读，保留分段复制，失败可重试，缺口可见 | 不传恢复基线，单次超限不关闭实例 | message-window.bun.test.ts、Web/chat-viewport.browser-test.ts | tested |
| CHAT-083 | 手机视口已有多个标签 | 点顶部数量切换、关闭和恢复 | 保留各标签的草稿和任务 | 仅切换不产生执行 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-084 | 桌面已打开多个会话 | 在右侧打开已有会话，左侧发送或停止 | 右侧仍可回答原问题，停止核对绑定左侧原请求 | 缩窄时退出分屏，不停止任务 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-085 | 同节点目录并行或已有归档回复 | 检查目录风险、审查最近一轮并选择转交目标 | 创建可编辑的独立草稿，明确发送后才启动，初始关闭应用工具 | 不传递权限和附件，文件引用不证明变更归属 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-086 | 已选支持 workspace 的目录 | 浏览并引用文件、读取或刷新差异 | 仅插入相对路径，按节点和 Git 基线读取有限差异 | 不传文件内容，不把目录变更当成单次运行成果 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-087 | 选择仓库根目录 | 核对 HEAD 并确认新工作树 | 新目录与原项目同级，新会话记录来源和基线，应用工具默认关闭 | 原请求恢复不重复创建，拒绝旧绑定、未确认和已删除目标 | Unit reconcile.bun.test.ts，Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-088 | 活动 Pi 支持模板预览 | 按名预览、选择插入，或结束后确认命令 | 正文保留参数，可再编辑。原生命令核对目标后走发送路径 | 切换后撤下旧预览，取消不发，不作为运行中补充 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-089 | 收到运行输入通知 | 通过绑定 Web 定位运行和问题 | 仅返回仍待处理的会话和问题标识，打开后定位卡片。普通 Web 会话的异常提醒不带正文，完成提醒可选择开启 | 迟到、跨运行和其他调用方不能代答，旧版回执不重放 | Browser `integration/chat-interactions.browser-test.ts`，Unit `conversation-list.bun.test.ts` | tested |
| CHAT-082 | 会话待答、队列暂停或回执待核对 | 从今天或 Chat 待处理筛选进入会话 | 摘要提供状态，不含排队正文，进入后读取现有请求，正文筛选与待处理求交集 | 其他窗口处理后撤下入口 | Browser integration/chat-interactions.browser-test.ts | tested |
| CHAT-079 | 已有对话内容 | 引用选区、展开编辑、搜索并定位消息、查看执行轮次 | 整轮复制和引用位于正文末尾，可按摘要复制不同的分段，分段复制不独占工具间距。使用同一草稿，按实际记录显示时间、状态与工具数 | 不自动提交，不用工具输出代替回复正文 | Browser `integration/chat-interactions.browser-test.ts` | `tested` |

## 3. 模块级不变量与状态转换

- **CHAT-004 / CHAT-022 / CHAT-033**：创建、发送、渠道请求以原持久 key 核对；已删除会话不因旧请求复活；已知受理、明确拒绝与结果未知分别展示。未知请求保留原 key 和参数，版本或原协议无法核对时保留未知占用，不自动猜测重放。
- **CHAT-020 / CHAT-021 / CHAT-024 / CHAT-026 / CHAT-028**：同会话至多一个已接受的活动执行，`prepared → succeeded/rejected` 或 `unknown/unconfirmed → 已核对状态`。命令成功不等于执行结束；停止请求、确认停止、终态和可用记录分别核对。终态确认且需保留的记录已结算才允许下一轮。单会话阻塞期间独立会话应可继续执行（跨会话队列公平及内核硬配额不由 Chat 保证，需组合验证）。
- **CHAT-027 / CHAT-028 / CHAT-030 / CHAT-049**：晚到回执不覆盖更新的草稿和较新执行；同记录身份仅归档一次；日志保留工具/操作及失败原因，交付不依据模型文本推断激活或验收。
- **CHAT-038～CHAT-046**：持久事实以来源身份、epoch、范围版本、对象版本隔离，撤回即使旧消费游标有效也不得返回被撤回内容。观察读取无执行副作用。
- **关联全局不变量**：[系统不变量](../../Chrona/docs/specs/invariants.md)中的 `INV-001`、`INV-002`、`INV-003`、`INV-010`、`INV-011`、`INV-012`。

---

## 4. UI 与交互预期

### 4.1 必需状态覆盖

| 状态 | 预期可见表现 | 主要操作 / 下一步 | 验证用例 |
| :--- | :--- | :--- | :--- |
| **空态 (Empty)** | 新对话欢迎标题、输入区、可选目录和模型选择，不显示快捷建议；窄屏默认操作与发送按钮同排，会话列表空时可创建 | 输入首条消息、选择目录或模型 | CHAT-050/051/053，Browser 待补空列表与无可用 Provider |
| **加载态 (Loading)** | 显示正在读取对话/模型目录/目录，提交等待有忙碌反馈 | 等待加载，避免重复发送 | CHAT-050/053，Browser 待补延迟与切换 |
| **错误态 (Error)** | 对话读失败、操作失败或节点离线有可见原因 | 重试原读取或恢复连接，保留草稿 | CHAT-049～053，Browser 待补失败及恢复 |
| **等待态 (Waiting)** | 执行中显示活动状态和停止操作；用户问题突出回答入口，未知回执明确待核对 | 补充、回答、请求停止或核对原请求 | CHAT-024～028/050/052/053，Browser 待补全链路等待 |
| **完成态 (Done)** | 显示已完成回复、工具轨迹、可用图片和执行记录，交付有独立回执状态 | 继续对话、打开记录或核对交付 | CHAT-028～030/052/053，Browser 待补终态及错误终态 |

### 4.2 布局与文案检查

- [ ] 随 Web 语言选择展示英文或中文，尽量不暴露内部运行标识；检查模型弹窗、会话/项目侧栏和确认按钮可键盘操作。
- [ ] `1440×900`、`1024×768`、`390×844` 下检查五态、长摘要、图片、输入区、侧栏、模型弹窗及主要操作对齐；手机无横向滚动。`[JOURNEY-004]` 已在这三种视口验证真实注册页的主要操作、模型与目录弹窗、工具轨迹、附件及无横向溢出；全状态、键盘、两种语言及截图待补（CHAT-054）。

[FILES-106] 普通文件链接、工具路径与右侧工作区文件共用 Files 标签；临时位不覆盖固定文件或会话。切换原会话、分栏、全宽、关闭返回不丢失草稿，完整遮挡的会话不标已读。原位图片放大独立于文件导航。

[WEB-070] 各分屏从标题行右端独立打开扩展，默认显示本栏工作区文件树，按可见范围渲染节点，按会话和工作区绑定短期恢复展开及滚动位置，支持刷新、预览和引用路径，未绑定目录时明确提示，窄屏和分屏使用抽屉。子代理详情优先。仅向扩展提供本栏当前对话 ID 和与其匹配的执行上下文 ID，切换目标后不沿用旧统计。

### 2026-12-18 日用隔离验证

Chat 离线测试 169 项、内核集成 12 项通过。Chrome 中 CHAT-082 覆盖另一标签页的待处理入口与今天页接管。CHAT-089 在独立登录的 390×844 触摸视口打开原问题，桌面先提交并延迟请求，手机完成后放行桌面请求，Provider 只收到一次回答。重新打开旧链接没有回答入口。读取失败、其他模块调用和异常暂停提醒另有离线用例。

三视口流式滚动、断线恢复、工具展示、中文组词、分屏、回执丢失与队列回归通过。Remote 的本机 daemon 和模拟 Provider 验证了手机视口保存项目、断线保留草稿和恢复发送。尚未验证实际手机锁屏、系统输入法、独立远端、外部渠道送达和连续工作日使用。

### 2026-12-16 工作台隔离验证

CHAT-074 在独立登录的手机视口读完回复后，桌面未读筛选自动清空。CHAT-084 在左侧上传响应延迟期间，右侧先显示自己的图片，随后核对两侧图片和草稿。CHAT-081 覆盖当前执行立即补充、原键重放、拒绝恢复、未知回执、过期队列和草稿隔离。CHAT-073 三视口断线恢复到 350 词，终态各读取一次转录。CHAT-028 双模式中断保留输出并提供执行记录入口。CHAT-022 区分核对原请求和只读查看。390×844 英文待答场景中，原队列缺少立即补充入口，首版新增操作后移出按钮换行。缩短编辑与移出文案并保留无障碍名称后，CHAT-081 断言三个操作同排且无横向溢出。CHAT-050 的 1440×900 回归发现断线徽标挤压标题，改用独立状态行后通过。以上为隔离 Chromium 和本地测试，不包含实机和外部通知。

### 4.3 流式工具展示测试

适用于 CHAT-028、CHAT-052、CHAT-059。执行前暂停并核对参数预览和字符数变化，确认同一调用在执行后仍只显示一次。区分参数生成中断、执行中断与无结果。写用例前先核对 [Pi 的能力声明](../../chrona-module-pi/registration.ts)。在同一真实 Web 页面流程中，用可暂停的模拟 Provider 分别运行 `liveTranscript=true` 下的 `incrementalOutput=true`（Pi 使用的组合）和 `false`（对照）。两组使用相同正文、调用 ID、参数、结果和时序，按各自协议提供数据。经过实际内核、Chat 和 Web，不能把完整转录直接塞给组件。纯文本断线恢复（CHAT-073）和静态工具卡片测试不能替代这组测试。

还必须覆盖 `remote=true`、`incrementalOutput=true` 的远端路径：首段正文已到达，但工具调用、中间输出和结果仅更新实时转录，不发送 `progress`。按下表逐步放行，不得用模拟进度事件唤醒读取。

| 已提供的输入 | 暂不放行 | 浏览器必须验证 |
| :--- | :--- | :--- |
| 首段正文，工具 A 开始，例如 `read sample.ts` | A 的首份输出 | 正文可见；A 已出现且仅一条，工具名、参数摘要和执行中状态正确；可展开，显示等待输出 |
| A 的中间输出 | A 的结果 | 已展开的 A 显示中间内容，仍在执行；不能新增同一调用的卡片或提前显示最终结果 |
| A 成功、第二段正文、工具 B 开始，例如 `bash build` | B 的结果和整轮结束 | 正文与 A、B 按发生顺序显示；A 已完成，最终内容替换中间内容；B 执行中，两条轨迹各一次。停止操作仍可用，整轮最终回复尚未出现 |
| B 失败，整轮结束 | — | B 明确失败，展开可见错误；A 仍成功，正文和两条调用均未重复 |

前三步必须在同一轮、无刷新、无重连的情况下分别断言后才放行。工具不存在时即使正文持续增长也必须失败。不要把“必须轮询转录”写成验收条件，验证的是用户看到的过程。

对应 [Web 浏览器用例](../../chrona-module-web/integration/chat-recovery.browser-test.ts) `live tools between replies`。在 `chrona-module-web` 运行 `bun run test:browser chat-recovery.browser-test.ts -g 'live tools between replies'`，分别报告两个模式。回归场景：增量模式曾仅显示正文，直到整轮结束才出现工具轨迹。两种模式都必须在执行中显示工具轨迹及其更新。上表是编写与评审要求，不代表已有用例已断言所有细节。

---

### 4.4 基础体验复测

2026-12-14，在隔离浏览器和测试 Provider 上复测，未发布。以下路径均相对 `chrona-module-web`。

- `chat-viewport.browser-test.ts` 覆盖 1440×900、1024×768、390×844，中英文与深浅色。新增组合样例包含五次工具调用、一次失败、两段说明、表格和代码。无扩展时输出页脚无可见空行，相邻工具间隙在 0～12px 之间。十二行表格直接展示，十六行表格预览八行，可用键盘展开。启用测试扩展后收到十二行和两段输出标识。窗口以外的长内容仍可滚动。
- `integration/chat-recovery.browser-test.ts` 阻塞新建和发送回执时，用户消息与发送提示已可见，继续输入不会丢失。单独阻塞首段输出时准备提示和停止按钮可见，减少动态效果时旋转停止，回复完成后提示消失。两次 Enter 的 Trace 分别在操作开始后约 18、19ms 记录到发送提示的 DOM 快照。样本只证明成功显示，不能代替首帧计时或线上延迟分布。
- `live tools between replies` 三组均通过，包括增量、非增量、远程增量且无进度事件。工具等待、中间更新、成功和失败分别核对。整条与分段复制核对剪贴板内容。`integration/chat-interactions.browser-test.ts` 另覆盖三个视口的两种 Markdown 输出、搜索、引用、草稿、十标签、倒序创建和分屏操作。
- 复测发现并修正了侧栏点击高度不足、历史内容展开触发新消息提示、列表未包含活动会话时标题停在加载中。保留 38px 最小会话行高。上翻后真实流式更新仍可跳到最新。内容标识按消息、轮次、序列及输出长度等变化判断，未覆盖无序列的等长文本替换。
- 仍需独立真人无提示任务和实机跨端体验。未对其他产品做同数据实机对照，未据此推断长期体验、生产网速或完成原 07、09、12、13 的实机验收。

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | CHAT-001～CHAT-056 | 初版建立，按 HEAD 和已有工作树静态映射；待执行测试及独立浏览器验收 |
| 2026-12-06 | CHAT-057、CHAT-058 | 增加历史检索、过滤和游标分页，保存按归档回复推进的已读进度。Bun 套件和指定 Chromium 的浏览器检查通过。 |
| 2026-12-14 | CHAT-050、CHAT-076、CHAT-079 | 区分发送与等待，工具间不插入复制行，桌面标题与标签分工，展开旧内容不触发新消息提示。 |
| 2026-12-14 | CHAT-086～088 | 工作区文件、差异、独立工作树，模板预览与命令确认。 |
| 2026-12-14 | CHAT-083～085 | 手机标签、桌面分屏、目录提示和转交草稿。 |
| 2026-12-14 | CHAT-080～082 | 活动执行命令目录、下一轮队列和今天待处理入口。 |
| 2026-12-14 | CHAT-077～079 | 应用命令和会话操作、草稿确认回填、技能与近期链接建议、消息搜索和阅读编辑。 |
| 2026-12-14 | CHAT-076 | 桌面会话标签、独立临时草稿与创建回执。浏览器覆盖倒序创建、关闭后迟到响应、重载光标、固定和拖动排序。 |
| 2026-12-14 | CHAT-016、CHAT-023、CHAT-026、CHAT-074、CHAT-075 | 侧栏检索与筛选，运行中补充和附件受阻提示，停止确认期间保留草稿并禁止补充，内置命令与键盘操作。隔离浏览器验证通过。 |
| 2026-12-10 | CHAT-066～CHAT-069 | 新增子代理与后台任务展示功能清单（[subagent-display-spec.md](subagent-display-spec.md)），规划输入框上方常驻后台任务托盘、顶部锚点、卡片生命周期自适应、桌面端右侧 Inspector 分栏、轨迹配对及子会话返回父对话导航。 |
