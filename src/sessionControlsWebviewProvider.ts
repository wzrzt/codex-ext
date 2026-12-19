import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { CodexSession, CodexUsage, CodexUsageWindow, SessionStatusFilter } from './types';
import { WorkspaceBindingStore } from './workspaceBindingStore';

export type SessionManagerAction =
  | { readonly command: 'newSession' | 'createGroup' | 'refresh' }
  | { readonly command: 'toggleSection'; readonly section: 'account' | 'manager'; readonly collapsed: boolean }
  | { readonly command: 'scope'; readonly showAll: boolean }
  | { readonly command: 'search'; readonly query: string }
  | { readonly command: 'open' | 'rename' | 'archive' | 'restore' | 'moveToGroup' | 'togglePin'; readonly sessionId: string }
  | { readonly command: 'status'; readonly status: SessionStatusFilter }
  | { readonly command: 'drop'; readonly sessionId: string; readonly target: 'active' | 'archived'; readonly groupName?: string }
  | { readonly command: 'renameGroup' | 'deleteGroup'; readonly groupName: string };

/** Single session-manager view, avoiding a second native TreeView header. */
export class SessionControlsWebviewProvider implements vscode.WebviewViewProvider {
  private static readonly statusKey = 'sessionControls.status';
  private view: vscode.WebviewView | undefined;
  private showAll = false;
  private query = '';
  private status: SessionStatusFilter = 'all';
  private sessions: readonly CodexSession[] = [];
  private error: Error | undefined;
  private usage: CodexUsage | undefined;
  private usageError: Error | undefined;
  private accountCollapsed: boolean;
  private managerCollapsed: boolean;
  private readonly actionEmitter = new vscode.EventEmitter<SessionManagerAction>();

  public readonly onDidRequestAction = this.actionEmitter.event;

  public constructor(
    initialShowAll: boolean,
    private readonly bindings: WorkspaceBindingStore,
    private readonly workspaceState: vscode.Memento
  ) {
    this.showAll = initialShowAll;
    this.status = workspaceState.get<SessionStatusFilter>(SessionControlsWebviewProvider.statusKey, 'all');
    this.expanded = { ...workspaceState.get<Record<string, boolean>>('sessionControls.groups', {}) };
    const collapsed = workspaceState.get<Partial<Record<'account' | 'manager', boolean>>>('sessionControls.collapsedSections', {});
    this.accountCollapsed = collapsed.account === true;
    this.managerCollapsed = collapsed.manager === true;
  }

