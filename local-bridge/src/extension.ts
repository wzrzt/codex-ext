import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import * as readline from 'node:readline';

interface UsageWindow {
  readonly id: string;
  readonly label: string;
  readonly remainingPercent?: number;
  readonly resetsAt?: number;
}

interface UsageSnapshot {
  readonly windows: readonly UsageWindow[];
  readonly fetchedAt: number;
  readonly usageBlocked: boolean;
  readonly accountEmail?: string;
  readonly planType?: string;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason?: unknown) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand(
    'codexExt.localBridge.readUsage',
    () => readUsage()
  ));
}

export function deactivate(): void {}

async function readUsage(): Promise<UsageSnapshot> {
  const [limits, account] = await withAppServer((request) => Promise.all([
    request('account/rateLimits/read', {}),
    request('account/read', {})
  ]));
  return parseUsage(limits, account);
}

async function withAppServer<T>(action: (request: Request) => Promise<T>): Promise<T> {
  const executable = await findLocalCodexExecutable().catch((error: NodeJS.ErrnoException) => {
    if (error.code == null) { throw error; }
    throw new Error(`Could not inspect local Codex installations. ${diagnosticSummary(error.code)}`);
  });
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  return new Promise<T>((resolve, reject) => {
    const child = spawn(executable, ['app-server'], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    const output = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, PendingRequest>();
    let nextId = 1;
    let finished = false;
    let initialized = false;
    let diagnostics = '';
    const fail = (detail = '') => {
      if (finished) { return; }
      const stage = initialized ? 'Codex usage request failed.' : 'Could not start the local Codex app server.';
      const reason = diagnosticSummary(`${detail}\n${diagnostics}`);
      console.warn('Codex Ext Local Bridge:', stage, reason);
      finish(new Error(`${stage} ${reason}`));
    };

    const finish = (error?: Error, value?: T): void => {
      if (finished) { return; }
      finished = true;
      output.close();
      child.stdin.end();
      child.kill();
      for (const pendingRequest of pending.values()) {
        clearTimeout(pendingRequest.timeout);
        pendingRequest.reject(error ?? new Error('Codex app server closed.'));
      }
      pending.clear();
      error ? reject(error) : resolve(value as T);
    };
    const send = (message: unknown): void => {
      if (!finished) { child.stdin.write(`${JSON.stringify(message)}\n`); }
    };
    const request: Request = (method, params) => new Promise<unknown>((resolveRequest, rejectRequest) => {
      if (finished) { rejectRequest(new Error('Codex app server is unavailable.')); return; }
      const id = nextId++;
      const timeout = setTimeout(() => {
        pending.delete(id);
        rejectRequest(new Error(`Codex request timed out: ${method}`));
      }, 20_000);
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timeout });
      send({ id, method, params });
    });

    child.once('error', (error) => fail(error.message));
    child.once('close', () => fail());
    child.stdin.once('error', (error) => fail(error.message));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics = (diagnostics + chunk).slice(-8192);
    });
    output.on('line', (line) => {
      let message: unknown;
      try { message = JSON.parse(line); } catch { return; }
      if (!isRecord(message)) { return; }
      if (typeof message.method === 'string') {
        if (typeof message.id === 'number') {
          send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } });
        }
        return;
      }
      if (typeof message.id !== 'number') { return; }
      const pendingRequest = pending.get(message.id);
      if (!pendingRequest) { return; }
      pending.delete(message.id);
      clearTimeout(pendingRequest.timeout);
      if (isRecord(message.error)) {
        pendingRequest.reject(new Error(typeof message.error.message === 'string' ? message.error.message : 'Codex request failed.'));
      } else {
        pendingRequest.resolve(message.result);
      }
    });
    void (async () => {
      try {
        await request('initialize', { clientInfo: { name: 'codex-ext-local-bridge', version: '0.1.0' } });
        initialized = true;
        send({ method: 'initialized', params: {} });
        finish(undefined, await action(request));
      } catch (error) {
        fail(error instanceof Error ? error.message : '');
      }
    })();
  });
}

async function findLocalCodexExecutable(): Promise<string> {
  const home = homedir();
  const mac = process.platform === 'darwin';
  const windows = process.platform === 'win32';
  const platform = mac ? 'macos' : windows ? 'windows' : 'linux';
  const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const executable = windows ? 'codex.exe' : 'codex';
  const bundled = join('bin', `${platform}-${architecture}`, executable);
  const officialExtension = vscode.extensions.getExtension('openai.chatgpt');
  if (officialExtension) {
    const candidate = join(officialExtension.extensionPath, bundled);
    if (await isExecutable(candidate)) { return candidate; }
  }
  if (mac) {
    for (const root of ['/Applications', join(home, 'Applications')]) {
      for (const app of ['ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        'Codex.app/Contents/Resources/codex']) {
        const candidate = join(root, app);
        if (await isExecutable(candidate)) { return candidate; }
      }
    }
  }

  // The UI extension can run in a remote window where the extension registry only exposes the remote Codex installation.
  for (const root of new Set([dirname(dirname(__dirname)), join(home, '.vscode', 'extensions')])) {
    const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (!canSkipPath(error)) { throw error; }
      return [];
    });
    const installations = entries.filter(entry => /^openai\.chatgpt-\d/.test(entry))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
    for (const installation of installations) {
      const candidate = join(root, installation, bundled);
      if (await isExecutable(candidate)) { return candidate; }
    }
  }

  const directories = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  if (mac) { directories.push('/opt/homebrew/bin', '/usr/local/bin'); }
  directories.push(join(home, '.bun', 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'));
  for (const directory of new Set(directories)) {
    const candidate = join(directory, executable);
    if (await isExecutable(candidate)) {
      return (mac ? await nativeMacCli(candidate, architecture) : undefined) ?? candidate;
    }
  }
  throw new Error('No executable Codex installation was found on the VS Code client. Install OpenAI Codex locally.');
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) { return false; }
    await access(path, constants.X_OK);
    return true;
  } catch (error) {
    if (canSkipPath(error as NodeJS.ErrnoException)) { return false; }
    throw error;
  }
}

