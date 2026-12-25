import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { CodexSession, CodexUsage } from './types';
import { SessionReader } from './sessionReader';

interface ConversationTab {
  readonly tab: vscode.Tab;
  readonly uri: vscode.Uri;
  readonly index: number;
  readonly tabCount: number;
}

interface TabRestoration {
  readonly columns: Map<string, vscode.ViewColumn>;
  readonly corrected: Set<string>;
  timeout: ReturnType<typeof setTimeout>;
  ready: boolean;
}

/**
 * Owns the integration with the official Codex extension and its local state.
 * This extension intentionally has no dependency on codex-companion.
 */
export class CodexSessionClient {
  private readonly reader = new SessionReader();
  private readonly reloading = new Set<string>();
  private readonly opening = new Set<string>();
  private focusedConversation?: vscode.Tab;
  private pendingOpen?: {
    source: vscode.Tab;
    tab: vscode.Tab;
    prior?: vscode.Tab;
    uri: vscode.Uri;
    expires: number;
  };
  private tabs = new Map<string, ConversationTab>();
  private order: string[];
  private columns: Record<string, vscode.ViewColumn>;
  private restoration?: TabRestoration;
  private correcting?: string;

  public constructor(private readonly workspaceState: vscode.Memento) {
    this.order = workspaceState.get('sessionControls.openOrder', []);
    this.columns = workspaceState.get('sessionControls.columns', {});
  }

  public startRestoring(): vscode.Disposable {
    const dispose = () => {
      if (this.restoration) {
        clearTimeout(this.restoration.timeout);
        this.restoration = undefined;
      }
    };
    const finish = () => {
      dispose();
      this.syncConversationTabs();
    };
    if (!this.order.length && !vscode.window.tabGroups.all.some(group => group.tabs.some(tab => {
      const uri = getTabInputUri(tab.input);
      return uri && conversationKey(uri);
    }))) {
      return { dispose };
    }

    const restoration: TabRestoration = {
      columns: new Map(Object.entries(this.columns)), corrected: new Set(),
      timeout: setTimeout(finish, 15_000), ready: false
    };
    this.restoration = restoration;
    void this.activateOfficialCodex().then(() => {
      if (this.restoration !== restoration) { return; }
      clearTimeout(restoration.timeout);
      restoration.timeout = setTimeout(finish, 5_000);
      restoration.ready = true;
      this.syncConversationTabs();
    }, error => {
      if (this.restoration !== restoration) { return; }
      console.error('Codex Ext: Failed to activate Codex during tab restoration.', error);
      finish();
    });
    return { dispose };
  }

  public syncWindowTabs(opened: readonly vscode.Tab[] = []): void {
    const groups = vscode.window.tabGroups;
    const active = groups.activeTabGroup.activeTab;
    const source = this.focusedConversation;
    const previous = this.tabs;
    this.syncConversationTabs();
    const activeUri = getTabInputUri(active?.input);
    this.focusedConversation = activeUri && conversationKey(activeUri) ? active : undefined;
    if (this.restoration || this.correcting) {
      this.pendingOpen = undefined;
      return;
    }

    // VS Code may report the new tab before activating its editor group.
    if (opened.length) {
      this.pendingOpen = undefined;
      const tab = opened[0];
      const uri = getTabInputUri(tab.input);
      const key = uri && conversationKey(uri);
      if (opened.length === 1 && source && source.group !== tab.group && uri && key
        && !previous.has(key) && !this.opening.has(key) && !this.reloading.has(key)
        && !uri.fragment.startsWith('codex-ext-draft-')) {
        this.pendingOpen = { source, tab, uri, prior: tab.group.activeTab, expires: Date.now() + 1000 };
      }
    }

    const pending = this.pendingOpen;
    if (!pending) { return; }
    const { source: origin, tab, uri, prior, expires } = pending;
    const expired = Date.now() >= expires;
    if (!expired && active !== tab && (active === origin || active === prior) && tab.group.tabs.includes(tab)) {
      return;
    }
    this.pendingOpen = undefined;
    if (expired || active !== tab || activeUri?.toString() !== uri.toString()
      || !groups.all.includes(origin.group) || !origin.group.tabs.includes(origin)) {
      return;
    }
    void this.openConversationUri(uri, origin.group.viewColumn).catch(error => {
      console.error('Codex Ext: Failed to route the new conversation tab.', error);
      void vscode.window.showErrorMessage(vscode.l10n.t('Codex Ext: {0}', String(error)));
    });
  }

