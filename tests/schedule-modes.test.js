// 三种调度模式（auto / collect / paused）与「要你处理 · 排队」分组排序测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-sched-modes-'));
process.env.JINGJING_DATA_DIR = dataDir;
test.after(() => removeTemp(dataDir));

const { normalizeScheduleMode } = await import('../src/config.js');
const { getSettings, saveSettings } = await import('../src/db.js');
const { validateManifest } = await import('../src/plugin-spec.js');
const workers = await import('../src/workers.js');
const plugins = await import('../src/plugins.js');
const discovery = await import('../src/discovery.js');
const scheduler = await import('../src/scheduler.js');
const router = await import('../src/router.js');

test('scheduleMode 规范化并与旧版 queuePaused 双向兼容', () => {
  assert.equal(normalizeScheduleMode({ queuePaused: false }), 'auto');
  assert.equal(normalizeScheduleMode({ queuePaused: true }), 'collect');
  assert.equal(normalizeScheduleMode({ scheduleMode: 'paused', queuePaused: true }), 'paused');
  assert.equal(normalizeScheduleMode({ scheduleMode: 'auto', queuePaused: true }), 'collect');

  saveSettings({ scheduleMode: 'paused' });
  assert.equal(getSettings().scheduleMode, 'paused');
  assert.equal(getSettings().queuePaused, true);
  assert.equal(scheduler.stats().scheduleMode, 'paused');
  assert.equal(scheduler.stats().paused, true);
  assert.equal(scheduler.stats().sourcesPaused, true);

  saveSettings({ scheduleMode: 'collect' });
  assert.equal(getSettings().scheduleMode, 'collect');
  assert.equal(getSettings().queuePaused, true);
  assert.equal(scheduler.stats().sourcesPaused, false);

  saveSettings({ queuePaused: false });
  assert.equal(getSettings().scheduleMode, 'auto');
  assert.equal(getSettings().queuePaused, false);

  saveSettings({ queuePaused: true });
  assert.equal(getSettings().scheduleMode, 'collect');
  saveSettings({ scheduleMode: 'auto' });
});

