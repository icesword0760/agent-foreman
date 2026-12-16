import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'scripts/foreman.mjs');
const fake = path.join(repo, 'tests/fixtures/fake-codex.mjs');
const fakeDsh = path.join(repo, 'tests/fixtures/fake-dsh.mjs');
const sampleModels = JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/models-sample.json'), 'utf8')).models;
const model = (slug, extra = {}) => ({ slug, visibility: 'list', supported_in_api: true, supported_reasoning_levels: ['medium'], ...extra });
function setModels(f, models) {
  f.env.FAKE_MODELS_FILE = path.join(f.root, 'models.json');
  fs.writeFileSync(f.env.FAKE_MODELS_FILE, JSON.stringify({ models }));
}
function modelCalls(f) {
  const file = path.join(f.root, 'fake/model-calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
}
function writeModelCache(f, extra = {}) {
  fs.mkdirSync(f.runs, { recursive: true });
  fs.writeFileSync(path.join(f.runs, '.model-resolution.json'), JSON.stringify({
    model: 'gpt-5.6-astra', effort: 'medium', at: new Date().toISOString(), candidates: [], ...extra,
  }));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(fn) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (fn()) return; await sleep(50); }
  throw new Error('Timed out waiting for condition');
}
function fixture(t, scenario, defaultRuns = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-test-'));
  const runs = defaultRuns ? path.join(root, '.agent-foreman', 'runs') : path.join(root, 'runs');
  const records = path.join(root, 'fake');
  const env = { ...process.env, FOREMAN_RUN_DIR: runs, CODEX_HOME: path.join(root, 'codex-home'), CODEX_BIN: fake, DSH_BIN: fakeDsh, FOREMAN_POLL_MS: '200',
    FOREMAN_NETTOP: path.join(root, 'missing-nettop'), FAKE_RUNNER: script, FAKE_CODEX_STATE_DIR: records, FAKE_CODEX_SCENARIO: scenario };
  if (defaultRuns) { env.HOME = root; delete env.FOREMAN_RUN_DIR; }
  delete env.MATOU_AGENT_STATUS_DIR;
  delete env.MATOU_FOREMAN_ROLES_FILE;
  const state = (task = 'task') => JSON.parse(fs.readFileSync(path.join(runs, task, 'state.json'), 'utf8'));
  const calls = () => fs.readFileSync(path.join(records, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const feed = (task = 'task') => fs.readFileSync(path.join(runs, task, 'feed.log'), 'utf8');
  const launched = [];
  function launch(args, input = '', pipeline = false) {
    const executable = pipeline ? '/bin/bash' : process.execPath;
    const argv = pipeline ? ['-o', 'pipefail', '-c', '"$@" | tail -3', 'pipeline', process.execPath, script, ...args] : [script, ...args];
    const child = spawn(executable, argv, { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
    launched.push({ child, result });
    return { child, result, output: () => stdout };
  }
  const run = (args, input) => launch(args, input).result;
  const start = (extra = []) => ['start', 'task', '--cd', root, '--idle-min', '0.05', '--warn-min', '0.02',
    '--max-min', '1', '--backoff', '0.01', '--retries', '1', ...extra];
  t.after(async () => {
    if (fs.existsSync(runs)) for (const task of fs.readdirSync(runs)) {
      if (!fs.existsSync(path.join(runs, task, 'state.json'))) continue;
      const s = state(task);
      if (alive(s.supervisorPid) || alive(s.pid)) await run(['stop', task]);
    }
    if (fs.existsSync(path.join(records, 'calls.jsonl'))) {
      for (const call of calls()) await until(() => !alive(call.pid));
    }
    for (const { child, result } of launched) {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
      await result;
    }
    const askPids = path.join(records, 'ask-pids.jsonl');
    const modelPids = path.join(records, 'model-calls.jsonl');
    if (fs.existsSync(modelPids)) for (const { pid } of fs.readFileSync(modelPids, 'utf8').trim().split('\n').map(JSON.parse)) {
      await until(() => !alive(pid));
    }
    if (fs.existsSync(askPids)) for (const pid of fs.readFileSync(askPids, 'utf8').trim().split('\n').map(Number)) {
      await until(() => !alive(pid));
    }
    const workerFile = path.join(records, 'worker.pid');
    if (fs.existsSync(workerFile)) await until(() => !alive(Number(fs.readFileSync(workerFile, 'utf8'))));
    const networkCalls = path.join(records, 'nettop-calls.jsonl');
    if (fs.existsSync(networkCalls)) for (const { pid } of fs.readFileSync(networkCalls, 'utf8').trim().split('\n').map(JSON.parse)) {
      await until(() => !alive(pid));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, runs, env, state, calls, feed, launch, run, start, launchPipeline: (args, input) => launch(args, input, true) };
}

function writeConfig(f, text) {
  fs.mkdirSync(f.env.CODEX_HOME, { recursive: true });
  const file = path.join(f.env.CODEX_HOME, 'config.toml');
  fs.writeFileSync(file, text);
  return file;
}

function writeForemanConfig(f, defaults, version = 1) {
  const file = path.join(f.env.FOREMAN_RUN_DIR ? path.dirname(f.runs) : path.join(f.root, '.claude/agent-foreman'), 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version, defaults }));
  return file;
}

const builtinForemanDefaults = { agent: 'codex', askWaitMin: 10, model: 'sol', effort: 'high',
  idleMin: 10, warnMin: 3, maxMin: 45, retries: 3, backoffMin: [2, 5, 10] };

test('global config: absent file reports builtins without writes and start keeps original defaults', async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run(['config']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { path: path.join(f.root, 'config.json'), exists: false,
    defaults: builtinForemanDefaults, ignored: [] });
  assert.equal(fs.existsSync(f.runs), false);
  assert.equal(fs.existsSync(path.join(f.root, 'config.json')), false);
  assert.equal((await f.run(['start', 'task', '--cd', f.root], 'builtins')).code, 0);
  assert.equal(f.state().agent, 'codex');
  const { agent: _agent, ...options } = builtinForemanDefaults;
  for (const [field, value] of Object.entries(options)) {
    assert.deepEqual(f.state().options[field], field === 'model' ? 'gpt-6.1-sol' : value, field);
  }
});

test('global config: legal fields reach config output, stored start options and executor; deleting restores builtins', async (t) => {
  const f = fixture(t, 'ok');
  const defaults = { agent: 'codex', model: 'astra', effort: 'medium', idleMin: 12, maxMin: 34, askWaitMin: 8, retries: 0 };
  const file = writeForemanConfig(f, defaults);
  const before = fs.readFileSync(file, 'utf8');
  const output = await f.run(['config', '--model', 'ignored-cli-model']);
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout), { path: file, exists: true,
    defaults: { ...builtinForemanDefaults, ...defaults }, ignored: [] });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.existsSync(f.runs), false);
  assert.equal((await f.run(['start', 'task', '--cd', f.root], 'configured')).code, 0);
  assert.equal(f.state().agent, defaults.agent);
  for (const [field, value] of Object.entries(defaults)) {
    if (field !== 'agent') assert.equal(f.state().options[field], field === 'model' ? 'gpt-6-astra' : value, field);
  }
  const { argv } = f.calls()[0];
  assert.equal(argv[argv.indexOf('-m') + 1], 'gpt-6-astra');
  assert.ok(argv.includes('model_reasoning_effort="medium"'));
  fs.unlinkSync(file);
  assert.deepEqual(JSON.parse((await f.run(['config'])).stdout).defaults, builtinForemanDefaults);
  assert.equal((await f.run(['start', 'after-delete', '--cd', f.root], 'restored')).code, 0);
  assert.equal(f.state('after-delete').options.model, 'gpt-6.1-sol');
  assert.equal(f.state('after-delete').options.idleMin, 10);
});

test('global config: command line overrides every configured start field including agent', async (t) => {
  const f = fixture(t, 'ok');
  writeForemanConfig(f, { agent: 'agy', model: 'hydrogen', effort: 'xhigh', idleMin: 12, maxMin: 34, askWaitMin: 8, retries: 5 });
  const result = await f.run(['start', 'task', '--cd', f.root, '--agent', 'codex', '--model', 'gpt-6.1-sol',
    '--effort', 'low', '--idle-min', '13', '--max-min', '35', '--ask-wait-min', '9', '--retries', '0'], 'overrides');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().agent, 'codex');
  for (const [field, value] of Object.entries({ model: 'gpt-6.1-sol', effort: 'low', idleMin: 13, maxMin: 35, askWaitMin: 9, retries: 0 })) {
    assert.equal(f.state().options[field], value, field);
  }
  assert.ok(f.calls()[0].argv.includes('model_reasoning_effort="low"'));
});

test('global config: invalid and unknown fields are listed independently while valid fields still launch', async (t) => {
  const f = fixture(t, 'ok');
  const invalid = { agent: 'other', model: 'bad model', effort: 'max', idleMin: '12', maxMin: 601,
    retries: 1.5, warnMin: 99, fullAccess: false, backoffMin: [0], constructor: 'ignored', __proto__: null };
  writeForemanConfig(f, { ...invalid, askWaitMin: 17 });
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.deepEqual(output.defaults, { ...builtinForemanDefaults, askWaitMin: 17 });
  assert.deepEqual(output.ignored, Object.entries(invalid).map(([field, value]) => `已忽略：${field}=${JSON.stringify(value)}`));
  const result = await f.run(['start', 'task', '--cd', f.root], 'mixed config');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.askWaitMin, 17);
  assert.equal(f.state().options.idleMin, 10);
  assert.equal(f.state().options.fullAccess, true);
  assert.equal(f.state().options.model, 'gpt-6.1-sol');
});

for (const [field, invalidValues] of Object.entries({
  agent: ['', 'Codex', null, 1],
  model: ['', 'a'.repeat(65), 'with\ttab', 'with\nnewline', 'with\u00a0space', 1, null],
  effort: ['off', 'HIGH', null, 1],
  idleMin: [0, -1, 600.01, '1', null, true],
  maxMin: [0, -1, 600.01, '1', null, false],
  askWaitMin: [0, -1, 600.01, '1', null, []],
  retries: [-1, 6, 0.5, '3', null, true],
})) test(`global config: schema rejects each invalid ${field} without losing siblings`, async (t) => {
  const f = fixture(t, 'ok');
  for (const value of invalidValues) {
    writeForemanConfig(f, { [field]: value, unknown: 'ignored' });
    const result = await f.run(['config']);
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.defaults, builtinForemanDefaults);
    assert.ok(output.ignored.includes(`已忽略：${field}=${JSON.stringify(value)}`));
  }
});

test('global config: schema accepts inclusive upper bounds, fractions and zero retries', async (t) => {
  const f = fixture(t, 'ok');
  const defaults = { model: 'a'.repeat(64), effort: 'xhigh', idleMin: 600, maxMin: 0.001, askWaitMin: 600, retries: 5 };
  writeForemanConfig(f, defaults);
  let output = JSON.parse((await f.run(['config'])).stdout);
  assert.deepEqual(output.defaults, { ...builtinForemanDefaults, ...defaults });
  assert.deepEqual(output.ignored, []);
  writeForemanConfig(f, { retries: 0 });
  assert.equal(JSON.parse((await f.run(['config'])).stdout).defaults.retries, 0);
  fs.writeFileSync(path.join(f.root, 'config.json'), '{"version":1,"defaults":{"idleMin":1e400,"maxMin":-1e400,"askWaitMin":3}}');
  output = JSON.parse((await f.run(['config'])).stdout);
  assert.deepEqual(output.defaults, { ...builtinForemanDefaults, askWaitMin: 3 });
  assert.equal(output.ignored.length, 2);
});

for (const version of [2, '1', null, false]) test(`global config: version ${JSON.stringify(version)} ignores the whole file and start still works`, async (t) => {
  const f = fixture(t, 'ok');
  writeForemanConfig(f, { agent: 'agy', model: 'hydrogen', effort: 'low', idleMin: 600 }, version);
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.deepEqual(output.defaults, builtinForemanDefaults);
  assert.deepEqual(output.ignored, [`已忽略：version=${JSON.stringify(version)}`]);
  const result = await f.run(['start', 'task', '--cd', f.root], 'wrong version');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().agent, 'codex');
  assert.equal(f.state().options.idleMin, 10);
});

for (const text of ['{', 'null', '[]', '{}', '{"defaults":{"idleMin":600}}',
  '{"version":1}', '{"version":1,"defaults":null}', '{"version":1,"defaults":[]}', '{"version":1,"defaults":"bad"}']) {
  test(`global config: malformed document ${text} falls back and permits start`, async (t) => {
    const f = fixture(t, 'ok');
    const file = path.join(f.root, 'config.json');
    fs.writeFileSync(file, text);
    const result = await f.run(['config']);
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.path, file);
    assert.equal(output.exists, true);
    assert.deepEqual(output.defaults, builtinForemanDefaults);
    assert.equal(output.ignored.length, 1);
    const started = await f.run(['start', 'task', '--cd', f.root], 'fallback');
    assert.equal(started.code, 0, started.stderr);
    assert.equal(f.state().options.model, 'gpt-6.1-sol');
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  });
}

test('global config: unreadable file falls back without blocking start', async (t) => {
  const f = fixture(t, 'ok');
  fs.mkdirSync(path.join(f.root, 'config.json'));
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(output.exists, true);
  assert.deepEqual(output.defaults, builtinForemanDefaults);
  assert.equal(output.ignored.length, 1);
  const result = await f.run(['start', 'task', '--cd', f.root], 'unreadable');
  assert.equal(result.code, 0, result.stderr);
});

for (const command of ['send', 'resume']) test(`global config: ${command} preserves stored options despite a changed global file`, async (t) => {
  const f = fixture(t, 'ok');
  writeForemanConfig(f, { model: 'gpt-6.1-sol', effort: 'medium', idleMin: 12, maxMin: 34, askWaitMin: 8, retries: 0 });
  assert.equal((await f.run(['start', 'task', '--cd', f.root], 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const previous = f.state().options;
  writeForemanConfig(f, { agent: 'dsh', model: 'ignored', effort: 'xhigh', idleMin: 600, maxMin: 600, askWaitMin: 600, retries: 5 });
  const result = await f.run([command, 'task'], 'continue');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().agent, 'codex');
  assert.deepEqual(f.state().options, previous);
});

test('global config: usage documents config command and the resolved file path', async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run([]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes('node scripts/foreman.mjs config'));
  assert.ok(result.stderr.includes(`默认值可写在 ${path.join(f.root, 'config.json')}，命令行参数优先`));
});

test('global config: default HOME keeps the existing config independent of task storage', async (t) => {
  const f = fixture(t, 'ok', true);
  const file = writeForemanConfig(f, { askWaitMin: 19 });
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(output.path, path.join(f.root, '.claude/agent-foreman/config.json'));
  assert.equal(output.path, file);
  assert.equal(output.defaults.askWaitMin, 19);
  assert.equal(fs.existsSync(f.runs), false);
});

for (const series of ['hydrogen', 'argon', 'carbon']) test(`global config: agy ${series} resolves newest configured effort`, async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = `gemini-4-${series}-medium\ngemini-4.10-${series}-medium\ngemini-4.9-${series}-medium\ngemini-99-${series}-high`;
  writeForemanConfig(f, { agent: 'agy', model: series, effort: 'medium' });
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(output.defaults.model, series);
  assert.equal(output.defaults.effort, 'medium');
  assert.equal(agyModelCalls(f).length, 0);
  const result = await f.run(['start', 'task', '--cd', f.root], 'configured series');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().agent, 'agy');
  assert.equal(f.state().options.model, `gemini-4.10-${series}-medium`);
  assert.equal(agyModelCalls(f).length, 1);
  assert.equal(modelCalls(f).length, 0);
});

for (const configuredModel of ['hydrogen', 'gemini-4-carbon-low', 'gemini-pro-orchestrator-argon', 'custom-model', undefined]) {
  test(`global config: agy model ${configuredModel ?? 'omitted'} preserves existing model semantics`, async (t) => {
    const f = agyFixture(t);
    writeForemanConfig(f, { agent: 'agy', ...(configuredModel == null ? {} : { model: configuredModel }) });
    const result = await f.run(['start', 'task', '--cd', f.root], 'configured model');
    assert.equal(result.code, 0, result.stderr);
    const expected = configuredModel === 'hydrogen' ? 'gemini-4-hydrogen-high' : configuredModel ?? 'gemini-pro-orchestrator';
    assert.equal(f.state().options.model, expected);
    assert.equal(f.state().options.effort, 'high');
    assert.equal(agyModelCalls(f).length, configuredModel === 'hydrogen' ? 1 : 0);
    const call = f.calls()[0];
    assert.equal(call.argv[call.argv.indexOf('--model') + 1], expected);
  });
}

test('global config: agy fixed model accepts configured effort without triggering explicit CLI effort validation', async (t) => {
  const f = agyFixture(t);
  writeForemanConfig(f, { agent: 'agy', effort: 'xhigh' });
  const result = await f.run(['start', 'task', '--cd', f.root], 'fixed model');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gemini-pro-orchestrator');
  assert.equal(f.state().options.effort, 'xhigh');
  assert.equal(agyModelCalls(f).length, 0);
});

test('global config: CLI agy series and effort override configured values', async (t) => {
  const f = agyFixture(t);
  writeForemanConfig(f, { agent: 'agy', model: 'carbon', effort: 'medium' });
  const result = await f.run(['start', 'task', '--cd', f.root, '--model', 'hydrogen', '--effort', 'xhigh'], 'overridden series');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gemini-4-hydrogen-xhigh');
  assert.equal(f.state().options.effort, 'xhigh');
});

for (const effort of ['low', 'high']) test(`global config: dsh ignores configured model and uses configured ${effort} effort`, async (t) => {
  const f = dshFixture(t);
  writeForemanConfig(f, { agent: 'dsh', model: 'sol', effort });
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(output.defaults.model, 'deepseek-flash');
  assert.equal(output.defaults.effort, effort);
  const result = await f.run(['start', 'task', '--cd', f.root], 'configured dsh');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().agent, 'dsh');
  assert.equal(f.state().options.model, 'deepseek-flash');
  assert.ok(f.calls()[0].patch.includes(`reasoningEffort: "${effort}"`));
});

test('global config: explicit CLI dsh model and effort retain priority', async (t) => {
  const f = dshFixture(t);
  writeForemanConfig(f, { agent: 'dsh', model: 'sol', effort: 'low' });
  const result = await f.run(['start', 'task', '--cd', f.root, '--model', 'pro', '--effort', 'max'], 'explicit dsh');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'deepseek-v4-pro');
  assert.equal(f.state().options.effort, 'max');
});

for (const effort of ['medium', 'xhigh']) test(`global config: unsupported dsh config effort ${effort} falls back, reports it and preserves CLI overrides`, async (t) => {
  const f = dshFixture(t);
  writeForemanConfig(f, { agent: 'dsh', model: 'hydrogen', effort, askWaitMin: 16 });
  const output = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(output.defaults.effort, 'high');
  assert.equal(output.defaults.model, 'deepseek-flash');
  assert.equal(output.defaults.askWaitMin, 16);
  assert.deepEqual(output.ignored, [`已忽略：effort="${effort}"（DSH 不支持，使用内置 high）`]);
  let result = await f.run(['start', 'task', '--cd', f.root], 'fallback');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.effort, 'high');
  assert.ok(f.calls()[0].patch.includes('reasoningEffort: "high"'));
  result = await f.run(['start', 'cli-override', '--cd', f.root, '--effort', 'low'], 'CLI override');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state('cli-override').options.effort, 'low');
  result = await f.run(['start', 'cli-invalid', '--cd', f.root, '--effort', effort], 'CLI unchanged');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /DSH --effort must be off, low, high or max/);
});

test('global config: effort uses final CLI agent instead of configured agent for DSH compatibility', async (t) => {
  const f = fixture(t, 'ok');
  writeForemanConfig(f, { agent: 'dsh', model: 'gpt-6.1-sol', effort: 'medium' });
  const result = await f.run(['start', 'task', '--cd', f.root, '--agent', 'codex'], 'switch agent');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.effort, 'medium');
  assert.equal(f.state().options.model, 'gpt-6.1-sol');
});

for (const [name, flags, fullAccess] of [
  ['default danger-full-access', [], true],
  ['explicit --sandbox workspace-write', ['--sandbox'], false],
  ['compatible --full-access', ['--full-access'], true],
  ['sandbox network and add-dir', ['--sandbox', '--network', '--add-dir', os.tmpdir()], false],
  ['last access flag wins: sandbox', ['--full-access', '--sandbox'], false],
  ['last access flag wins: full-access', ['--sandbox', '--full-access'], true],
]) test(`sandbox start: ${name}`, async (t) => {
  const f = fixture(t, 'ok');
  const config = '[mcp_servers.docs]\ncommand="docs"\n[mcp_servers.docs.tools.read]\napproval_mode="prompt"\n';
  const file = writeConfig(f, config);
  const result = await f.run(f.start(flags), 'permissions');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.fullAccess, fullAccess);
  const { argv } = f.calls()[0];
  assert.equal(argv[argv.indexOf('-s') + 1], fullAccess ? 'danger-full-access' : 'workspace-write');
  assert.equal(argv[argv.indexOf('approval_policy="never"') - 1], '-c');
  assert.equal(argv.includes('sandbox_workspace_write.network_access=true'), flags.includes('--network'));
  if (flags.includes('--add-dir')) assert.ok(argv.some((value, i) => value === '--add-dir' && argv[i + 1] === path.resolve(os.tmpdir())));
  assert.equal(fs.readFileSync(file, 'utf8'), config);
});

for (const command of ['send', 'resume']) {
  for (const stored of [undefined, false, true]) test(`sandbox ${command}: preserves ${stored === undefined ? 'legacy missing fullAccess' : stored}`, async (t) => {
    const f = fixture(t, 'ok');
    assert.equal((await f.run(f.start(), 'initial')).code, 0);
    await until(() => !alive(f.state().supervisorPid));
    const state = f.state();
    if (stored === undefined) delete state.options.fullAccess;
    else state.options.fullAccess = stored;
    fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
    const result = await f.run([command, 'task'], 'follow up');
    assert.equal(result.code, 0, result.stderr);
    const { argv, thread } = f.calls().at(-1);
    assert.equal(argv[argv.indexOf('-s') + 1], stored ? 'danger-full-access' : 'workspace-write');
    assert.equal(f.state().options.fullAccess, stored);
    assert.equal(argv[argv.indexOf('approval_policy="never"') - 1], '-c');
    assert.equal(thread, state.threadId);
  });

  test(`sandbox ${command}: explicit switches persist in both directions`, async (t) => {
    const f = fixture(t, 'ok');
    assert.equal((await f.run(f.start(['--sandbox']), 'initial')).code, 0);
    for (const flags of [['--full-access'], [], ['--sandbox'], []]) {
      await until(() => !alive(f.state().supervisorPid));
      assert.equal((await f.run([command, 'task', ...flags], 'follow up')).code, 0);
    }
    assert.deepEqual(f.calls().map(({ argv }) => argv[argv.indexOf('-s') + 1]),
      ['workspace-write', 'danger-full-access', 'danger-full-access', 'workspace-write', 'workspace-write']);
    assert.equal(f.state().options.fullAccess, false);
  });
}

test('sandbox default: reports new out-of-scope git changes each turn', async (t) => {
  const f = fixture(t, 'scope-change');
  assert.equal(spawnSync('git', ['init', f.root]).status, 0);
  // git reports the canonical root on macOS (/private/var rather than /var).
  const sub = path.join(fs.realpathSync(f.root), 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(f.root, '.gitignore'), '/fake/\n/runs/\n');
  fs.mkdirSync(path.join(f.root, 'outside'));
  fs.writeFileSync(path.join(f.root, 'outside/existing.txt'), 'pre-existing');
  f.env.FAKE_SCOPE_ROOT = f.root;
  assert.equal((await f.run(f.start(['--cd', sub]), 'initial')).code, 0);
  assert.match(f.feed(), /outside\/turn-1\.txt/);
  assert.doesNotMatch(f.feed(), /existing\.txt|inside-1\.txt/);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task'], 'next')).code, 0);
  assert.equal(f.feed().split('outside/turn-1.txt').length - 1, 1);
  assert.match(f.feed(), /outside\/turn-2\.txt/);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--sandbox'], 'restricted')).code, 0);
  assert.doesNotMatch(f.feed(), /outside\/turn-3\.txt/);
});

for (const command of ['start', 'send', 'resume']) test(`${command} rejects custom root instructions before launching`, async (t) => {
  const f = fixture(t, 'ok');
  if (command !== 'start') {
    assert.equal((await f.run(f.start(), 'initial')).code, 0);
    await until(() => !alive(f.state().supervisorPid));
  }
  const file = writeConfig(f, '# user config\n  model_instructions_file = "/tmp/custom # instructions.md" # comment\n[tools]\n');
  const before = command === 'start' ? null : fs.readFileSync(path.join(f.runs, 'task/state.json'), 'utf8');
  const result = await f.run(command === 'start' ? f.start() : [command, 'task'], 'blocked');
  assert.equal(result.code, 1);
  assert.equal(result.stderr.split('\n')[0], `你的 Codex 配置里设置了自定义指令文件（/tmp/custom # instructions.md）。按约定，监工派的任务只使用 Codex 官方指令。请先从 ${file} 去掉这一行再派活。`);
  if (before === null) {
    assert.equal(fs.existsSync(path.join(f.runs, 'task/state.json')), false);
    assert.equal(modelCalls(f).length, 0);
    assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
  } else {
    assert.equal(fs.readFileSync(path.join(f.runs, 'task/state.json'), 'utf8'), before);
    assert.equal(f.calls().length, 1);
  }
});

for (const config of [null, '# model_instructions_file = "ignored"\n', '[profile]\nmodel_instructions_file = "ignored"\n', '  # model_instructions_file = "ignored"\r\n[[tools]]\r\nmodel_instructions_file = "ignored"\r\n']) {
  test(`start and send allow missing or non-root instructions: ${JSON.stringify(config)}`, async (t) => {
    const f = fixture(t, 'ok');
    if (config !== null) writeConfig(f, config);
    assert.equal((await f.run(f.start(), 'initial')).code, 0);
    await until(() => !alive(f.state().supervisorPid));
    assert.equal((await f.run(['send', 'task'], 'follow up')).code, 0);
    for (const { argv } of f.calls()) {
      assert.equal(argv.includes('--ignore-user-config'), false);
      assert.equal(argv[argv.indexOf('service_tier="default"') - 1], '-c');
      assert.ok(argv.includes('--skip-git-repo-check'));
      assert.ok(argv.includes('unbounded_connection_retries'));
    }
  });
}

test('unreadable config logs the failure and allows start and send', async (t) => {
  const f = fixture(t, 'ok');
  fs.mkdirSync(path.join(f.env.CODEX_HOME, 'config.toml'), { recursive: true });
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task'], 'follow up')).code, 0);
  const log = fs.readFileSync(path.join(f.runs, 'task/supervisor.log'), 'utf8');
  assert.equal(log.split('跳过配置检查。').length - 1, 2);
  assert.ok(log.includes(path.join(f.env.CODEX_HOME, 'config.toml')));
});

test('unset CODEX_HOME checks the config under HOME', async (t) => {
  const f = fixture(t, 'ok');
  f.env.HOME = f.root;
  f.env.CODEX_HOME = path.join(f.root, '.codex');
  const file = writeConfig(f, "model_instructions_file = 'custom.md'\n");
  delete f.env.CODEX_HOME;
  const result = await f.run(f.start(), 'blocked');
  assert.equal(result.code, 1);
  assert.equal(result.stderr.split('\n')[0], `你的 Codex 配置里设置了自定义指令文件（custom.md）。按约定，监工派的任务只使用 Codex 官方指令。请先从 ${file} 去掉这一行再派活。`);
});

for (const effort of ['medium', 'ultra']) test(`best selects sample astra with ${effort}, publishes model and caches resolution`, async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run(f.start(['--model', 'best', '--effort', effort]), 'select');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gpt-6-astra');
  assert.equal(f.state().options.modelRequest, 'best');
  assert.ok(f.feed().includes(`▶ task 第 1 轮开始（新会话 · gpt-6-astra · ${effort}）`));
  const args = f.calls()[0].argv;
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-astra');
  assert.ok(args.includes(`model_reasoning_effort="${effort}"`));
  const status = await f.run(['status', 'task']);
  const data = JSON.parse(status.stdout.split('\n--- last message ---')[0]);
  assert.equal(data.model, 'gpt-6-astra');
  assert.equal(data.effort, effort);
  const cache = JSON.parse(fs.readFileSync(path.join(f.runs, '.model-resolution.json'))).entries[`best:${effort}`];
  assert.equal(cache.model, 'gpt-6-astra');
  assert.equal(cache.effort, effort);
  assert.ok(Number.isFinite(Date.parse(cache.at)));
  assert.ok(cache.candidates.includes('gpt-6.1-sol'));
});

const selectionCases = [
  ['without astra', sampleModels.filter((m) => m.slug !== 'gpt-6-astra'), 'gpt-6.1-sol'],
  ['filter visibility API and effort', [model('gpt-9-astra', { visibility: 'hide' }), model('gpt-8-astra', { supported_in_api: false }), model('gpt-7-astra', { supported_reasoning_levels: ['high'] }), model('gpt-6-sol', { supported_reasoning_levels: [{ effort: 'medium' }] })], 'gpt-6-sol'],
  ['numeric version segments', ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-5.99-sol', 'gpt-6.10-sol', 'gpt-6.10.1-sol', 'gpt-99-luna'].map((s) => model(s)), 'gpt-6.10.1-sol'],
  ['upgrade one hop', [model('gpt-6-astra', { upgrade: 'gpt-6-sol' }), model('gpt-6-sol', { upgrade: 'gpt-6-luna' }), model('gpt-6-luna')], 'gpt-6-sol'],
  ['upgrade unavailable', [model('gpt-6-astra', { upgrade: 'gpt-7-astra' }), model('gpt-7-astra', { visibility: 'hide' })], 'gpt-6-astra'],
  ['unknown upgrade ignored', [model('gpt-6-astra', { upgrade: 'gpt-9-nova' }), model('gpt-9-nova')], 'gpt-6-astra'],
  ['strict slug', [model('gpt-99-astra-preview'), model('gpt-astra'), model('gpt-6-sol')], 'gpt-6-sol'],
];
for (const [name, models, expected] of selectionCases) test(`model selection: ${name}`, async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, models);
  const result = await f.run(f.start(['--model', 'best', '--effort', 'medium']), 'select');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, expected);
  if (name === 'unknown upgrade ignored') assert.match(result.stdout, /⚠ 模型目录里有未识别的系列：gpt-9-nova，本次未采用，请确认是否为更高档/);
});

test('no eligible known model fails even with a stale cache', async (t) => {
  const f = fixture(t, 'ok');
  writeModelCache(f, { at: '2000-01-01T00:00:00Z' });
  setModels(f, [model('gpt-9-nova'), model('gpt-6-astra', { supported_reasoning_levels: ['low'] })]);
  const result = await f.run(f.start(['--model', 'best', '--effort', 'medium']), 'select');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /没有找到支持 medium 推理档位的可用模型/);
  assert.match(f.feed(), /未识别的系列：gpt-9-nova/);
});

