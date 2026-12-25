'use strict';

// The app turned remote control on by itself at every start: /remote-control
// typed into the orchestrator's terminal, and Codex's remote daemon for every
// fresh Codex agent. Now neither happens unless `remoteControlAtBoot` is true.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('./load-ts.cjs');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const { remoteControlAtBoot, bootRemoteControlCommand, remoteControlCommandForProvider } =
  loadTs('src/shared/providerAutomation.ts');
const { CodexDaemons } = loadTs('src/main/codexDaemons.ts');
const codexRemote = loadTs('src/shared/codexRemote.ts');

const posixOnly = { skip: process.platform === 'win32' ? 'the app starts no Codex daemon on Windows' : false };

test('remote control at startup is off unless the setting says true', () => {
  assert.equal(remoteControlAtBoot({}), false);
  assert.equal(remoteControlAtBoot({ remoteControlAtBoot: undefined }), false);
  assert.equal(remoteControlAtBoot({ remoteControlAtBoot: true }), true);
  assert.equal(remoteControlAtBoot({ remoteControlAtBoot: false }), false);
});

test('the boot command follows the setting, and the manual command does not', () => {
  assert.equal(bootRemoteControlCommand({ remoteControlAtBoot: true }, 'claude', 'Michael'), '/remote-control Michael');
  assert.equal(bootRemoteControlCommand({}, 'claude', 'Michael'), null);
  assert.equal(bootRemoteControlCommand({ remoteControlAtBoot: false }, 'claude', 'Michael'), null);
  assert.equal(bootRemoteControlCommand({ remoteControlAtBoot: true }, 'codex', 'Michael'), null);
  assert.equal(remoteControlCommandForProvider('claude', 'Michael'), '/remote-control Michael');
});

test('the orchestrator boot asks for the command through the setting', () => {
  const hook = read('src/renderer/src/hooks/useHive.ts');
  assert.match(hook, /const remoteCommand = bootRemoteControlCommand\(config, godProvider, godName\);/);
  assert.doesNotMatch(hook, /remoteControlCommandForProvider/, 'a boot path skips the setting');
});

/** A Codex home with a space in its path, whose stored flag is `enabled` (null: never enabled). */
function codexHome(t, enabled) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md remote '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (enabled !== null) {
    fs.mkdirSync(path.join(home, 'app-server-daemon'));
    fs.writeFileSync(path.join(home, 'app-server-daemon', 'settings.json'), JSON.stringify({ remoteControlEnabled: enabled }));
  }
  return home;
}

function daemons(ok = true) {
  const calls = [];
  const d = new CodexDaemons({
    run: async (_exe, args, env) => { calls.push({ args, home: env.CODEX_HOME }); return ok ? { ok } : { ok, error: 'no' }; },
    identities: async () => new Map(),
    platform: 'darwin'
  });
  return { d, calls };
}

test('turning Codex remote off clears the flag Codex stored for later daemon starts', async (t) => {
  const home = codexHome(t, true);
  const { d, calls } = daemons();
  d.remember('dev-1', { home, executable: 'codex', env: {} });
  await d.turnOffRemote('dev-1', { home, executable: 'codex', env: {} });
  assert.deepEqual(calls, [{ args: ['app-server', 'daemon', 'disable-remote-control'], home }]);
  assert.equal(d.has('dev-1'), false, 'the daemon this run started is not stopped');
});

test('a home where remote was never enabled, or is already off, runs no command', async (t) => {
  for (const enabled of [null, false]) {
    const { d, calls } = daemons();
    await d.turnOffRemote('dev-1', { home: codexHome(t, enabled), executable: 'codex', env: {} });
    assert.deepEqual(calls, []);
  }
});

test('a failed disable still stops the daemon', async (t) => {
  const home = codexHome(t, true);
  const { d } = daemons(false);
  d.remember('dev-1', { home, executable: 'codex', env: {} });
  await d.turnOffRemote('dev-1', { home, executable: 'codex', env: {} });
  assert.equal(d.has('dev-1'), false);
});

/** The real enableCodexRemoteForSpawn, lifted out of main with its edges replaced. */
function spawnHook(config) {
  const text = read('src/main/index.ts');
  const source = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
  const node = source.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'enableCodexRemoteForSpawn');
  assert.ok(node, 'enableCodexRemoteForSpawn is gone');
  const js = ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const calls = [];
  const deps = {
    ...fs, ...codexRemote, join: path.join, dirname: path.dirname, resolve: path.resolve,
    console: { log() {}, warn() {} },
    codexRemoteAliasPath: (home, id) => codexRemote.codexRemoteAliasPath(home, id, path.join(home, 'alias')),
    remoteControlAtBoot, readConfig: () => config, resolveCliCommand: (c) => c,
    runCodexDaemonCommand: async (_exe, args) => { calls.push(args.at(-1)); return { ok: false, error: 'test' }; },
    codexDaemons: {
      settled: async () => {}, stop: async () => {}, remember: () => {},
      turnOffRemote: async (id) => { calls.push(`off ${id}`); }
    }
  };
  const fn = new Function(...Object.keys(deps), `${js}\nreturn enableCodexRemoteForSpawn;`)(...Object.values(deps));
  return { fn, calls };
}

test('with the setting off or absent a Codex start enables nothing and keeps its own command line', posixOnly, async (t) => {
  for (const config of [{}, { remoteControlAtBoot: false }]) {
    for (const args of [['--model', 'gpt-5.6-sol'], ['resume', 'session-id']]) {
      const { fn, calls } = spawnHook(config);
      const opts = { command: 'codex', args, env: { CODEX_HOME: codexHome(t, true) } };
      assert.equal(await fn(opts, 'dev-1'), false);
      assert.deepEqual(calls, ['off dev-1']);
      assert.deepEqual(opts.args, args);
    }
  }
});

test('with the setting on a fresh Codex start starts the daemon', posixOnly, async (t) => {
  const { fn, calls } = spawnHook({ remoteControlAtBoot: true });
  await fn({ command: 'codex', args: [], env: { CODEX_HOME: codexHome(t, null) } }, 'dev-1');
  assert.deepEqual(calls, ['start']);
});

test('Settings stages the toggle, and the config default is off', () => {
  assert.match(read('src/main/config.ts'), /^  remoteControlAtBoot: false,$/m);
  const modal = read('src/renderer/src/components/SettingsModal.tsx');
  assert.match(modal, /useState<boolean>\(remoteControlAtBoot\(cfgX\)\)/);
  assert.match(modal, /stage\(\{ remoteControlAtBoot: next \}/);
});

test('every locale has the toggle strings and names the orchestrator by variable', () => {
  const dir = path.join(root, 'src/renderer/src/i18n/locales');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 11);
  for (const f of files) {
    const a = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).settings.autonomy;
    for (const k of ['remote', 'remoteOn', 'remoteOff']) assert.ok(a[k], `${f} lacks settings.autonomy.${k}`);
    for (const k of ['remoteOn', 'remoteOff']) assert.match(a[k], /\{\{god\}\}/, `${f}: ${k}`);
    assert.ok(a.remoteOff.includes('/remote-control'), `${f}: remoteOff must name the manual command`);
  }
});