  public syncConversationTabs(): void {
    const previous = this.tabs;
    const current = new Map<string, ConversationTab>();
    const groups = [...vscode.window.tabGroups.all].sort((left, right) => left.viewColumn - right.viewColumn);
    for (const group of groups) {
      const tabs = group.tabs;
      for (const [index, tab] of tabs.entries()) {
        const uri = getTabInputUri(tab.input);
        const key = uri && conversationKey(uri);
        if (!uri || !key) { continue; }
        if (!current.has(key) || (tab.isActive && group.isActive)) {
          current.set(key, { tab, uri, index, tabCount: tabs.length });
        }
      }
    }
    this.tabs = current;

    const restoration = this.restoration;
    const order = new Set<string>();
    for (const key of this.order) {
      const prior = previous.get(key);
      if (current.has(key) || this.reloading.has(key) || this.correcting === key || (restoration && !prior)) {
        order.add(key);
      } else if (prior?.uri.path === '/extension/panel/new') {
        // Editor position preserves opening order without assigning a thread ID to the draft.
        const replacement = [...current].find(([id, entry]) => !previous.has(id) && !this.order.includes(id)
          && isPersistentConversationUri(entry.uri) && (entry.tab === prior.tab || (
            entry.tab.group === prior.tab.group && entry.index === prior.index && entry.tabCount === prior.tabCount)));
        if (replacement) {
          const [id, entry] = replacement;
          order.add(id);
          const desiredColumn = restoration?.columns.get(key);
          if (desiredColumn != null) { restoration?.columns.set(id, desiredColumn); }
          if (restoration?.corrected.has(key)) { restoration.corrected.add(id); }
        }
      }
    }
    for (const key of current.keys()) { order.add(key); }
    const keys = [...order];
    if (keys.length !== this.order.length || keys.some((key, index) => key !== this.order[index])) {
      this.order = keys;
      this.saveTabState('sessionControls.openOrder', keys);
    }

    const entries: [string, vscode.ViewColumn][] = [];
    for (const key of order) {
      const observed = current.get(key)?.tab.group.viewColumn;
      if (restoration && observed != null && !restoration.columns.has(key)) {
        restoration.columns.set(key, observed);
      }
      const awaitingCorrection = restoration && (!restoration.corrected.has(key) || this.correcting === key);
      const column = (awaitingCorrection ? restoration.columns.get(key) : observed) ?? this.columns[key];
      if (column != null) { entries.push([key, column]); }
    }
    const columns = Object.fromEntries(entries);
    if (JSON.stringify(columns) !== JSON.stringify(this.columns)) {
      this.columns = columns;
      this.saveTabState('sessionControls.columns', columns);
    }
    if (restoration?.ready && !this.correcting) { this.restoreNextTab(restoration); }
  }

  private saveTabState(key: string, value: unknown): void {
    void this.workspaceState.update(key, value).then(undefined, error => {
      console.error('Codex Ext: Failed to save conversation tab state.', error);
    });
  }

  private restoreNextTab(restoration: TabRestoration): void {
    for (const key of this.order) {
      const entry = this.tabs.get(key);
      const column = restoration.columns.get(key);
      if (!entry || entry.tab.isDirty || column == null || entry.tab.group.viewColumn === column
        || restoration.corrected.has(key) || !vscode.window.tabGroups.all.some(group => group.viewColumn === column)) {
        continue;
      }
      restoration.corrected.add(key);
      this.correcting = key;
      void this.openConversationUri(entry.uri, column, true, entry.tab.isPreview).catch(error => {
        console.error('Codex Ext: Failed to restore the conversation tab column.', error);
      }).finally(() => {
        this.correcting = undefined;
        this.syncConversationTabs();
      });
      return;
    }
  }

  private conversationColumn(fallback: vscode.ViewColumn): vscode.ViewColumn {
    for (const key of this.order) {
      const entry = this.tabs.get(key);
      if (entry) { return entry.tab.group.viewColumn; }
    }
    return fallback;
  }

  public listSessions(force = false): Promise<readonly CodexSession[]> {
    return this.reader.list(this.getCodexHome(), force);
  }

