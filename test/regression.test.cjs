const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { zstdCompressSync } = require('node:zlib');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const Module = require('node:module');

class Uri {
  constructor(path, fragment = '') { this.scheme = 'openai-codex'; this.path = path; this.fragment = fragment; }
  static from(obj) { return Object.assign(new Uri(obj.path), obj); }
  toString() { return this.path + '#' + this.fragment; }
}
const disposable = () => ({ dispose() {} });
const vs = {
  Uri, ViewColumn: { One: 1, Active: -1 },
  EventEmitter: class {
    event = fn => { this.listener = fn; return disposable(); };
    fire = arg => this.listener?.(arg);
  },
  l10n: { t: (s, v) => s.replace('{0}', v) },
  env: { language: 'en' },
  extensions: { getExtension: () => ({ activate: async () => {} }) },
  window: {}, commands: {}, workspace: {}
};
const load = Module._load;
Module._load = function (id, ...args) {
  return id === 'vscode' ? vs : load.call(this, id, ...args);
};
const { SessionReader, firstRecord } = require('../out/sessionReader');
const { CodexSessionClient: Client } = require('../out/codexCompanionClient');
const { SessionControlsWebviewProvider: Provider } = require('../out/sessionControlsWebviewProvider');
const { WorkspaceBindingStore: Store } = require('../out/workspaceBindingStore');
const { activate } = require('../out/extension');
Module._load = load;

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'codex-ext-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ['sessions', 'archived_sessions']) fs.mkdirSync(join(home, dir));
  const index = join(home, 'session_index.jsonl');
  fs.writeFileSync(index, '');
  function add(title, archived = false, compressed = false) {
    const id = randomUUID();
    const file = join(home, archived ? 'archived_sessions' : 'sessions', 'rollout-' + id + '.jsonl' + (compressed ? '.zst' : ''));
    const header = JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/demo' } });
    fs.writeFileSync(file, compressed ? zstdCompressSync(header + '\n') : header + '\n');
    if (title) fs.appendFileSync(index, JSON.stringify({ id, thread_name: title, updated_at: new Date().toISOString() }) + '\n');
    return { id, file, header };
  }
  return { home, add, index };
}

test('metadata-only reads, bounded concurrency, coalescing and cache invalidation', async t => {
  const { home, add } = fixture(t);
  const files = Array.from({length:12}, (_, n) => add('sample ' + n));
  for (const row of files) fs.truncateSync(row.file, 4 * 1024 * 1024);
  let bytes = 0, opens = 0, pending = 0, peak = 0;
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    const stream = create(...args);
    opens++;
    peak = Math.max(peak, ++pending);
    stream.once('close', () => { bytes += stream.bytesRead; pending--; });
    return stream;
  });
  const reader = new SessionReader();
  const one = reader.list(home);
  assert.equal(reader.list(home), one);
  assert.equal((await one).length, files.length);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 12);
  assert.equal((await reader.list(home, true)).length, 12);
  assert.equal(opens, 12);
  assert.ok(peak <= 6, 'peak open streams: ' + peak);
  assert.ok(bytes > 0 && bytes <= files.length * 16384);
  t.diagnostic(JSON.stringify({datasetBytes: files.length * 4 * 1024 * 1024, bytes, peak, warmRolloutOpens: 0}));
  fs.writeFileSync(files[0].file, files[0].header.replace('/demo','/changed') + '\n');
  const rows = await reader.list(home, true);
  assert.equal(opens, 13);
  assert.deepEqual(rows.find(s => s.sessionId === files[0].id).workspacePaths, ['/changed']);
});

test('archived, archive-only, malformed, oversized and multibyte records', async t => {
  const {home, add, index} = fixture(t);
  const archived = add('归档', true);
  const only = add(null, true);
  const bad = add('malformed');
  const internal = add('Guardian review', true);
  const zipped = zstdCompressSync && add('compressed', true, true);
  fs.writeFileSync(bad.file, '{');
  fs.appendFileSync(index, '{"broken"');
  const rows = await new SessionReader().list(home);
  for (const row of [archived, only, zipped].filter(Boolean)) {
    const found = rows.find(s => s.sessionId === row.id);
    assert.equal(found.archived, true);
    assert.deepEqual(found.workspacePaths, ['/demo']);
  }
  assert.equal(rows.find(s => s.sessionId === internal.id), undefined);
  assert.equal(rows.find(s => s.sessionId === bad.id).workspacePaths, undefined);
  fs.writeFileSync(bad.file, '好'.repeat(30000) + '\nsecond');
  assert.equal(await firstRecord(bad.file), '好'.repeat(30000));
  fs.writeFileSync(bad.file, 'x'.repeat(1048577));
  assert.equal(await firstRecord(bad.file), undefined);
});