test('三种调度模式：collect 拉来源但不自动跑，paused 停拉来源/Webhook/长连接且不自动跑，auto 照常拉取并执行', async () => {
  let execCount = 0;

  // 准备一个轮询来源插件和一个长连接来源插件
  const pollDir = path.join(plugins.USER_PLUGIN_DIR, 'mock-poll');
  fs.mkdirSync(pollDir, { recursive: true });
  fs.writeFileSync(path.join(pollDir, 'plugin.json'), JSON.stringify({
    id: 'mock-poll',
    name: 'Mock Poll',
    version: '0.1.0',
    entry: 'index.js',
    kind: 'source',
    type: 'poll',
    intervalMinutes: 1
  }));
  fs.writeFileSync(path.join(pollDir, 'index.js'), `
    export let calls = 0;
    export async function poll() {
      calls += 1;
      return { items: [{ externalId: 'item-' + calls, title: '来源任务 ' + calls, content: '请处理来源任务 ' + calls }] };
    }
  `);

  const streamDir = path.join(plugins.USER_PLUGIN_DIR, 'mock-stream');
  fs.mkdirSync(streamDir, { recursive: true });
  fs.writeFileSync(path.join(streamDir, 'plugin.json'), JSON.stringify({
    id: 'mock-stream',
    name: 'Mock Stream',
    version: '0.1.0',
    entry: 'index.js',
    kind: 'source',
    type: 'stream',
    lifecycle: true
  }));
  fs.writeFileSync(path.join(streamDir, 'index.js'), `
    export async function poll() { return { items: [] }; }
    export async function start() {
      return () => {};
    }
  `);

  await plugins.reloadPlugins();
  plugins.savePlugin('mock-poll', { enabled: true });
  plugins.savePlugin('mock-stream', { enabled: true });

  workers.registerWorkerPlugin({
    manifest: validateManifest({
      id: 'mode-worker',
      name: 'Mode Worker',
      entry: 'index.js',
      kind: 'worker',
      worker: { abilities: ['text'], cost: 1 }
    }, 'mode-worker'),
    dir: path.join(dataDir, 'workers', 'mode-worker'),
    isolate: false,
    module: {
      detect: () => ({ available: true, detail: 'ok' }),
      execute: async () => {
        execCount += 1;
        return { status: 'done', summary: 'done' };
      }
    }
  });

  // 1) paused：不拉轮询来源、不接 Webhook、不起长连接、不跑自动化、也不自动执行任务
  saveSettings({ scheduleMode: 'paused' });
  const pausedPoll = await discovery.runAll();
  assert.deepEqual(pausedPoll, [], 'paused 模式不自动轮询来源');

  const hookRes = await discovery.receiveWebhook({
    instanceId: 'mock-hook',
    pluginId: 'mock-hook',
    module: { webhook: async () => { throw new Error('paused 时不应调用 webhook()'); } }
  }, { payload: {} });
  assert.equal(hookRes.paused, true);
  assert.equal(hookRes.accepted, 0);

  const streamRes = await discovery.startLifecycle('mock-stream');
  assert.equal(streamRes.running, false);
  assert.equal(streamRes.paused, true);

  const autoRes = await router.proactiveScan();
  assert.equal(autoRes.created, 0);

  const tPaused = scheduler.createTask({ title: '暂停期任务', prompt: 'x', worker: 'mode-worker' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(scheduler.getTask(tPaused.id).status, 'queued', 'paused 模式新任务不自动执行');
  assert.equal(execCount, 0);

  // 2) collect：可以拉来源、可以起长连接，但新任务只排队不自动执行
  saveSettings({ scheduleMode: 'collect' });
  const collectPoll = await discovery.runAll({ force: false });
  assert.equal(collectPoll.length, 1, 'collect 模式允许拉取轮询来源');
  assert.equal(collectPoll[0].id, 'mock-poll');

  const streamLive = await discovery.startLifecycle('mock-stream');
  assert.equal(streamLive.running, true, 'collect 模式允许启动长连接来源');
  await discovery.stopLifecycles();

  const tCollect = scheduler.createTask({ title: '只收不跑任务', prompt: 'x', worker: 'mode-worker' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(scheduler.getTask(tCollect.id).status, 'queued', 'collect 模式新任务只排队不自动执行');
  assert.equal(execCount, 0);

  // 3) auto：恢复自动执行，排队任务立即被拉起
  saveSettings({ scheduleMode: 'auto' });
  scheduler.kick();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && execCount < 2) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(execCount >= 2, '切回 auto 后排队任务自动执行');
});

test('任务列表状态分组：排队与要你处理合并为同一段，且要你处理排在排队前面，在做只含执行中', async () => {
  // task-views.js 依赖 core.js（含 window.matchMedia / localStorage 兜底），在 Node 中提供最小 stub 即可直接测纯逻辑。
  globalThis.window ??= { matchMedia: () => ({ matches: true, addEventListener: () => {} }) };
  globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { dimension, sectionOf } = await import('../public/js/task-views.js');

  const tasks = [
    { id: 'q1', status: 'queued', priority: 1, created_at: '2026-12-01T01:00:00Z', updated_at: '2026-12-01T05:00:00Z' },
    { id: 'q2', status: 'queued', priority: 2, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T05:00:00Z' },
    { id: 'w1', status: 'waiting_approval', priority: 3, created_at: '2026-12-01T02:00:00Z', updated_at: '2026-12-01T02:00:00Z' },
    { id: 'f1', status: 'failed', priority: 3, created_at: '2026-12-01T02:00:00Z', updated_at: '2026-12-01T02:00:00Z' },
    { id: 'n1', status: 'done', outcome: 'proposed', priority: 3, created_at: '2026-12-01T02:00:00Z', updated_at: '2026-12-01T02:00:00Z' },
    { id: 'r1', status: 'running', priority: 2, created_at: '2026-12-01T02:00:00Z', updated_at: '2026-12-01T02:00:00Z' }
  ];

  assert.equal(sectionOf(tasks[0]).id, 'attention');
  assert.equal(sectionOf(tasks[2]).id, 'attention');
  assert.equal(sectionOf(tasks[5]).id, 'doing');

  const buckets = dimension('status').bucket(tasks);
  const attention = buckets.find((b) => b.key === 'attention');
  const doing = buckets.find((b) => b.key === 'doing');

  assert.deepEqual(
    attention.list.map((t) => t.id),
    ['w1', 'f1', 'n1', 'q1', 'q2'],
    '要你处理（拍板 → 失败 → 待确认）严格排在排队任务前面，排队内按优先级排'
  );
  assert.deepEqual(doing.list.map((t) => t.id), ['r1'], '在做只保留正在执行中的任务');
});
