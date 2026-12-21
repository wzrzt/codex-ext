import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { CodexSession, SessionGroups, SessionWorkspaceBindings } from './types';

const BINDINGS_KEY = 'sessionWorkspaceBindings';
const GROUPS_KEY = 'sessionGroups';
const GROUP_NAMES_KEY = 'sessionGroupNames';
const PINNED_KEY = 'sessionPinned';
const RECENT_KEY = 'sessionRecentOpened';
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// SQLite can store extended-length Windows paths while VS Code uses ordinary paths.
function workspacePathKey(value: string): string {
  if (process.platform !== 'win32') { return resolve(value); }
  const path = value.replace(/\//g, '\\')
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  return resolve(path).toLowerCase();
}

/**
 * Persists bindings in workspaceState, which VS Code scopes to the currently
 * opened workspace. The hash remains useful if a state store is migrated or
 * inspected and prevents raw workspace paths from becoming identifiers.
 */
export class WorkspaceBindingStore {
  public constructor(private readonly workspaceState: vscode.Memento) {}

  public getCurrentWorkspaceHash(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }

    const identity = folders
      .map((folder) => folder.uri.toString())
      .sort()
      .join('\n');
    return createHash('sha256').update(identity).digest('hex');
  }

  /** Absolute folder paths captured when a new-session draft is opened. */
  public getCurrentWorkspacePaths(): readonly string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .map((folder) => resolve(folder.uri.fsPath))
      .sort();
  }

  // Compute the hash and folder set once per render, including archived rows.
  public filterWorkspace(rows: readonly CodexSession[]): CodexSession[] {
    const hash = this.getCurrentWorkspaceHash();
    if (!hash) { return []; }
    const bound = this.read();
    const roots = new Set(this.getCurrentWorkspacePaths().map(workspacePathKey));
    return rows.filter(row => bound[row.sessionId] === hash ||
      row.workspacePaths?.some(path => roots.has(workspacePathKey(path))));
  }

  public async bindToCurrentWorkspace(sessionId: string): Promise<boolean> {
    const workspaceHash = this.getCurrentWorkspaceHash();
    if (!workspaceHash) {
      return false;
    }

    await this.workspaceState.update(BINDINGS_KEY, {
      ...this.read(),
      [sessionId]: workspaceHash
    } satisfies SessionWorkspaceBindings);
    return true;
  }

  public getGroup(sessionId: string): string | undefined {
    return this.readGroups()[sessionId];
  }

  public isPinned(sessionId: string): boolean {
    return this.readPinned().includes(sessionId);
  }

  public async togglePinned(sessionId: string): Promise<boolean> {
    const pinned = new Set(this.readPinned());
    if (pinned.has(sessionId)) {
      pinned.delete(sessionId);
    } else {
      pinned.add(sessionId);
    }
    await this.workspaceState.update(PINNED_KEY, [...pinned]);
    return pinned.has(sessionId);
  }

  public async markOpened(sessionId: string): Promise<void> {
    const recent = this.workspaceState.get<Record<string, number>>(RECENT_KEY, {});
    await this.workspaceState.update(RECENT_KEY, { ...recent, [sessionId]: Date.now() });
  }

  public getLastOpened(sessionId: string): number | undefined {
    const value = this.workspaceState.get<Record<string, number>>(RECENT_KEY, {})[sessionId];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  public isRecent(sessionId: string, now = Date.now()): boolean {
    const opened = this.getLastOpened(sessionId);
    return opened !== undefined && now - opened <= RECENT_WINDOW_MS;
  }

  public sortSessions(rows: readonly CodexSession[]): CodexSession[] {
    return [...rows].sort((left, right) => {
      const pinned = Number(this.isPinned(right.sessionId)) - Number(this.isPinned(left.sessionId));
      if (pinned) { return pinned; }
      const recent = (this.getLastOpened(right.sessionId) ?? 0) - (this.getLastOpened(left.sessionId) ?? 0);
      if (recent) { return recent; }
      return (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.title.localeCompare(right.title);
    });
  }

  public getGroupNames(): readonly string[] {
    return [...new Set([...this.readGroupNames(), ...Object.values(this.readGroups())])]
      .sort((left, right) => left.localeCompare(right));
  }

  public async createGroup(name: string): Promise<void> {
    const names = new Set(this.readGroupNames());
    names.add(name);
    await this.workspaceState.update(GROUP_NAMES_KEY, [...names].sort((left, right) => left.localeCompare(right)));
  }

  public async assignGroup(sessionId: string, group: string | undefined): Promise<void> {
    const next = { ...this.readGroups() } as Record<string, string>;
    if (group) {
      next[sessionId] = group;
      await this.createGroup(group);
    } else {
      delete next[sessionId];
    }
    await this.workspaceState.update(GROUPS_KEY, next satisfies SessionGroups);
  }

  public async renameGroup(from: string, to: string): Promise<void> {
    const next = Object.fromEntries(Object.entries(this.readGroups()).map(([sessionId, group]) =>
      [sessionId, group === from ? to : group])) as SessionGroups;
    const names = this.readGroupNames().map((name) => name === from ? to : name);
    await Promise.all([
      this.workspaceState.update(GROUPS_KEY, next),
      this.workspaceState.update(GROUP_NAMES_KEY, [...new Set(names)].sort((left, right) => left.localeCompare(right)))
    ]);
  }

  public async removeGroup(name: string): Promise<void> {
    const next = Object.fromEntries(Object.entries(this.readGroups()).filter(([, group]) => group !== name)) as SessionGroups;
    await Promise.all([
      this.workspaceState.update(GROUPS_KEY, next),
      this.workspaceState.update(GROUP_NAMES_KEY, this.readGroupNames().filter((group) => group !== name))
    ]);
  }

  private read(): SessionWorkspaceBindings {
    return this.workspaceState.get<SessionWorkspaceBindings>(BINDINGS_KEY, {});
  }

  private readGroups(): SessionGroups {
    return this.workspaceState.get<SessionGroups>(GROUPS_KEY, {});
  }

  private readPinned(): readonly string[] {
    return this.workspaceState.get<readonly string[]>(PINNED_KEY, []);
  }

  private readGroupNames(): readonly string[] {
    return this.workspaceState.get<readonly string[]>(GROUP_NAMES_KEY, []);
  }
}