for (const mode of ['fail', 'invalid']) for (const cached of [false, true]) test(`catalog ${mode}, cache=${cached}`, async (t) => {
  const f = fixture(t, 'ok');
  f.env.FAKE_MODELS_MODE = mode;
  if (cached) writeModelCache(f, { at: '2000-01-01T00:00:00Z' });
  const result = await f.run(f.start(['--model', 'best', '--effort', 'medium']), 'select');
  assert.equal(result.code, cached ? 0 : 1, result.stderr);
  if (cached) {
    assert.equal(f.state().options.model, 'gpt-5.6-astra');
    assert.match(result.stdout, /⚠ 获取模型目录失败，沿用上次解析的 gpt-5.6-astra/);
  } else assert.match(result.stderr, /无法获取 Codex 模型目录/);
});

test('catalog times out after 20 seconds and leaves no process', async (t) => {
  const f = fixture(t, 'ok');
  f.env.FAKE_MODELS_MODE = 'timeout';
  const begin = Date.now();
  const result = await f.run(f.start(['--model', 'best', '--effort', 'medium']), 'select');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /无法获取 Codex 模型目录/);
  assert.ok(Date.now() - begin >= 19_000 && Date.now() - begin < 25_000);
  assert.equal(alive(modelCalls(f)[0].pid), false);
});

test('explicit main model bypasses main resolution; send inherits or explicitly resolves again', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(['--model', 'custom-model', '--effort', 'medium']), 'one')).code, 0);
  assert.equal(modelCalls(f).length, 1); // Only the terra delegate is resolved.
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--model', 'best'], 'two')).code, 0);
  assert.equal(f.state().options.model, 'gpt-6-astra');
  setModels(f, [model('gpt-7-astra')]);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task'], 'three')).code, 0);
  assert.equal(f.state().options.model, 'gpt-7-astra');
  assert.equal(modelCalls(f).length, 3);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--model', 'best'], 'four')).code, 0);
  assert.equal(f.state().options.model, 'gpt-7-astra');
  assert.equal(modelCalls(f).length, 4);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--model', 'another', '--effort', 'high'], 'five')).code, 0);
  assert.equal(f.state().options.model, 'another');
  assert.equal(f.state().options.effort, 'high');
  assert.equal(f.state().options.modelRequest, undefined);
  assert.equal(modelCalls(f).length, 5);
});

for (const kind of ['fresh', 'expired', 'effort', 'refresh']) test(`start cache: ${kind}`, async (t) => {
  const f = fixture(t, 'ok');
  writeModelCache(f, kind === 'expired' ? { at: new Date(Date.now() - 25 * 60 * 60_000).toISOString() } : kind === 'effort' ? { effort: 'high' } : {});
  const result = await f.run(f.start(['--model', 'best', '--effort', 'medium', ...(kind === 'refresh' ? ['--refresh-models'] : [])]), 'select');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(modelCalls(f).length, 1); // A fresh main cache still needs a terra resolution.
  assert.equal(f.state().options.model, kind === 'fresh' ? 'gpt-5.6-astra' : 'gpt-6-astra');
});

test('models table orders tiers, displays effort and visibility, and labels cache source', async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run(['models', '--effort', 'ultra']);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines[0], 'slug\t档位\t版本\t支持 ultra\tvisibility');
  assert.equal(lines[1], 'gpt-6-astra\t前沿\t6\t是\tlist');
  assert.equal(lines[2], 'gpt-6.1-sol\t主力\t6.1\t是\tlist');
  assert.ok(lines.includes('gpt-6-luna\t快速\t6\t否\tlist'));
  assert.ok(lines.includes('gpt-reserve\t未识别\t-\t否\thide'));
  assert.equal(lines.at(-2), 'best → gpt-6-astra（推理档位 ultra）（刚刚解析）');
  const cached = await f.run(['models', '--effort', 'ultra']);
  assert.equal(modelCalls(f).length, 1);
  assert.match(cached.stdout, /（来自缓存，.* 解析）/);
  assert.deepEqual(cached.stdout.trim().split('\n').slice(0, -2), lines.slice(0, -2));
  const refreshed = await f.run(['models', '--effort', 'ultra', '--refresh-models']);
  assert.equal(modelCalls(f).length, 2);
  assert.match(refreshed.stdout, /（刚刚解析）/);
});

test('retries reuse one resolved model', async (t) => {
  const f = fixture(t, 'retry-then-ok');
  assert.equal((await f.run(f.start(['--model', 'best', '--effort', 'medium']), 'retry')).code, 0);
  assert.equal(modelCalls(f).length, 1);
  assert.equal(f.calls().length, 2);
  for (const call of f.calls()) assert.equal(call.argv[call.argv.indexOf('-m') + 1], 'gpt-6-astra');
});

test('ok: stdin brief, ordered feed, reply, thread id, and terminal watch', async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run(f.start(), '执行测试任务');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /▶[\s\S]*📦[\s\S]*--- Codex 回复 ---[\s\S]*假 Codex 回复：任务完成。/);
  assert.doesNotMatch(result.stdout, /进行中/);
  assert.match(result.stdout, /^\d\d:\d\d:\d\d ⚠ 交代书可能漏填或留空：.*\n\d\d:\d\d:\d\d sol → gpt-6\.1-sol（推理档位 high）\n\d\d:\d\d:\d\d 界面操作子代理 → gpt-5\.6-terra（推理档位 high）\n\d\d:\d\d:\d\d ▶/);
  assert.equal(f.state().threadId, 'fake-thread-001');
  assert.match(f.calls()[0].prompt, /执行测试任务[\s\S]*运行约定/);
  const replay = await f.run(['watch', 'task']);
  assert.equal(replay.code, 0);
  assert.match(replay.stdout, /📦[\s\S]*第二行完整保留。/);
  assert.doesNotMatch(replay.stdout, /▶/);
  t.diagnostic('ok feed.log 原文：\n' + f.feed());
});

test('Codex -o resolves a symlinked runs directory while state keeps the original path', async (t) => {
  const f = fixture(t, 'ok');
  const realRuns = path.join(f.root, 'real-runs');
  fs.mkdirSync(realRuns);
  fs.symlinkSync(realRuns, f.runs, 'dir');

  const result = await f.run(f.start(), '执行测试任务');
  assert.equal(result.code, 0, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'completed');
  assert.equal(state.turns[0].files.last, path.join(f.runs, 'task', 'turn-1.last.txt'));
  const [call] = f.calls();
  assert.equal(call.argv[call.argv.indexOf('-o') + 1], path.join(fs.realpathSync(realRuns), 'task', 'turn-1.last.txt'));
  assert.match(result.stdout, /--- Codex 回复 ---\n假 Codex 回复：任务完成。\n第二行完整保留。/);
});

test('send: stdin and legacy resume --message preserve thread', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const sent = await f.run(['send', 'task'], '继续修改');
  assert.equal(sent.code, 0);
  assert.doesNotMatch(sent.stdout, /进行中/);
  assert.match(sent.stdout, /^\d\d:\d\d:\d\d sol → gpt-6\.1-sol（推理档位 high）\n\d\d:\d\d:\d\d 界面操作子代理 → gpt-5\.6-terra（推理档位 high）\n\d\d:\d\d:\d\d ▶/);
  await until(() => !alive(f.state().supervisorPid));
  const message = path.join(f.root, 'message.md');
  fs.writeFileSync(message, '旧调用');
  assert.equal((await f.run(['resume', 'task', '--message', message])).code, 0);
  for (const call of f.calls().slice(1)) {
    assert.deepEqual(call.argv.slice(call.argv.indexOf('resume'), -1), ['resume', 'fake-thread-001']);
  }
  assert.match(f.calls()[1].prompt, /^继续修改/);
  assert.match(f.calls()[2].prompt, /^旧调用/);
});

test('stall-then-ok: warning, watchdog, retry, completion', async (t) => {
  const f = fixture(t, 'stall-then-ok');
  const result = await f.run(f.start(), '继续任务');
  assert.equal(result.code, 0, result.stderr);
  assert.match(f.feed(), /⏸[\s\S]*✖[\s\S]*⚠ task 卡住；0\.01 分钟后第 1\/1 次重试[\s\S]*📦/);
  assert.equal(f.calls().length, 2);
  assert.equal(f.state().turns[0].result, 'stalled');
  t.diagnostic('stall-then-ok feed.log 原文：\n' + f.feed());
});

test('retry-then-ok: capacity failure resumes and succeeds', async (t) => {
  const f = fixture(t, 'retry-then-ok');
  assert.equal((await f.run(f.start(), 'retry')).code, 0);
  assert.match(f.feed(), /⚠.*429 Selected model is at capacity.*1\/1 次重试[\s\S]*📦/);
  assert.equal(f.calls()[1].thread, f.calls()[0].thread);
});

test('fatal: failure feed and exit 2', async (t) => {
  const f = fixture(t, 'fatal');
  assert.equal((await f.run(f.start(), 'fatal')).code, 2);
  assert.match(f.feed(), /❌ task 失败：401 Unauthorized/);
  assert.equal(f.calls().length, 1);
});

test('stop: detached supervisor and Codex both exit; watch returns 5', async (t) => {
  const f = fixture(t, 'slow');
  assert.equal((await f.run(f.start(['--no-watch']), 'slow')).code, 0);
  await until(() => f.state().pid && fs.existsSync(path.join(f.root, 'fake', 'calls.jsonl')));
  const s = f.state();
  assert.equal((await f.run(['send', 'task'], 'busy')).code, 1);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  assert.equal((await f.run(['watch', 'task'])).code, 5);
  assert.match(f.feed(), /■ task 已手动停止/);
  assert.equal(alive(s.supervisorPid), false);
  assert.equal(alive(s.pid), false);
});

test('watch: reattach skips history; killing caller leaves supervisor and Codex alive', async (t) => {
  const f = fixture(t, 'slow');
  const caller = f.launch(f.start(), 'slow');
  await until(() => caller.output().includes('▶') && f.state().pid);
  caller.child.kill('SIGTERM');
  await caller.result;
  assert.equal(alive(f.state().supervisorPid), true);
  assert.equal(alive(f.state().pid), true);
  const watcher = f.launch(['watch', 'task']);
  await until(() => watcher.output().includes('进行中'));
  await sleep(2100);
  watcher.child.kill('SIGTERM');
  const result = await watcher.result;
  assert.match(result.stdout.split('\n')[0], /^\d\d:\d\d:\d\d … task 进行中：/);
  assert.doesNotMatch(result.stdout, /▶/);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
});

test('watch: unexpected supervisor death returns 6 and stop cleans orphan', async (t) => {
  const f = fixture(t, 'slow');
  assert.equal((await f.run(f.start(['--no-watch']), 'slow')).code, 0);
  await until(() => f.state().pid);
  const s = f.state();
  process.kill(s.supervisorPid, 'SIGKILL');
  await until(() => !alive(s.supervisorPid));
  const result = await f.run(['watch', 'task']);
  assert.equal(result.code, 6);
  assert.match(result.stdout, /监督进程意外退出/);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  assert.equal(alive(s.pid), false);
});

test('validation: empty stdin and invalid numeric options return 1', async (t) => {
  const f = fixture(t, 'ok');
  for (const [extra, input] of [[[], '  '], [['--warn-min', 'NaN'], 'brief'], [['--backoff', '-1'], 'brief']]) {
    assert.equal((await f.run(f.start(extra), input)).code, 1);
  }
});

for (const input of ['$(cat /tmp/brief.md)', '`cat /tmp/brief.md`', `$(${'x'.repeat(496)})`]) {
  test(`validation: unexpanded command (${input.length} chars, ${input[0]}) leaves task name reusable`, async (t) => {
    const f = fixture(t, 'ok');
    const result = await f.run(f.start(), ` \n${input}\n `);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), `交代书没有被展开：只收到「${input}」这样的命令文本。heredoc 写成 <<'EOF' 时 shell 不会展开 $(...)，请改用 --brief <文件>，或把正文直接写进 heredoc。`);
    assert.equal(fs.existsSync(path.join(f.runs, 'task')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
    assert.equal((await f.run(f.start(), 'test')).code, 0);
    assert.match(f.calls()[0].prompt, /^test\n/);
  });
}

test('validation: send and resume reject unexpanded commands without starting another turn', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'test')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const stateFile = path.join(f.runs, 'task/state.json');
  const before = fs.readFileSync(stateFile, 'utf8');
  for (const command of ['send', 'resume']) for (const input of ['$(cat /tmp/brief.md)', '`cat /tmp/brief.md`']) {
    const result = await f.run([command, 'task'], input);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /没有被展开/);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
    assert.equal(f.calls().length, 1);
    assert.equal(fs.existsSync(path.join(f.runs, 'task/run-2.prompt.md')), false);
  }
});

test('validation: ordinary messages, multiline content and commands at least 500 chars pass unchanged', async (t) => {
  for (const input of [
    'test', 'failure', '继续', '跑一下 `git status`', '请执行 $(cat /tmp/brief.md)',
    '$(cat /tmp/brief.md) 然后继续', '$(cat\n/tmp/brief.md)', '`cat\n/tmp/brief.md`',
    `$(${'x'.repeat(497)})`, '`' + 'x'.repeat(498) + '`', '正文'.repeat(300),
  ]) {
    const f = fixture(t, 'ok');
    const result = await f.run(f.start(), input);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(f.calls()[0].prompt.startsWith(input + '\n'));
  }
});

test('retry exhaustion returns 3; maximum turn duration returns 4', async (t) => {
  const retry = fixture(t, 'retry-then-ok');
  assert.equal((await retry.run(retry.start(['--retries', '0']), 'retry')).code, 3);
  assert.equal((await retry.run(['watch', 'task'])).code, 3);
  const timeout = fixture(t, 'slow');
  assert.equal((await timeout.run(timeout.start(['--max-min', '0.02']), 'timeout')).code, 4);
  assert.match(timeout.feed(), /⏱.*已停下，等待处理[\s\S]*⏱ task 超时停下，等待处理/);
  assert.doesNotMatch(timeout.feed(), /❌|失败：timeout/);
});

test('Codex: timeout ending invites send, preserves error and reply, and contains no failure mark', async (t) => {
  const f = fixture(t, 'slow');
  const result = await f.run(f.start(['--max-min', '0.01']), 'timeout ending');
  assert.equal(result.code, 4, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'timeout');
  assert.equal(state.exitCode, 4);
  assert.equal(state.error, 'timeout (watchdog)');
  const ending = '⏱ task 超时停下，等待处理（不算失败；用 send 让它从断点接着做）';
  assert.ok(f.feed().trimEnd().endsWith(ending));
  assert.ok(result.stdout.includes(ending));
  assert.doesNotMatch(f.feed(), /❌|失败：timeout/);
  const reply = '超时前保留的回复';
  fs.writeFileSync(state.turns[0].files.last, reply);
  const watching = await f.run(['watch', 'task']);
  assert.equal(watching.code, 4);
  assert.ok(watching.stdout.includes(ending));
  assert.match(watching.stdout, /--- Codex 回复 ---\n超时前保留的回复/);
  assert.doesNotMatch(watching.stdout, /❌|失败：timeout/);
});

test('activity: command shell stripped; quiet warning recovers on stdout', async (t) => {
  const stalled = fixture(t, 'stall-then-ok');
  assert.equal((await stalled.run(stalled.start(['--no-watch']), 'activity')).code, 0);
  await until(() => stalled.state().activity === '运行 echo hello');
  assert.ok(stalled.state().activityAt);
  assert.ok(stalled.state().lastActivityAt);
  await stalled.run(['stop', 'task']);
  const slow = fixture(t, 'slow');
  assert.equal((await slow.run(slow.start(['--warn-min', '0.005', '--max-min', '0.045']), 'recover')).code, 4);
  assert.match(slow.feed(), /⏸[\s\S]*↺ task 恢复活动：思考中/);
});

test('terminal watch rereads reply and truncates to 6000 characters', async (t) => {
  const f = fixture(t, 'ok');
  const brief = path.join(f.root, 'brief.md');
  fs.writeFileSync(brief, '文件交代书');
  assert.equal((await f.run(f.start(['--brief', brief]))).code, 0);
  assert.match(f.calls()[0].prompt, /^文件交代书/);
  const last = f.state().turns.at(-1).files.last;
  fs.writeFileSync(last, '字'.repeat(6100));
  const replay = await f.run(['watch', 'task']);
  assert.equal(replay.code, 0);
  assert.equal([...replay.stdout].filter((char) => char === '字').length, 6000);
  assert.ok(replay.stdout.includes('…（完整内容见 ' + last + '）'));
});

test('outOfScope: repository root allows all; outside directories do not match', () => {
  const source = fs.readFileSync(script, 'utf8');
  const fn = source.slice(source.indexOf('function outOfScope('), source.indexOf('// One codex invocation.'));
  const outOfScope = vm.runInNewContext(fn + '\noutOfScope', { path, REPO: repo, runDir: () => '/tmp/runs/task' });
  const before = new Set([' M existing.js']);
  const after = new Set([...before, ' M tests/a.mjs', ' M scripts/b.mjs', ' M ../outside/file']);
  assert.equal(outOfScope(before, after, { task: 'task', options: { gitRoot: repo, cd: repo, addDirs: [] } }).length, 0);
  const result = outOfScope(before, after, { task: 'task', options: {
    gitRoot: repo, cd: path.join(repo, 'tests'), addDirs: [path.resolve(repo, '../outside')],
  } });
  assert.deepEqual(Array.from(result), [' M scripts/b.mjs', ' M ../outside/file']);
  assert.equal(outOfScope(before, after, { task: 'task', options: {
    gitRoot: repo, cd: path.join(repo, 'tests'), addDirs: [repo],
  } }).length, 0);
});

test('killTree: permanently alive processes stop waiting 5 seconds after SIGKILL', async () => {
  const source = fs.readFileSync(script, 'utf8');
  const fn = source.slice(source.indexOf('async function killTree('), source.indexOf('// Without the sandbox'));
  let elapsed = 0;
  const signals = [];
  const killTree = vm.runInNewContext(fn + '\nkillTree', {
    processTree: () => [123, 456],
    process: { kill: (pid, sig) => signals.push([pid, sig, elapsed]) },
    pidAlive: () => true,
    Date: { now: () => elapsed },
    sleep: async (ms) => { elapsed += ms; },
  });
  await killTree(123);
  assert.equal(elapsed, 15_000);
  assert.deepEqual(signals, [[456, 'SIGTERM', 0], [123, 'SIGTERM', 0],
    [456, 'SIGKILL', 10_000], [123, 'SIGKILL', 10_000]]);
});

const statusline = path.join(repo, 'scripts/foreman-statusline.mjs');
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
function statusFixture(t) {
  const now = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-statusline-test-'));
  const runs = path.join(root, 'runs');
  const home = path.join(root, 'home');
  fs.mkdirSync(runs);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = (command) => fs.writeFileSync(path.join(home, '.claude/settings.json'),
    JSON.stringify({ statusLine: { command } }));
  const state = (task, value) => {
    fs.mkdirSync(path.join(runs, task), { recursive: true });
    fs.writeFileSync(path.join(runs, task, 'state.json'), JSON.stringify({ task, ...value }));
  };
  const run = (input = '{}') => spawnSync(process.execPath, ['--input-type=module', '-e',
    `Date.now = () => ${now}; await import(${JSON.stringify(statusline)});`], {
    env: { ...process.env, HOME: home, FOREMAN_RUN_DIR: runs }, input, encoding: 'utf8', timeout: 5000,
  });
  return { root, runs, home, settings, state, run, now };
}

