# Chat

Chat 是 Chrona 的独立中文对话工作台，管理自己的会话、草稿、图片、工具选择和执行记录。对话通过 Chrona Agent 与已安装的 Provider 执行；界面通过 Web 的标准组件与页面注册机制提供。

使用前需要已配置且可用的对话 Provider，以及已安装并绑定的 Web 应用。Chat 的入口、权限与工具声明见 `module.json`；应用激活时注册 `chat:Workbench` 组件和 `main` 工作区页面。

## 使用

- 在 Chat 页面新建或切换会话。会话支持搜索、重命名、置顶、归档及确认删除。
- 在“工具与设置”中选择对话提供方、应用工具，并在输入区选择下一轮模型和思考强度。新会话默认选择当前可委派的应用工具；每轮最多 100 个，超出时可关闭工具后手动选择。设置变更用于下一轮。
- 输入消息后点击“发送”，或按 `Ctrl / ⌘ + Enter`。支持 PNG、JPEG、GIF、WebP 图片，每张最多 2 MiB、每会话最多 10 张；Provider 需支持图片输入。
- 运行中可以补充指令、回答交互问题或请求停止。请求结果未知时，在“执行详情”中按原请求核对。停止请求与任务观测状态分别保存；停止尚未确认时继续保留占用。
- “新执行上下文”保留 Chat 消息，并让后续执行使用新的 Provider 上下文。“应用交付”按提交回执核对应用状态；提交、批准、激活和浏览器验收分别显示。

会话及操作记录保存在宿主提供的应用私有数据目录内的 `chat.sqlite`，图片保存在应用私有内容目录。浏览器还会保存本机草稿，以便恢复尚未完成保存的输入。应用不使用固定的工作区路径或数据目录。

## 会话历史检索与未读

`chat.list` 是 owner 可用的只读工具，也可在获准的 Agent 执行中调用。工具结果的 `json` 字符串包含会话摘要。`chat.list({})` 保持原来的 `{items}` 和置顶优先、更新时间降序，包含已归档会话。原摘要只在有未读回复时增加 `unread: true`。

传入任意查询参数时，返回 `{items, nextCursor}`。每条摘要包含布尔值 `unread` 和 `lastCompletedReplyAt`（没有时间时为 `null`）。省略筛选项时匹配所有对应取值，多个筛选项取交集。

| 参数 | 取值与行为 |
| --- | --- |
| `query` | 1 至 300 字符，忽略首尾空白并按大小写不敏感的子串匹配。查标题、已存用户文本和已归档助手可见文本，支持中文。不查草稿、活动回复、工具参数、工具结果或错误诊断。 |
| `statuses` | `running`、`waiting`、`error`、`idle` 中 1 至 4 个不重复状态，匹配任一状态。待答优先于运行，运行优先于错误，其余为 `idle`，摘要省略 `runState`。 |
| `unread`、`archived` | 布尔值，分别筛选未读或归档状态。 |
| `projectId`、`providerId` | 1 至 128 字符的精确 ID，分别匹配会话所属项目和已保存设置中的提供方。 |
| `updatedFrom`、`updatedTo` | 会话更新时间的闭区间，可以只传一端。 |
| `completedFrom`、`completedTo` | 最后一个有可见文字的归档助手回复时间的闭区间，可以只传一端。缺少对应时间的会话不匹配区间。 |
| `sortBy`、`direction` | `updatedAt`（默认）或 `lastCompletedReplyAt`，`desc`（默认）或 `asc`。同一时间按会话 ID 升序，无时间时始终排在末尾。显式查询按所选时间排序。 |
| `limit`、`cursor` | `limit` 为 1 至 100 的整数，默认 25。下一页使用上次的 `nextCursor` 并保持筛选和排序，可改变 `limit`。`nextCursor: null` 表示已到末页。 |

时间使用带时区的 ISO 8601，含时、分、秒，可带 1 至 3 位小数秒。例如 `2026-01-01T00:00:00Z` 和 `2026-01-01T08:00:00+08:00`。以下查询查找近期有未读内容的数据库话题。

```json
{"query":"数据库","statuses":["idle","error"],"unread":true,"archived":false,"completedFrom":"2026-01-01T00:00:00Z","sortBy":"lastCompletedReplyAt","direction":"desc","limit":10}
```

分页按上一页最后一项的排序位置继续，每页读取当前历史。如果会话在两页之间变更筛选值或越过排序位置，结果可能漏项或重复。需要重新核对时从第一页开始。

升级前已有的回复初始为已读。之后，归档到历史中且含可见文字的助手回复会产生未读，包括仍保留实际文字的失败执行。活动部分输出、空回复、工具项和渠道通知不计入。完成时间使用该回复在 Chat 归档时保存的消息时间。`chat.read` 返回 `latestCompletedReply`（`{id, at}` 或 `null`）和 `unread`。查询、读取和后台核对均不推进已读进度。

侧栏显示“未读回复”。选中对话且浏览器标签页可见、最新回复的实际文字进入消息视口时，Chat 调用 `chat.mark-read({id, replyId})`。返回的 `json` 包含 `{id, changed, unread}`。确认仅推进到该回复，重试和迟到的旧确认不会回退或清除更新的未读。确认不改变会话更新时间或顺序。

