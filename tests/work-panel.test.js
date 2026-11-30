// Worker 工作面板：结构化活动流（写入、原地更新、删除清理）、快捷权限切换，以及 agy / claude 流式事件解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-work-panel-'));
process.env.JINGJING_DATA_DIR = dataDir;

const { saveSettings, getSettings } = await import('../src/db.js');
const { bus } = await import('../src/events.js');
const { validateManifest } = await import('../src/plugin-spec.js');
const workers = await import('../src/workers.js');
const scheduler = await import('../src/scheduler.js');
const { describeActivity: agyActivity } = await import('../workers/agy/stream.js');
const { describeActivities: claudeActivities } = await import('../workers/claude/stream.js');

test.after(() => removeTemp(dataDir));

test('task_activity：写入、按 seq_key 原地更新，并在删任务时级联清理', () => {
  const manifest = validateManifest({ id: 'panel-worker', kind: 'worker', name: 'Panel Worker', entry: 'index.js', worker: { abilities: ['code'] } });
  workers.registerWorkerPlugin({ manifest, module: { execute: async () => ({ status: 'done', summary: 'ok' }) }, dir: path.join(dataDir, 'plugins', 'panel-worker'), isolate: false });

  const task = scheduler.createTask({ title: '测试工作面板', prompt: '执行', worker: 'panel-worker', held: true });
  const seen = [];
  const off = bus.on((packet) => { if (packet.type === 'task/activity') seen.push(packet.payload); });

  const created = scheduler.recordActivity(task.id, 'run_1', {
    key: 'step-1',
    kind: 'tool',
    state: 'running',
    tool: 'Bash',
    title: '运行 npm test',
    input: 'npm test'
  });
  const updated = scheduler.recordActivity(task.id, 'run_1', {
    key: 'step-1',
    state: 'done',
    output: '63 pass',
    durationMs: 1250
  });
  off();

  assert.equal(updated.id, created.id, '同 run 同 seq_key 应原地更新');
  assert.equal(updated.state, 'done');
  assert.equal(updated.output, '63 pass');
  assert.equal(updated.duration_ms, 1250);
  assert.equal(scheduler.taskActivity(task.id).length, 1);
  assert.deepEqual(seen.map((e) => e.update), [false, true]);

  scheduler.deleteTask(task.id);
  assert.equal(scheduler.taskActivity(task.id).length, 0);
});

test('setTaskPermission：支持在工作面板直接切换任务级和工作区级权限', () => {
  const wsDir = path.join(dataDir, 'ws-perm');
  fs.mkdirSync(wsDir, { recursive: true });
  saveSettings({
    workspaces: [
      ...(getSettings().workspaces || []),
      { id: 'ws_panel', name: '面板测试区', path: wsDir }
    ]
  });

  const task = scheduler.createTask({ title: '权限切换', prompt: '改文件', worker: 'panel-worker', cwd: wsDir, held: true });
  assert.equal(scheduler.taskPermissions(task.id).level, 'read');

  const taskRes = scheduler.setTaskPermission(task.id, { level: 'edit', scope: 'task' });
  assert.equal(taskRes.permissions.level, 'edit');
  assert.equal(taskRes.permissions.source, 'task');

  const wsRes = scheduler.setTaskPermission(task.id, { level: 'full', scope: 'workspace' });
  assert.equal(wsRes.permissions.level, 'full');
  assert.equal(wsRes.permissions.source, 'workspace');
  const savedWs = getSettings().workspaces.find((ws) => ws.id === 'ws_panel');
  assert.equal(savedWs.permission.level, 'full');
});

test('agy 与 claude 的结构化活动流解析：工具开始、完成、权限拦截与文本输出', () => {
  const agyStart = agyActivity({
    event: 'step_update',
    step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/a/b.ts' } } }
  });
  assert.equal(agyStart.key, 'step-2');
  assert.equal(agyStart.state, 'running');
  assert.equal(agyStart.title, '写入 b.ts');

  const agyDenied = agyActivity({
    event: 'step_update',
    step_update: {
      step_index: 3,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      duration_seconds: 1.5,
      tool_info: { result: { error: 'Denied permission to run command:\ngit push' } }
    }
  });
  assert.equal(agyDenied.kind, 'denial');
  assert.equal(agyDenied.state, 'denied');
  assert.equal(agyDenied.durationMs, 1500);

  const claudeUse = claudeActivities({
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'git status' } },
        { type: 'text', text: '先看看当前分支状态' }
      ]
    }
  });
  assert.equal(claudeUse.length, 2);
  assert.equal(claudeUse[0].key, 'tool-tu_1');
  assert.equal(claudeUse[0].state, 'running');
  assert.equal(claudeUse[1].kind, 'text');

  const claudeDenied = claudeActivities({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', is_error: true, content: 'Permission to use Bash has been denied' }
      ]
    }
  });
  assert.equal(claudeDenied.length, 1);
  assert.equal(claudeDenied[0].key, 'tool-tu_1');
  assert.equal(claudeDenied[0].kind, 'denial');
  assert.equal(claudeDenied[0].state, 'denied');
});
