# Chat

Chat is Chrona's standalone conversation workbench with a Chinese interface. It manages conversations, drafts, images, tool selection, and execution records. Conversations run through Chrona Agent and an installed Provider. The interface uses Web's shared components and page registration.

Chat requires a configured, available conversation Provider and an installed, bound Web app. See `module.config.ts` for entry points, permissions, and tools. The repeatable `register` handler publishes the `main` workspace page.

## Working with projects

- Choose a working directory in a draft. On a Provider that advertises workspace inspection, type `@` and choose **Reference workspace file** to browse the selected folder. Selecting a file inserts its quoted relative path. The model receives it only when you send.
- Open **Conversation actions → Review workspace changes** at a Git repository root. The comparison uses HEAD for an ordinary directory and the original commit for an isolated conversation. Untracked files appear in status only. The view is bounded and may include changes from other tasks.
- To start separately, choose **Create isolated worktree**, verify HEAD and confirm. The Provider creates a detached sibling worktree if directory policy permits it. Open the new conversation and choose app tools as needed. It starts with Chrona app tools disabled. Provider tools remain available according to provider settings. Uncommitted edits stay in the original folder. Closing or deleting a conversation leaves its worktree on disk.
- While Pi is running, use **Preview template** on a supported prompt to inspect the current Markdown body. Inserting it keeps placeholders editable. Sending a slash command after the turn ends lets Pi interpret the invocation, including arguments, under the next turn's settings. Extension commands may finish without a model reply.

## Using Chat

- Create or switch conversations on the Chat page. You can search, rename, pin, archive, and delete conversations after confirmation.
- Use Tools and Settings to choose a Provider and app tools. Choose the model and reasoning effort for the next turn in the composer. New conversations select currently delegable app tools by default. Each turn accepts up to 100 tools. If more are available, turn off the default selection and choose tools manually. Changes apply on the next turn.
- Send a message with the Send button or `Ctrl / ⌘ + Enter`. Chat accepts PNG, JPEG, GIF, and WebP images, up to 2 MiB each and 10 per conversation. The Provider must support image input.
- While a run is active, you can add instructions, answer questions, or request a stop. If the request outcome is unknown, check the original request in Execution Details. Stop requests and observed execution state are stored separately. Capacity remains reserved while stopping is unconfirmed.
- New Execution Context keeps Chat messages and starts later runs in a new Provider context. App Delivery checks app status using the submission receipt and shows submission, approval, activation, and browser verification separately.

Chat opens schema-2 `chat.sqlite` inside the `conversations` private tree. The `images` content tree holds attachments. Configure the default Provider and channel tool selection through the module settings in the system configuration. Install a host with `chrona/storage` before upgrading. On approval the kernel runs `migrate.ts` against its private staging copy for schema 1 → 2. The converter verifies records, attachment references and SQLite integrity before activation. Keep both trees and the generation configuration in backups. Allow space for the backup, staging copy and converted database. The migration script shares the kernel’s 15-minute recovery window with preparation. For offline rehearsal see [internal/README.md](internal/README.md).

For new channel conversations, set `channelToolMode: 'selected'` and `channelTools: ['files.read', 'chat.list']` to select only available tools already admitted for delegation. The default mode is `'none'`; the list defaults to `[]`. Use up to 200 distinct `module.tool` strings. When upgrading, replace comma- or newline-separated configuration strings with arrays. The settings view still displays text, but `settings` validation takes an array. Changing the list does not change existing conversations or grant permissions.

Messages are addressed by (conversation, sequence), with durable revisions and a 512-generation change horizon. Reads select a bounded preview window; `read.detailSeq` uses the returned UTF-16 offsets for large bodies, and `transcript-page` with `archive: true` reads locally persisted execution items. Use the provider for a complete transcript if the local capture has gaps. Draft revisions and live output sequences are independent of storage generations. Images go in the app's private content directory. The browser stores drafts locally so you can recover an unfinished save. Chat relies on host-provided paths for workspaces and data.