`mark-read` 声明为 owner 可见并设 `agentTool: false`，因此在常规 Agent 用户工具发现中隐藏。已绑定的 Web 可通过 `/api/web/call` 的认证入口和当前 Chat 页面修订版的工具白名单调用它。Chat 接受直接 owner 或已绑定 Web 模块的调用，拒绝带 `executionRunId` 的调用和其他调用方。内核可显式授予工具目标，是否能路由取决于内核准入和调用上下文，Chat 仍会检查实际调用者和执行来源。

## 开发与构建

在本目录运行，使用 Bun 和锁定依赖：

```sh
bun install --frozen-lockfile --ignore-scripts
bunx tsc --noEmit
bun run build
bun run test
```

`bunx tsc --noEmit` 与 `bun run build` 使用共享 `@chrona/web-ui` 与 `@chrona/web-ui/build-page` SDK（开发目录由上层 `node_modules` 提供，Author 导出工作区由 `.chrona/web-ui` 提供），生成 `dist/ui.js` 和 `dist/ui.css`。Chat 在 Web 的 React 树内运行，从宿主 import map 加载共享依赖。`index.ts` 激活时登记页面制品、工具和只读附件入口。重建产物后同步 `chrona-material.json` 的摘要。

主要文件：

| 文件 | 职责 |
| --- | --- |
| `index.ts`、`module.json` | 应用入口、工具合同与 Web 注册 |
| `engine/` | 私有会话存储、操作快照、执行恢复及渠道回执 |
| `observations.ts`、`mind-updates.ts` | 持久观察事件与学习范围、Mind 更新读取 |
| `tool-selection.ts`、`delivery.ts` | 工具发现与选择、交付回执识别 |
| `controller/` | 会话查询、导航、草稿及回执装配 |
| `ui/workbench.tsx`、`ui/sidebar.tsx`、`ui/composer/` | 工作台、侧栏、输入区及 Provider 状态 |
| `ui/thread/` | 消息、工具轨迹、图片、Agent 提问及用量 |
| `ui/dialogs/`、`panels.tsx` | 模型、工具设置、执行记录、Mind 学习范围及交付回执 |
| `ui.css` | 由宿主按页面版本作用域化的样式 |
| `test-support/` | 离线注册测试工具与宿主样式夹具 |

## 项目与工作目录

新对话可选择项目或浏览本机和远端 Pi 的目录。项目保存在 Chat 的 `chat.sqlite`，可以设置默认模型、思考强度和工具。同目录的临时对话会在保存项目时自动归组。删除项目会解除分组，也可同时归档对话。远端节点离线时仍可浏览历史和编辑草稿，连接恢复后可重试发送。

## 验证

| 验证 | 入口 | 依赖 |
| --- | --- | --- |
| 离线套件 | `bun run test` | 本仓库依赖和 `bun run build` 产出的 Web 制品。覆盖会话状态、Agent 准入、回执恢复、Web 注册、Mind 观察、文件链接和 Provider 用量。 |
| Chrona 应用检查 | `module.json` 声明的 `test.ts` | 由 Chrona 应用检查流程提供 `chrona/testing` SDK 进程测试工具。 |
| Chrona 内核集成 | `host-agent.integration.test.ts`，运行命令见下方 | 同级 `../Chrona` checkout、已安装的内核依赖、已生成的 Prisma 客户端和临时 SQLite 数据库。使用离线 Provider 替身。 |
| Chat 与 Mind 组合测试 | `bun test ./integration/chat-mind-updates.bun.test.ts` | 同级 `../chrona-module-mind` checkout 及其依赖。 |
| 浏览器检查 | 在 `../chrona-module-web` 执行 `bun run test:browser chat-viewport.browser-test.ts` | Web、Chat、File Viewer 和 Mermaid 构建产物，以及 Web 仓库的 Playwright 依赖和 Chromium。 |

内核集成测试会在导入数据库模块时初始化数据库。从本目录运行时指定同级 Chrona checkout 的迁移目录，并隔离数据库和配置。

```sh
(
  mkdir -p node_modules/.cache
  test_dir="$(mktemp -d "$PWD/node_modules/.cache/chat-host-test.XXXXXX")"
  trap 'rm -rf "$test_dir"' EXIT
  TMPDIR="$test_dir" \
  CHRONA_CONFIG_DIR="$test_dir/config" \
  DATABASE_URL="file:$test_dir/root-test.db" \
  CHRONA_MIGRATIONS_DIR="$PWD/../Chrona/packages/db/prisma/migrations" \
  bun test ./host-agent.integration.test.ts
)
```

在 `../chrona-module-web` 执行 `bun run test:browser` 会运行 Web 的全部浏览器用例。默认使用 Playwright 配套的 Chromium，缺少配套浏览器时可在 Web 仓库运行 `bun --bun playwright install chromium`。需要使用外部 Chromium 时，运行 `CHRONA_TEST_CHROME=/path/to/chromium bun run test:browser chat-viewport.browser-test.ts`，其中 `CHRONA_TEST_CHROME` 指向 Chromium 可执行文件。

Remote Chat 的浏览器检查在 `../chrona-module-remote` 执行 `bun run test:browser`。Remote 有自己的 Playwright 依赖，同样默认使用 Playwright 配套的 Chromium，也支持用 `CHRONA_TEST_CHROME` 指定 Chromium 可执行文件。

浏览器检查使用真实 Web 宿主加载已登记的 Chat 页面产物，复用宿主鉴权、SSE 和附件路由。Provider 和外部应用使用离线夹具。