  private readonly visibility = new vscode.EventEmitter<void>();
  public readonly onVisible = this.visibility.event;
  private active?: string;
  private readonly expanded: Record<string, boolean>;
  public get visible(): boolean { return !!this.view?.visible; }

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; } });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.render();
        this.renderUsage();
        this.send({ query: this.query, active: this.active ?? null });
        this.visibility.fire();
      }
    });
    view.webview.onDidReceiveMessage((message: unknown) => {
      if (!message || typeof message !== 'object' || !('command' in message)) { return; }
      if (message.command === 'ready') {
        this.render();
        this.renderUsage();
        this.send({ query: this.query, active: this.active ?? null,
          collapsed: { account: this.accountCollapsed, manager: this.managerCollapsed } });
        this.visibility.fire();
        return;
      }
      if (message.command === 'groupState' && 'key' in message && typeof message.key === 'string'
        && 'open' in message && typeof message.open === 'boolean'
        && ['archived', 'ungrouped', ...this.bindings.getGroupNames().map(name => 'group:' + name)].includes(message.key)) {
        this.expanded[message.key] = message.open;
        void this.workspaceState.update('sessionControls.groups', this.expanded);
        return;
      }
      if (!isAction(message)) { return; }
      if (message.command === 'toggleSection') {
        this.setSectionCollapsed(message.section, message.collapsed);
        return;
      }
      this.actionEmitter.fire(message);
    });
    view.webview.html = renderManager(this.accountCollapsed, this.managerCollapsed, this.showAll, this.query);
  }

  private send(message: object): void {
    if (this.visible) { void this.view?.webview.postMessage(message); }
  }

  public setActive(id?: string): void {
    if (id !== this.active) { this.active = id; this.send({ active: id ?? null }); }
  }

  public setShowAll(showAll: boolean): void {
    if (showAll !== this.showAll) { this.showAll = showAll; this.render(); }
  }
  public getQuery(): string { return this.query; }
  public getStatus(): SessionStatusFilter { return this.status; }
  public setQuery(query: string, fromInput = false): void {
    this.query = query;
    if (!fromInput) { this.send({ query }); }
  }
  public setStatus(status: SessionStatusFilter): void {
    this.status = status;
    void this.workspaceState.update(SessionControlsWebviewProvider.statusKey, status);
    this.render();
  }
  public setSessions(sessions: readonly CodexSession[]): void {
    if (!this.error && sessions === this.sessions) { return; }
    this.sessions = sessions;
    this.error = undefined;
    this.render();
  }
  public setError(error: unknown): void { this.error = error instanceof Error ? error : new Error(String(error)); this.render(); }
  public setUsage(usage: CodexUsage): void { this.usage = usage; this.usageError = undefined; this.renderUsage(); }
  public setUsageError(error: unknown): void { this.usageError = error instanceof Error ? error : new Error(String(error)); this.renderUsage(); }
  public findSession(sessionId: string): CodexSession | undefined { return this.sessions.find(s => s.sessionId === sessionId); }
  public refresh(): void { this.render(); }

  public scopedSessions(): readonly CodexSession[] {
    return this.showAll ? this.sessions : this.bindings.filterWorkspace(this.sessions);
  }

  public changeGroupState(from: string, to?: string): void {
    const key = 'group:' + from;
    if (key in this.expanded) {
      if (to) { this.expanded['group:' + to] = this.expanded[key]; }
      delete this.expanded[key];
      void this.workspaceState.update('sessionControls.groups', this.expanded);
    }
  }

  private renderUsage(): void {
    this.send({ account: renderAccountUsage(this.usage, this.usageError) });
  }

  private render(): void {
    if (!this.view) { return; }
    const groups = new Map<string, CodexSession[]>([['ungrouped', []]]);
    for (const name of this.bindings.getGroupNames()) { groups.set('group:' + name, []); }
    groups.set('archived', []);
    const scoped = this.scopedSessions().filter(row => {
      if (this.status === 'archived') { return Boolean(row.archived); }
      if (this.status === 'active') { return !row.archived; }
      if (this.status === 'recent') { return this.bindings.isRecent(row.sessionId); }
      return true;
    });
    for (const row of this.bindings.sortSessions(scoped)) {
      const name = this.bindings.getGroup(row.sessionId);
      const key = row.archived ? 'archived' : name ? 'group:' + name : 'ungrouped';
      groups.get(key)?.push(row);
    }
    const list = this.error
      ? `<p class="empty">${escapeHtml(vscode.l10n.t('Unable to load sessions'))}<br><small>${escapeHtml(this.error.message)}</small></p>`
      : [...groups].map(([key, rows]) => renderGroup(key, rows, this.expanded[key], this.bindings)).join('');
    this.send({ list, showAll: this.showAll, status: this.status });
  }

  private setSectionCollapsed(section: 'account' | 'manager', collapsed: boolean): void {
    if (section === 'account') {
      this.accountCollapsed = collapsed;
    } else {
      this.managerCollapsed = collapsed;
    }
    void this.workspaceState.update('sessionControls.collapsedSections', {
      account: this.accountCollapsed,
      manager: this.managerCollapsed
    });
  }

}

