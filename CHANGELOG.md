# Changelog

All notable changes to this project are documented in this file.

## Unreleased

- Filter synthetic empty `automation` rows from the session list without deleting
  Codex data. Keep real archived and newly-created sessions visible by checking
  the index and rollout metadata before hiding a row.
- Add regression coverage for empty automation placeholders, delayed title
  synchronization, and archive restore visibility.
- Derive the Codex app-server client version from the extension package instead
  of keeping a release number hard-coded in the protocol initialization.

## 0.6.21 — 2026-12-19

- Hide empty automation placeholders without deleting Codex data. Real user and
  archived sessions remain visible, including sessions whose title arrives late.
- Add workspace-local pinned sessions and recent-open ordering.
- Add status filtering for All, Active, Recently used, and Archived sessions.
- Show whether the session source is the local host or a Remote-SSH host.

## 0.6.20 — 2026-12-14

- Discover sqlite3 on the workspace host, coalesce scans and cache metadata.
  Bound JSONL reads to the first record and six concurrent streams. Handle
  compressed and plain archives and include automation threads.
- Replace creation-order draft matching with explicit selection for ambiguous
  tabs. Wake recovery now prompts by default and targets only the active saved
  tab. A cancelled close prevents reopening.
- Search titles live, remember group state, show activity times and highlight
  the active saved session. Opening from All sessions no longer binds it.
- Load usage independently, flag stale results, refresh visible views, restore
  command handlers and use a fresh script nonce per webview document.
- Add synthetic regression tests and a three-OS CI matrix. Thanks to
  [@jOeOOeOj](https://github.com/wzrzt/codex-ext/issues/2) for the review.

## 0.6.19 — 2026-11-14

- Restore working collapsible **Account & Usage** and **Session Manager**
  headings. Their last expanded/collapsed state is now saved per workspace and
  restored on the next view or VS Code launch.
- Indent Account & Usage content beneath its heading for a clearer sidebar
  hierarchy.

## 0.6.18 — 2026-11-14

- Restore persistent Codex conversation tabs automatically after a Mac sleep
  / resume, waiting for the official Codex extension to be ready first. Empty
  drafts are never recreated automatically.
- Remember the real thread created by each Codex Ext draft in workspace state.
  Reloading a tab that failed to receive its official title update now opens
  that original thread rather than a blank `/new` conversation.

## 0.6.17 — 2026-11-07

- Fix **Reload Current Codex Tab** for failed official editors and Remote-SSH:
  revive the URI passed across extension hosts and reload any `openai-codex`
  route instead of accepting only the normal local-session route.

## 0.6.16 — 2026-11-03

- Refresh the Marketplace and GitHub introduction to describe Remote-SSH
  session management, the local usage bridge, and per-tab reload support.

## 0.6.15 — 2026-11-03

- Read SQLite sessions through portable hex-encoded rows instead of the
  version-specific `sqlite3 -json` option; internal Guardian review sessions
  no longer appear when SQLite is available.
- Filter Guardian reviews from the JSONL fallback as a defensive measure.
- Add **Reload Current Codex Tab** to the open Codex tab's right-click menu,
  allowing a failed official editor to be recreated without reloading VS Code.

## 0.6.14 — 2026-11-03

- Restore the main extension to the Remote-SSH workspace host, so it reads and
  manages the SSH host's Codex sessions rather than macOS sessions.
- Move account usage to a dedicated local bridge extension, allowing remote
  sessions and local account usage to coexist.

## 0.6.13 — 2026-11-02

- Remove the cross-host hard dependency on OpenAI Codex. Codex Ext can now
  activate its sidebar in Remote-SSH even when the official extension runs in
  a different extension host.

## 0.6.12 — 2026-11-01

- Add a local ChatGPT Desktop Codex CLI fallback for Remote-SSH account usage
  on macOS, even if the official VS Code extension is installed remotely.
- Show the concrete Account & Usage failure in the sidebar, including a clear
  instruction when Codex Ext was installed on the SSH host instead of locally.

## 0.6.11 — 2026-11-01

- Fix Account & Usage for Remote SSH and Dev Containers by running Codex Ext
  in VS Code's local UI extension host, alongside the official Codex account.

## 0.6.10 — 2026-11-01

- Updated the Marketplace description and README to reflect the current
  workspace session manager, account usage, search, grouping, archive, and
  official-draft behavior.

## 0.6.9 — 2026-10-30

- Give each official Codex draft a unique URI fragment. New session now opens
  a separate official draft tab instead of refocusing an existing one.

## 0.6.8 — 2026-10-30

- Open new drafts through the official Codex command. This restores the
  official conversation UI and avoids unsupported custom URI parameters.

## 0.6.7 — 2026-10-29

- New official Codex editors are now tracked as temporary drafts: no local
  thread is created until the first message is sent.
- After that first message, Codex Ext detects the newly created thread,
  refreshes the session manager, and automatically binds it to the workspace
  that opened the draft.

## 0.6.6 — 2026-10-25

- Keep official Codex conversation editors open after a rename. This avoids
  interrupting in-progress responses; the title is refreshed in Codex Ext's
  session manager only.

## 0.6.5 — 2026-10-25

- After a rename made in Codex Ext, reopen the matching official Codex editor
  so its native VS Code tab refreshes to the new title.

## 0.6.4 — 2026-10-25

- Fixed **New session** so every click opens a distinct official Codex
  conversation editor instead of reusing a previously opened blank editor.
- Show a visible error notification if a session action cannot be completed.

## 0.6.3 — 2026-10-25

- Reworked Marketplace documentation around installation and everyday use.
- Removed local development and obsolete VSIX instructions from the public
  extension page.

## 0.6.2 — 2026-10-25

- Added a single, continuous Claude Code-inspired sidebar layout.
- Added account, plan, and official Codex allowance display.
- Added workspace/all-session tabs, title search, groups, archiving, and
  drag-and-drop group/archive management.
- Added English and Simplified Chinese localization.