test('statusline: HUD, activity, idle warning, recent completion, invalid stdin, and cat -v', (t) => {
  const f = statusFixture(t);
  const now = f.now;
  const ago = (ms) => new Date(now - ms).toISOString();
  f.settings('echo HUD');
  f.state('running', { status: 'running', supervisorPid: process.pid,
    activity: '运行 npm test', runStartedAt: ago(45_000), lastActivityAt: ago(1000) });
  f.state('quiet', { status: 'running', supervisorPid: process.pid,
    activity: '思考中', runStartedAt: ago(3900_000), lastActivityAt: ago(300_000) });
  f.state('completed', { status: 'completed', runStartedAt: ago(252_000), endedAt: ago(60_000) });
  f.state('old', { status: 'completed', runStartedAt: ago(3700_000), endedAt: ago(3600_000) });
  for (const input of ['{}', 'not JSON', '']) {
    const result = f.run(input);
    assert.equal(result.status, 0, result.stderr);
    const plain = stripAnsi(result.stdout);
    assert.equal(plain.split('\n')[0], 'HUD');
    assert.match(plain, /Codex·running  运行 npm test · 45秒/);
    assert.match(result.stdout, /\x1b\[33m⚠ 5分钟没动静\x1b\[0m · 1时05分/);
    assert.match(result.stdout, /\x1b\[33m📦 已交付，待验收\x1b\[0m · 3分12秒/);
    assert.doesNotMatch(plain, /Codex·old/);
    assert.ok(plain.indexOf('quiet') < plain.indexOf('running'));
    assert.ok(plain.indexOf('running') < plain.indexOf('completed'));
    if (input === '{}') {
      const visible = spawnSync('cat', ['-v'], { input: result.stdout, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
      assert.equal(visible.status, 0);
      t.diagnostic('状态条实际输出（cat -v）：');
      for (const line of visible.stdout.trimEnd().split('\n')) t.diagnostic(line);
    }
  }
});

test('statusline: dead supervisor, all terminal labels, line cap, and ordering', (t) => {
  const f = statusFixture(t);
  const now = Date.now();
  const iso = (offset) => new Date(now - offset).toISOString();
  f.state('legacy', { status: 'running', runStartedAt: iso(60_000) });
  f.state('failed', { status: 'failed', runStartedAt: iso(50_000), endedAt: iso(10_000) });
  f.state('timeout', { status: 'timeout', runStartedAt: iso(40_000), endedAt: iso(20_000) });
  f.state('stopped', { status: 'stopped', runStartedAt: iso(30_000), endedAt: iso(30_000) });
  f.state('waiting', { status: 'waiting-retry', supervisorPid: process.pid, runStartedAt: iso(20_000) });
  f.state('new', { status: 'new', supervisorPid: process.pid, runStartedAt: iso(10_000) });
  const names = (out) => stripAnsi(out).trimEnd().split('\n').map((line) => line.split('  ')[0]);
  const result = f.run();
  assert.equal(result.status, 0);
  // Unfinished tasks come first, then the most recently ended ones.
  assert.deepEqual(names(result.stdout), ['Codex·legacy', 'Codex·waiting', 'Codex·new', 'Codex·failed', '…另有 2 个 Codex 任务']);
  assert.match(result.stdout, /legacy  \x1b\[31m❌ 监督进程已退出/);
  assert.match(result.stdout, /waiting  \x1b\[33m等待重试/);
  assert.match(result.stdout, /new  启动中/);
  assert.match(result.stdout, /failed  \x1b\[31m❌ 失败/);
  fs.rmSync(path.join(f.runs, 'waiting'), { recursive: true });
  fs.rmSync(path.join(f.runs, 'new'), { recursive: true });
  const next = f.run();
  assert.deepEqual(names(next.stdout), ['Codex·legacy', 'Codex·failed', 'Codex·timeout', 'Codex·stopped']);
  assert.match(next.stdout, /timeout  \x1b\[31m⏱ 超时/);
  assert.match(next.stdout, /stopped  \x1b\[2m■ 已停止/);
});

test('statusline: HUD passthrough, recursion guard, failures, corrupt state, and fast empty scan', (t) => {
  const f = statusFixture(t);
  const source = fs.readFileSync(statusline, 'utf8');
  const { hud, taskLines } = vm.runInNewContext(source.slice(source.indexOf('const DEFAULT_RUNS'), source.indexOf('// Status rendering')) + '\n({ hud, taskLines })', {
    fs, path, spawnSync, os: { ...os, homedir: () => f.home },
    process: { env: { FOREMAN_RUN_DIR: f.runs }, kill: process.kill.bind(process) },
  });
  f.settings('cat');
  assert.equal(f.run('raw input\n\n').stdout, 'raw input\n');
  f.settings('echo foreman-statusline');
  assert.equal(f.run().stdout, '');
  f.settings('echo SHOULD_NOT_APPEAR; exit 1');
  assert.equal(f.run().stdout, '');
  // exec avoids leaving a shell child behind when the HUD timeout fires.
  f.settings('exec sleep 5');
  const began = performance.now();
  assert.equal(hud(''), '');
  assert.ok(performance.now() - began < 2500);
  f.settings('');
  fs.mkdirSync(path.join(f.runs, 'bad'));
  fs.writeFileSync(path.join(f.runs, 'bad/state.json'), '{');
  const result = f.run('invalid');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  const start = performance.now();
  assert.equal(taskLines().length, 0);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, 'statusline without HUD took ' + elapsed + ' ms');
  t.diagnostic('无 HUD 的状态条扫描耗时：' + elapsed.toFixed(2) + 'ms（不含 Node 启动）');
  f.state('abcdefghijklmnop', { status: 'waiting-retry', supervisorPid: process.pid,
    runStartedAt: new Date().toISOString(), activity: '等待重试 1/3（2 分钟后）' });
  assert.match(f.run().stdout, /Codex·\x1b\[0mabcdefghijklmn  \x1b\[33m等待重试 1\/3（2 分钟后）/);
});

test('statusline: legacy live Codex uses latest turn time and running fallback', (t) => {
  const f = statusFixture(t);
  const now = f.now;
  const ago = (ms) => new Date(now - ms).toISOString();
  const legacy = {
    status: 'running', pid: process.pid, createdAt: ago(6 * 3600_000),
    turns: [{ startedAt: ago(5 * 3600_000) }, { startedAt: ago(120_000) }],
    lastActivityAt: ago(1000),
  };
  f.state('legacy-live', legacy);
  let result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(stripAnsi(result.stdout), /Codex·legacy-live  运行中 · 2分/);
  assert.doesNotMatch(result.stdout, /监督进程已退出/);

  // A supervisor that really died is flagged even while its Codex child keeps running.
  f.state('legacy-live', { ...legacy, supervisorPid: spawnSync(process.execPath, ['-e', '']).pid });
  result = f.run();
  assert.match(result.stdout, /监督进程已退出/);

  // An invalid supervisor PID falls back to the Codex PID; runStartedAt takes precedence.
  f.state('legacy-live', { ...legacy, supervisorPid: -1, runStartedAt: ago(45_000) });
  result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(stripAnsi(result.stdout), /运行中 · 45秒/);
  assert.doesNotMatch(result.stdout, /监督进程已退出/);

  // With no turns, fall back to createdAt and the startup label.
  f.state('legacy-live', { status: 'new', pid: process.pid, createdAt: ago(45_000) });
  result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(stripAnsi(result.stdout), /启动中 · 45秒/);
});

test('statusline --watch: standalone panel redraws tasks without the HUD', async (t) => {
  const f = statusFixture(t);
  f.settings('echo HUD');
  f.state('panel', { status: 'running', supervisorPid: process.pid, activity: '运行 npm test',
    runStartedAt: new Date(Date.now() - 45_000).toISOString(), lastActivityAt: new Date().toISOString() });
  const child = spawn(process.execPath, [statusline, '--watch'], {
    env: { ...process.env, HOME: f.home, FOREMAN_RUN_DIR: f.runs }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  try {
    await until(() => stdout.split('\x1b[H\x1b[2J').length >= 3);
    const frames = stripAnsi(stdout).split('\x1b[H\x1b[2J').filter(Boolean);
    assert.match(frames.at(-1), /^Codex 状态 · \d{1,2}:\d{2}:\d{2} 刷新\nCodex·panel · \d+(?:秒|分)\n  运行 npm test\n$/);
    assert.doesNotMatch(stdout, /HUD/);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
});
test('statusline: root-owned PID 1 is treated as alive', (t) => {
  const f = statusFixture(t);
  f.state('launchd', {
    status: 'running', supervisorPid: 1, activity: '运行中',
    runStartedAt: new Date().toISOString(),
  });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(stripAnsi(result.stdout), /Codex·launchd  运行中/);
  assert.doesNotMatch(result.stdout, /监督进程已退出/);
});

test('pidAlive: both scripts return false only for ESRCH probe errors', () => {
  for (const file of [script, statusline]) {
    const source = fs.readFileSync(file, 'utf8');
    const start = source.indexOf('function pidAlive(');
    const fn = source.slice(start, source.indexOf('\n}', start) + 2);
    for (const code of ['ESRCH', 'EPERM', 'EACCES', undefined]) {
      const pidAlive = vm.runInNewContext(fn + '\npidAlive', {
        process: { kill: () => { throw Object.assign(new Error('probe failed'), { code }); } },
      });
      assert.equal(pidAlive(1), code !== 'ESRCH', file + ': ' + code);
    }
  }
});

function agentStatusFixture(t, scenario) {
  const f = fixture(t, scenario);
  const dir = path.join(f.root, 'agents');
  fs.mkdirSync(dir);
  f.env.MATOU_AGENT_STATUS_DIR = dir;
  return { ...f, dir, agent: (id = 'codex-task') => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) };
}

test('Matou: running metadata, quiet warning, completion and atomic cleanup', async (t) => {
  const f = agentStatusFixture(t, 'stall-then-ok');
  const run = f.launch(f.start(), 'status');
  await until(() => fs.existsSync(path.join(f.dir, 'codex-task.json')) && f.agent().detail === '运行 echo hello');
  const a = f.agent();
  assert.equal(a.version, 1);
  assert.equal(a.pid, f.state().supervisorPid);
  assert.ok(Number.isInteger(a.pid) && a.pid > 0);
  assert.equal(a.label, 'Codex：task（gpt-6.1-sol · 高档推理 · 普通）');
  assert.equal(a.state, 'running');
  assert.equal(a.startedAt, f.state().runStartedAt);
  assert.equal(new Date(a.updatedAt).toISOString(), a.updatedAt);
  assert.ok(Date.parse(a.updatedAt) >= Date.parse(a.startedAt));
  await until(() => f.agent().state === 'warning');
  assert.match(f.agent().detail, /^\d+ 秒没有动静 · 运行 echo hello$/);
  assert.equal((await run.result).code, 0);
  assert.equal(f.agent().state, 'completed');
  assert.equal(f.agent().detail, '已交付，待验收');
  assert.deepEqual(fs.readdirSync(f.dir), ['codex-task.json']);
});

test('Matou: failure, timeout and internal stop publish terminal states', async (t) => {
  const f = agentStatusFixture(t, 'fatal');
  assert.equal((await f.run(f.start(), 'fatal')).code, 2);
  assert.equal(f.agent().state, 'error');
  assert.equal(f.agent().detail, f.state().error.split('\n')[0]);
  const slow = agentStatusFixture(t, 'slow');
  assert.equal((await slow.run(slow.start(['--max-min', '0.02']), 'timeout')).code, 4);
  assert.equal(slow.agent().state, 'error');
  assert.equal(slow.agent().detail, '本轮超时');
  await until(() => !alive(slow.state().supervisorPid));
  assert.equal((await slow.run(['send', 'task', '--no-watch', '--max-min', '1'], 'again')).code, 0);
  await until(() => slow.state().pid);
  assert.equal((await slow.run(['stop', 'task'])).code, 0);
  assert.equal(slow.agent().state, 'stopped');
  assert.equal(slow.agent().detail, '已手动停止');
  assert.deepEqual(fs.readdirSync(slow.dir), ['codex-task.json']);
});

test('Matou: retry backoff keeps publishing waiting heartbeats', async (t) => {
  const f = agentStatusFixture(t, 'retry-then-ok');
  const run = f.launch(f.start(['--backoff', '0.06']), 'retry');
  await until(() => fs.existsSync(path.join(f.dir, 'codex-task.json')) && f.agent().state === 'waiting');
  const first = f.agent();
  assert.equal(first.detail, '等待重试 1/1（0.06 分钟后）');
  await until(() => f.agent().updatedAt !== first.updatedAt);
  const second = f.agent();
  assert.equal(second.state, 'waiting');
  await until(() => f.agent().updatedAt !== second.updatedAt);
  assert.equal(f.agent().state, 'waiting');
  assert.equal((await run.result).code, 0);
  assert.equal(f.agent().state, 'completed');
});

test('Matou: hash Unicode task id; send updates directory and resume retains it', async (t) => {
  const f = agentStatusFixture(t, 'ok');
  const task = '商城-购物车-01';
  const args = f.start();
  args[1] = task;
  assert.equal((await f.run(args, 'start')).code, 0);
  const id = 'codex-' + createHash('sha1').update(task, 'utf8').digest('hex').slice(0, 12);
  assert.deepEqual(fs.readdirSync(f.dir), [id + '.json']);
  assert.equal(f.agent(id).label, `Codex：${task}（gpt-6.1-sol · 高档推理 · 普通）`);
  await until(() => !alive(f.state(task).supervisorPid));
  const nextDir = path.join(f.root, 'next-agents');
  fs.mkdirSync(nextDir);
  f.env.MATOU_AGENT_STATUS_DIR = nextDir;
  assert.equal((await f.run(['send', task], 'send')).code, 0);
  assert.equal(f.state(task).options.agentStatusDir, nextDir);
  const read = () => JSON.parse(fs.readFileSync(path.join(nextDir, id + '.json'), 'utf8'));
  const previous = read().startedAt;
  await until(() => !alive(f.state(task).supervisorPid));
  delete f.env.MATOU_AGENT_STATUS_DIR;
  assert.equal((await f.run(['resume', task], 'resume')).code, 0);
  assert.equal(f.state(task).options.agentStatusDir, nextDir);
  assert.notEqual(read().startedAt, previous);
  assert.equal(read().state, 'completed');
});

test('Matou: missing directory is not created; absent or relative env stays disabled', async (t) => {
  for (const value of [undefined, '', 'relative-agents', 'missing']) {
    const f = fixture(t, 'ok');
    if (value !== undefined) f.env.MATOU_AGENT_STATUS_DIR = value === 'missing' ? path.join(f.root, 'missing') : value;
    assert.equal((await f.run(f.start(), 'ok')).code, 0);
    assert.equal(f.state().options.agentStatusDir, value === 'missing' ? path.join(f.root, 'missing') : undefined);
    assert.deepEqual(fs.readdirSync(f.root).sort(), ['fake', 'runs']);
  }
});

test('Matou: publisher throttles duplicates, bounds detail and ignores write/rename failures', () => {
  const source = fs.readFileSync(script, 'utf8');
  const publisher = source.slice(source.indexOf('let publishAgentStatus'), source.indexOf('function saveState'));
  let time = 1000;
  let writes = 0;
  let payload;
  let fail;
  let cleaned = 0;
  const write = vm.runInNewContext(publisher + '\nwriteAgentStatus', {
    path, process: { pid: 42 }, Date: class extends Date { static now() { return time; } },
    fs: {
      writeFileSync: (_, text) => { if (fail === 'write') throw new Error('denied'); writes++; payload = JSON.parse(text); },
      renameSync: () => { if (fail === 'rename') throw new Error('denied'); },
      unlinkSync: () => { cleaned++; },
    },
  });
  const state = { task: 'task', status: 'new', runStartedAt: new Date(0).toISOString(), options: { agentStatusDir: '/agents' } };
  write(state);
  write(state);
  assert.equal(writes, 1);
  time += 1000;
  write(state);
  assert.equal(writes, 2);
  state.status = 'failed';
  state.error = 'first line\nsecond line';
  write(state);
  assert.equal(writes, 3);
  assert.equal(payload.detail, 'first line');
  state.error = '字'.repeat(150);
  write(state);
  assert.equal([...payload.detail].length, 120);
  for (const failure of ['write', 'rename']) {
    fail = failure;
    state.error = failure;
    assert.doesNotThrow(() => write(state));
  }
  assert.equal(cleaned, 6);
  fail = undefined;
  for (const [pid, expected] of [[1, 1], [12345, 12345], [undefined], [null], [0], [-1], [1.5], ['42'], [NaN], [Infinity]]) {
    state.supervisorPid = pid;
    time += 1000;
    write(state);
    if (expected === undefined) assert.equal(Object.hasOwn(payload, 'pid'), false);
    else assert.equal(payload.pid, expected);
  }
});

test('default runs directory uses temporary HOME for runner and statusline', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, CODEX_BIN: fake, FAKE_CODEX_STATE_DIR: path.join(root, 'fake'), FAKE_CODEX_SCENARIO: 'ok' };
  delete env.FOREMAN_RUN_DIR;
  delete env.CODEX_HOME;
  delete env.MATOU_AGENT_STATUS_DIR;
  delete env.MATOU_FOREMAN_ROLES_FILE;
  const result = spawnSync(process.execPath, [script, 'start', 'home-test', '--cd', root], { env, input: 'test', encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(root, '.agent-foreman/runs/home-test/state.json')));
  const line = spawnSync(process.execPath, [statusline], { env, input: '', encoding: 'utf8' });
  assert.match(line.stdout, /home-test/);
});

test('gitRoot is based on task repository, or null outside git', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'outside')).code, 0);
  assert.equal(f.state().options.gitRoot, null);
  const g = fixture(t, 'ok');
  assert.equal(spawnSync('git', ['init', g.root]).status, 0);
  const sub = path.join(g.root, 'sub');
  fs.mkdirSync(sub);
  assert.equal((await g.run(g.start(['--cd', sub, '--full-access']), 'inside')).code, 0);
  assert.equal(fs.realpathSync(g.state().options.gitRoot), fs.realpathSync(g.root));
});

test('blocking ask survives idle limit, publishes waiting, watch reattaches and answer is exact', async (t) => {
  const f = agentStatusFixture(t, 'ask');
  f.env.FAKE_ANSWER_ACTIVITY = '1';
  const run = f.launch(f.start(['--ask-wait-min', '0.5']), 'ask');
  await until(() => fs.existsSync(path.join(f.runs, 'task/state.json')) && f.state().waitingQuestions?.[0] === 1);
  assert.equal(f.state().activity, '等待回答 #1');
  // state.json is published just before the separate Matou card.
  await until(() => f.agent().state === 'waiting');
  assert.equal(f.agent().state, 'waiting');
  assert.equal(f.agent().detail, '等待回答：问题：选哪一种？');
  const line = spawnSync(process.execPath, [statusline], { env: { ...f.env, HOME: f.root }, input: '', encoding: 'utf8' });
  assert.match(line.stdout, /\x1b\[33m❓ 等待回答 #1/);
  const watcher = f.launch(['watch', 'task']);
  assert.equal((await watcher.result).code, 7);
  assert.match(watcher.output().split('\n')[0], /❓ task 正在等你回答 #1：问题：选哪一种？/);
  assert.equal((await run.result).code, 7);
  await sleep(6000);
  assert.equal(f.state().status, 'running');
  assert.equal(f.state().turns.length, 1);
  const answer = '选 B。\n保留这一行。\n';
  assert.equal((await f.run(['answer', 'task'], answer)).stdout.trim(), '已回答 #1');
  assert.equal((await f.run(['watch', 'task'])).code, 0);
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), answer);
  assert.match(f.feed(), /❓ task 提问 #1：[\s\S]*💬 task #1 已收到回答/);
  assert.doesNotMatch(f.feed(), /✖|回复缺少/);
  assert.equal((await f.run(['inbox', 'task'])).stdout.trim(), '没有新的回答或留言。');
  const prompt = f.calls()[0].prompt;
  for (const expected of [f.runs, script, 'ask task', 'inbox task', '最长 0.5 分钟', '330000 毫秒', 'decisions.md']) assert.ok(prompt.includes(expected), expected);
});

test('ask timeout prints exact instructions and publishes event on short turns', async (t) => {
  const f = fixture(t, 'ask-timeout');
  const result = await f.run(f.start(), 'timeout');
  assert.ok([0, 7].includes(result.code));
  if (result.code === 7) {
    await until(() => f.state().status === 'completed');
    assert.equal((await f.run(['watch', 'task'])).code, 0);
  }
  const expected = `等了 0.003 分钟没有收到回答。
方向分歧、原意核对、要求升级给用户的问题，以及需要用户授权的操作：停下结束本轮，在交活报告里写明在等什么，不要按自己的倾向先做。其他不影响方向的小问题按提问时写的暂定做法继续，之后用 inbox 查看迟到的回答。
`;
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), expected);
  assert.match(f.feed(), /⏳ task #1 等了 0.003 分钟没有回答，Codex 按约定处理/);
});

test('nonblocking ask, answer validation, notes and inbox deliver once in time order', async (t) => {
  const f = fixture(t, 'slow');
  await f.run(f.start(['--no-watch']), 'work');
  await until(() => f.state().status === 'running');
  const before = Date.now();
  assert.equal((await f.run(['ask', 'task', '--no-wait'], '倾向 A\n理由')).stdout.trim(), '已记录，先按你写的倾向继续；回答会出现在 inbox 里。');
  assert.ok(Date.now() - before < 1500);
  assert.equal((await f.run(['answer', 'task', '99'], 'bad')).code, 1);
  assert.equal((await f.run(['note', 'task'], '先处理这一项')).stdout.trim(), '已留言');
  assert.equal((await f.run(['answer', 'task', '1'], '改选 B')).code, 0);
  const duplicate = await f.run(['answer', 'task', '1'], 'bad');
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /已回答/);
  const inbox = await f.run(['inbox', 'task']);
  assert.match(inbox.stdout, /【留言 .*】\n先处理这一项[\s\S]*【回答 #1】\n改选 B/);
  assert.equal((await f.run(['inbox', 'task'])).stdout.trim(), '没有新的回答或留言。');
  await until(() => /✉/.test(f.feed()));
  assert.match(f.feed(), /提问 #1（不阻塞，Codex 先按自己的倾向继续）：倾向 A\n理由/);
  assert.match(f.feed(), /💬 task #1 已收到回答/);
  await f.run(['stop', 'task']);
  for (const status of ['completed', 'failed', 'timeout', 'stopped']) {
    const state = f.state(); state.status = status;
    fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
    const before = fs.readdirSync(path.join(f.runs, 'task/notes'));
    for (const cmd of ['answer', 'note']) {
      const result = await f.run([cmd, 'task'], 'rejected');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /任务已结束；请用 send/);
    }
    assert.deepEqual(fs.readdirSync(path.join(f.runs, 'task/notes')), before);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.runs, 'task/answers/a-1.json'))).text, '改选 B');
  }
});

test('question numbers persist across send and send overrides ask wait', async (t) => {
  const f = fixture(t, 'ask-timeout');
  assert.equal((await f.run(f.start(), 'one')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--ask-wait-min', '2'], 'two')).code, 0);
  assert.equal(f.state().options.askWaitMin, 2);
  assert.ok(fs.existsSync(path.join(f.runs, 'task/questions/q-2.json')));
  assert.match(f.calls()[1].prompt, /最长 2 分钟/);
  for (const { prompt } of f.calls()) {
    assert.ok(prompt.includes(
      '- 不要使用 agent-foreman 技能，不要再启动 codex；只允许下述 terra 界面操作子代理，不要派生其他子 Agent。\n' +
      '- 需要的工具（如某个 MCP 服务）一开始没出现时，先等 30 秒再查一次，仍然没有才算没有；不要一看不到就下结论或改用别的办法。\n',
    ));
  }
});

for (const available of [false, true]) test(`Codex protocol includes DSH UI delegation only with an executable: ${available}`, async (t) => {
  for (const source of ['override', 'PATH']) {
    const f = fixture(t, 'ok');
    const bin = path.join(f.root, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    fs.symlinkSync('/bin/ps', path.join(bin, 'ps'));
    f.env.PATH = bin;
    if (source === 'override') f.env.DSH_BIN = available ? fakeDsh : path.join(f.root, 'missing-dsh');
    else {
      delete f.env.DSH_BIN;
      if (available) fs.symlinkSync(fakeDsh, path.join(bin, 'dsh'));
      // Also exercise the Codex executable's PATH default.
      delete f.env.CODEX_BIN;
      fs.symlinkSync(fake, path.join(bin, 'codex'));
    }
    assert.equal((await f.run(f.start(), 'protocol')).code, 0);
    const prompt = f.calls()[0].prompt;
    assert.ok(prompt.includes('- 不要使用 agent-foreman 技能，不要再启动 codex'));
    assert.ok(prompt.includes('- 派任何子代理（DSH 子任务、spawn_agent 子代理）时，防止意图在转述中丢失：'));
    assert.ok(prompt.endsWith(terraProtocol('gpt-5.6-terra', 'high')));
    if (available) {
      assert.ok(prompt.includes(`
前端 UI 设计的部分（页面和组件的视觉设计、布局、样式、交互外观，以及把它们实现成前端界面代码）交给 DSH 子代理：运行下面的命令派活（命令超时设为 10 分钟；它跟踪满 29 分钟会以退出码 8 交回，按最后一行的命令继续跟踪；退出码 7 表示它在提问，按提示回答后继续跟踪）：
  FOREMAN_RUN_DIR="${f.runs}" node "${script}" start task-界面-01 --agent dsh --cd <工作目录> <<'EOF'
  交代：用户要什么、已定的设计决定（配色、字号、间距、文案原文等）、要改哪些文件、不能碰什么、做完交回什么（截图或样稿路径）
  EOF
多次派活把序号 01 递增。它在改的文件，你等它交回后再动。交回后你检查结果、整合进其余代码；其余工作（逻辑、数据、后端、测试、构建）你自己做。`));
      if (source === 'PATH') {
        const args = f.start(['--agent', 'dsh']);
        args[1] = 'path-dsh';
        assert.equal((await f.run(args, 'DSH from PATH')).code, 0);
        assert.equal(f.state('path-dsh').agent, 'dsh');
        assert.match(f.calls()[1].prompt, /^DSH from PATH/);
      }
    } else assert.doesNotMatch(prompt, /前端 UI 设计的部分|--agent dsh|多次派活把序号/);
  }
});

test('review separates delivery from acceptance and sends feedback to the next round', async (t) => {
  const f = fixture(t, 'ok');
  const transcript = path.join(f.root, '原始 会话.jsonl');
  fs.writeFileSync(transcript, 'do not inline this private text');
  const start = await f.run(f.start(['--transcript', transcript]), '测试首次交付');
  assert.equal(start.code, 0, start.stderr);
  assert.match(start.stdout, /已交付，待验收/);
  assert.doesNotMatch(start.stdout, /验收通过|回复缺少/);
  assert.match(start.stdout, /交代书可能漏填或留空：用户目标、实现基准、原因与方案、工作边界、验收契约。/);
  assert.match(start.stdout, /交活报告可能漏填或留空：未完成、未验证和偏离项、验收证据、交付物与额外发现。/);
  const first = f.calls()[0].prompt;
  assert.ok(first.includes(transcript));
  assert.doesNotMatch(first, /do not inline this private text/);
  assert.match(first, /guide kickoff task 1/);
  // The kickoff rules stay behind the guide command instead of being inlined.
  assert.doesNotMatch(first, /开工与意图核对/);
  const phase = async (topic, n) => (await f.run(['guide', topic, 'task', String(n)])).stdout;
  fs.writeFileSync(path.join(f.root, 'kickoff.md'), '开工先核对样本');
  assert.match(await phase('kickoff', 1), /请升级给用户/);
  const template = (n) => f.run(['guide', 'report', 'task', String(n)]);
  assert.match(first, /guide report task 1/);
  assert.doesNotMatch(first, /一、未完成、未验证和偏离项/);
  const customReport = '## 专用交付清单';
  fs.writeFileSync(path.join(f.root, 'report-template.md'), customReport);
  assert.match((await template(1)).stdout, /一、未完成、未验证和偏离项/);
  assert.equal((await f.run(['guide','report'])).stdout, customReport);
  assert.equal((await f.run(['guide','report','../bad','1'])).code, 1);
  fs.writeFileSync(path.join(f.root, 'review.md'), '按样本验收');
  assert.match(await phase('review', 1), /发起方独立验收/);
  assert.equal((await f.run(['guide','review'])).stdout, '按样本验收');
  const record = (round, action, text) => f.run(['review', 'task', String(round), action], text);
  assert.equal((await record(1, 'decision', '用户需要确认范围')).code, 0);
  assert.match((await f.run(['watch', 'task'])).stdout, /待用户决策/);
  assert.equal((await record(1, 'rework', '缺少真机验证')).code, 0);
  assert.equal((await record(1, 'accept', '不能改写结论')).code, 1);
  assert.equal(f.calls().length, 1);
  const custom = '交付先展示结果，保留风险。';
  fs.writeFileSync(path.join(f.root, 'handbook.md'), custom);
  assert.ok((await f.run(['guide'])).stdout.includes(custom));
  const next = await f.run(['send','task'], '请继续');
  assert.equal(next.code, 0, next.stderr);
  const second = f.calls()[1].prompt;
  assert.ok(second.includes(custom) && second.includes(transcript));
  assert.match(second, /缺少真机验证/);
  assert.match(second, /guide kickoff task 2/);
  assert.equal(await phase('kickoff', 2), '开工先核对样本');
  fs.unlinkSync(path.join(f.root, 'review.md'));
  assert.equal(await phase('review', 2), '按样本验收');
  assert.match((await f.run(['guide','review'])).stdout, /发起方独立验收/);
  assert.match(second, /guide report task 2/);
  assert.equal((await template(2)).stdout, customReport);
  assert.doesNotMatch(second, /专用交付清单/);
  assert.match(next.stdout, /交活报告可能漏填或留空：专用交付清单/);
  assert.doesNotMatch(next.stdout, /交代书可能漏填/);
  assert.doesNotMatch(second, /开工与意图核对/);
  assert.equal((await record(1, 'accept', '过期')).code, 1);
  assert.equal((await record(2, 'accept', '实机复核通过')).code, 0);
  assert.match((await f.run(['status','task'])).stdout, /实机复核通过/);
  assert.match((await f.run(['watch','task'])).stdout, /验收通过/);
});

const runner = (f) => `FOREMAN_RUN_DIR="${f.runs}" node "${script}"`;
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const escalationRule = '- 有分歧先用 ask 讨论，双方都以用户原始意图为准；发起方答复后仍有实质分歧，暂停争议项并在 ask 里标明「请升级给用户」。方向分歧、原意核对、升级给用户的问题和需要用户授权的操作，等不到答复就停下结束本轮并说明在等什么，不按自己的倾向先做。\n';
// A task whose state only records the issuing conversation, enough for the read-only transcript command.
function transcriptTask(f, content, name = 'owner.jsonl') {
  const file = path.join(f.root, name);
  if (content != null) fs.writeFileSync(file, content);
  fs.mkdirSync(path.join(f.runs, 'task'), { recursive: true });
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify({ task: 'task', status: 'completed', turns: [], options: {}, transcriptPath: file }));
  return file;
}

test('transcript: worker footer points at the dialogue; output keeps user words and image paths, drops noise and secrets', async (t) => {
  const f = fixture(t, 'ok');
  const file = path.join(f.root, 'owner.jsonl');
  fs.writeFileSync(file, jsonl([
    { type: 'user', message: { role: 'user', content: [
      { type: 'text', text: '<system-reminder>ignore me</system-reminder>' },
      { type: 'image', source: { type: 'file', path: '/tmp/mock.png' } },
      { type: 'text', text: '请严格按照这个 mockup 来做，不要擅自砍功能' },
    ] } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'internal thought' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.rs' } },
      { type: 'text', text: '收到，我会先看 mockup 再派活。' },
    ] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'huge 5MB file dump' }] } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'meta noise' } },
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'sidechain noise' } },
    { type: 'user', message: { role: 'user', content: '用 api_key=super-secret-123 和 Bearer abcdefghijklmnop1234 测试，token sk-abcdefghijklmnopqrstu' } },
    { type: 'assistant', message: { role: 'assistant', content: '好的，已确认方案。' } },
  ]));
  assert.equal((await f.run(f.start(['--transcript', file]), '实现 mockup')).code, 0);
  const prompt = f.calls()[0].prompt;
  assert.ok(prompt.includes(`- 交代书是发起方的转述摘要，不是圣旨。实现、界面还原和方案取舍类任务，开工前先运行 \`${runner(f)} transcript task\` 扫一遍用户原话和主会话讨论脉络，再对照交代书；调研、只读审查等轻量任务按需查看（加 \`--last N\` 或 \`--all\` 调整范围；原始记录：${file}）。对话里中途被用户否掉的想法以用户后续确认为准。\n`));
  assert.ok(prompt.includes(escalationRule));

  const result = await f.run(['transcript', 'task']);
  assert.equal(result.code, 0, result.stderr);
  const out = result.stdout;
  assert.ok(out.startsWith(`# 主会话原始对话脉络（任务：task）\n- 来源记录：${file}\n- 展示范围：全部 2 轮\n`), out);
  assert.ok(out.includes(`\`${runner(f)} ask task\` 与发起方核对`));
  assert.ok(out.includes('### 第 1 轮 · 用户原话\n[附图: /tmp/mock.png]\n请严格按照这个 mockup 来做，不要擅自砍功能\n\n**主会话回复：**\n收到，我会先看 mockup 再派活。\n'));
  assert.ok(out.includes('### 第 2 轮 · 用户原话\n用 api_key=[REDACTED] 和 [REDACTED] 测试，token [REDACTED]\n'));
  for (const hidden of ['super-secret-123', 'abcdefghijklmnop1234', 'huge 5MB file dump', 'internal thought', 'ignore me', 'meta noise', 'sidechain noise', 'a.rs']) {
    assert.ok(!out.includes(hidden), hidden);
  }
  assert.doesNotMatch(out, /已跳过/);
});

test('transcript: reads Codex, DSH and Antigravity records and compacts long replies', async (t) => {
  const f = fixture(t, 'ok');
  const show = async () => {
    const result = await f.run(['transcript', 'task']);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  transcriptTask(f, jsonl([
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer rules' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex 用户诉求' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{}' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先看代码' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '跑测试中' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '又一段播报' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成，结论在此' }] } },
  ]));
  const codex = await show();
  assert.ok(codex.includes('### 第 1 轮 · 用户原话\nCodex 用户诉求\n[附图（内联图片）]\n'));
  assert.ok(codex.includes('**主会话回复：**\n先看代码\n\n（中间省略 2 段过程播报）\n\n已完成，结论在此\n'));
  assert.doesNotMatch(codex, /developer rules|environment_context|跑测试中|AAAA/);

  transcriptTask(f, jsonl([
    { type: 'user/message', data: { content: 'DSH 用户诉求' } },
    { type: 'tool/call', data: { content: 'tool noise' } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'DSH 回复' }] } },
  ]));
  const dsh = await show();
  assert.ok(dsh.includes('### 第 1 轮 · 用户原话\nDSH 用户诉求\n\n**主会话回复：**\nDSH 回复\n'));
  assert.doesNotMatch(dsh, /tool noise/);

  transcriptTask(f, jsonl([
    { type: 'USER_INPUT', content: 'Antigravity 用户诉求' },
    { type: 'PLANNER_RESPONSE', content: 'Antigravity 回复' },
    { source: 'USER_EXPLICIT', content: '第二个问题' },
    { source: 'MODEL', content: '第二个回复' },
  ]));
  const agy = await show();
  assert.ok(agy.includes('### 第 1 轮 · 用户原话\nAntigravity 用户诉求\n\n**主会话回复：**\nAntigravity 回复\n'));
  assert.ok(agy.includes('### 第 2 轮 · 用户原话\n第二个问题\n\n**主会话回复：**\n第二个回复\n'));

  const long = '长'.repeat(9000);
  transcriptTask(f, jsonl([{ type: 'USER_INPUT', content: long }, { type: 'PLANNER_RESPONSE', content: '答'.repeat(3000) }]));
  const capped = await show();
  assert.ok(!capped.includes(long));
  assert.ok(capped.includes(`${'长'.repeat(3999)}…${'长'.repeat(4000)}\n`));
  assert.ok(capped.includes(`${'答'.repeat(1199)}…${'答'.repeat(1200)}\n`));

  if (typeof zlib.zstdCompressSync === 'function') {
    transcriptTask(f, zlib.zstdCompressSync(jsonl([{ type: 'user/message', data: { content: '压缩记录里的原话' } }])), 'owner.jsonl.zstd');
    assert.ok((await show()).includes('压缩记录里的原话'));
  }
});

test('transcript: default keeps turn 1 and the latest 12, --last and --all change scope, bad records are reported', async (t) => {
  const f = fixture(t, 'ok');
  const user = (text) => ({ type: 'USER_INPUT', content: text });
  transcriptTask(f, jsonl(Array.from({ length: 20 }, (_, i) => [user(`用户诉求 ${i + 1}`), { type: 'PLANNER_RESPONSE', content: `回复 ${i + 1}` }]).flat()));
  const show = async (...args) => (await f.run(['transcript', 'task', ...args])).stdout;
  const recent = await show();
  assert.ok(recent.includes('- 展示范围：第 1 轮 + 最近 12 轮（共 20 轮，查看全部请加 --all）\n'));
  assert.ok(recent.includes(`……（已省略第 2–8 轮，共 7 轮；运行 \`${runner(f)} transcript task --all\` 可查看完整脉络）……\n\n### 第 9 轮`));
  for (const n of [1, 9, 20]) assert.ok(recent.includes(`### 第 ${n} 轮 · 用户原话\n用户诉求 ${n}\n`), String(n));
  assert.doesNotMatch(recent, /### 第 5 轮/);
  const lastTwo = await show('--last', '2');
  assert.ok(lastTwo.includes('- 展示范围：最近 2 轮（共 20 轮）\n'));
  assert.doesNotMatch(lastTwo, /### 第 (1|18) 轮|已省略/);
  assert.match(lastTwo, /### 第 19 轮[\s\S]*### 第 20 轮/);
  assert.ok((await show('--last', '50')).includes('- 展示范围：全部 20 轮\n'));
  const all = await show('--all');
  assert.ok(all.includes('- 展示范围：全部 20 轮\n') && all.includes('### 第 5 轮'));
  for (const bad of [['--last', '0'], ['--last'], ['--all', '--last', '2'], ['--recent']]) {
    assert.equal((await f.run(['transcript', 'task', ...bad])).code, 1, bad.join(' '));
  }

  // A broken record in the middle is reported; a partial last line is a write in progress.
  transcriptTask(f, `${JSON.stringify(user('第一轮'))}\n{"type":"USER_IN\n${JSON.stringify(user('第二轮'))}\n{"type":`);
  const broken = await show();
  assert.ok(broken.includes('- 注意：有 1 条记录过大或无法解析，已跳过，其中可能有用户原话（例如带多张截图的那一轮）。拿不准时用 ask 向发起方核对。\n'));
  assert.ok(broken.includes('### 第 1 轮 · 用户原话\n第一轮\n\n第二轮\n'), 'consecutive user rows merge into one turn');

  transcriptTask(f, jsonl([{ type: 'summary', summary: 'x' }]));
  assert.ok((await show()).includes('- 未在记录中解析到用户对话轮次（可能为空会话或暂不支持的格式）。\n'));

  transcriptTask(f, null, 'gone.jsonl');
  const missingFile = await f.run(['transcript', 'task']);
  assert.equal(missingFile.code, 1);
  assert.match(missingFile.stderr, /无法读取主会话记录文件（不存在或不可读）：.*gone\.jsonl/);
  const state = JSON.parse(fs.readFileSync(path.join(f.runs, 'task/state.json'), 'utf8'));
  delete state.transcriptPath;
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
  const noPath = await f.run(['transcript', 'task']);
  assert.equal(noPath.code, 1);
  assert.match(noPath.stderr, /任务 task 没有关联的主会话记录路径/);
});

test('footer: escalation and stop-while-waiting rule is always present; transcript check only with a path', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'no transcript')).code, 0);
  const prompt = f.calls()[0].prompt;
  assert.ok(prompt.includes('- 你是协作者，与发起方是并肩同事，共同对用户的原始意图负责。本轮为新会话首次开工。'));
  assert.ok(prompt.includes(`guide kickoff task 1，按本轮「开工与沟通」处理对齐、提问和分歧。需提问或提出异议用下方 ask。\n${escalationRule}- 付费、对外发送`));
  assert.ok(prompt.includes('- 不影响方向的小问题可以加 --no-wait，边做边等。\n'));
  assert.doesNotMatch(prompt, /交代书是发起方的转述摘要|transcript task|本轮附图/);
});

test('--image: missing file is rejected before any state; Codex gets -i for this round only', async (t) => {
  const f = fixture(t, 'ok');
  const missing = await f.run(f.start(['--image', path.join(f.root, 'missing.png')]), 'brief');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /图片文件不存在或不可读：.*missing\.png/);
  assert.ok(!fs.existsSync(path.join(f.runs, 'task')));

  const shots = path.join(f.root, 'shots');
  fs.mkdirSync(shots);
  const [first, second] = ['a.png', 'b.png'].map((name) => {
    fs.writeFileSync(path.join(shots, name), 'png');
    return fs.realpathSync(path.join(shots, name));
  });
  const imageDir = path.dirname(first);
  const hasAddDir = (argv, dir) => argv.some((value, i) => value === '--add-dir' && argv[i + 1] === dir);
  const start = await f.run(f.start(['--image', path.relative(repo, first), '--image', second]), 'brief');
  assert.equal(start.code, 0, start.stderr);
  let { argv, prompt } = f.calls()[0];
  assert.deepEqual(argv.slice(argv.indexOf('-C') + 2, argv.indexOf('-m')), ['-i', first, '-i', second]);
  assert.ok(hasAddDir(argv, imageDir));
  assert.equal(argv.filter((value) => value === imageDir).length, 1, 'one --add-dir for both images');
  assert.ok(prompt.includes(`\n## 本轮附图\n- ${first}\n- ${second}\n（如当前工具支持多模态看图已直接附带；需要核对原图细节时也可直接读取上述路径。）\n\n## 运行约定\n`));
  assert.deepEqual(f.state().turns[0].images, [first, second]);
  assert.equal(f.state().pendingImages, null);
  assert.equal(f.state().options.images, undefined);
  const thread = f.state().threadId;

  await until(() => !alive(f.state().supervisorPid));
  const badSend = await f.run(['send', 'task', '--image', path.join(f.root, 'nope.png')], 'x');
  assert.equal(badSend.code, 1);
  assert.equal(f.state().turns.length, 1);
  assert.equal(f.calls().length, 1);

  assert.equal((await f.run(['send', 'task', '--image', second], '看第二张')).code, 0);
  ({ argv, prompt } = f.calls()[1]);
  assert.deepEqual(argv.slice(argv.indexOf('resume')), ['resume', '-i', second, thread, '-']);
  assert.equal(argv.filter((value) => value === '-i').length, 1);
  assert.ok(hasAddDir(argv, imageDir));
  assert.ok(prompt.includes(`\n## 本轮附图\n- ${second}\n`));
  assert.deepEqual(f.state().turns[1].images, [second]);

  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task'], '继续')).code, 0);
  ({ argv, prompt } = f.calls()[2]);
  assert.ok(!argv.includes('-i'));
  assert.ok(!hasAddDir(argv, imageDir));
  assert.doesNotMatch(prompt, /本轮附图/);
  assert.equal(f.state().turns[2].images, undefined);
  assert.equal(f.state().threadId, thread);
});