  public async openSession(session: CodexSession): Promise<void> {
    await this.activateOfficialCodex();
    this.syncConversationTabs();
    const uri = createConversationUri(session.sessionId);
    const existing = this.tabs.get(uri.path);
    if (existing) {
      await this.openConversationUri(existing.uri, existing.tab.group.viewColumn, false, existing.tab.isPreview);
    } else {
      await this.openConversationUri(uri, this.conversationColumn(vscode.ViewColumn.One));
    }
  }

  public activeId(): string | undefined {
    const uri = this.getActiveCodexConversationUri();
    return uri && isPersistentConversationUri(uri) ? uri.path.slice('/local/'.length) : undefined;
  }

  // A /new URI does not identify a thread. Neither creation order nor a
  // matching title proves which draft sent a message. Keep the draft intact.
  public async reloadSessionTab(resource?: unknown, automatic = false): Promise<void> {
    const source = resource === undefined ? this.getActiveCodexConversationUri() : reviveUri(resource);
    if (!source || source.scheme !== 'openai-codex') {
      throw new Error(vscode.l10n.t('Select an open Codex conversation tab to reload it.'));
    }
    const key = source.toString();
    const reloadKey = conversationKey(source) ?? key;
    if (this.reloading.has(reloadKey)) { return; }
    this.reloading.add(reloadKey);
    try {
      const matches = vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .filter(tab => getTabInputUri(tab.input)?.toString() === key);
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      const tab = matches.length === 1 ? matches[0] : matches.find(item => item === active);
      if (!tab) { throw new Error(vscode.l10n.t('Select an open Codex conversation tab to reload it.')); }
      const column = tab.group.viewColumn;
      const stillOpen = () => vscode.window.tabGroups.all.some(group => group.tabs.includes(tab))
        && getTabInputUri(tab.input)?.toString() === key;
      if (!isPersistentConversationUri(source)) {
        if (automatic) { return; }
        const rows = (await this.listSessions(true)).filter(s => !s.archived);
        const choice = await vscode.window.showQuickPick(rows.map(s => ({
          label: s.title, description: s.workspacePaths?.join(', '), detail: s.sessionId, id: s.sessionId
        })), { title: vscode.l10n.t('Choose a conversation to open. The draft will stay open.') });
        if (choice && stillOpen()) {
          await this.activateOfficialCodex();
          await this.openConversationUri(createConversationUri(choice.id), column);
        }
        return;
      }
      await this.activateOfficialCodex(3);
      if (!stillOpen() || (automatic && tab !== vscode.window.tabGroups.activeTabGroup.activeTab)) { return; }
      if (tab.isDirty) {
        if (!automatic) { void vscode.window.showWarningMessage(vscode.l10n.t('Save pending changes before reloading this tab.')); }
        return;
      }
      if (!automatic) {
        const reload = vscode.l10n.t('Reload');
        const answer = await vscode.window.showWarningMessage(
          vscode.l10n.t('Reload this Codex tab? Unsent prompts and attachments may be lost.'), { modal: true }, reload);
        if (answer !== reload || !stillOpen() || tab.isDirty) { return; }
      }
      if (!await vscode.window.tabGroups.close(tab, true)) { return; }
      try {
        await this.openConversationUri(source, column);
      } catch {
        await delay(750);
        await this.openConversationUri(source, column);
      }
    } finally {
      this.reloading.delete(reloadKey);
      this.syncConversationTabs();
    }
  }

  public async recoverConversationTabsAfterSleep(): Promise<void> {
    const mode = vscode.workspace.getConfiguration('codexWorkspaceSessions').get<string>('resumeRecovery', 'manual');
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const source = getTabInputUri(tab?.input);
    if (mode === 'off' || !tab || tab.isDirty || !source || !isPersistentConversationUri(source)) { return; }
    if (mode === 'auto') {
      await delay(1500);
    } else {
      const action = vscode.l10n.t('Reload');
      const result = await vscode.window.showInformationMessage(
        vscode.l10n.t('If this Codex tab failed after sleep, reload it? Unsent input may be lost.'), action);
      if (result !== action) { return; }
    }
    if (tab === vscode.window.tabGroups.activeTabGroup.activeTab && getTabInputUri(tab.input)?.toString() === source.toString()) {
      await this.reloadSessionTab(source, true);
    }
  }