function renderAccountUsage(usage: CodexUsage | undefined, error: Error | undefined): string {
  const account = usage?.accountEmail
    ? `<div class="account"><span>${escapeHtml(vscode.l10n.t('Email'))}</span><strong>${escapeHtml(usage.accountEmail)}</strong></div>${usage.planType ? `<div class="account"><span>${escapeHtml(vscode.l10n.t('Plan'))}</span><strong>${escapeHtml(usage.planType)}</strong></div>` : ''}`
    : '';
  const stale = error && usage ? `<div class="stale" title="${escapeHtml(error.message)}">${escapeHtml(vscode.l10n.t('Refresh failed. Showing previous usage.'))}</div>` : '';
  const updated = usage ? `<small class="updated">${escapeHtml(vscode.l10n.t('Updated'))} · ${escapeHtml(new Date(usage.fetchedAt).toLocaleString(vscode.env.language))}</small>` : '';
  const windows = usage?.usageBlocked || (usage && !usage.windows.length)
    ? `<p class="empty">${escapeHtml(vscode.l10n.t('Usage is currently unavailable for this account.'))}</p>`
    : usage?.windows.length
    ? usage.windows.map(renderUsageWindow).join('')
    : error
      ? `<p class="empty"><strong>${escapeHtml(vscode.l10n.t('Usage unavailable'))}</strong><br><small>${escapeHtml(error.message)}</small></p>`
      : `<p class="empty">${escapeHtml(vscode.l10n.t('Loading usage…'))}</p>`;
  return `<div class="minor-heading">${escapeHtml(vscode.l10n.t('ACCOUNT'))}</div>${account}<div class="minor-heading usage-heading">${escapeHtml(vscode.l10n.t('USAGE'))}</div>${stale}${windows}${updated}`;
}

function renderUsageWindow(window: CodexUsageWindow): string {
  const remaining = window.remainingPercent;
  const percentage = remaining === undefined ? 0 : Math.max(0, Math.min(100, remaining));
  const amount = remaining === undefined ? vscode.l10n.t('Unknown') : vscode.l10n.t('{0}% remaining', remaining);
  const reset = window.resetsAt === undefined ? vscode.l10n.t('Unknown') : new Date(window.resetsAt).toLocaleString();
  return `<div class="usage-window"><div class="usage-line"><span>${escapeHtml(window.label)}</span><strong>${escapeHtml(amount)}</strong></div><div class="track"><div class="bar" style="width:${percentage}%"></div></div><div class="reset">${escapeHtml(vscode.l10n.t('Resets'))}: ${escapeHtml(reset)}</div></div>`;
}