test('--image: DSH gets the image folder and prompt listing, never -i', async (t) => {
  const f = dshFixture(t);
  const image = path.join(f.root, 'ref.png');
  fs.writeFileSync(image, 'png');
  const real = fs.realpathSync(image);
  assert.equal((await f.run(f.start(['--image', image]), 'DSH brief')).code, 0);
  const { argv, prompt } = f.calls()[0];
  assert.ok(!argv.includes('-i'));
  assert.ok(argv.some((value, i) => value === '--add-dir' && argv[i + 1] === path.dirname(real)));
  assert.ok(prompt.includes(`\n## 本轮附图\n- ${real}\n`));
});

test('watch checks the saved headings before truncating a reply and leaves free prose for review', async (t) => {
  const f = fixture(t, 'ok');
  fs.writeFileSync(path.join(f.root, 'report-template.md'), '## 产物\n## 证据\n## 遗留');
  fs.writeFileSync(path.join(f.root, 'brief-template.md'), '请依照需求说明目标');
  const start = await f.run(f.start(), '测试');
  assert.equal(start.code, 0, start.stderr);
  assert.match(start.stdout, /交代书未识别到分栏标题/);
  fs.unlinkSync(path.join(f.root, 'report-template.md'));
  const reply = f.state().turns[0].files.last;
  fs.writeFileSync(reply, '**产物**：\n## 遗留\n无');
  assert.match((await f.run(['watch','task'])).stdout, /可能漏填或留空：产物、证据。/);
  fs.writeFileSync(reply, '产物：文件\n证据：' + '长'.repeat(6200) + '\n遗留：无');
  const full = await f.run(['watch','task']);
  assert.match(full.stdout, /完整内容见/);
  assert.doesNotMatch(full.stdout, /可能漏填/);
});

test('concurrent asks allocate unique numbers; late answers remain available after timeout', async (t) => {
  const f = fixture(t, 'slow');
  await f.run(f.start(['--no-watch']), 'work');
  await until(() => f.state().status === 'running');
  const asks = await Promise.all(Array.from({ length: 4 }, (_, i) => f.run(['ask', 'task', '--no-wait'], `question ${i}`)));
  assert.ok(asks.every((r) => r.code === 0));
  assert.deepEqual(fs.readdirSync(path.join(f.runs, 'task/questions')).sort(), ['q-1.json', 'q-2.json', 'q-3.json', 'q-4.json']);
  const timeout = await f.run(['ask', 'task', '--wait-min', '0.002'], '迟到测试');
  assert.equal(timeout.code, 0);
  assert.match(timeout.stdout, /等了 0.002 分钟/);
  await f.run(['answer', 'task', '5'], '迟到的回答');
  const inboxes = await Promise.all([f.run(['inbox', 'task']), f.run(['inbox', 'task'])]);
  assert.equal(inboxes.filter((r) => r.stdout.includes('迟到的回答')).length, 1);
  await until(() => f.feed().includes('⏳ task #5'));
  assert.equal(f.state().waitingQuestions.length, 0);
});

function networkFixture(t, mode) {
  const f = agentStatusFixture(t, 'network');
  f.env.FOREMAN_NETTOP = path.join(repo, 'tests/fixtures/fake-nettop.mjs');
  f.env.FAKE_NETTOP_MODE = mode;
  f.env.PATH = `${path.join(repo, 'tests/fixtures')}:${process.env.PATH}`;
  return f;
}

for (const mode of ['grow', 'reset']) test(`network ${mode}: silent generation stays running past idle limit`, { skip: process.platform !== 'darwin' }, async (t) => {
  const f = networkFixture(t, mode);
  assert.equal((await f.run(f.start(['--no-watch', '--idle-min', '0.12', '--warn-min', '0.1', '--retries', '0']), 'generate')).code, 0);
  await until(() => f.state().activity?.startsWith('生成中'));
  assert.equal(f.state().intent, '编写长文件');
  assert.match(f.state().activity, /^生成中 0秒 · 编写长文件$/);
  const since = f.state().generatingSince;
  const generationFeedOffset = f.feed().length;
  await until(() => /^生成中 (?:[4-9]|1\d)秒/.test(f.state().activity));
  assert.equal(f.state().generatingSince, since);
  assert.equal(f.agent().state, 'running');
  assert.equal(f.agent().detail, f.state().activity);
  assert.doesNotMatch(f.feed().slice(generationFeedOffset), /⏸|✖/);
  const pid = Number(fs.readFileSync(path.join(f.root, 'fake', 'worker.pid'), 'utf8'));
  await f.run(['stop', 'task']);
  assert.equal(alive(pid), false);
});

for (const mode of ['flat', 'invalid', 'error', 'timeout']) test(`network ${mode}: no growth retains warning and watchdog`, { skip: process.platform !== 'darwin' }, async (t) => {
  const f = networkFixture(t, mode);
  const run = f.launch(f.start(['--retries', '0', '--idle-min', '0.08']), 'stall');
  await until(() => fs.existsSync(path.join(f.dir, 'codex-task.json')) && f.agent().state === 'warning');
  assert.match(f.agent().detail, /没有动静（网络也没有数据）/);
  const status = spawnSync(process.execPath, [path.join(repo, 'scripts/foreman-statusline.mjs')], { env: f.env, input: '', encoding: 'utf8' });
  assert.match(status.stdout, /没动静（网络也没有数据）/);
  assert.equal((await run.result).code, 3);
  assert.match(f.feed(), /⏸[^\n]*（网络也没有数据）/);
  assert.match(f.feed(), /✖[^\n]*（网络也没有数据），已结束本轮/);
  const calls = fs.readFileSync(path.join(f.root, 'fake', 'nettop-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  for (const { pid } of calls) await until(() => !alive(pid));
});

test('network unavailable: unchanged warning text', async (t) => {
  const f = fixture(t, 'stall-then-ok');
  assert.equal((await f.run(f.start(['--retries', '0']), 'stall')).code, 3);
  assert.equal(f.state().networkSampling, false);
  assert.match(f.feed(), /⏸[\s\S]*✖/);
  assert.doesNotMatch(f.feed(), /网络也没有数据/);
});

for (const event of [false, true]) test(`generation ends on ${event ? 'Codex event' : 'one low sample'}`, { skip: process.platform !== 'darwin' }, async (t) => {
  const f = networkFixture(t, event ? 'grow' : 'stop');
  f.env.FAKE_INTENT = '\n';
  if (event) f.env.FAKE_EVENT_FILE = path.join(f.root, 'emit-event');
  await f.run(f.start(['--no-watch', '--idle-min', '0.3', '--warn-min', '0.3']), 'generate');
  await until(() => /^生成中 \d+秒$/.test(f.state().activity));
  if (event) {
    fs.writeFileSync(f.env.FAKE_EVENT_FILE, 'emit');
    await until(() => f.state().activity === '运行 echo event');
  }
  await until(() => !f.state().generatingSince);
  assert.equal(f.state().activity, event ? '运行 echo event' : '说明：');
});

test('command descriptions: wrappers, repeated cd, heredocs and Unicode bounds', () => {
  const source = fs.readFileSync(script, 'utf8');
  const shortSource = source.slice(source.indexOf('const short ='), source.indexOf('const clock ='));
  const describe = vm.runInNewContext(`${shortSource}\n${source.slice(source.indexOf('function commandDescription'), source.indexOf('function eventActivity'))}\ncommandDescription`);
  assert.equal(describe("cd /a/b && python3 - <<'PY'\nimport os\nprint(1)\nPY"), 'Python 脚本：print(1)');
  assert.equal(describe('cd "/a b"; cd /c && node - <<"JS"\n// comment\nrequire("fs")\nconsole.log(1)\nJS'), 'Node 脚本：console.log(1)');
  assert.equal(describe("/bin/zsh -lc 'cd /a; bash <<END\n# comment\necho hi\nEND'"), 'Bash 脚本：echo hi');
  assert.equal(describe("node - <<'JS'"), 'Node 脚本');
  assert.equal(describe('python <<PY\n' + 'x'.repeat(41) + '\nPY'), 'Python 脚本');
  assert.equal(describe('字'.repeat(70) + '\nignored'), '字'.repeat(60));
});

test('stop cancels an in-flight network sampler without leaving a process', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = networkFixture(t, 'timeout');
  await f.run(f.start(['--no-watch']), 'stop sampling');
  const file = path.join(f.root, 'fake', 'nettop-calls.jsonl');
  await until(() => fs.existsSync(file));
  const { pid } = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]);
  assert.equal(alive(pid), true);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  await until(() => !alive(pid));
});


test('command descriptions: heredoc file writes and all three append forms', () => {
  const source = fs.readFileSync(script, 'utf8');
  const shortSource = source.slice(source.indexOf('const short ='), source.indexOf('const clock ='));
  const describe = vm.runInNewContext(`${shortSource}\n${source.slice(source.indexOf('function commandDescription'), source.indexOf('function eventActivity'))}\ncommandDescription`, { path });
  const cases = [
    ["cat > /tmp/long.md <<'EOF'", '写入 long.md'],
    ['cat <<EOF > /tmp/long.md', '写入 long.md'],
    ['tee /tmp/long.md <<"EOF"', '写入 long.md'],
    ["cd /a/b && cat > '/tmp/long file.md' <<'EOF'", '写入 long file.md'],
    ['cd "/a b"; cd /c && cat <<EOF > "/tmp/long file.md"', '写入 long file.md'],
    ["tee '/tmp/long file.md' <<EOF", '写入 long file.md'],
    ["cd /a && cat >> '/tmp/long file.md' <<'EOF'", '追加 long file.md'],
    ['cat <<"EOF" >> "/tmp/long file.md"', '追加 long file.md'],
    ["tee -a '/tmp/long file.md' <<EOF", '追加 long file.md'],
    ["/bin/zsh -lc 'cd /a && cat > /tmp/long.md <<EOF\nbody\nEOF'", '写入 long.md'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(describe(command), expected, command);
    if (!command.includes('\n')) assert.equal(describe(command + '\nbody\nEOF'), expected, command);
  }
  for (const command of ['cat /tmp/long.md', 'cat > /tmp/long.md', 'tee -a /tmp/long.md', 'echo "cat > file <<EOF"']) {
    assert.equal(describe(command), command);
  }
});

function expectedQuestionNotice(f, n, text, defaultRuns = false) {
  const prefix = defaultRuns ? '' : `FOREMAN_RUN_DIR="${f.runs}" `;
  return [
    `❓ task 正在等你回答 #${n}：${Array.from(text.split('\n')[0]).slice(0, 300).join('')}`,
    `完整问题：${path.join(defaultRuns ? f.state().artifactsDir : path.join(f.runs, 'task'), 'questions', `q-${n}.json`)}`,
    `回答：${prefix}node "${script}" answer task ${n} <<'EOF' … EOF；回答后用 Monitor 运行 ${prefix}node "${script}" watch task 继续跟踪`,
  ];
}

for (const defaultRuns of [false, true]) test(`blocking questions wake start, send and watch; default directory=${defaultRuns}`, async (t) => {
  const f = fixture(t, 'ask', defaultRuns);
  const question = '问'.repeat(310) + '\n完整第二行';
  f.env.FAKE_QUESTION = question;
  f.env.FAKE_AFTER_ANSWER_MS = '1000';
  const first = await f.run(f.start(['--idle-min', '0.5']), 'ask');
  assert.equal(first.code, 7);
  assert.match(first.stdout, /❓ task 提问 #1：/);
  assert.deepEqual(first.stdout.trimEnd().split('\n').slice(-3), expectedQuestionNotice(f, 1, question, defaultRuns));
  assert.equal(f.state().status, 'running');
  const attach = await f.run(['watch', 'task']);
  assert.equal(attach.code, 7);
  assert.deepEqual(attach.stdout.trimEnd().split('\n'), expectedQuestionNotice(f, 1, question, defaultRuns));
  const answered = await f.run(['answer', 'task', '1'], '第一轮回答');
  assert.equal(answered.code, 0, answered.stderr);
  const finished = await f.run(['watch', 'task']);
  assert.equal(finished.code, 0, finished.stdout + finished.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), '第一轮回答');
  await until(() => !alive(f.state().supervisorPid));
  const sent = await f.run(['send', 'task'], 'ask again');
  assert.equal(sent.code, 7);
  assert.deepEqual(sent.stdout.trimEnd().split('\n').slice(-3), expectedQuestionNotice(f, 2, question, defaultRuns));
  await f.run(['answer', 'task', '2'], '第二轮回答');
  assert.equal((await f.run(['watch', 'task'])).code, 0);
});

test('shell tail -3 receives the complete blocking question notice before Codex finishes', async (t) => {
  const f = fixture(t, 'ask');
  const run = f.launchPipeline(f.start(['--idle-min', '0.5']), 'pipeline');
  await until(() => run.child.exitCode != null);
  const result = await run.result;
  assert.equal(result.code, 7);
  assert.deepEqual(result.stdout.trimEnd().split('\n'), expectedQuestionNotice(f, 1, '问题：选哪一种？'));
  assert.equal(f.state().status, 'running');
  assert.equal(alive(f.state().pid), true);
  await f.run(['answer', 'task'], '继续');
  assert.equal((await f.run(['watch', 'task'])).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const sent = f.launchPipeline(['send', 'task'], 'pipeline send');
  await until(() => sent.child.exitCode != null);
  assert.equal((await sent.result).code, 7);
  assert.deepEqual(sent.output().trimEnd().split('\n'), expectedQuestionNotice(f, 2, '问题：选哪一种？'));
  const attached = await f.launchPipeline(['watch', 'task']).result;
  assert.equal(attached.code, 7);
  assert.deepEqual(attached.stdout.trimEnd().split('\n'), expectedQuestionNotice(f, 2, '问题：选哪一种？'));
  await f.run(['answer', 'task', '2'], '继续第二轮');
  assert.equal((await f.run(['watch', 'task'])).code, 0);
});

test('nonblocking Codex question keeps start and attached watch running to completion', async (t) => {
  const f = fixture(t, 'ask-no-wait');
  const run = f.launch(f.start(), 'nonblocking');
  await until(() => fs.existsSync(path.join(f.runs, 'task/questions/q-1.json')));
  const watch = f.launch(['watch', 'task']);
  assert.equal((await run.result).code, 0);
  assert.equal((await watch.result).code, 0);
  assert.match(f.feed(), /❓ task 提问 #1（不阻塞/);
  assert.doesNotMatch(run.output(), /正在等你回答/);
});

test('command activity strips environment assignments and names mailbox commands', () => {
  const source = fs.readFileSync(script, 'utf8');
  const shortSource = source.slice(source.indexOf('const short ='), source.indexOf('const clock ='));
  const activity = vm.runInNewContext(`${shortSource}\n${source.slice(source.indexOf('function commandDescription'), source.indexOf('function finalText'))}\neventActivity`, { path });
  const cases = [
    ['A=one B="two words" C=\'three words\' echo hello', 'echo hello'],
    ['EMPTY= cd /a && A="two words" python3 - <<\'PY\'\nprint(1)\nPY', 'Python 脚本：print(1)'],
    [`FOREMAN_RUN_DIR="/some dir" node "${script}" ask task <<'EOF'\nquestion\nEOF`, '提问'],
    [`cd /a && FOREMAN_RUN_DIR=/runs node '${script}' ask task --no-wait`, '提问（不阻塞）'],
    [`A=1 /bin/zsh -lc 'B=2 node ${script} inbox task'`, '查看信箱'],
  ];
  for (const [command, expected] of cases) for (const type of ['item.started', 'item.completed']) {
    const prefix = ['提问', '提问（不阻塞）', '查看信箱'].includes(expected) ? '' : type === 'item.started' ? '运行 ' : '跑完 ';
    assert.equal(activity({ type, item: { type: 'command_execution', command } }), prefix + expected);
  }
});

test('watch attachment uses the answer file when waiting state has not refreshed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-watch-answer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mailPath = (task, kind, name) => path.join(root, task, kind, `${name}.json`);
  fs.mkdirSync(path.join(root, 'task', 'answers'), { recursive: true });
  fs.writeFileSync(mailPath('task', 'answers', 'a-1'), JSON.stringify({ n: 1, text: '已回答' }));
  const source = fs.readFileSync(script, 'utf8');
  const watchSource = source.match(/^const agentName = .*$/m)[0] + '\n'
    + source.slice(source.indexOf('async function watch('), source.indexOf('// Appended to every prompt'));
  for (const [agent, waiting, expected] of [
    [undefined, 1, '进行中：已回答 #1，等待 Codex 继续（已运行 45秒）'],
    [undefined, 2, '等待回答 #2：尚未刷新'],
    [undefined, undefined, '进行中：运行 npm test（已运行 45秒）'],
    ['dsh', 1, '进行中：已回答 #1，等待 DSH 继续（已运行 45秒）'],
    ['agy', 1, '进行中：已回答 #1，等待 Antigravity 继续（已运行 45秒）'],
  ]) {
    let reads = 0;
    const lines = [];
    const watch = vm.runInNewContext(watchSource + '\nwatch', {
      fs, path, mailPath, Date,
      loadState: () => ++reads === 1 ? {
        agent, status: 'running', waitingQuestions: waiting == null ? [] : [waiting],
        waitingQuestionText: '尚未刷新', activity: '运行 npm test', runStartedAt: new Date().toISOString(),
      } : { status: 'completed', exitCode: 0 },
      terminal: (state) => state.status === 'completed',
      blockingQuestion: () => undefined,
      feedSize: () => 0,
      clock: () => '12:00:00',
      duration: () => '45秒',
      exitStatus: (state) => state.exitCode,
      console: { log: (line) => lines.push(line) },
    });
    assert.equal(await watch('task'), 0);
    assert.deepEqual(lines, [`12:00:00 … task ${expected}`]);
  }
});


test('Unicode task completes the protocol ask/answer/inbox flow with original names', async (t) => {
  const f = agentStatusFixture(t, 'ask-protocol');
  const task = '商城-购物车-01';
  const args = f.start(['--idle-min', '0.5']);
  args[1] = task;
  const result = await f.run(args, '中文任务');
  assert.equal(result.code, 7, result.stderr);
  const notice = result.stdout.trimEnd().split('\n').slice(-3);
  assert.ok(notice[0].startsWith(`❓ ${task} 正在等你回答 #1：`));
  assert.equal(notice[1], `完整问题：${path.join(f.runs, task, 'questions/q-1.json')}`);
  assert.ok(notice[2].includes(`answer ${task} 1`));
  assert.ok(notice[2].includes(`watch ${task}`));
  assert.equal((await f.run(['watch', task])).code, 7);
  const prompt = f.calls()[0].prompt;
  assert.ok(prompt.includes(`ask ${task} <<'EOF'`));
  assert.ok(prompt.includes(`inbox ${task}，`));
  assert.equal((await f.run(['note', task], '请保留中文')).code, 0);
  assert.equal((await f.run(['answer', task, '1'], '按中文方案继续')).code, 0);
  assert.equal((await f.run(['watch', task])).code, 0);
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), '按中文方案继续');
  assert.ok(fs.readFileSync(path.join(f.root, 'fake/inbox.txt'), 'utf8').includes('请保留中文'));
  assert.ok(f.feed(task).includes(`▶ ${task}`));
  const status = await f.run(['status', task]);
  assert.equal(status.code, 0);
  const data = JSON.parse(status.stdout.split('\n--- last message ---')[0]);
  assert.equal(data.task, task);
  assert.equal(data.status, 'completed');
  const id = 'codex-' + createHash('sha1').update(task).digest('hex').slice(0, 12);
  assert.equal(f.agent(id).label, `Codex：${task}（gpt-6.1-sol · 高档推理 · 普通）`);
  assert.equal(f.agent(id).state, 'completed');
});

test('Matou preserves ASCII IDs and gives different Unicode tasks distinct SHA1 IDs', async (t) => {
  const f = agentStatusFixture(t, 'ok');
  const tasks = ['短剧-第一层生图-02', '短剧-第二层生图-02', 'legacy_Task.01'];
  for (const task of tasks) {
    const args = f.start();
    args[1] = task;
    assert.equal((await f.run(args, 'test')).code, 0);
    const id = 'codex-' + (task === tasks[2] ? task : createHash('sha1').update(task).digest('hex').slice(0, 12));
    assert.equal(f.agent(id).label, `Codex：${task}（gpt-6.1-sol · 高档推理 · 普通）`);
  }
  assert.equal(fs.readdirSync(f.dir).length, 3);
});

test('invalid task names are rejected by all task commands', async (t) => {
  const f = fixture(t, 'ok');
  const invalid = ['', '含 空格', '含\t制表', '含\n换行', '含\u3000空白', '含\u0085空白', "含'引号", '含"引号', '含`引号', '含/斜杠', '含\\斜杠', '.隐藏', '.', '..', '字'.repeat(41), '😀'.repeat(41)];
  for (const command of ['start', 'send', 'resume', 'watch', 'status', 'stop', 'ask', 'answer', 'note', 'inbox', 'review']) {
    for (const task of invalid) {
      const result = await f.run(command === 'review' ? [command, task, '1', 'accept'] : [command, task], 'test');
      assert.equal(result.code, 1, `${command}: ${task}`);
      assert.equal(result.stderr.split('\n')[0], '任务名不能包含空格、引号或斜杠，最长 40 个字');
    }
  }
  assert.equal(fs.existsSync(f.runs), false);
  // OS argv cannot contain NUL; exercise the same main validation in a VM.
  const source = fs.readFileSync(script, 'utf8');
  const check = source.slice(source.indexOf('  if (!task || task.startsWith'), source.indexOf("\n  }", source.indexOf("  if (!task || task.startsWith")) + 4);
  assert.throws(() => vm.runInNewContext(check, { task: '含\0字符' }), /任务名不能包含空格/);
});

test('40 Unicode code points are accepted regardless of UTF8 or UTF16 length', async (t) => {
  const f = fixture(t, 'ok');
  for (const task of ['字'.repeat(40), '😀'.repeat(40)]) {
    const args = f.start();
    args[1] = task;
    assert.equal((await f.run(args, 'test')).code, 0);
    assert.equal(f.state(task).task, task);
  }
});

test('statusline truncates names and narrow panels by display width without splitting graphemes', (t) => {
  const f = statusFixture(t);
  const task = '商城-加载配置-01';
  f.state(task, { status: 'running', pid: process.pid, createdAt: new Date().toISOString() });
  assert.ok(stripAnsi(f.run().stdout).includes('Codex·商城-加载配置-  '));
  const source = fs.readFileSync(statusline, 'utf8');
  const helpers = source.slice(source.indexOf('const graphemes ='), source.indexOf('function taskLines'));
  const fitSource = source.slice(source.indexOf('function fit('), source.indexOf("if (process.argv.includes('--watch'))"));
  const { truncateName, fit } = vm.runInNewContext(`${helpers}\n${fitSource}\n({ truncateName, fit })`);
  assert.equal(truncateName('中文任务', 3), '中');
  assert.equal(truncateName('𠮷中文', 3), '𠮷');
  assert.equal(truncateName('e\u0301中文', 3), 'e\u0301中');
  assert.equal(truncateName('👨‍👩‍👧‍👦中文', 3), '👨‍👩‍👧‍👦');
  assert.equal(stripAnsi(fit('\x1b[32m中文任务\x1b[0m', 4)), '中…');
  assert.equal(stripAnsi(fit('𠮷中文', 4)), '𠮷…');
});

test('allowed shell punctuation stays literal in protocol task commands', async (t) => {
  const f = fixture(t, 'ask-protocol');
  const task = '中文;$变量&任务';
  const args = f.start(['--idle-min', '0.5']);
  args[1] = task;
  const result = await f.run(args, 'test');
  assert.equal(result.code, 7, result.stderr);
  assert.ok(f.calls()[0].prompt.includes(`ask '${task}'`));
  assert.ok(result.stdout.includes(`answer '${task}'`));
  assert.equal((await f.run(['note', task], '原样任务')).code, 0);
  assert.equal((await f.run(['answer', task], '继续')).code, 0);
  assert.equal((await f.run(['watch', task])).code, 0);
  assert.ok(fs.readFileSync(path.join(f.root, 'fake/inbox.txt'), 'utf8').includes('原样任务'));
});

function processRows() {
  const result = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
}

for (const command of ['start', 'send', 'resume']) test(`${command}: supervisor is reparented; killing launcher tree leaves Codex to complete`, async (t) => {
  const f = fixture(t, 'delayed-ok');
  if (command !== 'start') {
    assert.equal((await f.run(f.start(), 'initial')).code, 0);
    await until(() => !alive(f.state().supervisorPid));
  }
  const run = f.launch(command === 'start' ? f.start() : [command, 'task'], 'survive');
  await until(() => fs.existsSync(path.join(f.runs, 'task/state.json')) && f.state().status === 'running' && f.state().pid);
  const { supervisorPid, pid } = f.state();
  await until(() => processRows().find(([p]) => p === supervisorPid)?.[1] === 1);
  const rows = processRows();
  const descendants = [run.child.pid];
  for (let i = 0; i < descendants.length; i++) descendants.push(...rows.filter(([, parent]) => parent === descendants[i]).map(([p]) => p));
  assert.ok(!descendants.includes(supervisorPid));
  assert.ok(!descendants.includes(pid));
  for (const p of descendants.reverse()) process.kill(p, 'SIGKILL');
  await run.result;
  assert.equal(alive(supervisorPid), true);
  assert.equal(alive(pid), true);
  await until(() => f.state().status === 'completed');
  assert.match(fs.readFileSync(f.state().turns.at(-1).files.events, 'utf8'), /turn.completed/);
  assert.match(f.feed(), /📦 task 已交付，待验收/);
});

for (const command of ['start', 'send', 'resume', 'watch']) test(`${command}: watch-min expires with code 8 and exact final line`, async (t) => {
  const f = fixture(t, 'delayed-ok');
  if (command === 'watch') await f.run(f.start(['--no-watch']), 'initial');
  else if (command !== 'start') {
    await f.run(f.start(), 'initial');
    await until(() => !alive(f.state().supervisorPid));
  }
  const args = command === 'start' ? f.start(['--watch-min', '0.002']) : [command, 'task', '--watch-min', '0.002'];
  const result = await f.run(args, 'work');
  assert.equal(result.code, 8, result.stderr);
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `⏳ task 仍在运行（跟踪满 0.002 分钟自动交回，任务不受影响）；继续跟踪：FOREMAN_RUN_DIR="${f.runs}" node "${script}" watch task`);
  assert.equal(alive(f.state().supervisorPid), true);
  assert.equal((await f.run(['watch', 'task'])).code, 0);
});

test('watch deadline: unseen blocking question takes precedence over code 8; default is 29 minutes', async () => {
  const source = fs.readFileSync(script, 'utf8');
  const watchSource = source.match(/^const agentName = .*$/m)[0] + '\n'
    + source.slice(source.indexOf('async function watch('), source.indexOf('// Appended to every prompt'));
  for (const question of [undefined, { n: 1 }]) {
    let time = 0;
    const lines = [];
    const watch = vm.runInNewContext(watchSource + '\nwatch', {
      Date: { now: () => time }, loadState: () => ({ status: 'running', supervisorPid: 123 }),
      terminal: () => false, blockingQuestion: () => question, feedSize: () => 0,
      pidAlive: () => true, questionNotice: () => 'question', shellTask: (task) => task, watchCommand: (task) => `watch-command ${task}`,
      sleep: async () => { time = 29 * 60_000; }, console: { log: (line) => lines.push(line) },
    });
    assert.equal(await watch('task', 0), question ? 7 : 8);
    assert.equal(lines.at(-1), question ? 'question' : '⏳ task 仍在运行（跟踪满 29 分钟自动交回，任务不受影响）；继续跟踪：watch-command task');
  }
});

test('no-watch ignores watch deadline; stop cleans reparented supervisor, Codex and worker', async (t) => {
  const f = fixture(t, 'network');
  assert.equal((await f.run(f.start(['--no-watch', '--watch-min', '0.00001']), 'work')).code, 0);
  await until(() => fs.existsSync(path.join(f.root, 'fake/worker.pid')));
  const { supervisorPid, pid } = f.state();
  const worker = Number(fs.readFileSync(path.join(f.root, 'fake/worker.pid'), 'utf8'));
  assert.equal(processRows().find(([p]) => p === supervisorPid)[1], 1);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  for (const p of [supervisorPid, pid, worker]) assert.equal(alive(p), false);
  assert.equal(f.state().status, 'stopped');
});

for (const stage of ['spawn', 'publish']) test(`detached launcher ${stage} failure marks state failed and leaves no orphan`, async (t) => {
  const f = fixture(t, 'delayed-ok');
  const copy = path.join(f.root, 'runner.mjs');
  const source = fs.readFileSync(script, 'utf8');
  const begin = source.indexOf('async function detachSupervisor(');
  const end = source.indexOf('async function launchSupervisor(', begin);
  let helper = source.slice(begin, end);
  if (stage === 'spawn') helper = helper.replace('spawn(process.execPath,', "spawn('/nonexistent-codex-test-node',");
  else helper = helper.replace('    const state = loadState(task);', "    fs.writeFileSync(path.join(RUNS, 'spawned.pid'), String(child.pid));\n    throw new Error('injected PID publication failure');\n    const state = loadState(task);");
  fs.writeFileSync(copy, source.slice(0, begin) + helper + source.slice(end));
  const child = spawn(process.execPath, [copy, ...f.start(['--no-watch', '--model', 'test-model'])], { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end('failure');
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 1, stderr);
  assert.equal(f.state().status, 'failed');
  assert.equal(f.state().supervisorPid, null);
  assert.equal(f.state().pid, null);
  assert.match(f.state().error, /Supervisor launch failed/);
  if (stage === 'publish') assert.equal(alive(Number(fs.readFileSync(path.join(f.runs, 'spawned.pid'), 'utf8'))), false);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});

for (const value of ['0', '-1', 'NaN', 'Infinity']) test(`watch-min rejects invalid duration ${value}`, async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(['--watch-min', value]), 'invalid')).code, 1);
  assert.equal(fs.existsSync(f.runs), false);
});