## Conversation history and unread replies

`chat.list` is a read-only tool available to the owner and to authorized Agent runs. Its `json` string contains conversation summaries. `chat.list({})` returns the original `{items}` shape, including archived conversations, with pinned items first and the rest ordered by descending update time. A summary in this form includes `unread: true` only when it has unread replies.

With any query parameter, the tool returns `{items, nextCursor}`. Every summary includes an `unread` boolean and `lastCompletedReplyAt`, which is `null` when unavailable. Omitted filters match all values, and multiple filters are combined with AND.

| Parameter | Values and behavior |
| --- | --- |
| `query` | 1–300 characters. Trims surrounding whitespace and matches case-insensitive substrings in titles, saved user text, and archived visible assistant text, including Chinese. Drafts, active replies, tool arguments, tool results, and error diagnostics are excluded. |
| `statuses` | 1–4 distinct values from `running`, `waiting`, `error`, and `idle`. Matches any supplied value. Waiting takes precedence over running, then error. Other cases are idle and omit `runState` from the summary. |
| `unread`, `archived` | Booleans that filter by unread or archived state. |
| `projectId`, `providerId` | Exact IDs of 1–128 characters. Match the conversation's project and its saved Provider respectively. |
| `updatedFrom`, `updatedTo` | Inclusive bounds on conversation update time. Either bound can be omitted. |
| `completedFrom`, `completedTo` | Inclusive bounds on the time of the latest archived assistant reply with visible text. Either bound can be omitted. Conversations without a matching timestamp are excluded. |
| `sortBy`, `direction` | `updatedAt` (default) or `lastCompletedReplyAt`, with `desc` (default) or `asc`. Ties use ascending conversation ID and missing timestamps always sort last. Explicit queries use the selected timestamp. |
| `limit`, `cursor` | `limit` is an integer from 1 to 100 and defaults to 25. Use the previous `nextCursor` with the same filters and sort order. You may change `limit`. `nextCursor: null` marks the final page. |

Timestamps use ISO 8601 with a time zone, hours, minutes, and seconds, and optionally 1–3 fractional digits. Examples include `2026-01-01T00:00:00Z` and `2026-01-01T08:00:00+08:00`. This query looks for database conversations with recent unread replies.

```json
{"query":"\u6570\u636e\u5e93","statuses":["idle","error"],"unread":true,"archived":false,"completedFrom":"2026-01-01T00:00:00Z","sortBy":"lastCompletedReplyAt","direction":"desc","limit":10}
```

Each page reads the current history and resumes after the last sort position. If a conversation changes a filter value or moves across that position between requests, it can be skipped or repeated. Restart from the first page for a fresh check.

Replies that existed before the upgrade start as read. Later, archived assistant replies with visible text count as unread, including failed runs that retained visible text. Active partial output, empty replies, tool entries, and channel notifications are excluded. Completion time comes from the message timestamp saved when Chat archived the reply. `chat.read` returns `latestCompletedReply` (`{id, at}` or `null`) and `unread`. Listing, reading, and background reconciliation leave the read position unchanged.

The sidebar shows unread replies. When the selected conversation is visible and the newest reply's text enters the message viewport, Chat calls `chat.mark-read({id, replyId})`. The returned `json` contains `{id, changed, unread}`. Acknowledgment advances only through that reply. Retries and delayed acknowledgments preserve newer unread replies and never move the read position backward. Acknowledgment preserves the conversation's update time and order.

`mark-read` is owner-visible and specifies `agentTool: false` to keep it out of standard Agent tool discovery. The bound Web app can call it through authenticated `/api/web/call` using the current Chat page revision's allowlist. Chat accepts direct owner calls and calls from the bound Web module. It rejects calls with `executionRunId` or from other callers. The kernel can explicitly grant the tool as a target, subject to kernel admission and call context. Chat still checks the actual caller and execution origin.

## Development and build