function renderManager(accountCollapsed: boolean, managerCollapsed: boolean, showAll: boolean, query: string): string {
  const nonce = randomBytes(32).toString('base64');
  return `<!DOCTYPE html><html lang="${escapeHtml(vscode.env.language)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>
  :root { color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  body { margin: 0; padding: 4px 12px 12px; background: var(--vscode-sideBar-background); } button, input { font: inherit; } button { color: var(--vscode-foreground); }
  .section-heading { display:flex; align-items:center; min-height:32px; } .section-toggle { display:flex; align-items:center; gap:7px; min-width:0; border:0; padding:4px 0; color:var(--vscode-descriptionForeground); background:transparent; cursor:pointer; font-weight:700; letter-spacing:.06em; font-size:12px; text-align:left; } .section-toggle:hover { color:var(--vscode-foreground); } .section-chevron { display:inline-block; width:12px; color:var(--vscode-descriptionForeground); font-size:15px; line-height:1; transition:transform .12s; } .section.is-collapsed .section-chevron { transform:rotate(-90deg); } .section.is-collapsed .section-content { display:none; } .heading-action { margin-left:auto; border:0; border-radius:3px; padding:2px 5px; background:transparent; cursor:pointer; color:var(--vscode-descriptionForeground); } .heading-action:hover { background:var(--vscode-list-hoverBackground); color:var(--vscode-foreground); } .account-content { margin-left:19px; padding-right:2px; } .minor-heading { margin:9px 0 10px; color:var(--vscode-descriptionForeground); letter-spacing:.07em; font-weight:700; font-size:12px; } .account { display:flex; justify-content:space-between; gap:12px; margin:0 0 7px; } .account strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .usage-heading { margin-top:15px; } .usage-window { margin-bottom:13px; } .usage-line { display:flex; justify-content:space-between; gap:10px; margin-bottom:5px; } .track { height:8px; border-radius:999px; overflow:hidden; background:color-mix(in srgb,var(--vscode-foreground) 13%,transparent); } .bar { height:100%; min-width:2px; border-radius:inherit; background:var(--vscode-charts-green); } .reset { margin-top:5px; color:var(--vscode-descriptionForeground); font-size:12px; }
  .manager-panel { margin-top:18px; padding-top:8px; border-top:1px solid var(--vscode-widget-border); } .manager-heading { margin-bottom:4px; } .top-actions { display:flex; gap:2px; } .top-action { border:0; border-radius:4px; padding:8px 10px; background:transparent; text-align:left; cursor:pointer; font-size:15px; } .top-action:hover,.icon:hover { background:var(--vscode-list-hoverBackground); }
  .tabs { display:flex; margin-top:10px; padding:3px; gap:3px; border-radius:6px; background:var(--vscode-editorWidget-background); } .tab { flex:1; border:0; border-radius:4px; padding:7px 6px; background:transparent; color:var(--vscode-descriptionForeground); cursor:pointer; } .tab.active { background:var(--vscode-button-secondaryBackground); color:var(--vscode-foreground); box-shadow:0 0 0 1px var(--vscode-widget-border); }
  .host-label { margin:8px 0 2px; color:var(--vscode-descriptionForeground); font-size:11px; } .status-filter { display:flex; align-items:center; gap:8px; margin:8px 0; color:var(--vscode-descriptionForeground); font-size:12px; } .status-filter select { min-width:0; flex:1; border:1px solid var(--vscode-input-border); color:var(--vscode-dropdown-foreground); background:var(--vscode-dropdown-background); } .search { display:flex; align-items:center; gap:6px; margin:10px 0 8px; padding:0 8px; border:1px solid var(--vscode-input-border); border-radius:4px; background:var(--vscode-input-background); } .search:focus-within { border-color:var(--vscode-focusBorder); } .search-symbol { color:var(--vscode-descriptionForeground); font-size:18px; } .search input { min-width:0; flex:1; height:30px; border:0; outline:0; color:var(--vscode-input-foreground); background:transparent; } .search input::placeholder { color:var(--vscode-input-placeholderForeground); } .clear { display:none; border:0; padding:2px; color:var(--vscode-descriptionForeground); background:transparent; cursor:pointer; } .search.has-query .clear { display:block; }
  .svg-icon { width:16px; height:16px; flex:none; stroke:currentColor; fill:none; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; } .group { border:0; margin:0; border-radius:4px; } .group.drag-over { outline:1px dashed var(--vscode-focusBorder); background:var(--vscode-list-dropBackground); } .group>summary { display:flex; align-items:center; min-height:30px; cursor:pointer; list-style:none; } .group>summary::-webkit-details-marker { display:none; } .chevron { width:18px; color:var(--vscode-descriptionForeground); transition:transform .12s; } .chevron .svg-icon { width:14px; height:14px; } details:not([open]) .chevron { transform:rotate(-90deg); } .group-label { flex:1; display:flex; align-items:center; gap:6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .count { margin-left:6px; color:var(--vscode-descriptionForeground); } .group-actions { display:flex; margin-left:4px; }
  .sessions { margin-left:18px; } .session { display:flex; align-items:center; gap:7px; min-height:29px; padding:0 3px; border-radius:3px; cursor:pointer; } .session:hover { background:var(--vscode-list-hoverBackground); } .session-icon { color:var(--vscode-descriptionForeground); display:flex; } .session-title { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .session-actions { display:none; gap:1px; } .session:hover .session-actions,.session:focus-within .session-actions { display:flex; } .icon { display:flex; align-items:center; border:0; border-radius:3px; padding:3px; color:var(--vscode-descriptionForeground); background:transparent; cursor:pointer; } .empty { color:var(--vscode-descriptionForeground); margin:16px 6px; } small { font-size:12px; }
  [hidden] { display:none!important; }
  .session.current { background:var(--vscode-list-inactiveSelectionBackground); color:var(--vscode-list-inactiveSelectionForeground); }
  .session.current:focus { background:var(--vscode-list-activeSelectionBackground); color:var(--vscode-list-activeSelectionForeground); }
  .section-toggle { flex:1; }
  .session time,.updated { font-size:11px; color:var(--vscode-descriptionForeground); white-space:nowrap; }
  .session:is(:hover,:focus-within) time { display:none; }
  .stale { color:var(--vscode-editorWarning-foreground); margin-bottom:6px; }
  .empty { overflow-wrap:anywhere; }
  .top-actions,.usage-line { flex-wrap:wrap; }
  </style></head><body>
  <section class="account-panel section${accountCollapsed ? ' is-collapsed' : ''}"><div class="section-heading"><button class="section-toggle" type="button" data-section-toggle="account" aria-expanded="${String(!accountCollapsed)}"><span class="section-chevron" aria-hidden="true">⌄</span>${escapeHtml(vscode.l10n.t('ACCOUNT & USAGE'))}</button><button class="heading-action" data-command="refresh" title="${escapeHtml(vscode.l10n.t('Refresh'))}" aria-label="${escapeHtml(vscode.l10n.t('Refresh'))}">↻</button></div><div class="section-content account-content"></div></section><section class="manager-panel section${managerCollapsed ? ' is-collapsed' : ''}"><div class="section-heading manager-heading"><button class="section-toggle" type="button" data-section-toggle="manager" aria-expanded="${String(!managerCollapsed)}"><span class="section-chevron" aria-hidden="true">⌄</span>${escapeHtml(vscode.l10n.t('SESSION MANAGER'))}</button></div><div class="section-content manager-content"><div class="top-actions"><button class="top-action" data-command="newSession">＋ ${escapeHtml(vscode.l10n.t('New session'))}</button><button class="top-action" data-command="createGroup">＋ ${escapeHtml(vscode.l10n.t('New group'))}</button></div>
  <div class="host-label">${escapeHtml(vscode.env.remoteName ? vscode.l10n.t('Remote host: {0}', vscode.env.remoteName) : vscode.l10n.t('Local host'))}</div><div class="tabs" role="tablist" aria-label="${escapeHtml(vscode.l10n.t('Session scope'))}"><button class="tab ${showAll ? '' : 'active'}" role="tab" aria-selected="${String(!showAll)}" data-scope="workspace">${escapeHtml(vscode.l10n.t('Workspace'))}</button><button class="tab ${showAll ? 'active' : ''}" role="tab" aria-selected="${String(showAll)}" data-scope="all">${escapeHtml(vscode.l10n.t('All sessions'))}</button></div>
  <div class="search${query ? ' has-query' : ''}"><span class="search-symbol" aria-hidden="true">⌕</span><input id="search" type="search" value="${escapeHtml(query)}" placeholder="${escapeHtml(vscode.l10n.t('Search sessions'))}" aria-label="${escapeHtml(vscode.l10n.t('Search sessions'))}"><button class="clear" type="button" aria-label="${escapeHtml(vscode.l10n.t('Clear search'))}">×</button></div><div class="status-filter"><label for="status">${escapeHtml(vscode.l10n.t('Status'))}</label><select id="status" aria-label="${escapeHtml(vscode.l10n.t('Status'))}"><option value="all">${escapeHtml(vscode.l10n.t('All'))}</option><option value="active">${escapeHtml(vscode.l10n.t('Active'))}</option><option value="recent">${escapeHtml(vscode.l10n.t('Recently used'))}</option><option value="archived">${escapeHtml(vscode.l10n.t('Archived'))}</option></select></div>
  <main></main></div></section><script nonce="${nonce}">
  const api = acquireVsCodeApi();
  const send = message => api.postMessage(message);
  const main = document.querySelector('main');
  const search = document.querySelector('#search');
  let activeId;
  function filter() {
    const q = search.value.trim().toLocaleLowerCase();
    search.closest('.search').classList.toggle('has-query', !!search.value);
    main.querySelectorAll('.group').forEach(group => {
      let count = 0;
      group.querySelectorAll('.session').forEach(row => {
        row.hidden = !row.querySelector('.session-title').textContent.toLocaleLowerCase().includes(q);
        if (!row.hidden) count++;
      });
      group.querySelector('.count').textContent = count;
      group.hidden = !!q && !count;
      group.open = q ? count > 0 : group.dataset.expanded === 'true';
    });
  }
  function highlight(reveal) {
    main.querySelectorAll('.session').forEach(row => {
      const selected = row.dataset.openSession === activeId;
      row.classList.toggle('current', selected);
      row.setAttribute('aria-current', String(selected));
      if (selected && reveal && !search.matches(':focus') && !row.hidden) row.scrollIntoView({block:'nearest'});
    });
  }
  function updateTimes() {
    const fmt = new Intl.RelativeTimeFormat(document.documentElement.lang, {numeric:'auto',style:'short'});
    main.querySelectorAll('time').forEach(el => {
      const delta = Math.max(0, Date.now() - Number(el.dataset.time));
      const [step,unit] = delta < 60000 ? [Infinity,'second'] : delta < 3600000 ? [60000,'minute'] :
        delta < 86400000 ? [3600000,'hour'] : [86400000,'day'];
      el.textContent = fmt.format(-Math.floor(delta / step), unit);
      el.title = new Date(Number(el.dataset.time)).toLocaleString();
    });
  }
  setInterval(updateTimes, 60000);
  window.addEventListener('message', ({data}) => {
    if (data.collapsed) document.querySelectorAll('[data-section-toggle]').forEach(button => {
      const collapsed = data.collapsed[button.dataset.sectionToggle];
      button.closest('.section').classList.toggle('is-collapsed', collapsed);
      button.setAttribute('aria-expanded', String(!collapsed));
    });
    if ('account' in data) document.querySelector('.account-content').innerHTML = data.account;
    if ('list' in data) {
      const scroll = window.scrollY;
      const focusId = document.activeElement.closest('.session')?.dataset.openSession;
      main.innerHTML = data.list;
      document.querySelectorAll('[data-scope]').forEach(b => {
        const selected = (b.dataset.scope === 'all') === data.showAll;
        b.classList.toggle('active', selected);
        b.setAttribute('aria-selected', String(selected));
      });
      filter();
      updateTimes();
      highlight(false);
      if (focusId) [...main.querySelectorAll('.session')].find(r => r.dataset.openSession === focusId)?.focus({preventScroll:true});
      window.scrollTo(0, scroll);
    }
    if ('query' in data) { search.value = data.query; filter(); }
    if ('status' in data) document.querySelector('#status').value = data.status;
    if ('active' in data) { activeId = data.active; highlight(true); }
  });
  search.addEventListener('input', () => {
    filter();
    send({command:'search', query:search.value});
  });
  function clearSearch() {
    search.value = '';
    search.dispatchEvent(new Event('input'));
    search.focus();
  }
  search.addEventListener('keydown', e => { if (e.key === 'Escape') clearSearch(); });
  document.querySelector('#status')?.addEventListener('change', e => send({command:'status', status:e.target.value}));
  document.querySelector('.clear').addEventListener('click', clearSearch);
  document.addEventListener('click', e => {
    const button = e.target.closest('button');
    if (button) {
      const d = button.dataset;
      if (d.command) send({command:d.command});
      if (d.scope) send({command:'scope', showAll:d.scope === 'all'});
      if (d.sectionToggle) {
        const collapsed = button.closest('.section').classList.toggle('is-collapsed');
        button.setAttribute('aria-expanded', String(!collapsed));
        send({command:'toggleSection',section:d.sectionToggle,collapsed});
      }
      if (d.sessionCommand) send({command:d.sessionCommand, sessionId:d.sessionId});
      if (d.groupCommand) {
        e.preventDefault();
        send({command:d.groupCommand,groupName:d.groupName});
      }
      return;
    }
    const row = e.target.closest('.session');
    if (row) send({command:row.dataset.archived === 'true' ? 'restore' : 'open', sessionId:row.dataset.openSession});
  });
  main.addEventListener('toggle', e => {
    const group = e.target;
    if (!group.matches('details.group') || search.value.trim() || !main.contains(group)) return;
    if (String(group.open) === group.dataset.expanded) return;
    group.dataset.expanded = String(group.open);
    send({command:'groupState', key:group.dataset.key, open:group.open});
  }, true);
  main.addEventListener('keydown', e => {
    if (!e.target.matches('.session')) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = [...main.querySelectorAll('details[open] .session:not([hidden])')];
      rows[rows.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  });
  const dragType = 'application/x-codex-ext-session';
  main.addEventListener('dragstart', e => {
    const row = e.target.closest('.session');
    if (row) { e.dataTransfer.setData(dragType,row.dataset.openSession); e.dataTransfer.effectAllowed='move'; }
  });
  for (const type of ['dragover','dragleave','drop']) {
    main.addEventListener(type, e => {
      const group = e.target.closest('[data-drop-target]');
      if (!group || !e.dataTransfer.types.includes(dragType)) return;
      e.preventDefault();
      group.classList.toggle('drag-over', type === 'dragover');
      if (type === 'dragover') e.dataTransfer.dropEffect = 'move';
      if (type === 'drop') send({command:'drop',sessionId:e.dataTransfer.getData(dragType),
        target:group.dataset.dropTarget, groupName:group.dataset.groupName || undefined});
    });
  }
  send({command:'ready'});
  </script></body></html>`;
}