function canSkipPath(error: NodeJS.ErrnoException): boolean {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code ?? '');
}

async function nativeMacCli(path: string, architecture: string): Promise<string | undefined> {
  const target = await realpath(path);
  if (!target.endsWith('/@openai/codex/bin/codex.js')) { return undefined; }
  // The npm launcher requires Node.js on PATH, which may be absent in a GUI-launched extension host.
  const cli = dirname(dirname(target));
  const vendor = join(`codex-darwin-${process.arch}`, 'vendor', `${architecture}-apple-darwin`);
  for (const root of [dirname(cli), join(cli, 'node_modules', '@openai')]) {
    for (const suffix of ['bin/codex', 'codex/codex']) {
      const binary = join(root, vendor, suffix);
      if (await isExecutable(binary)) { return binary; }
    }
  }
  return undefined;
}

function diagnosticSummary(detail: string): string {
  // Both stderr and RPC errors may contain credentials, account data, or request bodies.
  if (/\bproxy\b|\b407\b/i.test(detail)) { return 'A proxy error was reported.'; }
  if (/certificate|\bCERT_[A-Z_]+\b|\bTLS\b|\bSSL\b/i.test(detail)) { return 'A TLS or certificate error was reported.'; }
  if (/\bENOTFOUND\b|\bEAI_AGAIN\b|\bDNS\b/i.test(detail)) { return 'DNS resolution failed.'; }
  if (/timed?\s*out|\bETIMEDOUT\b/i.test(detail)) { return 'The request timed out.'; }
  if (/\bECONN(?:RESET|REFUSED)\b|connection (?:reset|refused)/i.test(detail)) { return 'The connection was reset or refused.'; }
  const status = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*([45]\d\d)\b/i.exec(detail)?.[1];
  if (status) { return `The service returned HTTP ${status}.`; }
  if (/\bEACCES\b|\bEPERM\b/i.test(detail)) { return 'Permission was denied.'; }
  if (/\bENOENT\b|\bENOEXEC\b/i.test(detail)) { return 'The executable or its runtime could not be launched.'; }
  return 'Codex returned no recognized diagnostic.';
}

function parseUsage(response: unknown, accountResponse: unknown): UsageSnapshot {
  const fetchedAt = Date.now();
  const account = isRecord(accountResponse) && isRecord(accountResponse.account) ? accountResponse.account : undefined;
  const accountEmail = account && typeof account.email === 'string' ? account.email : undefined;
  const planType = account && typeof account.planType === 'string' ? account.planType : undefined;
  if (!isRecord(response)) { return { windows: [], fetchedAt, usageBlocked: false, accountEmail, planType }; }
  const rateLimits = isRecord(response.rateLimits) ? response.rateLimits : undefined;
  const byId = isRecord(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : undefined;
  const buckets = byId
    ? Object.entries(byId).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    : rateLimits ? [[typeof rateLimits.limitId === 'string' ? rateLimits.limitId : 'codex', rateLimits] as const] : [];
  const windows: UsageWindow[] = [];
  for (const [limitId, bucket] of buckets) {
    const limitName = typeof bucket.limitName === 'string' && bucket.limitName.trim() ? bucket.limitName : limitId;
    for (const [kind, fallback] of [['primary', 'Primary'], ['secondary', 'Secondary']] as const) {
      const window = bucket[kind];
      if (!isRecord(window)) { continue; }
      const used = window.usedPercent;
      const remainingPercent = typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100
        ? Math.floor((100 - used) * 10) / 10 : undefined;
      const duration = typeof window.windowDurationMins === 'number' && window.windowDurationMins > 0
        ? formatDuration(window.windowDurationMins) : fallback;
      const resetsAt = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0
        ? window.resetsAt * 1000 : undefined;
      windows.push({ id: `${limitId}:${kind}`, label: `${limitName} · ${duration}`, remainingPercent, resetsAt });
    }
  }
  return { windows, fetchedAt, usageBlocked: response.ordinaryUsageAllowed === false, accountEmail, planType };
}

function formatDuration(minutes: number): string {
  if (minutes % 1440 === 0) { return `${minutes / 1440}d`; }
  if (minutes % 60 === 0) { return `${minutes / 60}h`; }
  return `${minutes}m`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