Run these commands from this directory with Bun and the locked dependencies. For a source checkout, set `CHRONA_PROCESS_HELPER` to the absolute path of the built `chrona-process-guardian` before running tests.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
chrona package prepare . --cache ../build-cache
chrona package build . ../release/chat --cache ../build-cache --web-sdk ../chrona-module-web/sdk/build-page.js
bun run test
```

Type checking and building use the shared `@chrona/web-ui` and `@chrona/web-ui/build-page` SDK. Development checkouts resolve it from the parent `node_modules`, and Author exports use `.chrona/web-ui`. The build generates `dist/ui.js` and `dist/ui.css` in the release directory. Chat runs inside Web's React tree and loads shared dependencies through the host import map. The `register` handler in `index.ts` publishes page artifacts, tools, and read-only attachment routes. The builder generates read-only material digests.

| File | Responsibility |
| --- | --- |
| `index.ts`, `module.config.ts` | App entry point, tool contracts, and Web registration |
| `engine/` | Private conversation storage, operation snapshots, run recovery, and channel receipts |
| `observations.ts`, `mind-updates.ts` | Durable observations, learning scope, and reading Mind updates |
| `tool-selection.ts`, `delivery.ts` | Tool discovery and selection, and delivery receipt recognition |
| `controller/` | Conversation queries, navigation, drafts, and receipt assembly |
| `ui/workbench.tsx`, `ui/sidebar.tsx`, `ui/composer/` | Workbench, sidebar, composer, and Provider status |
| `ui/thread/` | Messages, tool traces, images, Agent questions, and usage |
| `ui/dialogs/`, `panels.tsx` | Models, tool settings, execution history, Mind learning scope, and delivery receipts |
| `ui.css` | Styles scoped by the host to the page revision |
| `test-support/` | Offline registration test helpers and host style fixtures |

## Projects and working directories

In a new conversation, choose a project or browse directories on local and remote Pi hosts. Projects are stored in Chat's `chat.sqlite` and can set a default model, reasoning effort, and tools. Saving a project groups temporary conversations in the same directory. Deleting a project removes the grouping, with an option to archive the conversations too. When a remote node is offline, you can still browse history and edit drafts. Retry sending when it reconnects.

## Verification

| Check | Entry point | Requirements |
| --- | --- | --- |
| Offline suite | `bun run test` | Repository dependencies and Web artifacts from `chrona package build`. Covers conversation state, Agent admission, receipt recovery, Web registration, Mind observations, file links, and Provider usage. |
| Chrona app check | `test.ts` in `module.config.ts` | The Chrona app check supplies the `chrona/testing` SDK process test utilities. |
| Chrona kernel integration | `host-agent.integration.test.ts`, using the command below | Sibling `../Chrona` checkout, installed kernel dependencies, a generated Prisma client, a temporary SQLite database, and built Chat, Notify, QQ and Author packages in `../release/`. Uses an offline Provider fixture. |
| Chat and Mind integration | `bun test ./integration/chat-mind-updates.bun.test.ts` | Sibling `../chrona-module-mind` checkout and its dependencies. |
| Browser checks | `bun run test:browser chat-viewport.browser-test.ts` in `../chrona-module-web` | Web, Chat, Files, and Mermaid build artifacts plus Web's Playwright dependencies and Chromium. |

The kernel integration test initializes the database on import. Run it from this directory with the sibling Chrona checkout's migrations and isolated data and configuration.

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

Run `bun run test:browser` in `../chrona-module-web` to run all Web browser tests. Install Playwright's default Chromium in the Web repository with `bun --bun playwright install chromium`. To use a different Chromium binary, run `CHRONA_TEST_CHROME=/path/to/chromium bun run test:browser chat-viewport.browser-test.ts`.

Run `bun run test:browser` in `../chrona-module-remote` for the Remote Chat checks. Remote has its own Playwright dependencies, defaults to Playwright's Chromium, and also accepts `CHRONA_TEST_CHROME`.

Browser checks use a real Web host to load the registered Chat page artifacts, exercising host authentication, SSE, and attachment routes. Providers and external apps use offline fixtures.