function renderGroup(key: string, sessions: readonly CodexSession[], expanded: boolean | undefined, bindings: WorkspaceBindingStore): string {
  const archived = key === 'archived';
  const groupName = key.startsWith('group:') ? key.slice(6) : undefined;
  const label = archived ? vscode.l10n.t('Archived') : groupName ?? vscode.l10n.t('Ungrouped');
  const groupActions = !archived && groupName ? `<span class="group-actions"><button class="icon" data-group-command="renameGroup" data-group-name="${escapeHtml(groupName)}" title="${escapeHtml(vscode.l10n.t('Rename group'))}" aria-label="${escapeHtml(vscode.l10n.t('Rename group'))}">${icon('edit')}</button><button class="icon" data-group-command="deleteGroup" data-group-name="${escapeHtml(groupName)}" title="${escapeHtml(vscode.l10n.t('Remove group'))}" aria-label="${escapeHtml(vscode.l10n.t('Remove group'))}">${icon('delete')}</button></span>` : '';
  const rows = sessions.map(session => renderSession(session, bindings)).join('');
  const open = expanded ?? (!archived && sessions.length > 0);
  const drop = archived ? ' data-drop-target="archived"' : ` data-drop-target="active"${groupName ? ` data-group-name="${escapeHtml(groupName)}"` : ''}`;
  const dropTitle = archived ? vscode.l10n.t('Drop a session here to archive it') : vscode.l10n.t('Drop a session here to move it');
  return `<details class="group" data-key="${escapeHtml(key)}" data-expanded="${open}"${drop}${open ? ' open' : ''}><summary title="${escapeHtml(dropTitle)}"><span class="chevron">${icon('chevron')}</span><span class="group-label">${icon(archived ? 'archive' : 'folder')}${escapeHtml(label)}</span><span class="count">${sessions.length}</span>${groupActions}</summary>${rows ? `<div class="sessions">${rows}</div>` : ''}</details>`;
}

