# Mirror

[![CircleCI](https://circleci.com/gh/defcron/mirror.svg?style=svg)](https://circleci.com/gh/defcron/mirror) [![GitHub Actions CI](https://github.com/defcron/mirror/actions/workflows/ci.yml/badge.svg)](https://github.com/defcron/mirror/actions/workflows/ci.yml) [![Coverage](https://codecov.io/github/defcron/mirror/branch/main/graph/badge.svg)](https://app.codecov.io/github/defcron/mirror) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen)](.nvmrc)

Mirror is a self-hosted ChatGPT client and OpenAI-compatible API. Its web interface serves the official ChatGPT application through a local proxy, so conversations and Custom GPTs use your ChatGPT account without an OpenAI API key or browser automation. Mirror also provides a Playground, conversion tools for four file formats, and a REST/SSE API.

> **Unofficial project:** Mirror relies on ChatGPT's private web protocol, which may change without notice. It is designed for local use. See [PROTOCOL.md](PROTOCOL.md) for implementation details and known limitations.

## Quick start

You need Docker and an active ChatGPT account in your browser.

1. Copy your session token from [ChatGPT's session page](https://chatgpt.com/api/auth/session) while signed in.
2. Configure and start Mirror:

   ```sh
   cp .env.example .env
   # Read Cloudflare's WARP terms, then set WARP_ACCEPT_TOS=yes in .env.
   docker compose up --build
   ```

3. Open [http://127.0.0.1:8799](http://127.0.0.1:8799). Select **Mirror controls** in the ChatGPT sidebar, paste the token, and choose **Save & reload**.

Mirror stores the credential encrypted on the local server and uses it to obtain short-lived access tokens. The controls panel also reports connection and WARP status and links to the Playground, API documentation, and decoder challenges.

### Network requirements

All outbound traffic must use the bundled Cloudflare WARP tunnel. Mirror checks the tunnel before serving requests and periodically while running; it does not fall back to a direct connection. This keeps outbound traffic on a verified egress path and avoids the 10-second request limit of Cloudflare's local-proxy mode. WARP does not provide a fixed IP or resolve account restrictions.

## ChatGPT features

Mirror proxies the official ChatGPT interface rather than rebuilding it. ChatGPT account features such as conversation history, Custom GPTs, branching, editing, regeneration, uploads, generated images, Markdown, and KaTeX remain available through the proxy.

Mirror adds **Decoder challenges** to the controls panel. Create a challenge in LoaF, PngSpeak, gptgif, or gptgif v4, then ask GPT to decode the artifact. You can insert the prompt into the composer, copy it, or download it with the artifact. Optional downloadable kits include one file and prompt per format. After GPT replies, Mirror can check its answer against a temporary server-side key. Keys expire after 24 hours, a server restart, or a session change; Mirror retains at most 64 active challenges and allows 20 generations per minute. See the API docs for the complete challenge routes and limits.

## Playground and conversion API

Open **API tester** in Mirror controls or visit [http://127.0.0.1:8799/mirror/playground](http://127.0.0.1:8799/mirror/playground). The Playground exercises `/v1/chat/completions` and `/v1/responses` without a separate client. Chat mode supports text and file/image attachments; Responses mode currently accepts text only. Conversation history can be continued through Mirror's conversation ID.

The conversion API exposes LoaF, PngSpeak, gptgif, and gptgif v4 under `/api/convert/*`. It accepts JSON with base64 payloads by default, or raw bytes through `raw_in`, `raw_out`, and `raw` query options. The original gptgif format requires a calibrated cluster map to decode. The API reference at `/mirror/api-docs` is generated from the running server and includes current request schemas and responses.

## Project workbench

The Mirror root opens the project overview inside the native ChatGPT page. The left rail link **项目进度** reopens it from chat. The overview shows the daily brief, today’s conversations, yesterday’s unfinished conversations, project progress and the task agenda. Use the native sidebar home or visit `/?view=chat` to open the original ChatGPT home. Choose a native destination in the left navigation to leave the overview. Select **项目进度** again from a Workbench conversation to open the overview. An existing conversation opens its saved Thread. **新建对话** opens the conversation form, where you can choose a mode. The database records a task-to-Thread link in the same transaction as creation. `/mirror/project-board` also supports bookmarked project links.

On a phone, **项目进度** appears beside the sidebar button in the top bar. Tap the same icon again to close the overview and return to the chat.

The project's **本地 Agent 档案** and its notes are stored in Mirror's SQLite database. The existing project prompt and memory settings remain explicit per-turn inputs. Local Agent fields and documents do not enter the outbound chat context.

The project form stores a default conversation mode for future Threads. Existing projects default to Chat after migration. Work uses Mirror's task-oriented Thread view with the existing ChatGPT Web chat transport. This setting does not activate the separate native ChatGPT Work protocol.

Below recent conversation activity, the overview shows filterable task counts and a consolidated task list. **待我处理** shows blocked or review items. **待授权** shows explicit task approval signals. **今天聊过待跟进** compares the newest recorded user message in a linked project Thread with the task's last update, using the browser's local date. It also lists conversations updated today that still need a task link. Mirror reads one page of up to 50 active ChatGPT conversation summaries when the board opens or when the user selects **刷新会话**. A native update and a recorded user message have distinct labels. Each entry links to the original conversation. The shared coordination Thread is excluded.

### Browser sign-in with Google Authenticator

Open **登录安全设置** beside **项目进度** in the Mirror sidebar or its compact header. For the first sign-in, enter the setup key supplied by the server operator, scan the QR code in Google Authenticator, and enter the first six-digit code. Later browser sign-ins require a fresh code. The browser session ends after at most 12 hours or when you sign out. The existing ChatGPT workspace session stays on the server.

Set `MIRROR_WEB_TOTP_ORIGIN` to the exact HTTPS origin used by the browser, for example `https://mirror.example:8802`. When using an HTTPS reverse proxy on the same host, preserve the request's `Host`, forward `X-Forwarded-Proto: https`, and set `MIRROR_TRUST_PROXY` to the proxy's trusted address, such as `127.0.0.1`. Loopback HTTP is available for isolated testing. Include the hostname in `MIRROR_ALLOWED_HOSTS` if it is not loopback.

For initial enrollment, store a random 32-byte base64url key in an owner-readable `0600` file and set `MIRROR_WEB_TOTP_SETUP_FILE` to its absolute path. Share the key privately with the person enrolling the authenticator. After first enrollment the setup key can be removed. The TOTP seed and used counter are encrypted in Mirror's existing SQLite settings. If access to the authenticator is lost, a server operator can stop Mirror, back up SQLite, clear the `web_totp` setting, and provision a new private setup key before restarting. Configured API keys continue to authenticate API requests independently. The browser session does not change any NexusDock or MCP grant.

### Finding tasks and conversations

Use **查找任务或对话** to filter the overview by project name, Task ID, task title, or conversation title. A native conversation link or Workbench Thread link also locates its exact record. The project and task status filters remain active. Conversation matches cover saved Threads and the existing list of up to 50 recent native conversations.

Use **登记任务** on an unlinked conversation to keep it in the project queue. For a native conversation, Mirror verifies its ChatGPT account and Project membership before saving the local Project, Thread, and planned task in one SQLite transaction. It reuses the original conversation and keeps earlier messages. Repeating the registration returns the existing task.

Projects with official NexusDock evidence show official progress in the overview. Their local plans and project conversations remain in the project detail. Use **关联原对话** on a task to choose a project Thread or paste a Mirror or ChatGPT conversation link. For a native link, Mirror checks the account and verifies that its ChatGPT Project matches the task's project binding. Saving keeps the existing task, status, dates, and messages. Use **继续对话** to resume that exact Thread. Official tasks can use this action when they have a linked local planning row.

For a NexusDock task that appears without an original conversation, use **打开任务 → 关联原对话**. Choose a saved conversation or paste its Mirror or ChatGPT link. Mirror verifies the native conversation and derives its project in the same operation that links the official node and Task ID. The resulting task keeps its official progress. **手动分组** is available if the original conversation is unavailable. The shared scheduling Thread can be opened from **打开调度对话** and its coordination-only project is kept out of the project filter.

Expand **任务对话** on a task that already has an original conversation and choose **关联跟进对话** to attach another saved Thread or a native conversation from its verified project. The board keeps the original conversation, formal NexusDock task binding, progress, and deadline. Both conversations contribute to discussion activity for the same task. Opening either link preserves its own conversation history. Repeating the same attachment or registering a follow-up conversation that already identifies a single task reuses the existing record.

Use **自动跟进** for an eligible official task or **全部跟进** for the eligible rows in the current view. **打开调度对话** opens the verified shared Thread with its synchronized history and receipts in the Mirror Workbench. If scheduling is unconfigured, it opens the single verified Thread in the native `Task` Project that has no development task link. Use **在 ChatGPT 使用 NexusDock App** within the Thread to open the native conversation.

Open **工作简报 → 设置简报时间** to choose the brief time and IANA time zone for the signed-in account. `MIRROR_BOARD_DAILY_TIMEZONE` supplies a default schedule of 10:00 for installations with no saved preference. It saves one dated SQLite snapshot per account and time zone, with confirmed completions since midnight, review and approval items, dated tasks due that week, and overdue work. Current Agent handoffs and unresolved dispatch receipts enter the brief with their verified coordination links when available. If Mirror starts after the scheduled time, it generates that day's snapshot after startup. The brief uses stored evidence. **今天的对话** and **昨天待续** use the brief time zone (or the browser time zone before configuration) and combine the saved Threads with up to 50 recently active native chats. A conversation with a linked open task shows its task status. Unlinked conversations are marked **待关联任务**. Use **更新对话** to refresh the native summary.

Repository settings store the repository, target branch and an observed local commit. Use **核对 GitHub** to read the real remote SHA. For public repositories Mirror reads the HTTPS Git ref without credentials. For selected private repositories an operator can separately set `MIRROR_BOARD_GITHUB_REPOSITORIES` (comma-separated `owner/repo` allowlist) and `MIRROR_BOARD_GITHUB_TOKEN` (read-only credential). An unverified or inaccessible branch stays unknown. The dashboard does not push an update when checking a branch.

An operator can also supply `MIRROR_BOARD_GITHUB_EVIDENCE_FILE`, a JSON array of `{ repository, branch, sha, observedAt }` records. When the public ref is unavailable, Mirror shows that approved observation with its original time.

To include verified NexusDock observations, `MIRROR_BOARD_NEXUS_EVIDENCE_FILE` can point to an operator-owned JSON array of `{ accountId, projectId, tasks }`. Each projected task contains `id`, `title`, `status`, `completedSteps`, `totalSteps`, `review`, and `observedAt`. An optional `localTaskId` links the observation to a planning row in that project. The linked row contributes its deadline and existing Thread to the official task and other planning rows remain visible. Observations retain their original timestamp. The dashboard can serve this view on a proxy origin without enabling local folder reads, privileged MCP credentials, or automatic dispatch.

The same file accepts a scoped entry `{ accountId, projectId: null, sources }` collected through authorized NexusDock task reads. Each source contains `{ nodeId, name, state, observedAt, limitReached, tasks }`; the supported states are `read`, `offline`, and `unavailable`. The dashboard displays the collection time, coverage, and any recent-list limit. An unassigned blocker appears under **待我处理** and the next 10:00 brief. Use **归入项目** to attach an exact node and Task ID to an existing project, optionally choosing a matching plan row. Mirror saves the association in SQLite and offers **关联原对话** on the resulting task. An imported snapshot alone gives no authority to schedule or dispatch the task.

Set `MIRROR_BOARD_NEXUS_INVENTORY_CONFIG_FILE` to a `0600` JSON file with `{ accountId, url, oauthSessionFile, nodes, intervalMinutes }` to refresh the existing snapshot automatically. An independently scoped MCP `token` can be used in place of `oauthSessionFile`. `url` is the authorized HTTPS `/mcp` endpoint. `nodes` lists the permitted `{ nodeId, name }` pairs. `intervalMinutes` is `60` by default or `120`. Ensure `MIRROR_BOARD_NEXUS_EVIDENCE_FILE` points to a `0600` file in an owner-writable directory. Start with an existing snapshot or `[]`.

Each refresh shares one MCP session, reads the recent Task list per device, and supplements capped lists with active and blocked Tasks. Compatible NexusDock Core releases add a Watchdog observation to the same authorized Task read. Mirror uses it only when the observed node, Task ID, and checkpoint version match. The board shows stalled or offline as monitoring evidence and preserves the official Task progress. It updates exact node and Task references, preserves unread or older observations with their original task timestamps, and writes the snapshot atomically. The open board reads the refreshed snapshot without starting a ChatGPT turn. Record milestones and evidence on the original AgentDock Task when updating project documents. The board uses the Task checkpoint and Final Review for progress and completion.

### Live NexusDock tasks and scheduled board follow

Set `MIRROR_BOARD_NEXUS_CONFIG_FILE` to a `0600` file holding the authorized HTTPS NexusDock MCP `url`, server-only `token`, verified Mirror `accountId`, and an explicit `targets` array. Each target is `{ projectId, nodeId, taskId, nexusProject?, threadId?, localTaskId? }`, where `projectId` is the local Mirror project UUID. Optional Thread and planning-row references belong to that project. Targets without `nexusProject` provide read-only progress. Automatic follow requires a configured project confirmed by the official Task record. The MCP client calls `task_manage/get` for those IDs. The service polls once a minute. A failed call keeps the last verified observation and pauses that task's eligibility.

For a named, already approved NexusDock OAuth connection, use an absolute `oauthSessionFile` in place of `token`. Keep the `0600` file in a directory writable only by its owner. It contains `{ url, accountId, clientId, accessToken, refreshToken, expiresAt }`, with `expiresAt` in Unix milliseconds. The file's account and HTTPS `/mcp` URL must match the task configuration. Mirror exchanges expiring credentials only with that origin and retains a marker after an uncertain exchange. Supply a fresh, approved credential pair if the authorization is revoked or exchange outcome cannot be established. The OAuth connection uses the same scoped, read-only Task calls as the fixed credential.

To prepare a new connection, set an absolute `MIRROR_BOARD_NEXUS_ENROLLMENT_FILE` in a private directory on the Mirror host and use the instance's existing `MIRROR_DATA_DIR`. After building, run `node scripts/nexus-board-enroll.mjs <NexusDock HTTPS origin> <Mirror HTTPS origin>`. The operator opens the returned authorization URL and approves in NexusDock. The callback binds to the unchanged Mirror session and stores a new `oauth-session.json` beside the enrollment file. Use that file for `oauthSessionFile` after confirming the intended device scope in NexusDock. An enrollment leaves task and workspace bindings unchanged.

If NexusDock requires device access after OAuth consent, run `node scripts/nexus-board-enroll.mjs --device-access` under the same Mirror service environment. This prints a private Mirror page address valid for 30 minutes. Generate a single-use link in NexusDock Security, select the intended devices, and enter the full link on the Mirror page. Mirror redeems it only for the enrolled connection. Rerun the same command to replace an expired page that was never submitted. Check the connection in NexusDock before replacing a page where a device link has already been submitted.

For device-authorized task reads, stage `task-sync.awaiting-device.json` alongside the configured `task-sync.json` and the enrolled OAuth session. Use the existing task-sync format with `oauthSessionFile` and the exact targets to read, leaving `nexusProject` unset. The board and next daily brief mark the known tasks that need device approval or OAuth reconnection. When NexusDock accepts the device link, Mirror records consent for those settings, that OAuth client, and the current Mirror session. The polling loop verifies each specified task before the board reports a live connection. Removing the staged settings or changing their targets requires fresh consent. Scheduled continuation uses the separate explicit project and Follow configuration.

If NexusDock explicitly rejects a configured task read for device scope or connection authorization, the task returns to the approval queue with the applicable reason. Mirror keeps the last verified progress. A successful scoped read clears the notice. Review the selected devices in NexusDock Security if the returned permission is insufficient.

After a whole shared turn is verified as read-only, the same eligible checkpoints can be checked again at the next configured interval. Mirror verifies the complete conversation branch and every paired tool response. A paired `session_observe` call in `status` mode for an exact session on a Task's verified node counts as a read. Each Task still needs its own query receipt. A missing session after restart leaves executor state unknown. A turn with an execution or unknown tool action does not release the same checkpoint for another automatic attempt.

After building, run `node --test apps/server/tests/workbench-board-follow-integration.test.mjs` to exercise the board's scheduler and SQLite with test transports. The fixture selects two tasks in separate projects, verifies the shared turn and both receipts, exercises another check after a read-only turn, and checks that completion follows official Final Review after reopening the app.

For a legacy proxy instance with an approved workspace and an unassigned local board, first take a SQLite backup. Run `node scripts/nexus-board-enroll.mjs --bind-workspace --offline` against the staged private data directory before starting that instance. It verifies the same signed ChatGPT workspace, all existing upstream conversations, and native Project membership. The SQLite transaction preserves the active session, local Project and Thread IDs, messages, and transcript mappings. Review the separately configured historical NexusDock evidence scope when promoting a migrated directory.

Set `MIRROR_BOARD_FOLLOW_CONFIG_FILE` to a separate `0600` file with `{ accountId, projectId, conversationId, intervalSeconds }`. Here `projectId` is the verified native ChatGPT Project ID, and `conversationId` is its existing Workbench-bound upstream conversation. The interval defaults to one hour and is at least one minute. Tick and receipt handling run inside Mirror. Eligible checkpoints must be opted in, still active, recently read from NexusDock, and unchanged for at least the interval. Single-task and batch selection use the same checks. Before sending, Mirror rechecks each task against the projects used when the batch was selected. The shared turn must check the existing executor or Workflow with NexusDock, and leave work alone if the executor is running or its state cannot be verified. Up to six tasks go in one turn. SQLite records the batch and per-task tool receipts. An uncertain submission pauses further batches until reconciled. Final Review comes from separate official Task reads.

Keep a single shared Thread in the native `Task` Project for scheduled follow. Each turn sends one explicit NexusDock App selection and a batch of official project, node, Task, and Step references. NexusDock resolves project context, Recall and Workflow under the permissions of the individual Task. Its checkpoints and Final Review determine which work remains. Mirror retains the Thread mapping, opt-ins and per-task receipts.

The shared turn returns a JSON `tasks` array with one report per Task. Mirror shows an Agent-reported outcome only when its project, node, Task and Step match the batch, a paired official Task query exists for that turn, and the same checkpoint is still current. Reports that need human attention link to the coordination Thread. Official progress, device authorization and Final Review continue to come from NexusDock evidence.

After **同步 ChatGPT 消息** in the shared Thread, **原生查询回执** on a task row shows the latest saved App response matched to that exact node and Task ID. The link opens the source conversation. Synchronization can also fill in the node, Task, and action on an older receipt when the verified call and response IDs still match.

**可交给 Agent** uses the same task evidence and checkpoint checks as the scheduler. A task row shows the current restriction when the evidence, project, or execution step needs verification, or when the shared Thread or a pending receipt pauses scheduling. An existing opt-in can still be turned off during a pause.

Use **核对回执** when dispatch is uncertain or a finished turn is missing a task receipt. Mirror uses the original upstream user message ID to find that turn in the verified shared conversation. It lifts the hold only when each task has its own matched NexusDock tool response, or when the durable record confirms that no request was sent. The check does not start another turn. A task query receipt proves the query; official task completion still comes from NexusDock Final Review.

A busy shared conversation or a verified rejection before sending can leave a durable unsent receipt. Mirror retains that receipt and may reconsider the same checkpoint at the next configured interval if it remains enabled, fresh, and eligible. The next attempt uses the same verified conversation and a separate batch receipt. Completed or uncertain attempts hold their checkpoint until the official evidence changes or the pending receipt is reconciled.

Keep using the verified `conversationId` while the conversation accepts new turns. If ChatGPT explicitly reports that the conversation reached its maximum length, reconcile the last submission and bind a verified replacement Thread in the same Project before changing the operator's `conversationId`. The next sweep selects outstanding checkpoints by their official IDs. Rotation is operator-managed in this version. Native ChatGPT Scheduled is a possible trigger after a real run has proved that it can use the NexusDock App with the intended Project and conversation. Choose one scheduler for the same group of Tasks.

An existing ChatGPT App grant does not authorize Mirror's server credential. Use a separately approved NexusDock connection for the configured nodes. Raw connection secrets stay in server configuration.

Open `/mirror/workbench` or follow the **项目工作台** link in the Playground. Set up the ChatGPT connection in the Playground. Create a project, choose its default model, and create a Thread. Each Thread keeps its own Mirror conversation and can be reopened from the sidebar or its URL. Changes to the default model apply to new Threads. The local SQLite database holds the project, Thread binding, and conversation history.

Project memory and instructions are editable in project settings. To use a local folder, run on a dedicated private origin in workbench-only mode and set `MIRROR_WORKBENCH_ROOT` to an absolute directory owned by a trusted operator. Bind a project to an existing subdirectory by its relative path. The workbench reads the optional UTF-8 `AGENTS.md` and `MEMORY.md` files (up to 16 KiB each) when you select **发送项目上下文** for a turn. This sends the selected context as part of the user message to the configured ChatGPT account. Earlier context can still be present in the upstream conversation. Folder contents and project memory are for trusted project participants.

To link an existing ChatGPT Project, open the Workbench project settings and enter its `g-p-…` ID. Each Thread keeps its own ChatGPT conversation ID. Mirror checks which Project owns the conversation before sending or synchronizing. If ChatGPT initialization does not return a verifiable empty conversation, open the native Project, start a chat there, and enter the chat’s ID under **验证并关联**. A legacy Thread keeps its original conversation. Move that chat in ChatGPT and select **同步 ChatGPT 消息** to verify the move. Once verified, the chat link includes the Project path.

Native Project files, instructions, and memory are managed in ChatGPT. The Workbench model setting applies to future Threads. Its folder, instructions, and saved memory follow the per-turn **发送项目上下文** selection. **仅在 ChatGPT 确认项目专属记忆时使用** blocks sending and syncing when Mirror cannot verify project-only memory. Check the current policy in ChatGPT Project settings if the Workbench reports that the mode is unknown. Create Projects, move eligible chats, and change native memory in the [ChatGPT Projects interface](https://help.openai.com/en/articles/10169521-projects-in-chatgpt).

For scheduled continuation from NexusDock, a workbench-only server can read a dedicated bearer from the `0600` regular file at `MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE` on startup. `POST /api/workbench/follows/resume` admits one existing, verified Project Thread for the active account and responds with an `in_progress` receipt while the model turn runs. Send the same scope and `status_only: true` to read the result. A model turn marked `completed` can still require AgentDock Final Review. An optional `nexus_tool_verified` flag records whether Mirror found a paired native `agentdock_context` or `task_manage` call and response for that turn. An `uncertain` receipt may follow an upstream error or interrupted runner and prevents another send with that key. The scheduler sends its fixed Task-step request without Mirror’s folder, instructions, or memory context.

For shared scheduling, select a verified Thread in the dedicated ChatGPT `Task` Project. In the same request, supply `tasks` instead of the four single-task fields. Include one to six objects with `nexus_project`, `node_id`, `task_id`, and `step_id`. Mirror submits the list in one NexusDock turn in the supplied `conversation_id`. Keep the same batch key and task membership when checking its receipt. Each Task keeps its official checkpoint and Final Review in NexusDock. The shared prompt passes task references only and asks for status, checkpoints, and evidence references. AgentDock loads authorized project context inside each task’s own workspace.

To explicitly schedule a model-assisted inspection, send `mode: "inspect"` to the same authenticated Follow endpoint with the verified `project_id`, `conversation_id`, idempotency key, and a list of exact `{ node_id, task_id }` pairs. An inspection uses the shared Thread and requests only task reads. It returns `completed` with `reason: "verified_read_only"` only after Mirror verifies the whole turn and a separate read receipt for every task. Inspect and resume requests cannot reuse each other's keys. Routine task inventory continues to use direct NexusDock reads.

For the regular Mirror UI, run NexusDock Core and Mirror on the same host. Set `MIRROR_WORKBENCH_FOLLOW_PORT` and `MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE` for Mirror. Point Core's `NEXUS_PROJECT_FOLLOW_MIRROR_ORIGIN` to `http://127.0.0.1:<port>` with the matching service credential. This listener serves the authenticated Follow route on loopback. The usual Mirror address continues to serve the board and original conversations. Leave Mirror's own Follow timer unconfigured when Core owns scheduling. The board displays stored Core batch receipts for its registered, verified official Tasks. The official Task and Final Review supply the task status.

In Core mode, the board reads and writes its checkbox selection through the Core MCP tool `project_follow_selection`. Set Core's `NEXUS_PROJECT_FOLLOW_OPERATOR_ID` to the exact named connection or OAuth grant used by the Mirror server. That connection needs Nexus shared access and permission for each selected node. Register each Task's original project conversation and status follow in Core first. The board uses the verified shared Task Thread to confirm where Core will dispatch. A batch of checkboxes updates Core in one transaction and can be unchecked even if the shared Thread later needs verification. Checking a task saves consent. The separately configured schedule invokes `project_follow_batch` to process it.

If a Core inspection finds an opted-in active step whose official progress has stalled, **待我处理** and the daily brief show **执行器待核实** while the same Task revision remains current. The Task keeps its official progress and original conversation link.

On a workbench-only server, setting up a session can establish its workspace identity from the ChatGPT-verified workspace and owner. Renewed credentials must match that workspace. Projects and Threads created under that identity stay with the same workspace on sign-in. Earlier unassigned local records retain their original scope until you explicitly restore them. To restore old Workbench Threads, first move the intended chats into the native ChatGPT Project. In the Workbench project overview, open **恢复原有 Thread** and enter the original Conversation IDs. Mirror verifies the Project and the saved conversation branch before restoring the whole selection. Each Thread retains its original identifier, messages, configured model, and continuation point. Existing file attachments require separate ownership verification.

Mirror records ownership of scheduled preparation before the model turn. If preparation expires after a process restart, a receipt check can release that worker so the next authorized sweep can resume using the same receipt. A durable send marker makes a possibly submitted turn uncertain until the receipt can be confirmed. An offline restore treats interrupted preparation conservatively because the backup can predate a send.

Scheduled continuation requires an existing verified local account bound to the Thread. When ChatGPT returns only a profile user ID, Mirror may revalidate that existing owner from the workspace claims in the same credential accepted by ChatGPT. Legacy Threads with only a default local owner remain ineligible for scheduled continuation.

For example, from a source checkout on Node.js 24:

```sh
MIRROR_WORKBENCH_ONLY=1 MIRROR_WORKBENCH_ROOT=/absolute/path/to/projects PORT=18802 npm start
```

Visit `http://127.0.0.1:18802/mirror/workbench`. Workbench-only mode disables the ChatGPT browser proxy on this origin while keeping Mirror's existing server-side chat adapter. Keep it on a private, access-controlled listener. Enable the folder and NexusDock options only on a dedicated origin that has never served the ChatGPT proxy.

In workbench-only mode, select **本轮使用 NexusDock App** to request the installed native App for one turn. The selection resets after sending. Ordinary turns treat a handwritten NexusDock mention or native App URL as text. A receipt appears only after Mirror can match the upstream call and response. If it is delayed, use **同步 ChatGPT 消息** to read it again.

Send a message to bind a Thread to a ChatGPT conversation. The **在 ChatGPT 使用 NexusDock App** link then opens that conversation. Select **@NexusDock** in the ChatGPT composer for each turn that should use the native App. Once ChatGPT finishes, select **同步 ChatGPT 消息** in the workbench to import messages from the same branch and continue from the updated conversation. The workbench keeps the existing Thread if the remote branch differs or the latest reply has yet to finish. When a completed, synchronized turn contains a recognized NexusDock device-status tool call and its paired upstream tool response, the workbench saves and displays its receipt with that reply. An ordinary ChatGPT response alone cannot produce a receipt.

To enable the separate **查询 NexusDock** action, configure the URL and bearer for an independently authorized NexusDock MCP connection. This opt-in action calls only `agentdock_context` and displays device names and online status. It requires the NexusDock connection to have read access and complete any required step-up authorization. The bearer stays on the server. Device actions and Supervisor scheduling remain with NexusDock.

## OpenAI-compatible API

Set an OpenAI SDK's base URL to `http://127.0.0.1:8799/v1`. For example:

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8799/v1",
    api_key="your-mirror-api-key",
)

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello"}],
    stream=True,
)
for chunk in response:
    print(chunk.choices[0].delta.content or "", end="")
```

Mirror provides `GET /v1/models` and `POST /v1/chat/completions` (streaming and non-streaming). The supported request fields and known differences from OpenAI are documented in [COMPATIBILITY.md](COMPATIBILITY.md). Mirror does not call `api.openai.com`; `OPENAI_API_KEY`, when set, is accepted as an inbound Mirror API key.

Programmatic clients must set `MIRROR_API_KEY`, `MIRROR_API_KEYS`, or `OPENAI_API_KEY`. Browser navigation to Mirror's root or Playground establishes a same-origin control cookie for the browser UI. API keys do not replace the ChatGPT session token.

Generate a random API key with:

```sh
npm run gen-api-key
```

Set the printed value in `.env` as `MIRROR_API_KEY`. The command does not modify `.env` automatically.

## Run without Docker

For development, use Node.js 24:

```sh
nvm use
npm ci
npm run dev
```

This starts the server on `127.0.0.1:8787` and the web development server on port `5173`. A direct `npm start` runs the production server on `HOST:PORT` (defaults `127.0.0.1:8787`) and still requires a working WARP tunnel.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `WARP_ACCEPT_TOS` | unset | Set to `yes` after reviewing Cloudflare's WARP terms. Required for startup. |
| `MIRROR_PORT` | `8799` | Host port for Docker Compose. |
| `HOST` | `127.0.0.1` | Bind address for a direct, non-Compose run. |
| `PORT` | `8787` | Port for a direct, non-Compose run. |
| `MIRROR_WEB_ORIGIN` | `http://localhost:5173` | Web origin used for development CORS. |
| `MIRROR_DATA_DIR` | `.data` | Directory for the SQLite database and generated encryption key. |
| `MIRROR_WORKBENCH_ONLY` | unset | Set to `1` on a dedicated origin to serve the local workbench without proxying the ChatGPT frontend. |
| `MIRROR_WORKBENCH_ROOT` | unset | Absolute directory containing trusted project folders. Requires workbench-only mode. |
| `MIRROR_NEXUSDOCK_MCP_URL` | unset | HTTPS MCP endpoint for the optional read-only NexusDock action in workbench-only mode. |
| `MIRROR_NEXUSDOCK_MCP_TOKEN` | unset | Server-side bearer of the independently authorized NexusDock MCP connection. |
| `MIRROR_STORE_KEY` | generated | Optional 32-byte key (base64 or hex) for encrypting credentials at rest. |
| `MIRROR_API_KEY` | unset | Inbound API key for programmatic access. |
| `MIRROR_API_KEYS` | unset | Comma-separated set of accepted inbound API keys. |
| `OPENAI_API_KEY` | unset | Additional inbound API key; not an OpenAI service credential. |

Compose uses `MIRROR_PORT`; direct runs use `HOST` and `PORT`. These settings are independent.

## Security and data

Mirror binds to loopback by default and rejects non-loopback hosts. It is not designed for remote or multi-user deployment. A remote deployment would require additional authentication, TLS, CSRF defenses, and a security review.

Session and minted access tokens are encrypted at rest with AES-256-GCM in `.data/mirror.db` by default. Mirror creates `.data/master.key` with owner-only permissions, or you can provide `MIRROR_STORE_KEY`. Conversation text, instructions, and events are stored locally without encryption. Request logs redact common credential headers, but should still be treated as sensitive.

Backups may contain plaintext conversations and instructions, encrypted credentials, and the generated master key. Protect the complete backup and retain a supplied `MIRROR_STORE_KEY` separately. Example maintenance commands:

```sh
npm run storage -- backup /absolute/path/to/backup
# Stop Mirror before restoring or pruning.
MIRROR_DATA_DIR=/absolute/path/to/new-data npm run storage -- restore /absolute/path/to/backup --offline
npm run storage -- prune 90 --offline
```

Restore does not overwrite an existing database. Pruning deletes local conversations older than the selected age; it does not affect ChatGPT history or revoke credentials. See [RELEASE-RECOVERY.md](RELEASE-RECOVERY.md) for schema compatibility and restore procedures.

## Development and tests

```sh
npm run typecheck
npm test
npm run coverage
npm run build
npm run test:e2e
npm run manifest -- --check
```

`npm run coverage` requires 100% statements, branches, functions, and lines in every application source file and writes `coverage/lcov.info`. GitHub Actions uploads that report to Codecov after the coverage gate passes; the badge above displays the measured line coverage from the uploaded test report. To enable uploads, connect the public repository to Codecov and add its repository upload token as the `CODECOV_TOKEN` GitHub Actions secret. Public open-source projects can use Codecov's free plan. Tests use isolated storage and synthetic upstream responses; they do not validate compatibility with a live ChatGPT account. Browser smoke tests run separately through Playwright. Every test must be inside a named `test.describe(...)` suite; `npm run test:suites` checks this rule.

Regenerate `SHA256-MANIFEST.json` after changing tracked source or configuration:

```sh
npm run manifest
```

## API overview

Mirror provides local control routes, conversion routes, decoder-challenge routes, and the OpenAI-compatible API. The generated OpenAPI document is available at `/mirror/openapi` (JSON) and `/mirror/openapi?format=yaml` (YAML); browse it at `/mirror/api-docs`.

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Health, configuration, and egress status |
| `POST /api/session` | Verify and save a ChatGPT session token |
| `GET` / `DELETE /api/session` | Inspect or remove the saved session |
| `/api/conversations/*` | Create, list, load, branch, stop, and delete conversations |
| `POST /api/files` | Upload an attachment |
| `/api/convert/*` | Encode, decode, verify, and calibrate supported formats |
| `/api/decoder-challenges/*` | Generate and check decoder challenges and downloadable kits |
| `GET /v1/models` | List available models in OpenAI-compatible form |
| `POST /v1/chat/completions` | Create streaming or non-streaming completions |

## Project notes

- [PROTOCOL.md](PROTOCOL.md): ChatGPT protocol implementation, known gaps, and open questions.
- [COMPATIBILITY.md](COMPATIBILITY.md): OpenAI API compatibility details.
- [TODO.md](TODO.md): issue-level project backlog.
- [NEXT-STEPS.md](NEXT-STEPS.md): repository audit roadmap.

## Support development

[GitHub Sponsors](https://github.com/sponsors/defcron) supports Mirror maintenance,
compatibility testing, and documentation.