test('Matou: label translates efforts and service tier, omits unresolved model and immediately publishes model changes', () => {
  const source = fs.readFileSync(script, 'utf8');
  const publisher = source.slice(source.indexOf('let publishAgentStatus'), source.indexOf('function saveState'));
  let payload;
  let writes = 0;
  const fakeProcess = { pid: 42, env: {} };
  const write = vm.runInNewContext(publisher + '\nwriteAgentStatus', {
    path, process: fakeProcess, Date: class extends Date { static now() { return 1000; } },
    fs: {
      writeFileSync: (_, text) => { writes++; payload = JSON.parse(text); },
      renameSync() {}, unlinkSync() {},
    },
  });
  const state = { task: 'task', status: 'new', options: { agentStatusDir: '/agents', model: 'best', effort: 'medium' } };
  write(state);
  assert.equal(payload.label, 'Codex：task（中档推理 · 普通）');
  state.options.model = 'gpt-6-astra';
  write(state);
  assert.equal(writes, 2);
  assert.equal(payload.label, 'Codex：task（gpt-6-astra · 中档推理 · 普通）');
  for (const [effort, expected] of [['minimal', '最低档'], ['low', '低档'], ['medium', '中档'], ['high', '高档'], ['xhigh', '超高档'], ['ultra', 'ultra']]) {
    state.options = { ...state.options, model: '', effort };
    write(state);
    assert.equal(payload.label, `Codex：task（${expected}推理 · 普通）`);
  }
  state.options = { ...state.options, model: 'gpt-6.2-sol', effort: 'high' };
  for (const [tier, expected] of [['default', ' · 普通'], ['fast', ' · 快速'], ['ultrafast', ' · 超快'], ['priority', ' · 优先'], ['flex', ' · 弹性'], ['turbo', ' · turbo']]) {
    fakeProcess.env = tier == null ? {} : { CODEX_SERVICE_TIER: tier };
    write(state);
    assert.equal(payload.label, `Codex：task（gpt-6.2-sol · 高档推理${expected}）`);
  }
});

test('default sol high selects latest version and publishes resolved Matou title', async (t) => {
  const f = fixture(t, 'ok');
  f.env.MATOU_AGENT_STATUS_DIR = path.join(f.root, 'agents');
  fs.mkdirSync(f.env.MATOU_AGENT_STATUS_DIR);
  const result = await f.run(f.start(), 'select');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gpt-6.1-sol');
  assert.equal(f.state().options.modelRequest, 'sol');
  assert.equal(f.state().options.effort, 'high');
  assert.match(result.stdout, /sol → gpt-6.1-sol（推理档位 high）/);
  const cards = fs.readdirSync(f.env.MATOU_AGENT_STATUS_DIR).filter(x => x.endsWith('.json'));
  assert.ok(cards.length);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.env.MATOU_AGENT_STATUS_DIR, cards[0]))).label, 'Codex：task（gpt-6.1-sol · 高档推理 · 普通）');
});

for (const [request, expected] of [['astra', 'gpt-6-astra'], ['luna', 'gpt-6-luna'], ['SoL', 'gpt-6.1-sol'], ['ASTRA', 'gpt-6-astra'], ['terra', 'gpt-5.6-terra']]) {
  test(`series keyword ${request} resolves case-insensitively`, async (t) => {
    const f = fixture(t, 'ok');
    const result = await f.run(f.start(['--model', request]), 'select');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.state().options.model, expected);
    assert.equal(f.state().options.modelRequest, request.toLowerCase());
  });
}

test('series filters visibility API and effort before numeric version selection; upgrade stays in series', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-7-sol'), model('gpt-8-sol', { visibility: 'hide', supported_reasoning_levels: ['high'] }),
    model('gpt-9-sol', { supported_in_api: false, supported_reasoning_levels: ['high'] }),
    ...['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.10-sol', 'gpt-5.99-sol'].map(slug => model(slug, { supported_reasoning_levels: ['high'], upgrade: 'gpt-99-astra' })),
    model('gpt-99-astra', { supported_reasoning_levels: ['high'] })]);
  assert.equal((await f.run(f.start(), 'select')).code, 0);
  assert.equal(f.state().options.model, 'gpt-6.10-sol');
});

test('series follows only one eligible upgrade hop', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-6.2-sol', { upgrade: 'gpt-6.1-sol' }), model('gpt-6.1-sol', { upgrade: 'gpt-6-sol' }), model('gpt-6-sol')]);
  assert.equal((await f.run(f.start(['--effort', 'medium']), 'select')).code, 0);
  assert.equal(f.state().options.model, 'gpt-6.1-sol');
});

for (const command of ['start', 'send']) test(`${command} fails when requested series has no eligible model without switching series`, async (t) => {
  const f = fixture(t, 'ok');
  if (command === 'send') {
    assert.equal((await f.run(f.start(), 'first')).code, 0);
    await until(() => !alive(f.state().supervisorPid));
  }
  setModels(f, [model('gpt-9-astra', { supported_reasoning_levels: ['high'] }), model('gpt-8-sol')]);
  const result = await f.run(command === 'start' ? f.start() : ['send', 'task'], 'select');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /没有可用的 sol 系列模型（推理档位 high）/);
  if (command === 'send') assert.equal(f.calls().length, 1);
});

test('cache separates keyword and effort, migrates legacy best and refreshes only requested key', async (t) => {
  const f = fixture(t, 'ok');
  writeModelCache(f);
  for (const [request, effort] of [['best', 'medium'], ['sol', 'high'], ['sol', 'medium'], ['astra', 'high']]) {
    const result = await f.run(['models', '--model', request, '--effort', effort]);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(modelCalls(f).length, 3);
  const read = () => JSON.parse(fs.readFileSync(path.join(f.runs, '.model-resolution.json'))).entries;
  const before = read();
  assert.deepEqual(Object.keys(before).sort(), ['astra:high', 'best:medium', 'sol:high', 'sol:medium']);
  assert.equal(before['best:medium'].model, 'gpt-5.6-astra');
  for (const [request, effort] of [['SOL', 'high'], ['sol', 'medium'], ['astra', 'high']]) {
    assert.equal((await f.run(['models', '--model', request, '--effort', effort])).code, 0);
  }
  assert.equal(modelCalls(f).length, 3);
  assert.equal((await f.run(['models', '--model', 'sol', '--refresh-models'])).code, 0);
  assert.equal(modelCalls(f).length, 4);
  assert.deepEqual(read()['best:medium'], before['best:medium']);
  assert.deepEqual(read()['sol:medium'], before['sol:medium']);
  f.env.FAKE_MODELS_MODE = 'fail';
  assert.equal((await f.run(['models', '--model', 'luna'])).code, 1);
  assert.equal((await f.run(['models', '--model', 'sol', '--effort', 'ultra'])).code, 1);
});

for (const bad of ['null', '{bad', '{"version":2,"entries":[]}']) test(`malformed cache ignored: ${bad}`, async (t) => {
  const f = fixture(t, 'ok');
  fs.mkdirSync(f.runs);
  fs.writeFileSync(path.join(f.runs, '.model-resolution.json'), bad);
  assert.equal((await f.run(['models', '--model', 'sol'])).code, 0);
  assert.equal(modelCalls(f).length, 1);
});

test('legacy task modelRequest best send resolves best instead of new default sol', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(['--model', 'gpt-5.6-astra', '--effort', 'medium']), 'first')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const state = f.state();
  state.options.modelRequest = 'best';
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
  assert.equal((await f.run(['send', 'task'], 'next')).code, 0);
  assert.equal(f.state().options.model, 'gpt-6-astra');
  assert.equal(f.state().options.modelRequest, 'best');
  assert.equal(f.state().options.effort, 'medium');
});

test('models prints best and default sol resolutions; explicit model prints only its resolution', async (t) => {
  const f = fixture(t, 'ok');
  const result = await f.run(['models']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').slice(-2), [
    'best → gpt-6-astra（推理档位 high）（刚刚解析）',
    'sol → gpt-6.1-sol（推理档位 high）（刚刚解析）',
  ]);
  assert.equal(modelCalls(f).length, 1);
  const explicit = await f.run(['models', '--model', 'custom-model']);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.deepEqual(explicit.stdout.split('\n').filter(x => x.includes(' → ')), ['custom-model → custom-model（推理档位 high）（显式型号）']);
});

const terraProtocol = (slug, effort) => `操作电脑界面的部分（computer use：点按软件界面、操作桌面应用，包括 Blender 建模）不要自己做，交给 terra 子代理：用 spawn_agent 派子代理完成，参数 model="${slug}"、reasoning_effort="${effort}"、fork_turns="none"（必须是 none，否则模型设置不生效）。在任务说明里写清它需要的全部上下文、要操作什么、做完交回什么；它做完后由你检查结果再继续。其余工作（写代码、跑命令、读写文件、生成）你自己做。`;
const resolutionCacheFile = (f) => path.join(f.runs, '.model-resolution.json');
const resolutionCache = (f) => JSON.parse(fs.readFileSync(resolutionCacheFile(f), 'utf8'));
const staleCatalogWarning = (slug) => `⚠ 模型目录可能是旧的（缺 ${slug}），沿用最近见过的 ${slug}`;

for (const request of ['sol', 'best']) test(`recent models: ${request} keeps newer missing same-series model and warns in feed`, async (t) => {
  const f = fixture(t, 'ok');
  const newer = model('gpt-6.10-sol', { supported_reasoning_levels: ['high', { effort: 'ultra' }] });
  const older = model('gpt-6.2-sol', { supported_reasoning_levels: ['high'] });
  setModels(f, [older, newer]);
  assert.equal((await f.run(['models', '--model', request])).code, 0);
  const seen = resolutionCache(f).recentModels.find(m => m.slug === newer.slug);
  assert.equal(seen.series, 'sol');
  assert.equal(seen.version, '6.10');
  assert.equal(seen.visibility, 'list');
  assert.equal(seen.supported_in_api, true);
  assert.deepEqual(seen.supported_reasoning_levels, newer.supported_reasoning_levels);
  assert.ok(Number.isFinite(Date.parse(seen.lastSeenAt)));
  setModels(f, [older, model('gpt-99-terra', { supported_reasoning_levels: ['high'] })]);
  const result = await f.run(f.start(['--model', request, '--refresh-models']), 'stale catalog');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, newer.slug);
  assert.ok(f.feed().includes(staleCatalogWarning(newer.slug)));
  assert.ok(result.stdout.includes(staleCatalogWarning(newer.slug)));
  const cache = resolutionCache(f);
  assert.equal(cache.entries[`${request}:high`].model, newer.slug);
  assert.equal(cache.recentModels.find(m => m.slug === newer.slug).lastSeenAt, seen.lastSeenAt);
  assert.ok(!cache.entries[`${request}:high`].catalog.some(m => m.slug === newer.slug));
});

test('recent models: terra delegate retains a newer model observed while resolving only sol', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [...sampleModels, model('gpt-6.1-terra', { supported_reasoning_levels: ['high'] })]);
  assert.equal((await f.run(['models', '--model', 'sol'])).code, 0);
  assert.equal(resolutionCache(f).entries['terra:high'], undefined);
  setModels(f, sampleModels);
  const result = await f.run(f.start(), 'UI delegation');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.terraModel, 'gpt-6.1-terra');
  assert.ok(f.calls()[0].prompt.endsWith(terraProtocol('gpt-6.1-terra', 'high')));
  assert.ok(f.feed().includes(staleCatalogWarning('gpt-6.1-terra')));
  assert.equal(resolutionCache(f).entries['terra:high'].model, 'gpt-6.1-terra');
});

test('recent models: records expire after seven days without renewing missing models', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-6.1-sol'), model('gpt-6-sol')]);
  const args = ['models', '--model', 'sol', '--effort', 'medium', '--refresh-models'];
  assert.equal((await f.run(args)).code, 0);
  setModels(f, [model('gpt-6-sol')]);
  const before = resolutionCache(f).recentModels.find(m => m.slug === 'gpt-6.1-sol').lastSeenAt;
  assert.ok((await f.run(args)).stdout.includes(staleCatalogWarning('gpt-6.1-sol')));
  let cache = resolutionCache(f);
  assert.equal(cache.recentModels.find(m => m.slug === 'gpt-6.1-sol').lastSeenAt, before);
  cache.recentModels.find(m => m.slug === 'gpt-6.1-sol').lastSeenAt = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
  fs.writeFileSync(resolutionCacheFile(f), JSON.stringify(cache));
  const expired = await f.run(args);
  assert.equal(expired.code, 0, expired.stderr);
  assert.ok(expired.stdout.includes('sol → gpt-6-sol'));
  assert.ok(!expired.stdout.includes('模型目录可能是旧的'));
  cache = resolutionCache(f);
  assert.ok(!cache.recentModels.some(m => m.slug === 'gpt-6.1-sol'));
  assert.equal(cache.entries['sol:medium'].model, 'gpt-6-sol');
});

for (const format of ['legacy', 'v2']) test(`recent models: ${format} cache without history resolves normally and starts recording`, async (t) => {
  const f = fixture(t, 'ok');
  const entry = { model: `gpt-99-${format === 'legacy' ? 'astra' : 'sol'}`, effort: 'medium', at: new Date().toISOString() };
  fs.mkdirSync(f.runs);
  fs.writeFileSync(resolutionCacheFile(f), JSON.stringify(format === 'legacy' ? entry : { version: 2, entries: { 'sol:medium': entry } }));
  setModels(f, [model('gpt-6-sol')]);
  const request = format === 'legacy' ? 'best' : 'sol';
  const result = await f.run(['models', '--model', request, '--effort', 'medium', '--refresh-models']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`${request} → gpt-6-sol`));
  assert.ok(!result.stdout.includes('模型目录可能是旧的'));
  const cache = resolutionCache(f);
  assert.equal(cache.version, 2);
  assert.deepEqual(cache.recentModels.map(m => m.slug), ['gpt-6-sol']);
});

test('recent models: future and invalid timestamps or malformed records are ignored and pruned', async (t) => {
  const f = fixture(t, 'ok');
  fs.mkdirSync(f.runs);
  const recentModels = [null, {}, { slug: 12 },
    ...['invalid', new Date(Date.now() + 24 * 60 * 60_000).toISOString(), null].map((lastSeenAt, i) => ({ ...model(`gpt-${90 + i}-sol`), lastSeenAt }))];
  fs.writeFileSync(resolutionCacheFile(f), JSON.stringify({ version: 2, entries: {}, recentModels }));
  setModels(f, [model('gpt-6-sol')]);
  const result = await f.run(['models', '--model', 'sol', '--effort', 'medium']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('sol → gpt-6-sol'));
  assert.ok(!result.stdout.includes('模型目录可能是旧的'));
  assert.deepEqual(resolutionCache(f).recentModels.map(m => m.slug), ['gpt-6-sol']);
});

test('recent models: missing history filters visibility API effort and series before numeric version selection', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-6-sol'), model('gpt-6.2-sol'), model('gpt-6.10-sol'),
    model('gpt-90-sol', { visibility: 'hide' }), model('gpt-91-sol', { supported_in_api: false }),
    model('gpt-92-sol', { supported_reasoning_levels: ['high'] }), model('gpt-99-astra'), model('gpt-100-terra')]);
  const args = ['models', '--model', 'sol', '--effort', 'medium', '--refresh-models'];
  assert.equal((await f.run(args)).code, 0);
  setModels(f, [model('gpt-6-sol')]);
  const result = await f.run(args);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(staleCatalogWarning('gpt-6.10-sol')));
  assert.equal(resolutionCache(f).entries['sol:medium'].model, 'gpt-6.10-sol');
});

for (const kind of ['visibility', 'API', 'effort']) test(`recent models: current ${kind} exclusion replaces remembered eligibility`, async (t) => {
  const f = fixture(t, 'ok');
  const newer = model('gpt-6.1-sol');
  setModels(f, [model('gpt-6-sol'), newer]);
  const args = ['models', '--model', 'sol', '--effort', 'medium', '--refresh-models'];
  assert.equal((await f.run(args)).code, 0);
  setModels(f, [model('gpt-6-sol'), { ...newer, ...(kind === 'visibility' ? { visibility: 'hide' }
    : kind === 'API' ? { supported_in_api: false } : { supported_reasoning_levels: ['high'] }) }]);
  const excluded = await f.run(args);
  assert.equal(excluded.code, 0, excluded.stderr);
  assert.ok(excluded.stdout.includes('sol → gpt-6-sol'));
  setModels(f, [model('gpt-6-sol')]);
  const missing = await f.run(args);
  assert.equal(missing.code, 0, missing.stderr);
  assert.ok(missing.stdout.includes('sol → gpt-6-sol'));
  assert.ok(!missing.stdout.includes('模型目录可能是旧的'));
});

test('recent models: repeated catalogs preserve one-hop upgrade and do not warn on equal versions', async (t) => {
  const f = fixture(t, 'ok');
  const args = ['models', '--model', 'sol', '--effort', 'medium', '--refresh-models'];
  setModels(f, [model('gpt-6.2-sol', { upgrade: 'gpt-6.1-sol' }), model('gpt-6.1-sol')]);
  for (let i = 0; i < 2; i++) {
    const result = await f.run(args);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes('sol → gpt-6.1-sol'));
    assert.ok(!result.stdout.includes('模型目录可能是旧的'));
  }
  setModels(f, [model('gpt-7.0-sol')]);
  assert.equal((await f.run(args)).code, 0);
  setModels(f, [model('gpt-7-sol')]);
  const equal = await f.run(args);
  assert.equal(equal.code, 0, equal.stderr);
  assert.ok(equal.stdout.includes('sol → gpt-7-sol'));
  assert.ok(!equal.stdout.includes('模型目录可能是旧的'));
});

test('recent models: successful explicit and ineligible catalogs are recorded but failed refreshes do not renew history', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-6.1-sol')]);
  assert.equal((await f.run(['models', '--model', 'custom'])).code, 0);
  assert.deepEqual(Object.keys(resolutionCache(f).entries), []);
  assert.equal((await f.run(['models', '--model', 'terra'])).code, 1);
  assert.equal(resolutionCache(f).recentModels[0].slug, 'gpt-6.1-sol');
  const before = fs.readFileSync(resolutionCacheFile(f), 'utf8');
  f.env.FAKE_MODELS_MODE = 'fail';
  assert.equal((await f.run(['models', '--model', 'sol'])).code, 1);
  assert.equal(fs.readFileSync(resolutionCacheFile(f), 'utf8'), before);
});

test('recent models: reappearance renews history once and remembers effort levels not previously selected', async (t) => {
  const f = fixture(t, 'ok');
  const older = model('gpt-6-sol', { supported_reasoning_levels: ['medium', 'ultra'] });
  const newer = model('gpt-6.1-sol', { supported_reasoning_levels: ['medium', { effort: 'ultra' }] });
  setModels(f, [older, newer]);
  const args = ['models', '--model', 'sol', '--effort', 'medium', '--refresh-models'];
  assert.equal((await f.run(args)).code, 0);
  const cache = resolutionCache(f);
  const before = new Date(Date.now() - 6 * 24 * 60 * 60_000).toISOString();
  cache.recentModels.find(m => m.slug === newer.slug).lastSeenAt = before;
  fs.writeFileSync(resolutionCacheFile(f), JSON.stringify(cache));
  assert.equal((await f.run(args)).code, 0);
  const seen = resolutionCache(f).recentModels.filter(m => m.slug === newer.slug);
  assert.equal(seen.length, 1);
  assert.ok(Date.parse(seen[0].lastSeenAt) > Date.parse(before));
  setModels(f, [older]);
  const result = await f.run(['models', '--model', 'sol', '--effort', 'ultra']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(staleCatalogWarning(newer.slug)));
  assert.equal(resolutionCache(f).entries['sol:ultra'].model, newer.slug);
});

function assertNoTerraDelegate(f, index = 0) {
  const { prompt } = f.calls()[index];
  assert.ok(!prompt.includes('操作电脑界面的部分（computer use：'));
  assert.ok(prompt.includes('不要再启动 codex，也不要派生子 Agent。'));
  assert.equal(f.state().options.terraModel, undefined);
}

test('terra delegate: default sol appends exact protocol with latest eligible terra and ordered feed', async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [...sampleModels,
    model('gpt-6.1-terra', { supported_reasoning_levels: ['high'] }),
    model('gpt-9-terra', { visibility: 'hide', supported_reasoning_levels: ['high'] }),
    model('gpt-8-terra', { supported_in_api: false, supported_reasoning_levels: ['high'] }),
    model('gpt-7-terra'),
  ]);
  const result = await f.run(f.start(), '界面与代码混合任务');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gpt-6.1-sol');
  assert.equal(f.state().options.effort, 'high');
  assert.ok(f.calls()[0].prompt.endsWith(terraProtocol('gpt-6.1-terra', 'high')));
  assert.ok(f.calls()[0].prompt.includes('只允许下述 terra 界面操作子代理，不要派生其他子 Agent。'));
  assert.match(f.feed(), /sol → gpt-6.1-sol（推理档位 high）\n[^\n]*界面操作子代理 → gpt-6.1-terra（推理档位 high）/);
  assert.ok(result.stdout.includes('界面操作子代理 → gpt-6.1-terra（推理档位 high）'));
  assert.equal(modelCalls(f).length, 1);
  const entries = JSON.parse(fs.readFileSync(path.join(f.runs, '.model-resolution.json'))).entries;
  assert.equal(entries['terra:high'].model, 'gpt-6.1-terra');
  assert.equal(entries['sol:high'].model, 'gpt-6.1-sol');
});

for (const request of ['terra', 'gpt-6.1-terra', 'best']) test(`terra delegate: terra main via ${request} omits delegation`, async (t) => {
  const f = fixture(t, 'ok');
  setModels(f, [model('gpt-6.1-terra', { supported_reasoning_levels: ['high'] })]);
  const result = await f.run(f.start(['--model', request]), 'terra handles UI itself');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gpt-6.1-terra');
  assertNoTerraDelegate(f);
  assert.ok(!f.feed().includes('界面操作子代理 →'));
  assert.ok(!f.feed().includes('本任务不派 terra 子代理'));
  assert.equal(modelCalls(f).length, request === 'gpt-6.1-terra' ? 0 : 1);
});

for (const mode of ['ineligible', 'fail', 'invalid']) test(`terra delegate: ${mode} warns and starts normally without delegation`, async (t) => {
  const f = fixture(t, 'ok');
  if (mode === 'ineligible') setModels(f, [model('gpt-6.1-terra')]);
  else f.env.FAKE_MODELS_MODE = mode;
  const result = await f.run(f.start(['--model', 'gpt-6.1-sol']), 'keep running');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().status, 'completed');
  assertNoTerraDelegate(f);
  assert.ok(f.feed().includes('⚠ 没有可用的 terra 系列模型，本任务不派 terra 子代理'));
  assert.ok(!f.feed().includes('界面操作子代理 →'));
  assert.equal(modelCalls(f).length, 1);
});

for (const kind of ['fresh', 'expired', 'refresh', 'effort', 'stale fallback']) test(`terra delegate cache: ${kind}`, async (t) => {
  const f = fixture(t, 'ok');
  fs.mkdirSync(f.runs);
  const cached = { model: 'gpt-6-terra', effort: 'high', at: new Date(Date.now() - (['expired', 'stale fallback'].includes(kind) ? 25 * 60 * 60_000 : 0)).toISOString() };
  fs.writeFileSync(path.join(f.runs, '.model-resolution.json'), JSON.stringify({ version: 2, entries: { 'terra:high': cached } }));
  setModels(f, [model('gpt-6.1-terra', { supported_reasoning_levels: ['high', 'medium'] })]);
  if (['fresh', 'stale fallback'].includes(kind)) f.env.FAKE_MODELS_MODE = 'fail';
  const effort = kind === 'effort' ? 'medium' : 'high';
  const result = await f.run(f.start(['--model', 'gpt-6.1-sol', '--effort', effort, ...(kind === 'refresh' ? ['--refresh-models'] : [])]), 'cache');
  assert.equal(result.code, 0, result.stderr);
  const expected = ['fresh', 'stale fallback'].includes(kind) ? 'gpt-6-terra' : 'gpt-6.1-terra';
  assert.ok(f.calls()[0].prompt.endsWith(terraProtocol(expected, effort)));
  assert.ok(f.feed().includes(`界面操作子代理 → ${expected}（推理档位 ${effort}）`));
  assert.equal(modelCalls(f).length, kind === 'fresh' ? 0 : 1);
  assert.ok(!f.feed().includes('本任务不派 terra 子代理'));
  if (kind === 'stale fallback') assert.ok(f.feed().includes('⚠ 获取模型目录失败，沿用上次解析的 gpt-6-terra'));
  const entries = JSON.parse(fs.readFileSync(path.join(f.runs, '.model-resolution.json'))).entries;
  assert.equal(entries[`terra:${effort}`].model, expected);
  if (kind === 'effort') assert.deepEqual(entries['terra:high'], cached);
});

for (const command of ['send', 'resume']) test(`terra delegate: ${command} refreshes model and effort and clears stale delegation`, async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  assert.ok(f.calls()[0].prompt.endsWith(terraProtocol('gpt-5.6-terra', 'high')));
  await until(() => !alive(f.state().supervisorPid));
  setModels(f, [...sampleModels, model('gpt-6.1-terra', { supported_reasoning_levels: ['medium', 'high'] })]);
  assert.equal((await f.run([command, 'task'], 'refresh same effort')).code, 0);
  assert.ok(f.calls()[1].prompt.endsWith(terraProtocol('gpt-6.1-terra', 'high')));
  assert.equal(modelCalls(f).length, 2);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run([command, 'task', '--effort', 'medium'], 'next')).code, 0);
  assert.ok(f.calls()[2].prompt.endsWith(terraProtocol('gpt-6.1-terra', 'medium')));
  assert.equal(modelCalls(f).length, 3);
  await until(() => !alive(f.state().supervisorPid));
  const feedOffset = f.feed().length;
  f.env.FAKE_MODELS_MODE = 'fail';
  assert.equal((await f.run([command, 'task', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'unavailable')).code, 0);
  assertNoTerraDelegate(f, 3);
  const failedFeed = f.feed().slice(feedOffset);
  assert.ok(failedFeed.includes('⚠ 没有可用的 terra 系列模型，本任务不派 terra 子代理'));
  assert.ok(!failedFeed.includes('界面操作子代理 →'));
  assert.equal(modelCalls(f).length, 4);
  await until(() => !alive(f.state().supervisorPid));
  delete f.env.FAKE_MODELS_MODE;
  assert.equal((await f.run([command, 'task', '--effort', 'high'], 'delegate again')).code, 0);
  assert.ok(f.calls()[4].prompt.endsWith(terraProtocol('gpt-6.1-terra', 'high')));
  assert.equal(modelCalls(f).length, 5);
  await until(() => !alive(f.state().supervisorPid));
  const terraFeedOffset = f.feed().length;
  assert.equal((await f.run([command, 'task', '--model', 'gpt-6.1-terra'], 'main terra')).code, 0);
  assertNoTerraDelegate(f, 5);
  assert.ok(!f.feed().slice(terraFeedOffset).includes('界面操作子代理 →'));
  assert.equal(modelCalls(f).length, 5);
});

function dshFixture(t, scenario = 'ok') {
  const f = agentStatusFixture(t, scenario);
  return { ...f, start: (extra = []) => f.start(['--agent', 'dsh', ...extra]) };
}

test('DSH: default launch, task patch, stdin protocol and no Codex catalog or terra', async (t) => {
  const f = dshFixture(t);
  writeConfig(f, 'model_instructions_file = "/must-not-affect-dsh"\n');
  const result = await f.run(f.start(['--add-dir', os.tmpdir()]), 'DSH brief\n全文保留');
  assert.equal(result.code, 0, result.stderr);
  const s = f.state();
  assert.equal(s.agent, 'dsh');
  assert.equal(s.options.model, 'deepseek-flash');
  assert.equal(s.options.effort, 'high');
  assert.equal(s.options.terraModel, undefined);
  assert.equal(s.threadId, 'session-fake-dsh-001');
  assert.equal(modelCalls(f).length, 0);
  const call = f.calls()[0];
  const patch = path.join(f.runs, 'task/dsh.patch.yml');
  assert.deepEqual(call.argv, ['--profile', 'headless', '--patch', patch, '--json', '--approval-policy', 'never',
    '--permission-mode', 'danger-full-access', '--add-dir', path.join(f.runs, 'task'), '--add-dir', path.resolve(os.tmpdir()), '-']);
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(f.root));
  assert.equal(call.patch, '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: "deepseek-flash"\n    reasoningEffort: "high"\n- id: bash-sandbox\n  config:\n    timeoutMs: 1800000\n');
  assert.equal(fs.readFileSync(patch, 'utf8'), call.patch);
  assert.ok(call.prompt.startsWith('DSH brief\n全文保留\n\n---'));
  for (const text of [' ask task', ' inbox task', 'progress.log', 'decisions.md', '本轮协作手册']) assert.ok(call.prompt.includes(text));
  assert.doesNotMatch(call.prompt, /terra|spawn_agent|computer use/);
  assert.match(f.feed(), /DSH · deepseek-flash · high/);
  assert.equal(f.agent().label, 'DSH：task（deepseek-flash · 高档推理）');
  assert.equal(f.agent().state, 'completed');
  assert.match(result.stdout, /📦 task 已交付，待验收/);
  assert.match(result.stdout, /--- DSH 回复 ---\n假 DSH 回复：任务完成。\n第二行完整保留。/);
  assert.equal(fs.readFileSync(s.turns[0].files.last, 'utf8'), '假 DSH 回复：任务完成。\n第二行完整保留。\n我自己做的决定：无');
  const status = await f.run(['status', 'task']);
  assert.match(status.stdout, /"agent": "dsh"/);
  assert.match((await f.run(['watch', 'task'])).stdout, /--- DSH 回复 ---/);
});

for (const [requested, expected, effort, chinese] of [
  ['flash', 'deepseek-flash', 'off', '关闭'],
  ['pro', 'deepseek-v4-pro', 'max', '最高档'],
  ['custom-model: v2', 'custom-model: v2', 'low', '低档'],
  ['sol', 'sol', 'high', '高档'],
  ['constructor', 'constructor', 'high', '高档'],
]) test(`DSH: model ${requested} and effort ${effort} stay outside Codex resolution`, async (t) => {
  const f = dshFixture(t);
  assert.equal((await f.run(f.start(['--model', requested, '--effort', effort]), 'model')).code, 0);
  assert.equal(f.state().options.model, expected);
  assert.ok(f.calls()[0].patch.includes(`model: ${JSON.stringify(expected)}`));
  assert.ok(f.calls()[0].patch.includes(`reasoningEffort: "${effort}"`));
  assert.equal(f.agent().label, `DSH：task（${expected} · ${chinese}推理）`);
  assert.equal(modelCalls(f).length, 0);
});

for (const command of ['send', 'resume']) test(`DSH: ${command} uses stored agent and session, preserves sandbox and updates patch`, async (t) => {
  const f = dshFixture(t);
  assert.equal((await f.run(f.start(['--sandbox']), 'initial')).code, 0);
  assert.equal(f.calls()[0].argv[f.calls()[0].argv.indexOf('--permission-mode') + 1], 'workspace-write');
  await until(() => !alive(f.state().supervisorPid));
  // DSH must discard stale Codex delegation/model metadata even on an existing state.
  const state = f.state();
  state.options.terraModel = 'gpt-6.1-terra';
  state.options.modelRequest = 'sol';
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
  const result = await f.run([command, 'task', '--model', 'pro', '--effort', 'max'], 'follow up');
  assert.equal(result.code, 0, result.stderr);
  const call = f.calls().at(-1);
  assert.equal(call.argv[call.argv.indexOf('--session-id') + 1], state.threadId);
  assert.equal(call.argv[call.argv.indexOf('--permission-mode') + 1], 'workspace-write');
  assert.equal(call.argv[call.argv.indexOf('--approval-policy') + 1], 'never');
  assert.match(call.patch, /model: "deepseek-v4-pro"/);
  assert.match(call.patch, /reasoningEffort: "max"/);
  assert.doesNotMatch(call.prompt, /terra|spawn_agent/);
  assert.equal(f.agent().label, 'DSH：task（deepseek-v4-pro · 最高档推理）');
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run([command, 'task', '--full-access'], 'switch access')).code, 0);
  assert.equal(f.calls().at(-1).argv[f.calls().at(-1).argv.indexOf('--permission-mode') + 1], 'danger-full-access');
  assert.equal(modelCalls(f).length, 0);
});