function renderSession(session: CodexSession, bindings: WorkspaceBindingStore): string {
  const archived = Boolean(session.archived);
  const pinned = bindings.isPinned(session.sessionId);
  const actions = archived ? `<button class="icon" data-session-command="restore" data-session-id="${escapeHtml(session.sessionId)}" title="${escapeHtml(vscode.l10n.t('Restore Archived Session'))}" aria-label="${escapeHtml(vscode.l10n.t('Restore Archived Session'))}">${icon('restore')}</button>` : `<button class="icon" data-session-command="togglePin" data-session-id="${escapeHtml(session.sessionId)}" title="${escapeHtml(vscode.l10n.t(pinned ? 'Unpin session' : 'Pin session'))}" aria-label="${escapeHtml(vscode.l10n.t(pinned ? 'Unpin session' : 'Pin session'))}">${icon('pin')}</button><button class="icon" data-session-command="rename" data-session-id="${escapeHtml(session.sessionId)}" title="${escapeHtml(vscode.l10n.t('Rename session'))}" aria-label="${escapeHtml(vscode.l10n.t('Rename session'))}">${icon('edit')}</button><button class="icon" data-session-command="moveToGroup" data-session-id="${escapeHtml(session.sessionId)}" title="${escapeHtml(vscode.l10n.t('Move to group'))}" aria-label="${escapeHtml(vscode.l10n.t('Move to group'))}">${icon('move')}</button><button class="icon" data-session-command="archive" data-session-id="${escapeHtml(session.sessionId)}" title="${escapeHtml(vscode.l10n.t('Archive session'))}" aria-label="${escapeHtml(vscode.l10n.t('Archive session'))}">${icon('archive')}</button>`;
  const tooltip = archived ? vscode.l10n.t('Restore Archived Session') : vscode.l10n.t('Open Session');
  return `<div class="session" role="button" tabindex="0" draggable="true" data-open-session="${escapeHtml(session.sessionId)}" data-archived="${String(archived)}" title="${escapeHtml(tooltip)}"><span class="session-icon">${icon(archived ? 'archive' : 'chat')}</span><span class="session-title">${escapeHtml(session.title || vscode.l10n.t('Untitled session'))}</span>${session.updatedAt ? `<time data-time="${session.updatedAt}"></time>` : ''}<span class="session-actions">${actions}</span></div>`;
}

