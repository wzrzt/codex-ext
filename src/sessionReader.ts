import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import { CodexSession } from './types';

const run = promisify(execFile);
const idPattern = /(?:^|-)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
const metadataLimit = 1024 * 1024;

async function findSqlite(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const dirs = [...new Set([...(windows ? [] : ['/usr/bin']), ...(process.env.PATH ?? '').split(delimiter)])];
  for (const dir of dirs.filter(isAbsolute)) {
    const file = join(dir, windows ? 'sqlite3.exe' : 'sqlite3');
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) { return file; }
    } catch { /* Continue through absolute PATH entries on this host. */ }
  }
  return undefined;
}

async function stamp(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
  } catch { return ''; }
}

// Bound both the metadata allocation and concurrent file descriptors. Never
// retain the conversation body, even when the record is missing a newline.
export async function firstRecord(file: string): Promise<string | undefined> {
  const compressed = file.endsWith('.zst');
  if (compressed && typeof createZstdDecompress !== 'function') { return undefined; }
  const source = createReadStream(file, { highWaterMark: 8192 });
  const input = compressed ? source.pipe(createZstdDecompress()) : source;
  if (compressed) { source.on('error', error => input.destroy(error)); }
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > metadataLimit) { return undefined; }
      parts.push(part);
      if (end >= 0) { break; }
    }
    return Buffer.concat(parts).toString('utf8');
  } finally {
    input.destroy();
    source.destroy();
    if (!source.closed) { await new Promise<void>(resolve => source.once('close', resolve)); }
  }
}

interface Metadata {
  sessionId: string;
  workspacePaths: readonly string[];
  internal: boolean;
  source?: 'user' | 'automation';
}

export class SessionReader {
  private sqlite?: Promise<string | undefined>;
  private readonly pending = new Map<string, Promise<readonly CodexSession[]>>();
  private cache?: { home: string; stamp: string; rows: readonly CodexSession[]; until: number };
  private readonly metadata = new Map<string, { stamp: string; value: Metadata }>();

  public list(home: string, force = false): Promise<readonly CodexSession[]> {
    const running = this.pending.get(home);
    if (running) {
      if (!force) { return running; }
      const retry = () => this.pending.get(home) ?? this.list(home, true);
      return running.then(retry, retry);
    }
    const task = this.read(home, force).finally(() => this.pending.delete(home));
    this.pending.set(home, task);
    return task;
  }

  private async read(home: string, force: boolean): Promise<readonly CodexSession[]> {
    const paths = [join(home, 'state_5.sqlite'), join(home, 'sqlite', 'state_5.sqlite')];
    const index = join(home, 'session_index.jsonl');
    const stamps = await Promise.all([...paths, ...paths.map(p => p + '-wal'), index,
      join(home, 'sessions'), join(home, 'archived_sessions')].map(stamp));
    const key = stamps.join('|');
    if (!force && this.cache?.home === home && this.cache.stamp === key && this.cache.until > Date.now()) {
      return this.cache.rows;
    }
    const latest = new Map<string, IndexedSession>();
    let failure: unknown;
    try {
      const contents = await readFile(index, 'utf8');
      for (const line of contents.split(/\r?\n/)) {
        const item = parseIndexLine(line);
        if (item && item.updatedAt >= (latest.get(item.sessionId)?.updatedAt ?? -Infinity)) {
          latest.set(item.sessionId, item);
        }
      }
    } catch (error) { failure = error; }
    const exe = await (this.sqlite ??= findSqlite());
    const db = exe && await this.database(exe, paths.filter((_, i) => stamps[i]), latest);
    const rows = db || await this.fallback(home, latest);
    if (!db && !rows.length && failure) {
      throw new Error(vscode.l10n.t('Unable to read Codex session index at {0}: {1}', index, String(failure)));
    }
    this.cache = { home, stamp: key, rows, until: Date.now() + (db ? 120000 : 60000) };
    return rows;
  }