test('DSH: tool_call and text map to visible activity and explanation', async (t) => {
  const f = dshFixture(t, 'activity');
  f.env.FAKE_DSH_GATE = path.join(f.root, 'gate');
  const running = f.launch(f.start(), 'activity');
  await until(() => fs.existsSync(path.join(f.runs, 'task/state.json')) && f.state().activity === '运行 echo hello');
  assert.equal(f.agent().detail, '运行 echo hello');
  fs.writeFileSync(`${f.env.FAKE_DSH_GATE}.text`, '');
  await until(() => f.state().activity === '说明：正在整理数据');
  assert.equal(f.agent().detail, '说明：正在整理数据');
  fs.writeFileSync(`${f.env.FAKE_DSH_GATE}.tool`, '');
  await until(() => f.state().activity === '调用工具 read');
  assert.equal(f.agent().detail, '调用工具 read');
  fs.writeFileSync(`${f.env.FAKE_DSH_GATE}.done`, '');
  assert.equal((await running.result).code, 0);
});

for (const error of [
  { code: 'MISSING_CREDENTIAL', message: 'No credential; network unavailable' },
  { code: 'HTTP_ERROR', status: 401, message: 'rate limit' },
  { message: '403 Forbidden' },
]) test(`DSH: fatal final error does not retry ${JSON.stringify(error)}`, async (t) => {
  const f = dshFixture(t, 'fatal');
  f.env.FAKE_DSH_ERROR = JSON.stringify(error);
  const result = await f.run(f.start(), 'fatal');
  assert.equal(result.code, 2);
  assert.equal(f.state().status, 'failed');
  assert.equal(f.calls().length, 1);
  assert.equal(f.state().turns[0].result, 'fatal');
  assert.match(result.stdout, /❌ task 失败/);
  assert.equal(f.agent().state, 'error');
});

for (const error of [
  { code: 'HTTP_ERROR', message: '429 rate limit' },
  { code: 'ECONNRESET', message: 'stream disconnected' },
  { code: 'HTTP_ERROR', status: 503, message: 'service busy' },
]) test(`DSH: retryable final error resumes session ${JSON.stringify(error)}`, async (t) => {
  const f = dshFixture(t, 'retry-then-ok');
  f.env.FAKE_DSH_ERROR = JSON.stringify(error);
  const result = await f.run(f.start(), 'retry');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.calls().length, 2);
  assert.deepEqual(f.state().turns.map((turn) => turn.result), ['retryable', 'completed']);
  assert.equal(f.calls()[1].argv[f.calls()[1].argv.indexOf('--session-id') + 1], f.state().threadId);
  assert.match(f.calls()[1].prompt, /不要重做已经完成的部分/);
  assert.match(f.feed(), /第 1\/1 次重试/);
});

for (const scenario of ['empty', 'no-newline']) test(`DSH: completed ${scenario} writes reply and succeeds`, async (t) => {
  const f = dshFixture(t, scenario);
  const result = await f.run(f.start(), 'reply');
  assert.equal(result.code, 0, result.stderr);
  const text = fs.readFileSync(f.state().turns[0].files.last, 'utf8');
  assert.equal(text, scenario === 'empty' ? '（DSH 没有给出文字回复）' : '假 DSH 回复：任务完成。\n第二行完整保留。\n我自己做的决定：无');
  assert.ok(result.stdout.includes(text));
});

test('DSH: missing final retries abnormal exit and exhaustion returns 3', async (t) => {
  const f = dshFixture(t, 'missing-final-then-ok');
  assert.equal((await f.run(f.start(), 'retry missing final')).code, 0);
  assert.deepEqual(f.state().turns.map((turn) => turn.result), ['retryable', 'completed']);
  assert.match(f.state().turns[0].error, /未收到 final/);
  const failed = dshFixture(t, 'abnormal');
  assert.equal((await failed.run(failed.start(), 'abnormal')).code, 3);
  assert.equal(failed.calls().length, 2);
  assert.equal(failed.state().status, 'failed');
});

for (const mode of ['missing', 'not-executable']) test(`DSH: ${mode} binary fails state without retry`, async (t) => {
  const f = dshFixture(t);
  f.env.DSH_BIN = path.join(f.root, 'dsh');
  if (mode === 'not-executable') fs.writeFileSync(f.env.DSH_BIN, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  const result = await f.run(f.start(), 'missing executable');
  assert.equal(result.code, 2);
  assert.equal(f.state().status, 'failed');
  assert.equal(f.state().turns.length, 1);
  assert.match(f.state().error, /spawn failed/);
  assert.equal(f.state().pid, null);
});

test('DSH: every status and tool_result event keeps watchdog alive', async (t) => {
  const f = dshFixture(t, 'heartbeat');
  const result = await f.run(f.start(['--idle-min', '0.01', '--warn-min', '0.008']), 'heartbeat');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.calls().length, 1);
  assert.doesNotMatch(f.feed(), /没有动静/);
});

test('DSH: detached watch deadline, reattach, stop and max duration share supervisor behavior', async (t) => {
  const f = dshFixture(t, 'hang');
  const result = await f.run(f.start(['--watch-min', '0.008']), 'detach');
  assert.equal(result.code, 8);
  assert.equal(f.state().agent, 'dsh');
  assert.ok(alive(f.state().pid));
  assert.ok(alive(f.state().supervisorPid));
  const watching = await f.run(['watch', 'task', '--watch-min', '0.008']);
  assert.equal(watching.code, 8);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  assert.equal((await f.run(['watch', 'task'])).code, 5);
  assert.equal(f.agent().state, 'stopped');
  const timeout = dshFixture(t, 'hang');
  assert.equal((await timeout.run(timeout.start(['--max-min', '0.01']), 'timeout')).code, 4);
  assert.equal(timeout.state().status, 'timeout');
  assert.ok(timeout.feed().includes('⏱ task 超时停下，等待处理（不算失败；用 send 让它从断点接着做）'));
  assert.doesNotMatch(timeout.feed(), /❌|失败：timeout/);
});

test('DSH: protocol ask, answer, note and inbox keep the same commands', async (t) => {
  const f = dshFixture(t, 'ask-protocol');
  const running = f.launch(f.start(), 'ask');
  assert.equal((await running.result).code, 7);
  await until(() => f.state().waitingQuestions?.length === 1);
  await until(() => f.agent().state === 'waiting');
  await sleep(3500);
  assert.equal(f.state().turns.length, 1);
  assert.equal((await f.run(['note', 'task'], '整理结果保留原顺序')).code, 0);
  assert.equal((await f.run(['answer', 'task', '1'], '选择 A')).code, 0);
  const watching = await f.run(['watch', 'task']);
  assert.equal(watching.code, 0, watching.stderr);
  assert.match(watching.stdout, /--- DSH 回复 ---/);
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), '选择 A');
  assert.match(fs.readFileSync(path.join(f.root, 'fake/inbox.txt'), 'utf8'), /整理结果保留原顺序/);
  assert.match((await f.run(['inbox', 'task'])).stdout, /没有新的回答或留言/);
});

test('DSH: out-of-scope git report uses the common turn check', async (t) => {
  const f = dshFixture(t, 'scope-change');
  assert.equal(spawnSync('git', ['init', f.root]).status, 0);
  const sub = path.join(fs.realpathSync(f.root), 'sub');
  fs.mkdirSync(sub);
  fs.mkdirSync(path.join(f.root, 'outside'));
  fs.writeFileSync(path.join(f.root, '.gitignore'), '/fake/\n/runs/\n/agents/\n');
  f.env.FAKE_SCOPE_ROOT = f.root;
  assert.equal((await f.run(f.start(['--cd', sub]), 'scope')).code, 0);
  assert.match(f.feed(), /outside\/turn-1\.txt/);
  assert.doesNotMatch(f.feed(), /inside-1\.txt/);
});

test('DSH: validation rejects unknown agent, unsupported effort and changing stored agent', async (t) => {
  const f = dshFixture(t);
  assert.equal((await f.run(f.start(['--agent', 'other']), 'invalid agent')).code, 1);
  assert.equal((await f.run(f.start(['--effort', 'medium']), 'invalid effort')).code, 1);
  assert.equal(fs.existsSync(path.join(f.runs, 'task/state.json')), false);
  assert.equal((await f.run(f.start(), 'valid')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--agent', 'codex'], 'switch')).code, 1);
  assert.equal(f.calls().length, 1);
  assert.equal((await f.run(['models', '--agent', 'dsh'])).code, 1);
  assert.equal(modelCalls(f).length, 0);
});

test('DSH: nettop samples the executor process tree and stop cleans its worker', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = dshFixture(t, 'network');
  f.env.FOREMAN_NETTOP = path.join(repo, 'tests/fixtures/fake-nettop.mjs');
  f.env.FAKE_NETTOP_MODE = 'grow';
  f.env.PATH = `${path.join(repo, 'tests/fixtures')}:${process.env.PATH}`;
  assert.equal((await f.run(f.start(['--no-watch', '--idle-min', '0.12', '--warn-min', '0.1', '--retries', '0']), 'network')).code, 0);
  await until(() => f.state().activity?.startsWith('生成中'));
  const worker = Number(fs.readFileSync(path.join(f.root, 'fake/worker.pid'), 'utf8'));
  const samples = fs.readFileSync(path.join(f.root, 'fake/nettop-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(samples.some(({ args }) => args.includes(String(worker))));
  await until(() => /^生成中 (?:[4-9]|1\d)秒/.test(f.state().activity));
  assert.equal(f.state().status, 'running');
  assert.equal(f.state().turns.length, 1);
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  assert.equal(alive(worker), false);
});

test('Codex: explicit agent and legacy state without agent retain Codex behavior', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(['--agent', 'codex']), 'initial')).code, 0);
  assert.equal(f.state().agent, 'codex');
  await until(() => !alive(f.state().supervisorPid));
  const state = f.state();
  delete state.agent;
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(state));
  assert.equal((await f.run(['send', 'task'], 'legacy')).code, 0);
  assert.equal(f.calls().at(-1).argv[0], 'exec');
  assert.equal(f.state().agent, 'codex');
});

function agyFixture(t, scenario = 'ok') {
  const f = agentStatusFixture(t, scenario);
  f.env.AGY_BIN = path.join(repo, 'tests/fixtures/fake-agy.mjs');
  return { ...f, start: (extra = []) => f.start(['--agent', 'agy', ...extra]) };
}
function agyModelCalls(f) {
  const file = path.join(f.root, 'fake/agy-model-calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
}

function assertAgyOrchestratorProtocol(prompt, dir) {
  assert.doesNotMatch(prompt, /也不要派生子 Agent|不要派生子代理（browser_subagent/);
  assert.ok(prompt.includes('- 不要使用 agent-foreman 技能，不要再启动 codex。\n'));
  assert.match(prompt, /可以按需要派子代理.*一两步就能做完的活自己做/);
  assert.ok(prompt.includes(`先读完原始交代 ${dir}/run-*.prompt.md（按序号全部读完），其中的用户意图、已定的决定和范围同样约束你`));
  assert.ok(prompt.includes(`每完成一步向 ${path.join(dir, 'progress.log')} 追加一行「时间 子代理名 步骤 结果」`));
  assert.match(prompt, /只在工作目录和本任务材料目录内写文件.*不要用 ask_question.*交回自己做的决定/);
  assert.match(prompt, /先对照原始交代里的用户意图.*逐条并入交活报告.*注明来自哪个子代理、取舍和风险/);
}

function assertAgyNoSubagentsProtocol(prompt) {
  assert.ok(prompt.includes('- 不要使用 agent-foreman 技能，不要再启动 codex，也不要派生子 Agent。\n'));
  assert.ok(prompt.includes('- 不要派生子代理（browser_subagent、invoke_subagent、define_subagent 等），全部自己做。'));
  assert.doesNotMatch(prompt, /可以按需要派子代理/);
}

test('Antigravity: default launch uses fixed Orchestrator without catalog lookup, records init, streams reply and publishes display name', async (t) => {
  const f = agyFixture(t);
  writeConfig(f, 'model_instructions_file = "/must-not-affect-agy"\n');
  const result = await f.run(f.start(['--add-dir', os.tmpdir(), '--add-dir', f.root, '--ask-wait-min', '7']), 'AGY brief\n全文保留');
  assert.equal(result.code, 0, result.stderr);
  const s = f.state(), call = f.calls()[0];
  assert.equal(s.agent, 'agy');
  assert.equal(s.options.model, 'gemini-pro-orchestrator');
  assert.equal(s.options.effort, 'high');
  assert.equal(s.threadId, 'conversation-fake-agy-001');
  assert.equal(s.options.modelRequest, undefined);
  assert.equal(s.options.terraModel, undefined);
  assert.equal(modelCalls(f).length, 0);
  assert.equal(agyModelCalls(f).length, 0);
  assert.deepEqual(call.argv, ['-p', call.prompt, '--model', s.options.model, '--output-format', 'stream-json',
    '--dangerously-skip-permissions', '--add-dir', path.join(f.runs, 'task'), '--add-dir', path.resolve(os.tmpdir()), '--add-dir', f.root]);
  assert.equal(call.stdin, '');
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(f.root));
  assert.ok(call.prompt.startsWith('AGY brief\n全文保留\n\n---'));
  assert.doesNotMatch(call.prompt, /派任何子代理|前端 UI 设计的部分|terra|spawn_agent|computer use/);
  assertAgyOrchestratorProtocol(call.prompt, path.join(f.runs, 'task'));
  for (const text of [
    `工作目录（也就是当前目录）是 ${f.root}，交代里的相对路径都按它算；任务目录 ${path.join(f.runs, 'task')} 用于协作材料。`,
    '提问一律用上面的 ask 命令，不要用 ask_question 工具：这里没有人能在界面上回答它。',
    'ask 命令会一直等到有回答，最长 7 分钟。', '用 command_status 等它结束、拿到输出里的回答后再继续，不要没等到就往下做。',
    ' ask task', ' inbox task', 'progress.log', 'decisions.md',
  ]) assert.ok(call.prompt.includes(text), text);
  const reply = '假 Antigravity 回复：任务完成。\n第二行完整保留。\n我自己做的决定：无';
  assert.equal(fs.readFileSync(s.turns[0].files.last, 'utf8'), reply);
  assert.match(fs.readFileSync(s.turns[0].files.events, 'utf8'), /"event":"result"/);
  assert.match(f.feed(), /第 1 轮开始（新会话 · Antigravity · gemini-pro-orchestrator）/);
  assert.match(result.stdout, /--- Antigravity 回复 ---/);
  assert.equal(f.agent().label, 'Antigravity：task（gemini-pro-orchestrator）');
  assert.doesNotMatch(f.agent().label, /推理/);
  assert.match((await f.run(['status', 'task'])).stdout, /"effort": null/);
  assert.equal(f.agent().state, 'completed');
  assert.match((await f.run(['watch', 'task'])).stdout, /--- Antigravity 回复 ---/);
  assert.match((await f.run(['status', 'task'])).stdout, /"agent": "agy"/);
});

for (const model of ['gemini-pro-orchestrator-argon', 'GeMiNi-PrO-OrChEsTrAtOr']) {
  test(`Antigravity: Orchestrator protocol allows subagents for ${model}`, async (t) => {
    const f = agyFixture(t);
    const result = await f.run(f.start(['--model', model]), 'delegate work');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.state().options.model, model);
    assertAgyOrchestratorProtocol(f.calls()[0].prompt, path.join(f.runs, 'task'));
  });
}

for (const model of ['hydrogen', 'argon', 'carbon', 'gemini-4-carbon-low']) {
  test(`Antigravity: non-Orchestrator protocol keeps both subagent bans for ${model}`, async (t) => {
    const f = agyFixture(t);
    const result = await f.run(f.start(['--model', model]), 'work directly');
    assert.equal(result.code, 0, result.stderr);
    assertAgyNoSubagentsProtocol(f.calls()[0].prompt);
  });
}

test('Antigravity: send model override restores both subagent bans after Orchestrator', async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  assertAgyOrchestratorProtocol(f.calls()[0].prompt, path.join(f.runs, 'task'));
  await until(() => !alive(f.state().supervisorPid));
  const threadId = f.state().threadId;
  const result = await f.run(['send', 'task', '--model', 'hydrogen'], 'work directly now');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gemini-4-hydrogen-high');
  assert.equal(f.state().threadId, threadId);
  assert.equal(f.calls().length, 2);
  assertAgyNoSubagentsProtocol(f.calls()[1].prompt);
});

for (const command of ['send', 'resume']) test(`Antigravity: ${command} inherits conversation/model and resolves only explicit overrides`, async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(['--sandbox', '--model', 'hydrogen']), 'initial')).code, 0);
  assert.ok(f.calls()[0].argv.includes('--sandbox'));
  await until(() => !alive(f.state().supervisorPid));
  const s = f.state();
  s.options.modelRequest = 'sol';
  s.options.terraModel = 'gpt-6.1-terra';
  fs.writeFileSync(path.join(f.runs, 'task/state.json'), JSON.stringify(s));
  f.env.FAKE_AGY_MODELS_MODE = 'fail';
  assert.equal((await f.run([command, 'task'], 'follow up')).code, 0);
  assert.equal(agyModelCalls(f).length, 1);
  assert.equal(f.state().options.modelRequest, undefined);
  assert.equal(f.state().options.terraModel, undefined);
  assert.ok(f.calls()[1].argv.includes('--sandbox'));
  assert.equal(f.calls()[1].argv[f.calls()[1].argv.indexOf('--conversation') + 1], s.threadId);
  assert.equal(f.state().options.model, s.options.model);
  await until(() => !alive(f.state().supervisorPid));
  delete f.env.FAKE_AGY_MODELS_MODE;
  f.env.FAKE_AGY_MODELS = 'gemini-4.10-hydrogen-high\ngemini-4.9-hydrogen-high\ngemini-4.10-argon-high';
  assert.equal((await f.run([command, 'task', '--effort', 'high', '--full-access'], 'new effort')).code, 0);
  assert.equal(f.state().options.model, 'gemini-4.10-hydrogen-high');
  assert.equal(agyModelCalls(f).length, 2);
  assert.equal(f.calls()[2].argv.includes('--sandbox'), false);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run([command, 'task', '--model', 'explicit-custom'], 'explicit')).code, 0);
  assert.equal(f.state().options.model, 'explicit-custom');
  assert.equal(agyModelCalls(f).length, 2);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run([command, 'task', '--model', 'argon'], 'keyword')).code, 0);
  assert.equal(f.state().options.model, 'gemini-4.10-argon-high');
  assert.equal(agyModelCalls(f).length, 3);
});

for (const effort of ['low', 'medium', 'high']) test(`Antigravity: numeric Argon versions and exact effort ${effort}`, async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = `gemini-3.9-argon-${effort}\ngemini-3.10-argon-${effort}\ngemini-3.10.2-argon-${effort}\ngemini-99.0-flash-${effort}\ngemini-98.0-argon-other`;
  assert.equal((await f.run(f.start(['--model', 'ArGoN', '--effort', effort]), 'models')).code, 0);
  assert.equal(f.state().options.model, `gemini-3.10.2-argon-${effort}`);
});

test('Antigravity: unavailable effort fails without cache, model or executor fallback', async (t) => {
  const f = agyFixture(t);
  writeModelCache(f, { model: 'gemini-99.0-argon-high' });
  f.env.FAKE_AGY_MODELS = 'gemini-3.8-argon-low\ngemini-9.0-flash-high';
  const result = await f.run(f.start(['--model', 'hydrogen']), 'missing Hydrogen');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /没有可用的 Hydrogen 模型（推理档位 high）/);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
  assert.equal(modelCalls(f).length, 0);
});

test('Antigravity: failed models command does not use cache', async (t) => {
  const f = agyFixture(t);
  writeModelCache(f);
  f.env.FAKE_AGY_MODELS_MODE = 'fail';
  const result = await f.run(f.start(['--model', 'hydrogen']), 'failed catalog');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /agy models 失败：catalog unavailable/);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});

test('Antigravity: models times out after 20 seconds and leaves no process', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS_MODE = 'timeout';
  const begin = Date.now();
  const result = await f.run(f.start(['--model', 'hydrogen']), 'timeout catalog');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /agy models 失败/);
  assert.ok(Date.now() - begin >= 19_000 && Date.now() - begin < 25_000);
  assert.equal(alive(agyModelCalls(f)[0].pid), false);
});

test('Antigravity: explicit model bypasses lookup and PATH agy is supported', async (t) => {
  const f = agyFixture(t);
  const bin = path.join(f.root, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(f.env.AGY_BIN, path.join(bin, 'agy'));
  delete f.env.AGY_BIN;
  f.env.PATH = `${bin}:${process.env.PATH}`;
  f.env.FAKE_AGY_MODELS_MODE = 'fail';
  const explicit = 'gemini-3.8-argon-high-custom';
  assert.equal((await f.run(f.start(['--model', explicit]), 'explicit')).code, 0);
  assert.equal(f.state().options.model, explicit);
  assert.equal(agyModelCalls(f).length, 0);
});

for (const effort of ['off', 'minimal', 'extra', 'max', 'ultra']) test(`Antigravity: rejects effort ${effort}`, async (t) => {
  const f = agyFixture(t);
  const result = await f.run(f.start(['--model', 'hydrogen', '--effort', effort]), 'invalid');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Antigravity --effort must be low, medium, high or xhigh/);
  assert.equal(agyModelCalls(f).length, 0);
});

test('Antigravity: models command redirects to agy models and send rejects agent switching', async (t) => {
  const f = agyFixture(t);
  const result = await f.run(['models', '--agent', 'agy']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /请用 agy models 查看/);
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--agent', 'codex'], 'switch')).code, 1);
  assert.equal(f.calls().length, 1);
});

for (const [source, error] of [
  ['result', '429 RESOURCE_EXHAUSTED: Individual quota reached. Resets in 79h'],
  ['result', 'individual QUOTA reached. Resets in 79h'],
  ['stderr', 'RESOURCE_EXHAUSTED 429\nResets in 79h'],
  ['stderr', '额度用完，明天恢复'],
  ['stderr', 'Resets in 79h'],
]) test(`Antigravity: quota in ${source}: ${error} is fatal before retry classification`, async (t) => {
  const f = agyFixture(t, 'fatal');
  f.env.FAKE_AGY_ERROR = source === 'result' ? error : '429 service busy';
  if (source === 'stderr') f.env.FAKE_AGY_STDERR = error + '\n' + 'noise\n'.repeat(20);
  const result = await f.run(f.start(), 'quota');
  assert.equal(result.code, 2);
  assert.equal(f.calls().length, 1);
  assert.equal(f.state().turns[0].result, 'fatal');
  assert.ok(f.state().error.startsWith(`Antigravity 额度用完（${f.state().options.model}）：`));
  assert.ok(f.state().error.includes(error));
  assert.doesNotMatch(f.feed(), /次重试/);
});

for (const scenario of ['empty', 'no-newline']) test(`Antigravity: ${scenario} result writes final reply`, async (t) => {
  const f = agyFixture(t, scenario);
  const result = await f.run(f.start(), 'reply');
  assert.equal(result.code, 0, result.stderr);
  const reply = fs.readFileSync(f.state().turns[0].files.last, 'utf8');
  assert.equal(reply, scenario === 'empty' ? '（Antigravity 没有给出文字回复）' : '假 Antigravity 回复：任务完成。\n第二行完整保留。\n我自己做的决定：无');
  assert.doesNotMatch(f.feed(), /缺少「我自己做的决定」/);
});

test('Antigravity: malformed function call with response completes without retry and preserves the reply', async (t) => {
  const f = agyFixture(t, 'error-with-response');
  const result = await f.run(f.start(), 'keep completed report');
  assert.equal(result.code, 0, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'completed');
  assert.equal(state.exitCode, 0);
  assert.equal(state.error, null);
  assert.deepEqual(state.turns.map((turn) => turn.result), ['completed']);
  assert.equal(state.turns[0].exit, 1);
  const events = fs.readFileSync(state.turns[0].files.events, 'utf8').trim().split('\n').map(JSON.parse);
  const response = events.at(-1).result.response;
  assert.equal(events.at(-2).step_update.state, 'DONE');
  assert.equal(events.at(-1).result.status, 'ERROR');
  assert.equal(events.at(-1).result.finished_reason, 'error');
  assert.equal(fs.readFileSync(state.turns[0].files.last, 'utf8'), response);
  const warning = '⚠ task Antigravity 回复末尾的工具调用格式出错，已收下它写好的回复按完成处理；如果回复显示还没做完，用 send 让它接着做';
  const feed = f.feed();
  assert.ok(feed.includes(warning));
  assert.match(feed, /📦 task 已交付，待验收/);
  assert.ok(feed.indexOf(warning) < feed.indexOf('📦 task'));
  assert.ok(feed.includes(response));
  assert.ok(result.stdout.includes(response));
  assert.doesNotMatch(feed, /次重试|❌/);
  assert.equal(f.calls().length, 1);
});

for (const response of ['', ' \n\t']) test(`Antigravity: malformed function call with empty response ${JSON.stringify(response)} retries once`, async (t) => {
  const f = agyFixture(t, 'malformed-empty-then-ok');
  f.env.FAKE_AGY_RESPONSE = response;
  f.env.FAKE_AGY_ERROR = 'malformed FUNCTION CALL: Function call is empty - no input to parse.';
  const result = await f.run(f.start(), 'retry missing report');
  assert.equal(result.code, 0, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.turns.map((turn) => turn.result), ['retryable', 'completed']);
  assert.equal(fs.existsSync(state.turns[0].files.last), false);
  assert.equal(f.calls().length, 2);
  assert.equal(f.calls()[1].thread, f.calls()[0].thread);
  assert.match(f.calls()[1].prompt, /不要重做已经完成的部分/);
  assert.equal((f.feed().match(/第 1\/1 次重试/g) || []).length, 1);
  assert.doesNotMatch(f.feed(), /已收下它写好的回复/);
  assert.match(f.feed(), /📦 task 已交付，待验收（第 2 轮/);
});

test('Antigravity: other fatal result with response still fails and publishes the reply', async (t) => {
  const f = agyFixture(t, 'error-with-response');
  f.env.FAKE_AGY_ERROR = 'unknown error';
  const result = await f.run(f.start(), 'keep failed report');
  assert.equal(result.code, 2, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'failed');
  assert.deepEqual(state.turns.map((turn) => turn.result), ['fatal']);
  assert.equal(state.error, 'unknown error');
  const response = JSON.parse(fs.readFileSync(state.turns[0].files.events, 'utf8').trim().split('\n').at(-1)).result.response;
  assert.equal(fs.readFileSync(state.turns[0].files.last, 'utf8'), response);
  assert.match(f.feed(), /❌ task 失败：unknown error/);
  assert.ok(f.feed().includes(response));
  assert.ok(result.stdout.includes(response));
  assert.doesNotMatch(f.feed(), /已收下它写好的回复|📦|次重试/);
  assert.equal(f.calls().length, 1);
});

test('Antigravity: quota takes precedence over malformed function call with response', async (t) => {
  const f = agyFixture(t, 'error-with-response');
  f.env.FAKE_AGY_STDERR = 'RESOURCE_EXHAUSTED 429. Resets in 79h';
  assert.equal((await f.run(f.start(), 'quota before malformed')).code, 2);
  assert.equal(f.state().turns[0].result, 'fatal');
  assert.match(f.state().error, /^Antigravity 额度用完/);
  assert.match(f.feed(), /假 Antigravity 回复：任务完成/);
  assert.doesNotMatch(f.feed(), /已收下它写好的回复|📦|次重试/);
  assert.equal(f.calls().length, 1);
});

for (const [status, flags, code] of [
  ['timeout', ['--max-min', '0.01'], 4],
  ['stalled', ['--idle-min', '0.01', '--warn-min', '0.005'], 3],
]) test(`Antigravity: watchdog ${status} takes precedence over malformed function call with response`, async (t) => {
  const f = agyFixture(t, 'hang');
  f.env.FAKE_AGY_ERROR = 'Malformed function call: Function call is empty - no input to parse.';
  f.env.FAKE_AGY_RESPONSE = '看门狗停下时的回复\n我自己做的决定：无';
  assert.equal((await f.run(f.start([...flags, '--retries', '0']), 'watchdog before malformed')).code, code);
  const turn = f.state().turns[0];
  assert.equal(turn.result, status);
  assert.equal(turn.error, `${status} (watchdog)`);
  assert.equal(fs.readFileSync(turn.files.last, 'utf8'), f.env.FAKE_AGY_RESPONSE);
  assert.doesNotMatch(f.feed(), /已收下它写好的回复|📦|次重试/);
  assert.equal(f.calls().length, 1);
});

for (const status of ['success', 'CoMpLeTeD', 'ok']) test(`Antigravity: result ${status} succeeds regardless of exit code`, async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_STATUS = status;
  f.env.FAKE_AGY_EXIT = '23';
  assert.equal((await f.run(f.start(), 'result authoritative')).code, 0);
  assert.equal(f.state().turns[0].exit, 23);
});

for (const success of [true, false]) test(`Antigravity: result then hang is cleaned up and stays ${success ? 'completed' : 'fatal'}`, async (t) => {
  const f = agyFixture(t, success ? 'result-hang' : 'fatal');
  f.env.FOREMAN_AGY_RESULT_EXIT_MS = '700';
  if (!success) { f.env.FAKE_AGY_HANG_ERROR = '1'; f.env.FAKE_AGY_ERROR = 'invalid api key'; }
  const begin = Date.now();
  const result = await f.run(f.start(['--idle-min', '0.005', '--max-min', '0.005']), 'result hang');
  assert.equal(result.code, success ? 0 : 2, result.stderr);
  assert.equal(f.state().turns[0].result, success ? 'completed' : 'fatal');
  assert.ok(Date.now() - begin < 10_000);
  assert.equal(alive(f.calls()[0].pid), false);
  assert.equal(f.calls().length, 1);
});

test('Antigravity: missing result retries abnormal exits and preserves conversation', async (t) => {
  const f = agyFixture(t, 'missing-result-then-ok');
  assert.equal((await f.run(f.start(), 'missing result')).code, 0);
  assert.deepEqual(f.state().turns.map((turn) => turn.result), ['retryable', 'completed']);
  assert.match(f.state().turns[0].error, /Antigravity 异常退出（未收到 result，exit 0）：executor exited unexpectedly/);
  assert.equal(f.calls()[1].argv[f.calls()[1].argv.indexOf('--conversation') + 1], f.state().threadId);
  assert.equal(agyModelCalls(f).length, 0);
  assert.match(f.calls()[1].prompt, /不要重做已经完成的部分/);
  const failed = agyFixture(t, 'abnormal');
  failed.env.FAKE_AGY_EXIT = '23';
  assert.equal((await failed.run(failed.start(), 'abnormal')).code, 3);
  assert.equal(failed.calls().length, 2);
});

