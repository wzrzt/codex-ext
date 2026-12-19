# Codex Ext

`Codex Ext` is a workspace-aware session manager for the official OpenAI Codex
VS Code extension. It adds a dedicated **Codex Ext** icon to the left Activity
Bar and keeps your Codex conversations organized without replacing the
official Codex editor.

[中文说明](#中文说明) · [Report an issue](https://github.com/wzrzt/codex-ext/issues)

## Highlights

- **Workspace-aware sessions** — switch between the current workspace and all
  sessions on the current workspace host. The selected scope also applies to
  archived sessions.
- **Account & Usage** — show the signed-in account, plan, available Codex
  allowance windows, reset times and last update. Sessions load independently.
- **Fast sidebar** — filter titles as you type, see relative activity times,
  pin important sessions, sort by recent use, and filter by status. Folding is
  remembered per workspace.
- **Practical session management** — search, rename, group, archive, restore,
  and drag conversations between groups or into Archived.
- **No empty conversations** — **New session** opens an official Codex draft.
  The first message creates a conversation. Workspace membership comes
  from Codex metadata. Draft order is never used to guess a conversation ID.
- **Native Codex experience** — clicking a session opens the official Codex
  conversation editor; Codex Ext does not implement or proxy the chat UI.
- **Localized sidebar** — English and Simplified Chinese follow VS Code's
  display language.

## Install

1. In VS Code, open the Extensions view (`⇧⌘X` on macOS).
2. Search for **Codex Ext** and install the extension published by **wzrzt**.
3. Install and enable the official **OpenAI Codex** extension.
4. Reload VS Code if prompted, then choose the **Codex Ext** icon in the left
   Activity Bar.

You can also install it from a terminal:

```bash
code --install-extension wzrzt.codex-ext
```

## Requirements

- VS Code 1.96 or newer
- [OpenAI Codex](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt)
  (`openai.chatgpt`) for opening and managing native Codex conversations.

### Remote SSH / Dev Containers

When using Remote SSH or Dev Containers, Codex Ext runs with the workspace so
the session list and session actions operate on that remote machine. Its
automatically installed **Codex Ext Local Bridge** runs locally and reads the
signed-in account and allowance from your local Codex installation. The two
parts communicate through a VS Code command, so the remote session list and
local account usage stay independent and correct.

The extension opens sessions in the leftmost existing editor group through the
official Codex conversation editor.

It reads the workspace host’s Codex thread state to retain the same user-facing
titles, workspace associations, and archive state as Codex. If that state is
unavailable, it falls back to `session_index.jsonl`. SQLite is read-only.
Codex Ext looks for sqlite3 on the workspace host, including absolute PATH
entries. JSONL discovery reads the first metadata record (up to 1 MiB)
with at most six streams and caches metadata in memory. Archive discovery
recognizes .jsonl and .jsonl.zst. Without native Zstandard support or readable
metadata, use All sessions to find archives without a workspace path.

Rename, archive, and restore use the app-server bundled with the official Codex extension; this
keeps changes consistent with Codex without directly editing its local state.

The single, continuous sidebar follows the compact Claude Code layout. Its
**Account & Usage** section shows
the signed-in email, plan, one progress bar per available Codex allowance
window, and its reset time. The **Session Manager** panel below has a tab-style
**Workspace / All sessions** switch, a search field, and a new-session action.
The two section headings are collapsible; their last state is remembered per
workspace. The session list follows directly below it and retains groups,
archive, restore, pinned sessions, recent-open ordering, and status filters.
The host label identifies whether the list comes from the local machine or a
Remote-SSH host. Account usage is not a conversation token estimate.

## How it works

Codex Ext reads session titles, workspace metadata, and archive state from the
Codex data on the current workspace host. Rename, archive, and restore
operations are performed by the official Codex app-server, so the changes
remain consistent with Codex itself.
Session grouping and workspace bindings are stored locally in VS Code for each
workspace. No Codex Ext cloud service receives your conversations.

## Usage

1. Install and enable the official OpenAI Codex extension.
2. Open a folder or multi-root workspace.
3. Click the **Codex Ext** icon in VS Code's left Activity Bar.
4. Use the **Workspace / All sessions** tabs to choose the scope. It applies
   to both active and archived sessions. Type in the search field to filter
   titles in the selected scope.
5. Active sessions are organized into **Ungrouped** and user-defined groups.
   Drag a session to a group to move it; drag it to **Archived** to archive it.
   Drag an archived session back to an active group to restore and move it.
   Group data is stored per VS Code workspace.
6. The **Archived** group follows the same scope filter. Clicking an archived
   row, or its restore action, restores that exact session to the active list.
   Rename, archive, and restore update the actual Codex conversation.
7. Opening a session in **Workspace** binds it there. Opening it in **All
   sessions** leaves workspace bindings unchanged. Existing bindings survive
   upgrades.
8. Type to search active and archived titles. Clear the search to return to
   your saved group layout. Use arrow keys and Enter on focused session rows.
   Hover a session and use the pin action to keep it at the top. Opening a
   session from Codex Ext records it as recently used for seven days. **Active**
   means not archived, while **Recently used** means opened from this sidebar.
9. **New session** opens an official draft. The visible sidebar checks for
   changes every 15 seconds and refreshes local usage every five minutes.
   A failed usage refresh marks the previous snapshot as stale.
10. Right-click a tab and select **Reload Current Codex Tab**. A saved
    conversation reloads after confirmation. When a tab still has a draft
    route, pick the conversation by title and ID. The draft stays open.
11. After a possible wake, **manual** (default) offers to reload the active
    saved Codex tab. Set `codexWorkspaceSessions.resumeRecovery` to `off`
    to disable prompts or `auto` to reload that tab automatically. Dirty tabs
    are skipped. The official editor might not report unsent text, attachments
    or ongoing work. Reloading can discard these. Detection uses a timer on
    the workspace host and can miss local sleep in Remote SSH.

The extension follows VS Code's display language. English is the default and
Simplified Chinese is provided when VS Code uses `zh-cn`.

Bindings are held in VS Code `workspaceState`; each workspace keeps an
independent `sessionId → workspaceHash` mapping. Workspace identifiers are
SHA-256 hashes rather than raw paths.

## Release publishing

Marketplace publishing is configured through GitHub Actions Trusted Publishing,
so the repository does not store a long-lived Marketplace token. To publish a
new release, first set the matching version in `package.json`, then push a tag
using the same version:

```bash
git tag -a vX.Y.Z -m "Codex Ext X.Y.Z"
git push origin vX.Y.Z
```

The `Publish VS Code extension` workflow packages and publishes the extension.
It is safe to rerun: an already-published version is skipped rather than
replaced.

## Privacy and data handling

- Session titles, local workspace metadata, and archive state are read from
  Codex data on the workspace host. There is no Codex Ext cloud service
  or secondary full-text index.
- Account and allowance data are requested from the official Codex extension's
  local app-server only.
- Session grouping and workspace bindings are stored in VS Code
  `workspaceState` for the current workspace.

## 中文说明

Codex Ext 是一个独立的 VS Code 扩展，用来管理本机或远端工作区的 OpenAI Codex 会话。

### 安装

1. 在 VS Code 打开扩展面板（macOS：`⇧⌘X`）。
2. 搜索 **Codex Ext**，安装发布者为 **wzrzt** 的扩展。
3. 安装并启用官方 **OpenAI Codex** 扩展。
4. 根据提示重载 VS Code，然后点击左侧活动栏的 **Codex Ext** 图标。

也可以在终端执行：

```bash
code --install-extension wzrzt.codex-ext
```

### Remote SSH / Dev Container

通过 Remote SSH 或 Dev Container 打开项目时，主扩展会运行在远端工作区一侧，
因此会话列表和会话管理针对远端机器。自动安装的 **Codex Ext Local Bridge**
运行在本机，读取本机 Codex 的登录账户和用量；两者通过 VS Code 命令通信，
因此远端会话与本机账户用量可以同时正确显示。

- 工作区筛选同时覆盖活跃和归档会话，包含自动任务。在“全部会话”中打开会话不会新增工作区绑定，已有绑定保留。
- 输入关键词即时过滤标题，清空后恢复分组展开状态。支持新建、重命名、拖拽分组、归档和恢复。侧栏显示最近活动时间，并高亮能识别的当前会话。
- 侧栏可见时每 15 秒检查会话变化，每 5 分钟刷新本机用量。用量失败会标记旧数据，不阻塞会话加载。
- 新建草稿不预建会话。右键重载已保存的会话前会询问。若标签仍是草稿地址，请从列表选择真实会话，原草稿会保留。
- 疑似唤醒时，默认只询问是否重载当前已保存的 Codex 标签页。`codexWorkspaceSessions.resumeRecovery` 可设为 `off`、`manual`（默认）或 `auto`。自动模式可能丢失未发送的输入或附件。远端主机的计时器可能感知不到本机休眠。
- 优先只读查询工作区主机上的 SQLite。回退读取 JSONL 时只解析首条元数据，最多 6 路并发。缺少解压支持或无法读取路径时，请在“全部会话”中查找归档。本扩展不建立聊天正文索引。

## Acknowledgements

This is an independent extension. It does not copy or modify
`codex-companion`. Earlier design work was informed by
[ramusuco/codex-companion](https://github.com/ramusuco/codex-companion);
thanks to its original author.

Codex and the blossom mark are trademarks of OpenAI. This independent plugin
is not affiliated with or endorsed by OpenAI.

Development and contribution guidance is available in
[CONTRIBUTING.md](https://github.com/wzrzt/codex-ext/blob/main/CONTRIBUTING.md).