test('read-only SQLite filters internal sources, supports automation and falls back on schema change', t => {
  try { execFileSync('sqlite3', ['-version']); } catch { return t.skip('sqlite3 CLI unavailable'); }
  return (async () => {
    const { home, add } = fixture(t);
    const file = join(home, 'state_5.sqlite');
    execFileSync('sqlite3', [file, "CREATE TABLE threads(id,title,name,cwd,archived,recency_at_ms,thread_source);" +
      "INSERT INTO threads VALUES ('a','x','任务','/demo',1,133,'automation'),('b','x','','',0,120,'subagent')," +
      "('c','x','','',0,119,'guardian_review'),('e','','','',0,1,'automation'),('d','y','','',0,2,NULL);"]);
    const reader = new SessionReader();
    const rows = await reader.list(home);
    assert.deepEqual(rows.map(s => [s.sessionId,s.archived,s.title]), [['a',true,'任务'],['d',false,'y']]);
    execFileSync('sqlite3', [file, 'ALTER TABLE threads RENAME TO old_threads;']);
    add('fallback');
    assert.equal((await reader.list(home))[0].title, 'fallback');
  })();
});

function tabs(paths, mode = 'manual') {
  const group = {viewColumn: 2};
  const closed = [], opened = [];
  group.tabs = paths.map(path => ({group, input:{uri:path}, isDirty:false}));
  group.activeTab = group.tabs[0];
  vs.window.tabGroups = { all:[group], activeTabGroup:group, close: async tab => { closed.push(tab); return true; } };
  vs.window.showWarningMessage = async () => 'Reload';
  vs.window.showInformationMessage = async () => undefined;
  vs.workspace.getConfiguration = () => ({get: () => mode});
  vs.commands.executeCommand = async (_,uri,editor,opts) => opened.push([uri.path, opts.viewColumn]);
  return {group, closed, opened};
}

test('two ambiguous drafts never auto-claim a thread or close another tab', async () => {
  const a = new Uri('/extension/panel/new','A'), b = new Uri(a.path,'B');
  const { closed, opened } = tabs([a,b,new Uri('/local/B')]);
  const client = new Client(memory());
  client.listSessions = async () => ['B','A'].map(sessionId => ({ sessionId, title:'same' }));
  vs.window.showQuickPick = async items => items[0];
  await client.reloadSessionTab({...b});
  vs.window.showQuickPick = async items => items[1];
  await client.reloadSessionTab(a);
  assert.deepEqual(opened, [['/local/B',2],['/local/A',2]]);
  assert.equal(closed.length,0);
});

test('wake requires consent, rechecks tab and handles a cancelled close', async () => {
  const {group,closed,opened} = tabs([new Uri('/local/a'),new Uri('/local/b')]);
  const client = new Client(memory());
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  vs.window.showInformationMessage = async () => { group.activeTab = group.tabs[1]; return 'Reload'; };
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  group.activeTab.isDirty = true;
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  group.activeTab.isDirty = false;
  await client.recoverConversationTabsAfterSleep();
  assert.deepEqual(closed,[group.tabs[1]]);
  assert.deepEqual(opened,[['/local/b',2]]);
  vs.window.tabGroups.close = async () => false;
  await client.reloadSessionTab(group.tabs[0].input.uri);
  assert.equal(opened.length,1);
});

function memory() {
  const map = new Map();
  return { get: (k,d) => map.get(k) ?? d, update: async (k,v) => map.set(k,v) };
}

test('restores an open conversation once without changing its group lock', async t => {
  const uri = new Uri('/local/first');
  const { group: left } = tabs([uri]);
  left.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [], locked: true };
  vs.window.tabGroups.all.push(right);
  const [tab] = left.tabs;
  const state = memory();
  await state.update('sessionControls.openOrder', [uri.path, '/local/closed']);
  await state.update('sessionControls.columns', { [uri.path]: 2, '/local/closed': 2 });
  const client = new Client(state);
  const restored = [];
  vs.commands.executeCommand = async (_, source, editor, options) => {
    restored.push({ source, editor, options });
    right.tabs.push(left.tabs.pop());
    tab.group = right;
  };
  const restoration = client.startRestoring();
  t.after(() => restoration.dispose());
  client.syncConversationTabs();
  assert.deepEqual(restored, []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored.length, 1);
  assert.equal(restored[0].source, uri);
  assert.equal(restored[0].options.viewColumn, 2);
  assert.equal(restored[0].options.preserveFocus, true);
  assert.equal(right.locked, true);

  left.tabs.push(right.tabs.pop());
  tab.group = left;
  client.syncConversationTabs();
  assert.equal(restored.length, 1);
  assert.equal(state.get('sessionControls.columns')[uri.path], 1);
});