for (const [error, status] of [['429 service busy', 'retryable'], ['stream disconnected', 'retryable'], ['401 unauthorized rate limit', 'fatal'], ['invalid api key', 'fatal'], ['unknown error', 'fatal'], ['interrupted', 'fatal']]) {
  test(`Antigravity: result error ${error} uses existing error rules`, async (t) => {
    const f = agyFixture(t, status === 'retryable' ? 'retry-then-ok' : 'fatal');
    f.env.FAKE_AGY_ERROR = error;
    assert.equal((await f.run(f.start(), 'error rules')).code, status === 'retryable' ? 0 : 2);
    assert.equal(f.state().turns[0].result, status);
  });
}

test('Antigravity: error without text falls back to result status', async (t) => {
  const f = agyFixture(t, 'fatal');
  f.env.FAKE_AGY_STATUS = 'DENIED';
  assert.equal((await f.run(f.start(), 'status error')).code, 2);
  assert.equal(f.state().error, 'DENIED');
});

for (const mode of ['missing', 'not-executable']) test(`Antigravity: ${mode} binary is a fatal spawn failure`, async (t) => {
  const f = agyFixture(t);
  f.env.AGY_BIN = path.join(f.root, 'agy');
  if (mode === 'not-executable') fs.writeFileSync(f.env.AGY_BIN, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  const result = await f.run(f.start(['--model', 'gemini-3.8-argon-high']), 'missing executable');
  assert.equal(result.code, 2);
  assert.equal(f.state().turns.length, 1);
  assert.equal(f.state().turns[0].result, 'fatal');
  assert.match(f.state().error, /spawn failed:.*agy.*(ENOENT|EACCES)/);
  assert.equal(f.state().pid, null);
});

test('Antigravity: live tool activities and response deltas update intent and Matou', async (t) => {
  const f = agyFixture(t, 'activity');
  f.env.FAKE_AGY_GATE = path.join(f.root, 'gate');
  const running = f.launch(f.start(), 'activity');
  await until(() => fs.existsSync(path.join(f.runs, 'task/state.json')) && f.state().activity === '运行 echo hello');
  const activities = ['跑完 echo hello', '说明：正在', '说明：正在整理数据', '说明：新的一步', '修改 example.txt', '搜索 Argon 使用说明'];
  for (const [i, text] of activities.entries()) {
    fs.writeFileSync(`${f.env.FAKE_AGY_GATE}.${i}`, '');
    await until(() => f.state().activity === text);
    assert.equal(f.agent().detail, text);
  }
  assert.equal(f.state().intent, '新的一步');
  fs.writeFileSync(`${f.env.FAKE_AGY_GATE}.done`, '');
  assert.equal((await running.result).code, 0);
});

test('Antigravity: activity handles mailbox commands, all file tools, reads and Unicode query bounds', () => {
  const source = fs.readFileSync(script, 'utf8');
  const functions = source.slice(source.indexOf('function commandDescription('), source.indexOf('function finalText('));
  const describe = vm.runInNewContext(functions + '\nagyActivity', { path, short: (s, n) => Array.from(String(s ?? '').split(/\r?\n/)[0]).slice(0, n).join('') });
  const tool = (name, parameters, state = 'ACTIVE') => describe({ event: 'step_update', step_update: { step_type: 'tool', tool_info: { name, parameters }, state } });
  assert.equal(tool('run_command', { CommandLine: 'node /tmp/foreman.mjs ask task --no-wait' }), '提问（不阻塞）');
  assert.equal(tool('run_command', { CommandLine: 'node /tmp/foreman.mjs ask task' }), '提问');
  assert.equal(tool('run_command', { CommandLine: 'node /tmp/foreman.mjs inbox task' }), '查看信箱');
  for (const name of ['write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit']) {
    assert.equal(tool(name, { content: 'text', ignoreFile: 7, TargetFile: '/tmp/name.txt', Path: '/tmp/second.txt' }), '修改 name.txt');
  }
  assert.equal(tool('view_file', { AbsolutePath: '/tmp/read.txt' }), '读取 read.txt');
  assert.equal(tool('search_web', { query: '字😀'.repeat(20) }), '搜索 ' + '字😀'.repeat(16));
  assert.equal(tool('other', {}), '调用工具 other');
});

test('Antigravity: watchdog timeout takes precedence over interrupted result without retrying', async (t) => {
  const f = agyFixture(t, 'hang');
  const result = await f.run(f.start(['--max-min', '0.01']), 'timeout interrupted');
  assert.equal(result.code, 4, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'timeout');
  assert.equal(state.exitCode, 4);
  assert.deepEqual(state.turns.map((turn) => turn.result), ['timeout']);
  assert.equal(state.turns[0].error, 'timeout (watchdog)');
  assert.equal(state.turns[0].exit, 1);
  const events = fs.readFileSync(state.turns[0].files.events, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).result.status, 'ERROR');
  assert.equal(events.at(-1).result.error, 'interrupted');
  assert.equal(events.at(-1).result.finished_reason, 'interrupted');
  assert.match(fs.readFileSync(state.turns[0].files.stderr, 'utf8'), /error: interrupted/);
  assert.match(f.feed(), /⏱.*本轮超过 0\.01 分钟，已停下，等待处理/);
  assert.doesNotMatch(f.feed(), /❌|失败：interrupted|次重试/);
  assert.equal(f.calls().length, 1);
  const watching = await f.run(['watch', 'task']);
  assert.equal(watching.code, 4);
  assert.doesNotMatch(watching.stdout, /❌|失败：interrupted/);
});

test('Antigravity: watchdog stall takes precedence over interrupted result and retries to completion', async (t) => {
  const f = agyFixture(t, 'stall-then-ok');
  const result = await f.run(f.start(['--idle-min', '0.01', '--warn-min', '0.005']), 'stall interrupted');
  assert.equal(result.code, 0, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.turns.map((turn) => turn.result), ['stalled', 'completed']);
  assert.equal(state.turns[0].error, 'stalled (watchdog)');
  assert.equal(state.turns[0].exit, 1);
  const events = fs.readFileSync(state.turns[0].files.events, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).result.status, 'ERROR');
  assert.equal(events.at(-1).result.error, 'interrupted');
  assert.equal(events.at(-1).result.finished_reason, 'interrupted');
  assert.match(fs.readFileSync(state.turns[0].files.stderr, 'utf8'), /error: interrupted/);
  assert.match(f.feed(), /卡住；.*第 1\/1 次重试/);
  assert.doesNotMatch(f.feed(), /❌|失败：interrupted/);
  assert.equal(f.calls().length, 2);
  assert.equal(f.calls()[1].thread, f.calls()[0].thread);
});

test('Antigravity: shared watchdog detects stall, retries and completes', async (t) => {
  const f = agyFixture(t, 'stall-then-ok');
  assert.equal((await f.run(f.start(['--idle-min', '0.01', '--warn-min', '0.005']), 'stall')).code, 0);
  assert.deepEqual(f.state().turns.map((turn) => turn.result), ['stalled', 'completed']);
  assert.match(f.feed(), /没有动静/);
});

test('Antigravity: blocking ask survives idle limit, answer/note/inbox resume the same task', async (t) => {
  const f = agyFixture(t, 'ask-protocol');
  assert.equal((await f.run(f.start(), 'ask')).code, 7);
  await until(() => f.state().waitingQuestions?.length === 1 && f.agent().state === 'waiting');
  await sleep(3500);
  assert.equal(f.state().turns.length, 1);
  assert.equal((await f.run(['note', 'task'], '整理结果保留原顺序')).code, 0);
  assert.equal((await f.run(['answer', 'task', '1'], '选择 A')).code, 0);
  const watching = await f.run(['watch', 'task']);
  assert.equal(watching.code, 0, watching.stderr);
  assert.match(watching.stdout, /--- Antigravity 回复 ---/);
  assert.equal(fs.readFileSync(path.join(f.root, 'fake/answer.txt'), 'utf8'), '选择 A');
  assert.match(fs.readFileSync(path.join(f.root, 'fake/inbox.txt'), 'utf8'), /整理结果保留原顺序/);
});

test('Antigravity: nonblocking question and timeout events use the display name', async (t) => {
  const f = agyFixture(t, 'hang');
  assert.equal((await f.run(f.start(['--no-watch']), 'questions')).code, 0);
  assert.equal((await f.run(['ask', 'task', '--no-wait'], '继续吗')).code, 0);
  await until(() => fs.existsSync(path.join(f.runs, 'task/feed.log')) && /不阻塞，Antigravity/.test(f.feed()));
  await f.run(['ask', 'task', '--wait-min', '0.005'], '等不到回答');
  await until(() => /Antigravity 按约定处理/.test(f.feed()));
});

test('Antigravity: shared out-of-scope report detects external git changes', async (t) => {
  const f = agyFixture(t, 'scope-change');
  assert.equal(spawnSync('git', ['init', f.root]).status, 0);
  const sub = path.join(fs.realpathSync(f.root), 'sub');
  fs.mkdirSync(sub);
  fs.mkdirSync(path.join(f.root, 'outside'));
  fs.writeFileSync(path.join(f.root, '.gitignore'), '/fake/\n/runs/\n/agents/\n');
  f.env.FAKE_SCOPE_ROOT = f.root;
  assert.equal((await f.run(f.start(['--cd', sub]), 'scope')).code, 0);
  assert.match(f.feed(), /outside\/turn-1\.txt/);
  assert.doesNotMatch(f.feed(), /inside-1\.txt/);
});

test('Antigravity: nettop samples the executor tree and stop cleans its worker', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = agyFixture(t, 'network');
  f.env.FOREMAN_NETTOP = path.join(repo, 'tests/fixtures/fake-nettop.mjs');
  f.env.FAKE_NETTOP_MODE = 'grow';
  f.env.PATH = `${path.join(repo, 'tests/fixtures')}:${process.env.PATH}`;
  assert.equal((await f.run(f.start(['--no-watch', '--idle-min', '0.12', '--warn-min', '0.1', '--retries', '0']), 'network')).code, 0);
  await until(() => f.state().activity?.startsWith('生成中'));
  const worker = Number(fs.readFileSync(path.join(f.root, 'fake/worker.pid'), 'utf8'));
  const samples = fs.readFileSync(path.join(f.root, 'fake/nettop-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(samples.some(({ args }) => args.includes(String(worker))));
  assert.equal((await f.run(['stop', 'task'])).code, 0);
  assert.equal(alive(worker), false);
});

test('Antigravity: stderr quota takes precedence over watchdog retry without a result', async (t) => {
  const f = agyFixture(t, 'hang');
  f.env.FAKE_AGY_SILENT_SIGTERM = '1';
  f.env.FAKE_AGY_STDERR = 'RESOURCE_EXHAUSTED 429. Resets in 79h';
  const result = await f.run(f.start(['--idle-min', '0.01', '--warn-min', '0.005']), 'quota stderr');
  assert.equal(result.code, 2);
  assert.equal(f.calls().length, 1);
  assert.equal(f.state().turns[0].result, 'fatal');
  assert.match(f.state().error, /^Antigravity 额度用完（gemini-pro-orchestrator）：RESOURCE_EXHAUSTED 429. Resets in 79h/);
  assert.doesNotMatch(fs.readFileSync(f.state().turns[0].files.events, 'utf8'), /"event":"result"/);
  assert.doesNotMatch(f.feed(), /次重试/);
});

test('Antigravity: stderr quota takes precedence over watchdog and interrupted result', async (t) => {
  const f = agyFixture(t, 'hang');
  f.env.FAKE_AGY_STDERR = 'RESOURCE_EXHAUSTED 429. Resets in 79h';
  const result = await f.run(f.start(['--idle-min', '0.01', '--warn-min', '0.005']), 'quota with interrupted');
  assert.equal(result.code, 2, result.stderr);
  const state = f.state();
  assert.equal(state.status, 'failed');
  assert.equal(state.turns[0].result, 'fatal');
  assert.equal(state.turns[0].exit, 1);
  const events = fs.readFileSync(state.turns[0].files.events, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).result.error, 'interrupted');
  assert.match(state.error, /^Antigravity 额度用完（gemini-pro-orchestrator）：/);
  assert.match(state.error, /RESOURCE_EXHAUSTED 429\. Resets in 79h/);
  assert.match(f.feed(), /没有动静.*已结束本轮/);
  assert.doesNotMatch(f.feed(), /次重试/);
  assert.equal(f.calls().length, 1);
});


test('Antigravity: SUCCESS result completes despite RESOURCE_EXHAUSTED in stderr', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_STATUS = 'SUCCESS';
  f.env.FAKE_AGY_STDERR = 'Warning: RESOURCE_EXHAUSTED in diagnostic log';
  const result = await f.run(f.start(), 'successful result with quota log');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().status, 'completed');
  assert.equal(f.state().turns[0].result, 'completed');
  assert.equal(f.state().error, null);
  assert.equal(f.calls().length, 1);
  assert.equal(f.agent().state, 'completed');
  assert.doesNotMatch(f.feed(), /Antigravity 额度用完|次重试/);
});


test('Antigravity: Hydrogen keyword defaults to high and selects newest matching version despite Argon and other efforts', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = 'gemini-4-argon-high\ngemini-4-hydrogen-high\ngemini-4.10-hydrogen-high\ngemini-4.9-hydrogen-high\ngemini-99-hydrogen-xhigh\ngemini-100-argon-high';
  const result = await f.run(f.start(['--model', 'hydrogen']), 'latest Hydrogen');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gemini-4.10-hydrogen-high');
  assert.match(f.feed(), /hydrogen → gemini-4.10-hydrogen-high（推理档位 high）/);
});

test('Antigravity: explicit Hydrogen xhigh resolves the matching model', async (t) => {
  const f = agyFixture(t);
  const result = await f.run(f.start(['--model', 'hydrogen', '--effort', 'xhigh']), 'explicit xhigh');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.effort, 'xhigh');
  assert.equal(f.state().options.model, 'gemini-4-hydrogen-xhigh');
  assert.match(f.feed(), /hydrogen → gemini-4-hydrogen-xhigh（推理档位 xhigh）/);
});

for (const effort of ['low', 'medium', 'high', 'xhigh']) test(`Antigravity: Hydrogen keyword matches exact effort ${effort}`, async (t) => {
  const f = agyFixture(t);
  const result = await f.run(f.start(['--model', 'HyDrOgEn', '--effort', effort]), 'Hydrogen effort');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, `gemini-4-hydrogen-${effort}`);
});

test('Antigravity: send effort requires a recognizable Gemini series or an explicit model', async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(['--model', 'claude-opus-5-5-high']), 'explicit')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const result = await f.run(['send', 'task', '--effort', 'high'], 'change effort');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /claude-opus-5-5-high 没有可单独指定的推理档位；要指定档位请同时写 --model hydrogen、argon 或 carbon/);
  assert.equal(agyModelCalls(f).length, 0);
  assert.equal(f.calls().length, 1);
  assert.equal((await f.run(['send', 'task', '--effort', 'high', '--model', 'argon'], 'explicit family')).code, 0);
  assert.equal(f.state().options.model, 'gemini-4-argon-high');
});

test('Antigravity: quota from models fails without launching or retrying', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS_MODE = 'fail';
  f.env.FAKE_AGY_STDERR = 'RESOURCE_EXHAUSTED quota';
  const result = await f.run(f.start(['--model', 'hydrogen']), 'catalog quota');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Antigravity 额度用完：RESOURCE_EXHAUSTED quota/);
  assert.equal(agyModelCalls(f).length, 1);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});


test('Antigravity: Carbon keyword selects newest matching high version', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = 'gemini-4-carbon-high\ngemini-4.9-carbon-high\ngemini-4.10-carbon-high\ngemini-99-carbon-low\ngemini-pro-orchestrator';
  const result = await f.run(f.start(['--model', 'CaRbOn', '--effort', 'high']), 'Carbon');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.state().options.model, 'gemini-4.10-carbon-high');
  assert.match(f.feed(), /Antigravity · gemini-4.10-carbon-high · high/);
  assert.equal(f.agent().label, 'Antigravity：task（gemini-4.10-carbon-high · 高档推理）');
  assert.match((await f.run(['status', 'task'])).stdout, /"effort": "high"/);
});

test('Antigravity: missing Carbon effort fails without fallback', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = 'gemini-4-carbon-low\ngemini-pro-orchestrator';
  const result = await f.run(f.start(['--model', 'carbon', '--effort', 'high']), 'missing Carbon');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /没有可用的 Carbon 模型（推理档位 high）/);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});

for (const [args, model] of [
  [['--effort', 'xhigh'], 'gemini-pro-orchestrator'],
  [['--model', 'gemini-4-hydrogen-high', '--effort', 'low'], 'gemini-4-hydrogen-high'],
]) test(`Antigravity: start rejects effort with fixed model ${model}`, async (t) => {
  const f = agyFixture(t);
  const result = await f.run(f.start(args), 'invalid effort');
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(`${model} 没有可单独指定的推理档位；要指定档位请同时写 --model hydrogen、argon 或 carbon`));
  assert.equal(agyModelCalls(f).length, 0);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});

for (const args of [
  ['--effort', 'high'],
  ['--model', 'gemini-4-hydrogen-high', '--effort', 'low'],
]) test(`Antigravity: Orchestrator send rejects non-series effort ${args.join(' ')}`, async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(), 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const result = await f.run(['send', 'task', ...args], 'invalid effort');
  const model = args.includes('--model') ? args[1] : 'gemini-pro-orchestrator';
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(`${model} 没有可单独指定的推理档位；要指定档位请同时写 --model hydrogen、argon 或 carbon`));
  assert.equal(f.calls().length, 1);
  assert.equal(agyModelCalls(f).length, 0);
  assert.equal(f.state().options.model, 'gemini-pro-orchestrator');
});

test('Antigravity: Hydrogen send effort xhigh re-resolves and displays model suffix', async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(['--model', 'hydrogen']), 'initial')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  assert.equal((await f.run(['send', 'task', '--effort', 'xhigh'], 'change effort')).code, 0);
  assert.equal(f.state().options.model, 'gemini-4-hydrogen-xhigh');
  assert.equal(agyModelCalls(f).length, 2);
  assert.match(f.feed(), /Antigravity · gemini-4-hydrogen-xhigh · xhigh/);
  assert.equal(f.agent().label, 'Antigravity：task（gemini-4-hydrogen-xhigh · 超高档推理）');
  assert.match((await f.run(['status', 'task'])).stdout, /"effort": "xhigh"/);
});

test('Antigravity: full model suffix determines displayed effort instead of internal default', async (t) => {
  const f = agyFixture(t);
  assert.equal((await f.run(f.start(['--model', 'gemini-4-carbon-low']), 'explicit low')).code, 0);
  assert.equal(f.state().options.effort, 'high');
  assert.match(f.feed(), /Antigravity · gemini-4-carbon-low · low/);
  assert.equal(f.agent().label, 'Antigravity：task（gemini-4-carbon-low · 低档推理）');
  assert.match((await f.run(['status', 'task'])).stdout, /"effort": "low"/);
});

for (const model of [undefined, 'connection-timeout-model']) test(`Antigravity: invalid model ${model ?? 'default'} is fatal without retry and preserves agy error`, async (t) => {
  const f = agyFixture(t, 'invalid-model');
  const result = await f.run(f.start(model ? ['--model', model] : []), 'invalid model');
  assert.equal(result.code, 2);
  assert.equal(f.calls().length, 1);
  assert.equal(agyModelCalls(f).length, 0);
  assert.equal(f.state().turns[0].result, 'fatal');
  const expected = JSON.parse(fs.readFileSync(f.state().turns[0].files.events, 'utf8').trim()).result.error;
  assert.equal(f.state().error, expected);
  assert.match(fs.readFileSync(f.state().turns[0].files.stderr, 'utf8'), /error: invalid model selection/);
  assert.equal(f.state().turns[0].exit, 1);
  assert.doesNotMatch(f.feed(), /次重试/);
});

// Crash safety: real permissions, real supervisor death, and deterministic I/O faults.
for (const recovery of ['during supervision', 'during finalization']) {
  test(`crash safety: read-only state and feed recover ${recovery}`, { skip: process.getuid?.() === 0 }, async (t) => {
    const f = fixture(t, 'storage-recovery');
    f.env.FAKE_COMPLETE_FILE = path.join(f.root, 'complete');
    assert.equal((await f.run(f.start(['--no-watch', '--idle-min', '0.5']), 'storage test')).code, 0);
    await until(() => f.state().threadId && f.state().pid);
    const dir = path.join(f.runs, 'task');
    const feed = path.join(dir, 'feed.log');
    const supervisor = f.state().supervisorPid;
    fs.writeFileSync(path.join(dir, 'turn-1.last.txt'), '');
    const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    fs.chmodSync(feed, 0o400);
    fs.chmodSync(dir, 0o500);
    try {
      // The supervisor may already have opened state.json.tmp. Probe a fresh name.
      assert.throws(() => fs.writeFileSync(path.join(dir, 'permission-probe.tmp'), ''), { code: 'EACCES' });
      assert.throws(() => fs.appendFileSync(feed, ''), { code: 'EACCES' });
      await sleep(1200); // Several event, poll and mailbox saves must all survive.
      assert.equal(alive(supervisor), true);
      assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
      if (recovery === 'during finalization') {
        fs.writeFileSync(f.env.FAKE_COMPLETE_FILE, 'done');
        await until(() => fs.readFileSync(path.join(dir, 'supervisor.log'), 'utf8').includes('ended: completed'));
        await sleep(200);
        assert.equal(alive(supervisor), true, 'supervisor should be retrying final persistence');
      }
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.chmodSync(feed, 0o600);
    }
    await until(() => f.feed().includes('状态已补写'));
    if (recovery === 'during supervision') {
      assert.equal(f.state().status, 'running');
      assert.notEqual(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before);
      fs.writeFileSync(f.env.FAKE_COMPLETE_FILE, 'done');
    }
    const result = await f.run(['watch', 'task']);
    assert.equal(result.code, 0, result.stderr);
    await until(() => !alive(supervisor));
    const state = f.state();
    assert.equal(state.status, 'completed');
    assert.equal(state.exitCode, 0);
    assert.ok(state.endedAt);
    assert.equal(state.turns[0].result, 'completed');
    assert.equal((f.feed().match(/状态写不进磁盘（EACCES）/g) || []).length, 1);
    assert.equal((f.feed().match(/状态已补写/g) || []).length, 1);
    assert.equal((f.feed().match(/📦 task 已交付，待验收/g) || []).length, 1);
    assert.doesNotMatch(JSON.stringify(state), /EACCES|feedCode|noticeAt/);
  });
}

for (const [operation, code] of [['writeFileSync', 'ENOSPC'], ['renameSync', 'EACCES']]) {
  test(`crash safety: ${operation} ${code} never throws and warnings are throttled`, () => {
    const source = fs.readFileSync(script, 'utf8');
    const persistence = source.slice(source.indexOf('const persistenceErrors'), source.indexOf('function registerCrashHandlers'));
    const feedSource = source.slice(source.indexOf('function appendFeed'), source.indexOf('function activity'));
    let failed = true, time = 1000, payload;
    const lines = [];
    const fault = () => { if (failed) throw Object.assign(new Error('storage failed'), { code }); };
    const api = vm.runInNewContext(`${persistence}\n${feedSource}\n({ saveState, feed })`, {
      Date: { now: () => time }, clock: () => 'clock', publishAgentStatus: true,
      writeAgentStatus: () => {}, statePath: () => '/state', feedPath: () => '/feed',
      fs: {
        writeFileSync: (_, text) => { if (operation === 'writeFileSync') fault(); payload = JSON.parse(text); },
        renameSync: () => { if (operation === 'renameSync') fault(); },
        appendFileSync: (_, text) => lines.push(text),
      },
    });
    const state = { task: 'task', activity: 'initial' };
    for (let i = 0; i < 20; i++) assert.equal(api.saveState(state), false);
    assert.equal(lines.length, 1);
    time += 5 * 60_000;
    assert.equal(api.saveState(state), false);
    assert.equal(lines.length, 2);
    failed = false;
    state.activity = 'latest in memory';
    assert.equal(api.saveState(state), true);
    assert.equal(payload.activity, 'latest in memory');
    assert.equal(lines.filter((line) => line.includes('状态已补写')).length, 1);
    api.saveState(state);
    assert.equal(lines.length, 3);
  });
}

test('crash safety: feed-only failure is silent and reported once on the next save', () => {
  const source = fs.readFileSync(script, 'utf8');
  const persistence = source.slice(source.indexOf('const persistenceErrors'), source.indexOf('function registerCrashHandlers'));
  const feedSource = source.slice(source.indexOf('function appendFeed'), source.indexOf('function activity'));
  let failed = true;
  const lines = [];
  const api = vm.runInNewContext(`${persistence}\n${feedSource}\n({ saveState, feed })`, {
    Date, clock: () => 'clock', publishAgentStatus: false,
    statePath: () => '/state', feedPath: () => '/feed',
    fs: { writeFileSync() {}, renameSync() {}, appendFileSync: (_, text) => {
      if (failed) throw Object.assign(new Error('feed full'), { code: 'ENOSPC' });
      lines.push(text);
    } },
  });
  const state = { task: 'task' };
  assert.equal(api.feed(state, 'lost event'), false);
  for (let i = 0; i < 10; i++) assert.equal(api.saveState(state), true);
  failed = false;
  api.saveState(state);
  api.saveState(state);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /状态写不进磁盘（ENOSPC）/);
  assert.match(lines[1], /状态已补写/);
});

for (const command of ['status', 'watch', 'send', 'resume', 'stop']) {
  test(`crash safety: ${command} heals a SIGKILLed task and preserves command behavior`, async (t) => {
    const f = agentStatusFixture(t, 'delayed-ok');
    assert.equal((await f.run(f.start(['--no-watch']), 'kill test')).code, 0);
    await until(() => f.state().threadId && f.state().pid);
    const state = f.state();
    process.kill(state.supervisorPid, 'SIGKILL');
    await until(() => !alive(state.supervisorPid));
    await until(() => !alive(state.pid));
    assert.equal(f.state().status, 'running');
    const result = await f.run([command, 'task'], 'continue after crash');
    assert.equal(result.code, command === 'watch' ? 6 : 0, result.stderr);
    if (command === 'status' || command === 'watch') {
      assert.equal(f.state().status, 'failed');
      assert.equal(f.state().error, '监工进程意外退出（未留下结束状态）');
      assert.ok(f.state().endedAt);
      assert.equal(f.agent().state, 'error');
      if (command === 'watch') assert.match(result.stdout, /监督进程意外退出/);
      else {
        assert.match(result.stdout, /"status": "failed"/);
        assert.match(result.stdout, /监工进程意外退出（未留下结束状态）/);
      }
      const stateFile = path.join(f.runs, 'task/state.json');
      const before = fs.statSync(stateFile).mtimeMs;
      assert.equal((await f.run(['status', 'task'])).code, 0);
      assert.equal(fs.statSync(stateFile).mtimeMs, before, 'healed task must not be rewritten');
      const watch = await f.run(['watch', 'task']);
      assert.equal(watch.code, 6);
      assert.match(watch.stdout, /监督进程意外退出/);
      assert.equal((await f.run(['send', 'task'], 'resume healed task')).code, 0);
    }
    assert.equal(f.state().status, command === 'stop' ? 'stopped' : 'completed');
    assert.equal(f.agent().state, command === 'stop' ? 'stopped' : 'completed');
  });
}

test('crash safety: heal includes waiting-retry but leaves a live child or supervisor alone', async (t) => {
  const f = fixture(t, 'ok');
  assert.equal((await f.run(f.start(), 'seed')).code, 0);
  await until(() => !alive(f.state().supervisorPid));
  const file = path.join(f.runs, 'task/state.json');
  for (const [status, supervisorPid, pid, expected] of [
    ['running', process.pid, null, 'running'], ['running', null, process.pid, 'running'],
    ['waiting-retry', process.pid, null, 'waiting-retry'], ['waiting-retry', null, null, 'failed'],
    ['completed', null, null, 'completed'],
  ]) {
    const state = { ...f.state(), status, supervisorPid, pid, error: null };
    fs.writeFileSync(file, JSON.stringify(state));
    assert.equal((await f.run(['status', 'task'])).code, 0);
    assert.equal(f.state().status, expected);
    if (expected === 'failed') assert.equal(f.state().error, '监工进程意外退出（未留下结束状态）');
  }
});

for (const mode of ['uncaughtException', 'unhandledRejection', 'main-rejection']) {
  test(`crash safety: real supervisor ${mode} publishes failure and exits 1`, async (t) => {
    const f = agentStatusFixture(t, 'delayed-ok');
    f.env.FAKE_CRASH_MODE = mode;
    f.env.NODE_OPTIONS = `${f.env.NODE_OPTIONS || ''} --import=${path.join(repo, 'tests/fixtures/crash-injection.mjs')}`;
    const result = await f.run(f.start(), 'injected crash');
    assert.equal(result.code, 1, result.stderr);
    const state = f.state();
    assert.equal(state.status, 'failed');
    assert.equal(state.exitCode, 1);
    assert.equal(state.error, '注'.repeat(200));
    assert.ok(state.endedAt);
    await until(() => !alive(state.supervisorPid));
    assert.equal(f.agent().state, 'error');
    const log = fs.readFileSync(path.join(f.runs, 'task/supervisor.log'), 'utf8');
    assert.equal(log.split('\n').filter((line) => line.startsWith('[foreman] 未捕获异常，任务停下：')).length, 1);
    assert.doesNotMatch(log, /second line must not persist/);
  });
}

test('crash safety: fatal handler still writes host status when state persistence throws', () => {
  const source = fs.readFileSync(script, 'utf8');
  const helper = source.slice(source.indexOf('function registerCrashHandlers'), source.indexOf('function pidAlive'));
  const handlers = new Map(), lines = [];
  let host, exit;
  const register = vm.runInNewContext(`let crashHandler;\n${helper}\nregisterCrashHandlers`, {
    now: () => 'ended', saveState: () => { throw new Error('disk full'); },
    writeAgentStatus: (state) => { host = { ...state }; },
    process: { on: (name, handler) => handlers.set(name, handler), exit: (code) => { exit = code; } },
    console: { error: (line) => lines.push(line) },
  });
  const state = { status: 'running' };
  register(state);
  assert.equal(handlers.size, 2);
  handlers.get('uncaughtException')(new Error('first line\nsecond line'));
  assert.equal(host.status, 'failed');
  assert.equal(host.error, 'first line');
  assert.equal(host.endedAt, 'ended');
  assert.equal(exit, 1);
  assert.equal(lines[0], '[foreman] 未捕获异常，任务停下：first line');
});

