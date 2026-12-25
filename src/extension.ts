import * as vscode from 'vscode';
import { CodexSessionClient } from './codexCompanionClient';
import { SessionManagerAction, SessionControlsWebviewProvider } from './sessionControlsWebviewProvider';
import { WorkspaceBindingStore } from './workspaceBindingStore';

const CONFIGURATION_SECTION = 'codexWorkspaceSessions';
const SHOW_ALL_SETTING = 'showAllSessions';

export function activate(context: vscode.ExtensionContext): void {
  const bindings = new WorkspaceBindingStore(context.workspaceState);
  const sessions = new CodexSessionClient(context.workspaceState);
  const getShowAll = (): boolean => vscode.workspace.getConfiguration(CONFIGURATION_SECTION).get<boolean>(SHOW_ALL_SETTING, false);
  const manager = new SessionControlsWebviewProvider(getShowAll(), bindings, context.workspaceState);

  // Schedule session and account updates independently. A forced refresh
  // during an in-flight scan must see changes made after that scan started.
  let sequence = 0;
  let usageRequest: Promise<void> | undefined;
  let lastUsage = 0;
  const refreshSessions = async (force = true): Promise<void> => {
    const ticket = ++sequence;
    try {
      const rows = await sessions.listSessions(force);
      if (ticket === sequence) { manager.setSessions(rows); }
    } catch (error) {
      if (ticket === sequence) { manager.setError(error); }
    }
  };
  const refreshUsage = (): Promise<void> => {
    if (!usageRequest) {
      lastUsage = Date.now();
      usageRequest = sessions.readUsage().then(data => manager.setUsage(data), error => manager.setUsageError(error))
        .finally(() => { usageRequest = undefined; });
    }
    return usageRequest;
  };
  const refresh = () => {
    void refreshUsage();
    return refreshSessions();
  };
  const syncVisible = () => {
    if (!manager.visible) { return; }
    void refreshSessions(false);
    if (Date.now() - lastUsage >= 300000) { void refreshUsage(); }
  };
  const syncTab = (opened?: readonly vscode.Tab[]) => {
    sessions.syncWindowTabs(opened);
    manager.setActive(sessions.activeId());
  };
  const timer = setInterval(syncVisible, 15000);

  const setShowAll = async (showAll: boolean): Promise<void> => {
    const target = vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await vscode.workspace.getConfiguration(CONFIGURATION_SECTION).update(SHOW_ALL_SETTING, showAll, target);
    manager.setShowAll(showAll);
  };

  const sessionFor = (sessionId: string) => manager.findSession(sessionId);
  const openSession = async (sessionId: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (!session) { return; }
    const workspace = getShowAll() ? undefined : bindings.getCurrentWorkspaceHash();
    await sessions.openSession(session);
    await bindings.markOpened(session.sessionId);
    if (workspace && workspace === bindings.getCurrentWorkspaceHash()) {
      await bindings.bindToCurrentWorkspace(session.sessionId);
    }
    manager.refresh();
  };
  const renameSession = async (sessionId: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (session) { await sessions.renameSession(session); await refreshSessions(); }
  };
  const archiveSession = async (sessionId: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (session) { await sessions.archiveSession(session); await refreshSessions(); }
  };
  const restoreSession = async (sessionId: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (session?.archived) { await sessions.restoreArchivedSession(session); await refreshSessions(); }
  };
  const moveToGroup = async (sessionId: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (!session || session.archived) { return; }
    const createLabel = vscode.l10n.t('Create new group…');
    const selected = await vscode.window.showQuickPick([
      { label: vscode.l10n.t('Ungrouped'), group: undefined },
      ...bindings.getGroupNames().map((group) => ({ label: group, group })),
      { label: createLabel, group: undefined, create: true }
    ], { title: vscode.l10n.t('Move session to group') });
    if (!selected) { return; }
    const group = 'create' in selected && selected.create ? await promptForGroupName(vscode.l10n.t('Create session group')) : selected.group;
    if (group === undefined && selected.label === createLabel) { return; }
    await bindings.assignGroup(session.sessionId, group);
    manager.refresh();
  };
  const createGroup = async (): Promise<void> => {
    const name = await promptForGroupName(vscode.l10n.t('Create session group'));
    if (name) { await bindings.createGroup(name); manager.refresh(); }
  };
  const renameGroup = async (groupName: string): Promise<void> => {
    const name = await promptForGroupName(vscode.l10n.t('Rename session group'), groupName);
    if (name && name !== groupName) { await bindings.renameGroup(groupName, name); manager.changeGroupState(groupName, name); manager.refresh(); }
  };
  const deleteGroup = async (groupName: string): Promise<void> => {
    const remove = vscode.l10n.t('Remove group');
    const confirmed = await vscode.window.showWarningMessage(vscode.l10n.t('Remove group "{0}"? Sessions will become ungrouped.', groupName), { modal: true }, remove);
    if (confirmed === remove) { await bindings.removeGroup(groupName); manager.changeGroupState(groupName); manager.refresh(); }
  };
  const dropSession = async (sessionId: string, target: 'active' | 'archived', groupName?: string): Promise<void> => {
    const session = sessionFor(sessionId);
    if (!session) { return; }
    if (target === 'archived') {
      if (!session.archived) { await sessions.archiveSession(session); await refreshSessions(); }
      return;
    }
    if (session.archived) { await sessions.restoreArchivedSession(session); }
    await bindings.assignGroup(sessionId, groupName);
    await refreshSessions();
  };
  const handleAction = async (action: SessionManagerAction): Promise<void> => {
    switch (action.command) {
      case 'scope': return setShowAll(action.showAll);
      case 'search': manager.setQuery(action.query, true); return;
      case 'status': manager.setStatus(action.status); return;
      case 'newSession': await sessions.createSession(); return;
      case 'refresh': return refresh();
      case 'createGroup': return createGroup();
      case 'open': return openSession(action.sessionId);
      case 'rename': return renameSession(action.sessionId);
      case 'archive': return archiveSession(action.sessionId);
      case 'restore': return restoreSession(action.sessionId);
      case 'moveToGroup': return moveToGroup(action.sessionId);
      case 'togglePin': await bindings.togglePinned(action.sessionId); manager.refresh(); return;
      case 'drop': return dropSession(action.sessionId, action.target, action.groupName);
      case 'renameGroup': return renameGroup(action.groupName);
      case 'deleteGroup': return deleteGroup(action.groupName);
    }
  };

  /**
   * Webview messages have no caller awaiting their promise.  Surface failures
   * here so a missing/starting official Codex extension never appears as a
   * non-responsive control.
   */
  const runAction = (action: SessionManagerAction): void => {
    void handleAction(action).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(vscode.l10n.t('Codex Ext: {0}', detail));
    });
  };

  // Webview buttons supply an ID, palette commands need an explicit target.
  const sessionCommand = (command: 'open' | 'archive' | 'rename' | 'moveToGroup' | 'restore') =>
    async (arg?: unknown) => {
      await refreshSessions(false);
      const items = manager.scopedSessions().filter(s => Boolean(s.archived) === (command === 'restore'));
      const given = typeof arg === 'string' ? arg : (arg as { sessionId?: string } | undefined)?.sessionId;
      const session = given ? items.find(s => s.sessionId === given) :
        (await vscode.window.showQuickPick(items.map(s => ({ label: s.title, detail: s.sessionId, session: s })),
          { title: vscode.l10n.t('Choose a Codex session') }))?.session;
      if (session) { await handleAction({ command, sessionId: session.sessionId }); }
    };
  const groupCommand = (command: 'renameGroup' | 'deleteGroup') => async (arg?: unknown) => {
    const groups = bindings.getGroupNames();
    const groupName = typeof arg === 'string' ? arg : await vscode.window.showQuickPick([...groups],
      { title: vscode.l10n.t('Choose a session group') });
    if (groupName && groups.includes(groupName)) { await handleAction({ command, groupName }); }
  };

  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    manager.onVisible(syncVisible),
    vscode.window.tabGroups.onDidChangeTabs(event => syncTab(event.opened)),
    vscode.window.tabGroups.onDidChangeTabGroups(() => syncTab()),
    vscode.window.onDidChangeWindowState(e => { if (e.focused) { syncVisible(); } }),
    vscode.commands.registerCommand('codexWorkspaceSessions.openSession', sessionCommand('open')),
    vscode.commands.registerCommand('codexWorkspaceSessions.renameSession', sessionCommand('rename')),
    vscode.commands.registerCommand('codexWorkspaceSessions.archiveSession', sessionCommand('archive')),
    vscode.commands.registerCommand('codexWorkspaceSessions.restoreArchivedSession', sessionCommand('restore')),
    vscode.commands.registerCommand('codexWorkspaceSessions.moveToGroup', sessionCommand('moveToGroup')),
    vscode.commands.registerCommand('codexWorkspaceSessions.createGroup', createGroup),
    vscode.commands.registerCommand('codexWorkspaceSessions.renameGroup', groupCommand('renameGroup')),
    vscode.commands.registerCommand('codexWorkspaceSessions.deleteGroup', groupCommand('deleteGroup')),
    vscode.window.registerWebviewViewProvider('codexWorkspaceSessions.controls', manager),
    manager.onDidRequestAction(runAction),
    vscode.commands.registerCommand('codexWorkspaceSessions.focus', () => vscode.commands.executeCommand('codexWorkspaceSessions.controls.focus')),
    vscode.commands.registerCommand('codexWorkspaceSessions.toggleSessionScope', () => setShowAll(!getShowAll())),
    vscode.commands.registerCommand('codexWorkspaceSessions.showAllSessions', () => setShowAll(true)),
    vscode.commands.registerCommand('codexWorkspaceSessions.showWorkspaceSessions', () => setShowAll(false)),
    vscode.commands.registerCommand('codexWorkspaceSessions.refreshSessions', refresh),
    vscode.commands.registerCommand('codexWorkspaceSessions.reloadCurrentTab', (resource?: unknown) => sessions.reloadSessionTab(resource)),
    vscode.commands.registerCommand('codexWorkspaceSessions.newSession', async () => {
      try {
        await sessions.createSession();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(vscode.l10n.t('Codex Ext: {0}', detail));
      }
    }),
    vscode.commands.registerCommand('codexWorkspaceSessions.searchSessions', async () => {
      const value = await vscode.window.showInputBox({ title: vscode.l10n.t('Search Codex Ext'), prompt: vscode.l10n.t('Filter session titles. Leave empty to clear the filter.'), value: manager.getQuery() });
      if (value !== undefined) { manager.setQuery(value); }
    }),
    vscode.commands.registerCommand('codexWorkspaceSessions.clearSearch', () => manager.setQuery('')),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration(`${CONFIGURATION_SECTION}.${SHOW_ALL_SETTING}`)) { manager.setShowAll(getShowAll()); }
      if (event.affectsConfiguration(`${CONFIGURATION_SECTION}.codexHome`)) { await refreshSessions(); }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => manager.refresh())
  );
  context.subscriptions.push(new ResumeRecoveryMonitor(sessions));
  context.subscriptions.push(sessions.startRestoring());
  syncTab();
}