test('reuses an open conversation and follows the oldest remaining Codex tab', async () => {
  const draft = new Uri('/extension/panel/new', 'draft');
  const existing = new Uri('/local/other', 'original');
  const { group: left, opened } = tabs([existing]);
  left.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [] };
  const tab = { group: right, input: { uri: draft } };
  right.tabs.push(tab);
  vs.window.tabGroups.all.push(right);
  const state = memory();
  await state.update('sessionControls.openOrder', [draft.toString(), existing.path]);
  const client = new Client(state);
  await client.openSession({ sessionId: 'other' });
  await client.openSession({ sessionId: 'fresh' });
  await client.createSession();
  assert.deepEqual(opened, [[existing.path, 1], ['/local/fresh', 2], [draft.path, 2]]);

  tab.input.uri = new Uri('/local/sent');
  client.syncConversationTabs();
  await client.openSession({ sessionId: 'next' });
  assert.deepEqual(opened.at(-1), ['/local/next', 2]);
  right.tabs.length = 0;
  client.syncConversationTabs();
  await client.openSession({ sessionId: 'after-close' });
  assert.deepEqual(opened.at(-1), ['/local/after-close', 1]);
});

for (const path of ['/local/recent', '/extension/panel/new']) {
  test('routes a newly activated ' + path + ' back to the focused Codex group', () => {
    const { group, opened } = tabs([new Uri('/local/source')]);
    group.locked = true;
    const other = { viewColumn: 1, tabs: [] };
    const groups = vs.window.tabGroups;
    groups.all.unshift(other);
    const client = new Client(memory());
    client.syncWindowTabs();
    const tab = { group: other, input: { uri: new Uri(path) } };
    other.tabs.push(tab);
    client.syncWindowTabs([tab]);
    assert.deepEqual(opened, []);
    groups.activeTabGroup = other;
    other.activeTab = tab;
    client.syncWindowTabs();
    client.syncWindowTabs();
    assert.deepEqual(opened, [[path, 2]]);
    assert.equal(group.locked, true);
  });
}

test('ignores existing conversations, background tabs and Codex Ext opens', async () => {
  const { group, opened } = tabs([new Uri('/local/source')]);
  const other = { viewColumn: 1, tabs: [] };
  const groups = vs.window.tabGroups;
  groups.all.unshift(other);
  const client = new Client(memory());
  client.syncWindowTabs();
  function add(uri, focus) {
    const tab = { group: other, input: { uri } };
    other.tabs.push(tab);
    if (focus) {
      groups.activeTabGroup = other;
      other.activeTab = tab;
    }
    client.syncWindowTabs([tab]);
  }
  add(new Uri('/local/background'), false);
  add(new Uri('/local/source'), true);
  assert.deepEqual(opened, []);
  groups.activeTabGroup = group;
  client.syncWindowTabs();
  vs.commands.executeCommand = async (_, uri, editor, opts) => {
    opened.push([uri.path, opts.viewColumn]);
    if (opened.length === 1) { add(uri, true); }
  };
  await client.openSession({ sessionId: 'own' });
  assert.equal(opened.length, 1);
});

test('offers bridge installation only when the bridge command is unavailable', async () => {
  const client = new Client(memory());
  vs.commands.executeCommand = async command => { throw new Error(`command '${command}' not found`); };
  await assert.rejects(client.readUsage(), /Install and enable Codex Ext Local Bridge/);
  vs.commands.executeCommand = async () => { throw new Error('Codex usage request failed. DNS resolution failed.'); };
  await assert.rejects(client.readUsage(), /Could not read local Codex usage: Codex usage request failed. DNS resolution failed/);
  vs.commands.executeCommand = async () => undefined;
  await assert.rejects(client.readUsage(), /The local usage bridge returned no data/);
});

function attach(provider) {
  let receive;
  const messages = [];
  const webview = {onDidReceiveMessage: f => { receive=f; }, postMessage: msg => messages.push(msg)};
  provider.resolveWebviewView({webview,visible:true,onDidDispose:disposable,onDidChangeVisibility:disposable});
  receive({command:'ready'});
  return {webview,receive,messages};
}
test('workspace scope, archive group state and stale usage survive independent updates', () => {
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  const state = memory();
  const make = () => new Provider(false,new Store(state),state);
  const provider = make();
  const {webview,messages,receive} = attach(provider);
  const original = webview.html;
  assert.deepEqual(webview.options.localResourceRoots, []);
  provider.setSessions([{title:'local',sessionId:'1',workspacePaths:['/demo']},
    {title:'<b>elsewhere</b>',sessionId:'2',workspacePaths:['/another'],archived:true}]);
  assert.doesNotMatch(messages.at(-1).list,/elsewhere/);
  provider.setShowAll(true);
  assert.match(messages.at(-1).list,/&lt;b&gt;elsewhere/);
  receive({command:'groupState',key:'archived',open:true});
  receive({command:'toggleSection',section:'account',collapsed:true});
  provider.setUsage({windows:[{remainingPercent:61,label:'Weekly'}],fetchedAt:Date.now()});
  provider.setUsageError(Error('offline'));
  assert.match(messages.at(-1).account,/61% remaining/);
  assert.match(messages.at(-1).account,/Refresh failed/);
  provider.setUsage({windows:[],usageBlocked:true,fetchedAt:Date.now()});
  assert.match(messages.at(-1).account,/currently unavailable/);
  assert.equal(webview.html,original);
  const next = attach(make());
  assert.match(next.messages[0].list,/data-key="archived" data-expanded="true"/);
  assert.match(next.webview.html,/account-panel section is-collapsed/);
  assert.notEqual(next.webview.html.match(/nonce="([^"]+)"/)[1], original.match(/nonce="([^"]+)"/)[1]);
});