for (const failure of ['state', 'feed', 'both', 'recover']) {
  test(`crash safety: final persistence retries are bounded (${failure})`, async () => {
    const source = fs.readFileSync(script, 'utf8');
    const finishSource = source.slice(source.indexOf('async function finish'), source.indexOf('// Mailbox layout'));
    let saves = 0, appends = 0;
    const sleeps = [], errors = [];
    const finish = vm.runInNewContext(`${finishSource}\nfinish`, {
      now: () => 'ended', finalText: () => 'final', publishAgentStatus: true, writeAgentStatus() {},
      appendFeed: () => { appends++; return failure === 'state' || (failure === 'recover' && saves >= 3); },
      saveState: () => { saves++; return failure === 'feed' || (failure === 'recover' && saves >= 3); },
      sleep: async (ms) => sleeps.push(ms), persistenceError: () => ({ code: 'ENOSPC' }),
      console: { error: (line) => errors.push(line), log() {} },
    });
    const state = { task: 'task', turns: [] };
    assert.equal(await finish(state, 'failed', 3, 'original error'), failure === 'recover' ? 3 : 1);
    assert.equal(state.error, 'original error');
    assert.equal(state.endedAt, 'ended');
    assert.equal(sleeps.length, failure === 'recover' ? 3 : 12);
    assert.ok(sleeps.every((ms) => ms === 5000));
    assert.equal(saves, sleeps.length + 1);
    assert.equal(appends, failure === 'state' ? 1 : sleeps.length + 1);
    assert.equal(errors.length, failure === 'recover' ? 0 : 1);
  });
}

test('guide subcommand prints skill docs on demand and rejects unknown topics', async (t) => {
  const f = fixture(t);
  const main = await f.run(['guide']);
  assert.equal(main.code, 0, main.stderr);
  assert.match(main.stdout, /name:\s*agent-foreman/);
  assert.match(main.stdout, /mt-foreman/);
  const brief = await f.run(['guide', 'brief']);
  assert.equal(brief.code, 0, brief.stderr);
  assert.match(brief.stdout, /保留五个栏名/);
  const briefFile = path.join(f.root, 'brief-template.md');
  fs.writeFileSync(briefFile, '## 唯一目标');
  assert.equal((await f.run(['guide','brief'])).stdout, '## 唯一目标');
  fs.unlinkSync(briefFile);
  assert.equal((await f.run(['guide','brief'])).stdout, brief.stdout);
  const ref = await f.run(['guide', 'reference']);
  assert.equal(ref.code, 0, ref.stderr);
  assert.match(ref.stdout, /# 派活协作参考/);
  const invalid = await f.run(['guide', 'unknown-topic']);
  assert.equal(invalid.code, 1);
});

test('recursion guard blocks worker dispatch except Codex -> DSH depth-1 subtask', async (t) => {
  const f1 = fixture(t, 'ok');
  f1.env.MATOU_FOREMAN_DEPTH = '1';
  f1.env.MATOU_FOREMAN_PARENT_AGENT = 'codex';
  const blockedCodex = await f1.run(f1.start(), 'nested codex');
  assert.equal(blockedCodex.code, 1);
  assert.match(blockedCodex.stderr, /禁止再次派活/);

  const f2 = fixture(t, 'ok');
  f2.env.MATOU_FOREMAN_DEPTH = '2';
  f2.env.MATOU_FOREMAN_PARENT_AGENT = 'codex';
  const blockedDeepDsh = await f2.run(f2.start(['--agent', 'dsh']), 'nested dsh depth 2');
  assert.equal(blockedDeepDsh.code, 1);
  assert.match(blockedDeepDsh.stderr, /禁止再次派活/);
});

test('MATOU_FOREMAN_ROLES_FILE drives roles/guide output, disabled agent block, and sub-dispatch guard', async (t) => {
  const f = fixture(t, 'ok');
  const rolesFile = path.join(f.root, 'dispatch-roles.json');
  fs.writeFileSync(rolesFile, JSON.stringify({
    version: 1,
    allowSubDispatch: false,
    agents: [
      { id: 'codex', enabled: true, mode: 'auto', model: 'sol', effort: 'high', speed: 'ultrafast', role: '主力写码' },
      { id: 'dsh', enabled: false, mode: 'auto', model: 'deepseek-flash', effort: 'high', role: '前端设计' },
      { id: 'agy', enabled: true, mode: 'explicit', model: 'hydrogen', effort: 'xhigh', role: '架构咨询' },
    ],
  }));
  f.env.MATOU_FOREMAN_ROLES_FILE = rolesFile;

  const rolesOut = await f.run(['roles']);
  assert.equal(rolesOut.code, 0, rolesOut.stderr);
  assert.match(rolesOut.stdout, /速度: 超快/);
  assert.match(rolesOut.stdout, /已停用（禁止派活）.*DSH/);
  assert.match(rolesOut.stdout, /已关闭（所有执行者禁止二次转包/);

  const guideOut = await f.run(['guide']);
  assert.equal(guideOut.code, 0, guideOut.stderr);
  assert.match(guideOut.stdout, /用户自定义 Agent 生态位与默认配置/);
  assert.match(guideOut.stdout, /架构咨询/);

  const disabledStart = await f.run(f.start(['--agent', 'dsh']), 'should block disabled dsh');
  assert.equal(disabledStart.code, 1);
  assert.match(disabledStart.stderr, /已.*停用，禁止派活/);

  // Enable DSH as auto, keep allowSubDispatch=false -> depth=1 codex->dsh must still be blocked
  fs.writeFileSync(rolesFile, JSON.stringify({
    version: 1,
    allowSubDispatch: false,
    agents: [
      { id: 'codex', enabled: true, mode: 'auto', model: 'sol', effort: 'high', speed: 'default', role: '主力' },
      { id: 'dsh', enabled: true, mode: 'auto', model: 'deepseek-flash', effort: 'high', role: '前端' },
    ],
  }));
  f.env.MATOU_FOREMAN_DEPTH = '1';
  f.env.MATOU_FOREMAN_PARENT_AGENT = 'codex';
  const blockedSub = await f.run(f.start(['--agent', 'dsh']), 'blocked by allowSubDispatch=false');
  assert.equal(blockedSub.code, 1);
  assert.match(blockedSub.stderr, /禁止再次派活/);
});

function writeMatouRoles(f, settings) {
  f.env.MATOU_FOREMAN_ROLES_FILE = path.join(f.root, 'dispatch-roles.json');
  fs.writeFileSync(f.env.MATOU_FOREMAN_ROLES_FILE, JSON.stringify({ version: 1, ...settings }));
}

test('Matou defaults select the configured Agent and supervise its actual CLI invocation', async (t) => {
  const f = fixture(t, 'ok');
  writeForemanConfig(f, { agent: 'codex', model: 'best', effort: 'medium', idleMin: 11, maxMin: 50, askWaitMin: 9, retries: 3 });
  writeMatouRoles(f, {
    defaultAgent: 'dsh', idleMin: 1.5, maxMin: 30, askWaitMin: 5, retries: 0,
    allowSubDispatch: false,
    agents: [{ id: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, { id: 'dsh', model: 'pro', effort: 'max', mode: 'explicit' }],
  });
  const config = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(config.matouRolesPath, f.env.MATOU_FOREMAN_ROLES_FILE);
  assert.deepEqual(config.defaults, {
    ...builtinForemanDefaults, agent: 'dsh', model: 'pro', effort: 'max',
    idleMin: 1.5, maxMin: 30, askWaitMin: 5, retries: 0, allowSubDispatch: false,
  });
  for (const cmd of ['roles', 'guide']) {
    assert.match((await f.run([cmd])).stdout, /\*\*DSH\*\*（默认兜底主力/);
  }

  const started = await f.run(['start', 'task', '--cd', f.root], 'uses saved settings');
  assert.equal(started.code, 0, started.stderr);
  const { idleMin, maxMin, askWaitMin, retries } = f.state().options;
  assert.deepEqual({ idleMin, maxMin, askWaitMin, retries }, { idleMin: 1.5, maxMin: 30, askWaitMin: 5, retries: 0 });
  assert.equal(f.state().agent, 'dsh');
  assert.match(f.calls()[0].patch, /model: "deepseek-v4-pro"/);
  assert.match(f.calls()[0].patch, /reasoningEffort: "max"/);
  assert.match(f.calls()[0].prompt, /最长 5 分钟/);

  const overridden = await f.run(['start', 'cli', '--cd', f.root, '--agent', 'codex',
    '--model', 'gpt-6.1-terra', '--effort', 'xhigh', '--idle-min', '2', '--max-min', '40',
    '--ask-wait-min', '6', '--retries', '2'], 'uses CLI overrides');
  assert.equal(overridden.code, 0, overridden.stderr);
  const state = f.state('cli');
  assert.equal(state.agent, 'codex');
  for (const [key, value] of Object.entries({ model: 'gpt-6.1-terra', effort: 'xhigh', idleMin: 2, maxMin: 40, askWaitMin: 6, retries: 2 })) {
    assert.equal(state.options[key], value, key);
  }
  assert.ok(f.calls()[1].argv.includes('model_reasoning_effort="xhigh"'));
});

test('Matou legacy and invalid settings fall back field by field', async (t) => {
  const f = fixture(t);
  const agents = [{ id: 'agy' }, { id: 'codex', enabled: false }, { id: 'dsh' }];
  const configFile = writeForemanConfig(f, { agent: 'agy', idleMin: 1.25, maxMin: 55, askWaitMin: 7, retries: 4 });
  const defaults = async () => JSON.parse((await f.run(['config'])).stdout).defaults;
  writeMatouRoles(f, { agents });
  const legacy = await defaults();
  assert.deepEqual([legacy.agent, legacy.idleMin, legacy.maxMin, legacy.askWaitMin, legacy.retries], ['agy', 1.25, 55, 7, 4]);

  for (const invalidDefault of ['codex', 'unknown']) {
    writeMatouRoles(f, { agents, defaultAgent: invalidDefault, idleMin: 601, maxMin: '60', askWaitMin: 0, retries: 1.5 });
    const invalid = await defaults();
    assert.deepEqual([invalid.agent, invalid.idleMin, invalid.maxMin, invalid.askWaitMin, invalid.retries], ['dsh', 1.25, 55, 7, 4]);
  }

  fs.unlinkSync(configFile);
  writeMatouRoles(f, { agents });
  const builtins = await defaults();
  assert.deepEqual([builtins.agent, builtins.idleMin, builtins.maxMin, builtins.askWaitMin, builtins.retries], ['dsh', 10, 45, 10, 3]);
});

test('Matou Codex speed resolves once by the same precedence in CLI arguments and the HUD', async (t) => {
  const f = fixture(t, 'ok');
  f.env.MATOU_AGENT_STATUS_DIR = path.join(f.root, 'agents');
  fs.mkdirSync(f.env.MATOU_AGENT_STATUS_DIR);
  const cases = [
    { role: 'default', env: ' priority ', expected: 'priority', label: ' · 优先' },
    { role: 'fast', env: 'ultrafast', expected: 'ultrafast', label: ' · 超快' },
    { role: 'fast', env: ' default ', expected: 'fast', label: ' · 快速' },
    { role: 'ultrafast', env: '  ', expected: 'ultrafast', label: ' · 超快' },
    { role: 'fast', env: 'priority', cli: 'default', expected: 'default', label: ' · 普通' },
    { role: 'fast', env: 'priority', cli: 'flex', expected: 'flex', label: ' · 弹性' },
  ];
  for (const [index, { role, env, cli, expected, label }] of cases.entries()) {
    const task = `speed-${index}`;
    f.env.CODEX_SERVICE_TIER = env;
    writeMatouRoles(f, { agents: [{ id: 'codex', model: 'gpt-6.1-terra', effort: 'medium', speed: role }] });
    const result = await f.run(['start', task, '--cd', f.root, ...(cli ? ['--speed', cli] : [])], 'check speed');
    assert.equal(result.code, 0, result.stderr);
    assert.ok(f.calls()[index].argv.includes(`service_tier="${expected}"`));
    const status = JSON.parse(fs.readFileSync(path.join(f.env.MATOU_AGENT_STATUS_DIR, `codex-${task}.json`), 'utf8'));
    assert.equal(status.label, `Codex：${task}（gpt-6.1-terra · 中档推理${label}）`);
  }
  for (const args of [['start', 'invalid', '--cd', f.root], ['send', 'speed-0'], ['resume', 'speed-0']]) {
    const invalid = await f.run([...args, '--speed', 'invalid'], 'invalid speed');
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Usage:/);
  }
  assert.equal(f.calls().length, cases.length);
});

test('Matou send and resume refresh supervision, speed and DSH delegation while keeping the current Agent and model', async (t) => {
  const f = fixture(t, 'ok');
  const agents = [{ id: 'codex', model: 'gpt-6.1-terra', effort: 'high', speed: 'fast' }, { id: 'dsh', mode: 'auto' }];
  writeMatouRoles(f, { agents });
  const started = await f.run(['start', 'task', '--cd', f.root], 'start');
  assert.equal(started.code, 0, started.stderr);
  assert.match(f.calls()[0].prompt, /交给 DSH 子代理/);
  await until(() => !alive(f.state().supervisorPid));

  agents[0] = { ...agents[0], model: 'gpt-6.1-sol', effort: 'medium', speed: 'ultrafast' };
  writeMatouRoles(f, { agents, defaultAgent: 'dsh', allowSubDispatch: false, idleMin: 14, maxMin: 65, askWaitMin: 12, retries: 0 });
  const sent = await f.run(['send', 'task', '--max-min', '17'], 'continue');
  assert.equal(sent.code, 0, sent.stderr);
  const afterSend = f.state();
  assert.equal(afterSend.agent, 'codex');
  for (const [key, value] of Object.entries({ model: 'gpt-6.1-terra', effort: 'high',
    idleMin: 14, maxMin: 17, askWaitMin: 12, retries: 0, serviceTier: 'ultrafast' })) {
    assert.equal(afterSend.options[key], value, key);
  }
  assert.deepEqual(afterSend.options.subDispatchPeers, []);
  assert.ok(f.calls()[1].argv.includes('service_tier="ultrafast"'));
  assert.match(f.calls()[1].prompt, /最长 12 分钟/);
  assert.doesNotMatch(f.calls()[1].prompt, /交给 DSH 子代理/);
  await until(() => !alive(f.state().supervisorPid));

  agents[1].role = '审核已完成的界面改动';
  writeMatouRoles(f, { agents, allowSubDispatch: true, idleMin: -1, retries: 2 });
  const resumed = await f.run(['resume', 'task', '--speed', 'default'], 'continue');
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(f.state().options.idleMin, 14);
  assert.equal(f.state().options.retries, 2);
  assert.ok(f.calls()[2].argv.includes('service_tier="default"'));
  assert.match(f.calls()[2].prompt, /交给 DSH 子代理/);
  assert.match(f.calls()[2].prompt, /审核已完成的界面改动/);
  await until(() => !alive(f.state().supervisorPid));

  agents[1].mode = 'explicit';
  writeMatouRoles(f, { agents, allowSubDispatch: true });
  const namedOnly = await f.run(['send', 'task'], 'continue without auto delegation');
  assert.equal(namedOnly.code, 0, namedOnly.stderr);
  assert.doesNotMatch(f.calls()[3].prompt, /交给 DSH 子代理/);
});

test('Matou default DSH can dispatch an enabled automatic Codex peer at one level only', async (t) => {
  const f = fixture(t, 'ok');
  writeMatouRoles(f, {
    defaultAgent: 'dsh',
    agents: [
      { id: 'codex', enabled: true, mode: 'auto', model: 'gpt-6.1-terra', role: '数据库迁移与测试\r\n检查 SQL 回滚' },
      { id: 'dsh', enabled: true, mode: 'auto', role: '实现界面' },
      { id: 'agy', enabled: true, mode: 'explicit', role: '独立咨询' },
    ],
  });
  const started = await f.run(['start', 'task', '--cd', f.root], 'delegate tests');
  assert.equal(started.code, 0, started.stderr);
  assert.equal(f.state().agent, 'dsh');
  const prompt = f.calls()[0].prompt;
  assert.match(prompt, /数据库迁移与测试\n  检查 SQL 回滚/);
  assert.match(prompt, /start task-codex-01 --agent codex --cd <工作目录>/);
  assert.match(prompt, /先读完原始交代/);
  assert.doesNotMatch(prompt, /--agent (?:dsh|agy)/);

  f.env.MATOU_FOREMAN_DEPTH = '1';
  f.env.MATOU_FOREMAN_PARENT_AGENT = 'dsh';
  const delegated = await f.run(['start', 'task-codex-01', '--cd', f.root, '--agent', 'codex'], 'run subtask');
  assert.equal(delegated.code, 0, delegated.stderr);
  assert.equal(f.state('task-codex-01').agent, 'codex');
  assert.doesNotMatch(f.calls()[1].prompt, /foreman start 命令|--agent dsh/);

  for (const [depth, parent, target] of [['1', 'dsh', 'dsh'], ['1', 'dsh', 'agy'], ['1', '', 'codex'], ['2', 'dsh', 'codex']]) {
    f.env.MATOU_FOREMAN_DEPTH = depth;
    f.env.MATOU_FOREMAN_PARENT_AGENT = parent;
    const blocked = await f.run(['start', 'blocked', '--cd', f.root, '--agent', target], 'must reject');
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /禁止再次派活/);
  }
  assert.equal(f.calls().length, 2);
});

test('Matou Antigravity can dispatch an installed peer while keeping internal subagents disabled', async (t) => {
  const f = agyFixture(t);
  f.env.DSH_BIN = path.join(f.root, 'missing-dsh');
  writeMatouRoles(f, {
    defaultAgent: 'agy',
    agents: [
      { id: 'agy', mode: 'auto', model: 'gpt-oss-120b-medium' },
      { id: 'codex', mode: 'auto', role: '实现方案' },
      { id: 'dsh', mode: 'auto', role: '界面设计' },
    ],
  });
  const task = '长'.repeat(40);
  const started = await f.run(['start', task, '--cd', f.root], 'verify external peer');
  assert.equal(started.code, 0, started.stderr);
  const prompt = f.calls()[0].prompt;
  const childTask = /start (\S+) --agent codex/.exec(prompt)?.[1];
  assert.ok(childTask?.endsWith('-codex-01'));
  assert.equal(Array.from(childTask).length, 40);
  assert.match(prompt, /遇到 Codex 职责范围内的部分（实现方案）/);
  assert.match(prompt, /Antigravity 的内部子代理.*禁用/);
  assert.doesNotMatch(prompt, /--agent dsh|全部自己做/);
});

test('Antigravity: Neon and Flash select the latest matching Gemini version', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = [
    'gemini-4.9-neon-high', 'gemini-4.10-neon-high', 'gemini-99-neon-low',
    'gemini-4.1-flash-low', 'gemini-4.2-flash-low', 'gemini-99-flash-high',
  ].join('\n');
  const neon = await f.run(f.start(['--model', 'NeOn']), 'latest neon');
  assert.equal(neon.code, 0, neon.stderr);
  assert.equal(f.state().options.model, 'gemini-4.10-neon-high');
  const flash = await f.run(['start', 'flash', '--cd', f.root, '--agent', 'agy', '--model', 'fLaSh', '--effort', 'low'], 'latest flash');
  assert.equal(flash.code, 0, flash.stderr);
  assert.equal(f.state('flash').options.model, 'gemini-4.2-flash-low');
  assert.equal(agyModelCalls(f).length, 2);
});

test('Antigravity: Neon Orchestrator and other exact slugs skip the catalog', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS_MODE = 'fail';
  for (const [idx, model] of ['gemini-pro-orchestrator-neon', 'gpt-oss-120b-medium', 'gemini-4-neon-xhigh'].entries()) {
    const task = `fixed-${idx}`;
    const result = await f.run(['start', task, '--cd', f.root, '--agent', 'agy', '--model', model], 'exact slug');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.state(task).options.model, model);
  }
  assert.equal(agyModelCalls(f).length, 0);
  assertAgyOrchestratorProtocol(f.calls()[0].prompt, path.join(f.runs, 'fixed-0'));
  assert.equal(f.agent('codex-fixed-0').label, 'Antigravity：fixed-0（gemini-pro-orchestrator-neon）');
});

test('Antigravity: family starts remember the Claude family across continuation and re-resolve effort', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = [
    'claude-opus-5-5-high', 'claude-opus-5-5-xhigh', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium',
  ].join('\n');
  writeMatouRoles(f, { defaultAgent: 'agy', agents: [{ id: 'agy', model: 'Claude-Opus-5-5', effort: 'high' }] });
  const start = await f.run(['start', 'task', '--cd', f.root], 'Opus family from roles');
  assert.equal(start.code, 0, start.stderr);
  assert.equal(f.state().options.model, 'claude-opus-5-5-high');
  assert.equal(f.state().options.modelRequest, 'claude-opus-5-5');
  await until(() => !alive(f.state().supervisorPid));

  const inherited = await f.run(['send', 'task'], 'inherit');
  assert.equal(inherited.code, 0, inherited.stderr);
  assert.equal(f.state().options.modelRequest, 'claude-opus-5-5');
  assert.equal(agyModelCalls(f).length, 1);
  await until(() => !alive(f.state().supervisorPid));

  const changed = await f.run(['send', 'task', '--effort', 'xhigh'], 'raise effort');
  assert.equal(changed.code, 0, changed.stderr);
  assert.equal(f.state().options.model, 'claude-opus-5-5-xhigh');
  assert.match(f.feed(), /claude-opus-5-5 → claude-opus-5-5-xhigh（推理档位 xhigh）/);
  await until(() => !alive(f.state().supervisorPid));

  const switched = await f.run(['send', 'task', '--model', 'CLAUDE-SONNET-5-5', '--effort', 'low'], 'switch family');
  assert.equal(switched.code, 0, switched.stderr);
  assert.equal(f.state().options.model, 'claude-sonnet-5-5-low');
  await until(() => !alive(f.state().supervisorPid));
  const resumed = await f.run(['resume', 'task', '--effort', 'medium'], 'change Sonnet effort');
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(f.state().options.model, 'claude-sonnet-5-5-medium');
  assert.equal(f.state().options.modelRequest, 'claude-sonnet-5-5');
  assert.equal(agyModelCalls(f).length, 4);
});

test('Antigravity: Claude family lookup rejects partial matches and missing effort', async (t) => {
  const f = agyFixture(t);
  f.env.FAKE_AGY_MODELS = 'xclaude-opus-5-5-high\nclaude-opus-5-5-high2\nclaude-opus-5-5-low\nclaude-sonnet-5-5-high';
  const result = await f.run(f.start(['--model', 'claude-opus-5-5']), 'missing Opus high');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /没有可用的 claude-opus-5-5 模型（推理档位 high）/);
  assert.equal(agyModelCalls(f).length, 1);
  assert.equal(fs.existsSync(path.join(f.root, 'fake/calls.jsonl')), false);
});

test('project materials: Git subdirectory, cross-directory resume, existing name and missing materials', async (t) => {
  const f = fixture(t, 'ok', true);
  const project = path.join(f.root, 'project 中文');
  const work = path.join(project, 'src');
  fs.mkdirSync(work, { recursive: true });
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: project, env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git('init', '-q');
  const start = await f.run(['start', 'task', '--cd', work], '任务');
  assert.equal(start.code, 0, start.stderr);
  const dir = path.join(fs.realpathSync(project), '.agent-foreman', 'task');
  assert.equal(f.state().artifactsDir, dir);
  assert.equal(fs.readFileSync(path.join(dir, 'briefs/run-1.prompt.md'), 'utf8'), '任务');
  assert.ok(fs.existsSync(path.join(dir, 'logs/turn-1.events.jsonl')));
  assert.ok(fs.existsSync(path.join(dir, 'reports/turn-1.last.txt')));
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
  assert.match((await f.run(['status'])).stdout, /task\tcompleted/);
  assert.equal((await f.run(f.start(), '重复')).code, 1);
  assert.equal((await f.run(['review', 'task', '1', 'rework'], '补验证')).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'reviews/turn-1.json')));
  const resume = await f.run(['resume', 'task'], '继续');
  assert.equal(resume.code, 0, resume.stderr);
  assert.match(f.calls()[1].prompt, /补验证/);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(project, '.gitignore')), false);
  assert.equal(fs.readFileSync(path.join(project, '.git/info/exclude'), 'utf8').split('/.agent-foreman/').length, 2);
  fs.renameSync(dir, dir + '-moved');
  assert.match((await f.run(['send', 'task'], '继续')).stderr, /找不到原任务材料/);
  assert.equal(fs.existsSync(dir), false);
});

test('default lookup keeps legacy tasks resumable in place and protects their names', async (t) => {
  const f = fixture(t, 'ok', true);
  const legacy = path.join(f.root, '.claude/agent-foreman/runs');
  f.env.FOREMAN_RUN_DIR = legacy;
  assert.equal((await f.run(f.start(), '原始任务')).code, 0);
  delete f.env.FOREMAN_RUN_DIR;
  assert.equal((await f.run(f.start(), '重名')).code, 1);
  assert.equal((await f.run(['send', 'task'], '继续旧任务')).code, 0);
  assert.ok(fs.existsSync(path.join(legacy, 'task/turn-2.last.txt')));
  assert.equal(fs.existsSync(path.join(f.runs, 'task')), false);
  assert.equal(fs.existsSync(path.join(f.root, '.agent-foreman/task')), false);
});

test('Matou v2 multi-role roster routes --role independently on shared agent and injects worker role prompt', async (t) => {
  const f = fixture(t, 'ok');
  const rolesFile = path.join(f.root, 'dispatch-roles.json');
  const writeV2 = (roles, extra = {}) => fs.writeFileSync(rolesFile, JSON.stringify({
    version: 2,
    defaultRole: 'dev',
    defaultAgent: 'codex',
    idleMin: 10,
    maxMin: 45,
    askWaitMin: 10,
    retries: 2,
    allowSubDispatch: false,
    roles,
    ...extra,
  }));
  const initialRoles = [
    { id: 'dev', presetKey: 'dev', name: '主力开发', enabled: true, mode: 'auto', agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium', speed: 'default', role: '后端架构与核心功能开发。' },
    { id: 'ui', presetKey: 'ui', name: '界面设计', enabled: true, mode: 'auto', agent: 'dsh', model: 'deepseek-flash', effort: 'high', role: '前端视觉与 1:1 确认稿还原。' },
    { id: 'review', presetKey: 'review', name: '独立审核', enabled: true, mode: 'auto', agent: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', speed: 'fast', role: '只读独立审查，专挑边界反例，不改业务代码。' },
    { id: 'agy', presetKey: 'agy', name: '点名攻坚', enabled: false, mode: 'explicit', agent: 'agy', model: 'gemini-pro-orchestrator', effort: 'high', role: '用户点名时接手。' },
  ];
  writeV2(initialRoles);
  f.env.MATOU_FOREMAN_ROLES_FILE = rolesFile;

  const rolesOut = await f.run(['roles']);
  assert.equal(rolesOut.code, 0, rolesOut.stderr);
  assert.match(rolesOut.stdout, /当前派活岗位配置/);
  assert.match(rolesOut.stdout, /\*\*默认兜底岗位\*\*：主力开发（Codex）/);
  assert.match(rolesOut.stdout, /\*\*独立审核\*\*（`--role 独立审核` \| 按职责自动派 \| 工具: Codex · 模型: gpt-6\.2-astra · 推理: 超高 · 速度: 快速）/);
  assert.match(rolesOut.stdout, /已停用岗位（禁止派发）\*\*：点名攻坚/);

  const cfg = JSON.parse((await f.run(['config'])).stdout);
  assert.equal(cfg.defaults.role, '主力开发');
  assert.equal(cfg.defaults.agent, 'codex');
  assert.equal(cfg.defaults.model, 'gpt-6.1-sol');

  // 1. Dispatch review role by Chinese name on codex -> gets astra + xhigh + fast + role prompt.
  const reviewStart = await f.run(['start', 'audit-01', '--cd', f.root, '--role', '独立审核'], '审核边界情况');
  assert.equal(reviewStart.code, 0, reviewStart.stderr);
  const reviewCall = f.calls()[0];
  assert.ok(reviewCall.argv.includes('gpt-6.2-astra'), reviewCall.argv.join(' '));
  assert.ok(reviewCall.argv.includes('model_reasoning_effort="xhigh"'), reviewCall.argv.join(' '));
  assert.ok(reviewCall.argv.includes('service_tier="fast"'), reviewCall.argv.join(' '));
  assert.match(reviewCall.prompt, /## 本轮担任岗位：独立审核（由 Codex · gpt-6\.2-astra · 超高 执行）/);
  assert.match(reviewCall.prompt, /- 岗位职责与准则：只读独立审查，专挑边界反例，不改业务代码。/);
  const reviewState = f.state('audit-01');
  assert.equal(reviewState.roleId, 'review');
  assert.equal(reviewState.roleName, '独立审核');
  const statusJson = JSON.parse((await f.run(['status', 'audit-01'])).stdout.split('\n--- last message ---\n')[0]);
  assert.equal(statusJson.role, '独立审核');

  // 2. Dispatch dev role by ID on same codex agent -> gets sol + medium + default independently.
  const devStart = await f.run(['start', 'impl-01', '--cd', f.root, '--role', 'dev'], '实现核心接口');
  assert.equal(devStart.code, 0, devStart.stderr);
  const devCall = f.calls()[1];
  assert.ok(devCall.argv.includes('gpt-6.1-sol'), devCall.argv.join(' '));
  assert.ok(devCall.argv.includes('model_reasoning_effort="medium"'), devCall.argv.join(' '));
  assert.ok(devCall.argv.includes('service_tier="default"'), devCall.argv.join(' '));
  assert.match(devCall.prompt, /## 本轮担任岗位：主力开发/);
  assert.match(devCall.prompt, /后端架构与核心功能开发。/);

  // 3. Updating role text refreshes on send; deleting role preserves existing roleText; switching --role is rejected.
  await until(() => !alive(f.state('audit-01').supervisorPid));
  const updatedRoles = initialRoles.map((r) => r.id === 'review' ? { ...r, role: '更新后的审查准则：必须附复现步骤。' } : r);
  writeV2(updatedRoles);
  const sentSame = await f.run(['send', 'audit-01', '--role', '独立审核'], '继续审查');
  assert.equal(sentSame.code, 0, sentSame.stderr);
  assert.match(f.calls()[2].prompt, /更新后的审查准则：必须附复现步骤。/);
  await until(() => !alive(f.state('audit-01').supervisorPid));

  const switchRole = await f.run(['send', 'audit-01', '--role', '主力开发'], '尝试换岗位');
  assert.equal(switchRole.code, 1);
  assert.match(switchRole.stderr, /不能更换 --role/);

  writeV2(updatedRoles.filter((r) => r.id !== 'review'));
  const sentDeleted = await f.run(['send', 'audit-01'], '原岗位删除后继续');
  assert.equal(sentDeleted.code, 0, sentDeleted.stderr);
  assert.equal(f.state('audit-01').roleName, '独立审核');
  assert.equal(f.state('audit-01').roleText, '更新后的审查准则：必须附复现步骤。');

  // 4. Reject disabled role, unknown role, and conflicting --role + --agent.
  writeV2(initialRoles);
  for (const [name, flags, pattern] of [
    ['reject-disabled', ['--role', '点名攻坚'], /停用/],
    ['reject-unknown', ['--role', '不存在岗位'], /未找到岗位/],
    ['reject-conflict', ['--role', '主力开发', '--agent', 'dsh'], /冲突/],
  ]) {
    const res = await f.run(['start', name, '--cd', f.root, ...flags], 'reject case');
    assert.equal(res.code, 1, name);
    assert.match(res.stderr, pattern, name);
    assert.equal(fs.existsSync(path.join(f.runs, name, 'state.json')), false);
  }
});