  public async createSession(): Promise<vscode.Uri> {
    await this.activateOfficialCodex();
    // The official command always opens the same `/new` URI, so VS Code focuses
    // an existing draft instead of opening another one. The official Codex
    // route parser intentionally ignores URI fragments; use one only as a
    // per-draft identity. This keeps the official route untouched while letting
    // VS Code create an independent custom-editor tab for each new draft.
    const uri = vscode.Uri.from({
      scheme: 'openai-codex',
      authority: 'route',
      path: '/extension/panel/new',
      fragment: `codex-ext-draft-${randomUUID()}`
    });
    this.syncConversationTabs();
    await this.openConversationUri(uri, this.conversationColumn(vscode.ViewColumn.Active));
    return uri;
  }

  /** Reads the account allowance exposed by the official Codex app-server. */
  public async readUsage(): Promise<CodexUsage> {
    const command = 'codexExt.localBridge.readUsage';
    let usage: CodexUsage | undefined;
    try {
      usage = await vscode.commands.executeCommand<CodexUsage | undefined>(command);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail.toLowerCase() === `command '${command.toLowerCase()}' not found`) {
        throw new Error(vscode.l10n.t('Install and enable Codex Ext Local Bridge on the VS Code client to read local usage.'));
      }
      throw new Error(vscode.l10n.t('Could not read local Codex usage: {0}', detail));
    }
    if (!usage) { throw new Error(vscode.l10n.t('The local usage bridge returned no data.')); }
    return usage;
  }

  private async openConversationUri(uri: vscode.Uri, viewColumn: vscode.ViewColumn, preserveFocus = false, preview = false): Promise<void> {
    const key = conversationKey(uri) ?? uri.toString();
    this.opening.add(key);
    try {
      await vscode.commands.executeCommand('vscode.openWith', uri, 'chatgpt.conversationEditor', {
        viewColumn, preview, preserveFocus
      });
    } finally {
      this.opening.delete(key);
    }
  }

  private getActiveCodexConversationUri(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input ? getTabInputUri(input) : undefined;
  }

  private async activateOfficialCodex(retries = 1): Promise<void> {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    if (!extension) {
      throw new Error(vscode.l10n.t('OpenAI Codex (openai.chatgpt) is required.'));
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        await extension.activate();
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < retries) {
          await delay(750 * (attempt + 1));
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /*
   * Use the app-server bundled with OpenAI Codex for state-changing actions.
   * It keeps archive and rename operations consistent with Codex itself instead
   * of writing undocumented local database files directly.
   */
  public async renameSession(session: CodexSession): Promise<void> {
    const title = await vscode.window.showInputBox({
      title: vscode.l10n.t('Rename Codex session'),
      value: session.title,
      validateInput: (value) => value.trim() ? undefined : vscode.l10n.t('Enter a session name.')
    });
    if (title === undefined || title.trim() === session.title) {
      return;
    }
    await this.withCodexAppServer((request) => request('thread/name/set', {
      threadId: session.sessionId,
      name: title.trim()
    }));
  }

  public async archiveSession(session: CodexSession): Promise<void> {
    await this.withCodexAppServer((request) => request('thread/archive', { threadId: session.sessionId }));
  }

  /** Restores the exact archived row the user selected. */
  public async restoreArchivedSession(session: CodexSession): Promise<void> {
    await this.withCodexAppServer((request) => request('thread/unarchive', { threadId: session.sessionId }));
  }

  /**
   * Use the app-server bundled with OpenAI Codex for state-changing actions.
   * It keeps archive and rename operations consistent with Codex itself instead
   * of writing undocumented local database files directly.
   */
  private async withCodexAppServer<T>(action: (request: AppServerRequest) => Promise<T>): Promise<T> {
    const executable = await this.getCodexExecutable();
    const codexHome = this.getCodexHome();

    return new Promise<T>((resolve, reject) => {
      const child = spawn(executable, ['app-server'], {
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      const pending = new Map<number, PendingRequest>();
      const output = readline.createInterface({ input: child.stdout });
      let nextId = 1;
      let finished = false;

      const finish = (error?: Error, value?: T): void => {
        if (finished) {
          return;
        }
        finished = true;
        output.close();
        child.stdin.end();
        child.kill();
        for (const request of pending.values()) {
          clearTimeout(request.timeout);
          request.reject(error ?? new Error(vscode.l10n.t('Codex app server closed.')));
        }
        pending.clear();
        if (error) {
          reject(error);
        } else {
          resolve(value as T);
        }
      };
      const send = (message: unknown): void => {
        if (!finished) {
          child.stdin.write(`${JSON.stringify(message)}\n`);
        }
      };
      const request: AppServerRequest = (method, params) => new Promise<unknown>((resolveRequest, rejectRequest) => {
        if (finished) {
          rejectRequest(new Error(vscode.l10n.t('Codex app server is unavailable.')));
          return;
        }
        const id = nextId++;
        const timeout = setTimeout(() => {
          pending.delete(id);
          rejectRequest(new Error(vscode.l10n.t('Codex request timed out: {0}', method)));
        }, 20_000);
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timeout });
        send({ id, method, params });
      });

      child.once('error', (error) => finish(error));
      child.once('exit', () => {
        if (!finished) {
          finish(new Error(vscode.l10n.t('Codex app server exited unexpectedly.')));
        }
      });
      child.stdin.once('error', (error) => finish(error));
      // App-server diagnostics are intentionally not treated as protocol data.
      child.stderr.resume();
      output.on('line', (line) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(message)) {
          return;
        }
        if (typeof message.method === 'string') {
          // This client needs no server-initiated capability. Acknowledge
          // requests so a future server version cannot remain blocked here.
          if (typeof message.id === 'number') {
            send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } });
          }
          return;
        }
        if (typeof message.id !== 'number') {
          return;
        }
        const entry = pending.get(message.id);
        if (!entry) {
          return;
        }
        pending.delete(message.id);
        clearTimeout(entry.timeout);
        if (isRecord(message.error)) {
          entry.reject(new Error(typeof message.error.message === 'string'
            ? message.error.message
            : vscode.l10n.t('Codex request failed.')));
          return;
        }
        entry.resolve(message.result);
      });

      void (async () => {
        try {
          const ownExtension = vscode.extensions.getExtension('wzrzt.codex-ext');
          await request('initialize', {
            clientInfo: { name: 'codex-ext', version: ownExtension?.packageJSON?.version ?? 'unknown' }
          });
          send({ method: 'initialized', params: {} });
          finish(undefined, await action(request));
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    });
  }

  private async getCodexExecutable(): Promise<string> {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    const candidates: string[] = [];
    if (extension) {
      await extension.activate();
      const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
      const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      candidates.push(join(extension.extensionPath, 'bin', `${platform}-${architecture}`, process.platform === 'win32' ? 'codex.exe' : 'codex'));
    }

    // On a macOS workspace host the desktop app can also supply the CLI.
    if (process.platform === 'darwin') {
      candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
    }
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Try the next local installation location.
      }
    }
    throw new Error(vscode.l10n.t('Unable to find a local Codex executable. Install OpenAI Codex or ChatGPT locally.'));
  }

  private getCodexHome(): string {
    const configuredHome = vscode.workspace
      .getConfiguration('codexWorkspaceSessions')
      .get<string>('codexHome', '')
      .trim();
    return configuredHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  }

}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason?: unknown) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

type AppServerRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Revive the plain URI object sent from a local UI to a Remote-SSH host. */
function reviveUri(value: unknown): vscode.Uri | undefined {
  if (value instanceof vscode.Uri) {
    return value;
  }
  if (!isRecord(value) || typeof value.scheme !== 'string' || typeof value.path !== 'string') {
    return undefined;
  }
  return vscode.Uri.from({
    scheme: value.scheme,
    authority: typeof value.authority === 'string' ? value.authority : '',
    path: value.path,
    query: typeof value.query === 'string' ? value.query : '',
    fragment: typeof value.fragment === 'string' ? value.fragment : ''
  });
}

function createConversationUri(sessionId: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: 'openai-codex',
    authority: 'route',
    path: `/local/${sessionId}`
  });
}

/** Only a real thread route is safe to recreate automatically after sleep. */
function isPersistentConversationUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'openai-codex' && /^\/local\/[^/]+$/.test(uri.path);
}

function conversationKey(uri: vscode.Uri): string | undefined {
  if (isPersistentConversationUri(uri)) { return uri.path; }
  if (uri.scheme === 'openai-codex' && uri.path === '/extension/panel/new') { return uri.toString(); }
  return undefined;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getTabInputUri(input: unknown): vscode.Uri | undefined {
  return isRecord(input) ? reviveUri(input.uri) : undefined;
}