  private async database(exe: string, paths: string[], titles: Map<string, IndexedSession>): Promise<CodexSession[] | undefined> {
    const query = [
      'SELECT hex(id), hex(title), hex(name), hex(cwd), hex(thread_source),',
      'CASE WHEN archived THEN 1 ELSE 0 END, COALESCE(recency_at_ms, 0)',
      'FROM threads',
      "WHERE COALESCE(thread_source, 'user') = 'user' OR (thread_source = 'automation' AND archived = 1)",
      'ORDER BY recency_at_ms DESC, id DESC;'
    ].join(' ');
    for (const file of paths) {
      try {
        const { stdout } = await run(exe, ['-readonly', '-separator', '\t', file, query],
          { timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
        return stdout.split(/\r?\n/).flatMap((line): CodexSession[] => {
          const [id, title, name, cwd, source, archived, time] = line.split('\t');
          const sessionId = decodeSqliteHex(id);
          if (!sessionId) { return []; }
          const displayTitle = decodeSqliteHex(name)?.trim() || titles.get(sessionId)?.title?.trim() || decodeSqliteHex(title)?.trim();
          if (!displayTitle) { return []; }
          const folder = decodeSqliteHex(cwd);
          return [{
            sessionId, title: displayTitle,
            workspacePaths: folder ? [folder] : [], archived: archived === '1',
            updatedAt: parseEpochMilliseconds(Number(time)),
            source: decodeSqliteHex(source) === 'automation' ? 'automation' : 'user'
          }];
        });
      } catch { /* Missing schema or unreadable database: use the alternate path, then JSONL. */ }
    }
    return undefined;
  }

  private async fallback(home: string, latest: Map<string, IndexedSession>): Promise<CodexSession[]> {
    const files = new Map<string, { file: string; archived: boolean }>();
    for (const archived of [false, true]) {
      const root = join(home, archived ? 'archived_sessions' : 'sessions');
      const entries = await readdir(root, { recursive: true }).catch(() => [] as string[]);
      for (const entry of entries) {
        const id = entry.match(idPattern)?.[1];
        if (id && (archived || latest.has(id))) { files.set(id, { file: join(root, entry), archived }); }
      }
    }
    const live = new Set([...files.values()].map(entry => entry.file));
    for (const file of this.metadata.keys()) {
      if (!live.has(file)) { this.metadata.delete(file); }
    }
    const records = new Map<string, Metadata>();
    const queue = files.entries();
    const worker = async (): Promise<void> => {
      for (const [id, { file }] of queue) {
        try {
          const key = await stamp(file);
          if (!key) { continue; }
          const cached = this.metadata.get(file);
          const value = cached?.stamp === key ? cached.value : parseSessionMetadata(await firstRecord(file) ?? '');
          if (value?.sessionId === id) {
            this.metadata.set(file, { stamp: key, value });
            records.set(id, value);
          }
        } catch { /* A missing or corrupt rollout must not drop other workspaces. */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.size) }, worker));
    const rows: CodexSession[] = [];
    for (const sessionId of new Set([...latest.keys(), ...files.keys()])) {
      const item = latest.get(sessionId);
      const meta = records.get(sessionId);
      if (meta?.internal || (meta?.source === 'automation' && !item?.title?.trim()) || (item && isGuardianReview(item.title))) { continue; }
      rows.push({ sessionId, title: item?.title || vscode.l10n.t('Archived session'),
        updatedAt: item?.updatedAt, archived: files.get(sessionId)?.archived ?? false,
        workspacePaths: meta?.workspacePaths });
    }
    return rows.sort((a,b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }
}

interface IndexedSession extends CodexSession {
  readonly updatedAt: number;
}

function parseIndexLine(line: string): IndexedSession | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.thread_name !== 'string') {
      return undefined;
    }
    const updatedAt = Date.parse(typeof row.updated_at === 'string' ? row.updated_at : '');
    if (!Number.isFinite(updatedAt)) {
      return undefined;
    }
    return { sessionId: row.id, title: row.thread_name, updatedAt };
  } catch {
    // The last JSONL line can be incomplete while Codex is writing it.
    return undefined;
  }
}

function parseEpochMilliseconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function decodeSqliteHex(value: string | undefined): string | undefined {
  if (!value || value.length % 2 !== 0 || !/^[\da-f]+$/i.test(value)) {
    return undefined;
  }
  return Buffer.from(value, 'hex').toString('utf8');
}

function isGuardianReview(title: string): boolean {
  return title.trim().toLocaleLowerCase() === 'guardian review';
}

function parseSessionMetadata(contents: string): Metadata | undefined {
  const firstLine = contents.split(/\r?\n/, 1)[0];
  try {
    const record: unknown = JSON.parse(firstLine);
    if (!isRecord(record) || record.type !== 'session_meta' || !isRecord(record.payload)) {
      return undefined;
    }
    const payload = record.payload;
    const sessionId = typeof payload.id === 'string' ? payload.id : undefined;
    if (!sessionId) {
      return undefined;
    }
    const roots = [
      typeof payload.cwd === 'string' ? payload.cwd : undefined,
      ...(Array.isArray(payload.runtime_workspace_roots)
        ? payload.runtime_workspace_roots.filter((root): root is string => typeof root === 'string')
        : [])
    ].filter((path): path is string => Boolean(path));
    const internal = ['guardian_review', 'subagent'].includes(String(payload.thread_source)) ||
      (isRecord(payload.source) && 'subagent' in payload.source);
    const source = payload.thread_source === 'automation' ? 'automation' : payload.thread_source === 'user' ? 'user' : undefined;
    return { sessionId, internal, source, workspacePaths: [...new Set(roots)] };
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