async function promptForGroupName(title: string, value = ''): Promise<string | undefined> {
  const input = await vscode.window.showInputBox({ title, value, prompt: vscode.l10n.t('Enter a group name.'), validateInput: (candidate) => candidate.trim() ? undefined : vscode.l10n.t('Enter a group name.') });
  return input?.trim() || undefined;
}

export function deactivate(): void {}

/** Detects a real system suspension without reloading tabs after normal focus changes. */
class ResumeRecoveryMonitor implements vscode.Disposable {
  private readonly timer: ReturnType<typeof setInterval>;
  private lastTick = Date.now();
  private recovering = false;

  public constructor(private readonly sessions: CodexSessionClient) {
    this.timer = setInterval(() => void this.checkForResume(), 10_000);
  }

  public dispose(): void {
    clearInterval(this.timer);
  }

  private async checkForResume(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastTick;
    this.lastTick = now;
    // A ten-second timer delayed by this amount means the extension host was
    // suspended (typically closing a laptop lid), not merely unfocused.
    if (elapsed < 45_000 || this.recovering) {
      return;
    }
    this.recovering = true;
    try {
      await this.sessions.recoverConversationTabsAfterSleep();
    } catch (error) {
      void vscode.window.showErrorMessage(vscode.l10n.t('Codex Ext: {0}', String(error)));
    } finally {
      this.recovering = false;
    }
  }
}
