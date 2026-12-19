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

/**
 * Owns the integration with the official Codex extension and its local state.
 * This extension intentionally has no dependency on codex-companion.
 */
export class CodexSessionClient {
  private readonly reader = new SessionReader();
  private readonly reloading = new Set<string>();

  public listSessions(force = false): Promise<readonly CodexSession[]> {
    return this.reader.list(this.getCodexHome(), force);
  }

  public async openSession(session: CodexSession): Promise<void> {
    await this.activateOfficialCodex();
    await this.openConversationUri(createConversationUri(session.sessionId), vscode.ViewColumn.One);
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
    if (this.reloading.has(key)) { return; }
    this.reloading.add(key);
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
      this.reloading.delete(key);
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

  /** Open an independent official draft in the current group. */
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
    await vscode.commands.executeCommand('vscode.openWith', uri, 'chatgpt.conversationEditor', {
      viewColumn: vscode.ViewColumn.Active,
      preview: false,
      preserveFocus: false
    });
    return uri;
  }

  /** Reads the account allowance exposed by the official Codex app-server. */
  public async readUsage(): Promise<CodexUsage> {
    try {
      const usage = await vscode.commands.executeCommand<CodexUsage | undefined>('codexExt.localBridge.readUsage');
      if (!usage) {
        throw new Error(vscode.l10n.t('The local usage bridge returned no data.'));
      }
      return usage;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(vscode.l10n.t('Local usage helper is unavailable. Update Codex Ext and install its Local Bridge: {0}', detail));
    }
  }

  private async openConversationUri(uri: vscode.Uri, viewColumn: vscode.ViewColumn): Promise<void> {
    await vscode.commands.executeCommand('vscode.openWith', uri, 'chatgpt.conversationEditor', {
      viewColumn,
      preview: false,
      preserveFocus: false
    });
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

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getTabInputUri(input: unknown): vscode.Uri | undefined {
  return isRecord(input) ? reviveUri(input.uri) : undefined;
}