test('pins and recent status ordering are workspace-local', async () => {
  const state = memory();
  const store = new Store(state);
  await store.markOpened('old');
  await new Promise(resolve => setTimeout(resolve, 2));
  await store.markOpened('new');
  await store.togglePinned('old');
  const rows = store.sortSessions([
    {sessionId:'new', title:'New', updatedAt:100},
    {sessionId:'old', title:'Old', updatedAt:200}
  ]);
  assert.deepEqual(rows.map(row => row.sessionId), ['old','new']);
  assert.equal(store.isPinned('old'), true);
  assert.equal(store.isRecent('new'), true);
});

test('run the actual sidebar search and clear handlers with active and archived rows', () => {
  const state = memory();
  const {webview} = attach(new Provider(true,new Store(state),state));
  const listeners = {};
  const sent = [];
  const make = name => ({addEventListener:(event,fn)=>{listeners[name+event]=fn;}});
  const search = {...make('search'), value:'', closest:()=>({classList:{toggle(){}}}),
    dispatchEvent:event=>listeners.searchinput(event),focus(){}};
  const group = (title,expanded) => {
    const row = {querySelector:()=>({textContent:title})};
    const count = {};
    return {dataset:{expanded},row,count,querySelectorAll:()=>[row],querySelector:()=>count};
  };
  const groups = [group('First','true'),group('Archived 你好','false')];
  const main = {...make('main'),querySelectorAll:()=>groups};
  const elements = {main,'#search':search,'.clear':make('clear')};
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script,{document:{...make('document'),querySelector:k=>elements[k]},
    window:make('window'), setInterval(){}, Event, acquireVsCodeApi:()=>({postMessage:m=>sent.push(m)})});
  search.value='你好';
  listeners.searchinput();
  assert.equal(groups[0].row.hidden,true);
  assert.equal(groups[1].open,true);
  assert.equal(groups[1].count.textContent,1);
  listeners.clearclick();
  assert.equal(groups[0].row.hidden,false);
  assert.equal(groups[1].open,false);
  assert.equal(sent.at(-1).query,'');
});

test('all commands registered, usage never blocks sessions and All sessions never binds', async t => {
  tabs([]);
  let provider, showAll = true, finishUsage;
  const state = memory();
  const commands = new Map();
  const ctx = {subscriptions:[],workspaceState:state};
  t.after(() => ctx.subscriptions.forEach(d=>d?.dispose?.()));
  vs.commands.registerCommand = (name,fn) => { commands.set(name,fn); return disposable(); };
  vs.commands.executeCommand = async () => {};
  vs.workspace.getConfiguration = () => ({get:(_,d)=>typeof d === 'boolean' ? showAll : d});
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  vs.workspace.onDidChangeConfiguration = vs.workspace.onDidChangeWorkspaceFolders = disposable;
  vs.window.onDidChangeWindowState = disposable;
  vs.window.tabGroups.onDidChangeTabs = vs.window.tabGroups.onDidChangeTabGroups = disposable;
  vs.window.registerWebviewViewProvider = (_,p) => { provider = p; return disposable(); };
  t.mock.method(Client.prototype,'listSessions',async()=>[{sessionId:'s',title:'Session',workspacePaths:['/elsewhere']}]);
  t.mock.method(Client.prototype,'openSession',async()=>{});
  t.mock.method(Client.prototype,'readUsage',()=>new Promise(resolve=>{finishUsage=resolve;}));
  activate(ctx);
  const {messages} = attach(provider);
  for (const {command} of require('../package.json').contributes.commands) assert.ok(commands.has(command),command);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(messages.some(m=>m.list?.includes('data-open-session="s"')));
  await commands.get('codexWorkspaceSessions.openSession')('s');
  assert.equal(state.get('sessionWorkspaceBindings'),undefined);
  showAll=false;
  provider.setShowAll(false);
  assert.equal(provider.scopedSessions().length,0);
  finishUsage({windows:[],fetchedAt:Date.now()});
});