function isAction(value: unknown): value is SessionManagerAction {
  if (typeof value !== 'object' || value === null || !('command' in value)) { return false; }
  const message = value as { command?: unknown; showAll?: unknown; query?: unknown; status?: unknown; sessionId?: unknown; groupName?: unknown; target?: unknown; section?: unknown; collapsed?: unknown };
  if (message.command === 'newSession' || message.command === 'createGroup' || message.command === 'refresh') { return true; }
  if (message.command === 'toggleSection') {
    return (message.section === 'account' || message.section === 'manager') && typeof message.collapsed === 'boolean';
  }
  if (message.command === 'scope') { return typeof message.showAll === 'boolean'; }
  if (message.command === 'search') { return typeof message.query === 'string'; }
  if (message.command === 'status') { return message.status === 'all' || message.status === 'active' || message.status === 'recent' || message.status === 'archived'; }
  if (message.command === 'open' || message.command === 'rename' || message.command === 'archive' || message.command === 'restore' || message.command === 'moveToGroup' || message.command === 'togglePin') { return typeof message.sessionId === 'string'; }
  if (message.command === 'drop') { return typeof message.sessionId === 'string' && (message.target === 'active' || message.target === 'archived') && (message.groupName === undefined || typeof message.groupName === 'string'); }
  return (message.command === 'renameGroup' || message.command === 'deleteGroup') && typeof message.groupName === 'string';
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character);
}

/** Minimal codicon-like SVGs; Webviews cannot render VS Code ThemeIcon glyphs. */
function icon(kind: 'archive' | 'chat' | 'chevron' | 'delete' | 'edit' | 'folder' | 'move' | 'restore' | 'pin'): string {
  const paths: Record<typeof kind, string> = {
    archive: '<path d="M3 5h10v8H3z"/><path d="M2 3h12v2H2zM6 8h4"/>',
    chat: '<path d="M3 3h10v8H7l-3 3v-3H3z"/><path d="M6 6h4M6 8h3"/>',
    chevron: '<path d="m3 5 4 4 4-4"/>',
    delete: '<path d="M4 5h8M6 5V3h4v2M5 5l.5 8h5l.5-8M7 7v4M9 7v4"/>',
    edit: '<path d="m4 12 2.3-.5L12 5.8 10.2 4 4.5 9.7 4 12zM9.5 4.7l1.8 1.8"/>',
    folder: '<path d="M2 4h4l1.3 1.5H14v7.5H2z"/>',
    move: '<path d="M2 4h5l1 1.5h4v6.5H2z"/><path d="M7 9h6M11 6l3 3-3 3"/>',
    restore: '<path d="M4 6V3L1.5 5.5 4 8V6a5 5 0 1 1-1 3"/>',
    pin: '<path d="m5 2 6 6-2 1v3l-1 1-1-1V9L5 8z"/>'
  };
  return `<svg class="svg-icon" viewBox="0 0 16 16" aria-hidden="true">${paths[kind]}</svg>`;
}
