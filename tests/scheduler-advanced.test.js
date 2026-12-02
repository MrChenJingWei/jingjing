// 调度增强：同工作区写锁、限流冷却与自动避让、临门一脚空闲重派、只收不跑下的批量启动与 P1 直通、手动开启后回复/拍板自动续跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-sched-adv-'));
process.env.JINGJING_DATA_DIR = dataDir;
test.after(() => removeTemp(dataDir));

const { saveSettings } = await import('../src/db.js');
const { validateManifest } = await import('../src/plugin-spec.js');
const workers = await import('../src/workers.js');
const scheduler = await import('../src/scheduler.js');
const { pickWorker } = await import('../src/worker-routing.js');

const CODE_ABILITIES = ['code', 'write-file', 'manage-files', 'text'];

function gatedCodeWorker(id, { concurrency = 1, order = 0 } = {}) {
  const calls = [];
  workers.registerWorkerPlugin({
    manifest: validateManifest({
      id,
      name: id,
      entry: 'index.js',
      kind: 'worker',
      worker: { abilities: CODE_ABILITIES, cost: 4, concurrency, retries: 0 }
    }, id),
    dir: path.join(dataDir, 'workers', id),
    isolate: false,
    module: {
      detect: () => ({ available: true, detail: 'ok' }),
      execute: (task) => new Promise((resolve) => {
        calls.push({ task, release: (res = { status: 'done', summary: `${id} 完成` }) => resolve(res) });
      })
    }
  });
  void order;
  return calls;
}

async function waitFor(fn, label, ms = 2500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`等待超时：${label}`);
}

const callsA = gatedCodeWorker('coder-a', { concurrency: 1 });
const callsB = gatedCodeWorker('coder-b', { concurrency: 1 });

test('1. 同工作区写操作互斥锁：同一目录不同时跑两个写任务，只读任务和不同目录可并发', async () => {
  const ws1 = path.join(dataDir, 'repo-1');
  const ws2 = path.join(dataDir, 'repo-2');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });

  saveSettings({ scheduleMode: 'auto', concurrency: 3 });
  const beforeA = callsA.length;
  const beforeB = callsB.length;

  const w1 = scheduler.createTask({ title: '写任务1', prompt: '改代码', worker: 'coder-a', cwd: ws1, options: { allowEdits: true } });
  const w2 = scheduler.createTask({ title: '写任务2', prompt: '也改代码', worker: 'coder-b', cwd: ws1, options: { allowEdits: true } });
  await waitFor(() => callsA.length === beforeA + 1, 'w1 启动');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(callsB.length, beforeB, '同一工作区的第二个写任务必须等待，不能并发写');
  assert.equal(scheduler.getTask(w2.id).status, 'queued');

  // 手动开启同工作区冲突写任务应被拒绝
  assert.throws(() => scheduler.startTask(w2.id), /正在执行写任务/);

  // 同一工作区的只读任务不受写锁阻塞，可立即并发
  const ro = scheduler.createTask({ title: '只读排查', prompt: '看代码', worker: 'coder-b', cwd: ws1 });
  await waitFor(() => callsB.length === beforeB + 1, '同工作区只读任务并发执行');
  assert.equal(callsB[beforeB].task.id, ro.id);
  callsB[beforeB].release();
  await waitFor(() => scheduler.getTask(ro.id).status === 'done', 'ro 完成');

  // 不同工作区的写任务可立即并发
  const wOther = scheduler.createTask({ title: '另一仓库写任务', prompt: '改另一个库', worker: 'coder-b', cwd: ws2, options: { allowEdits: true } });
  await waitFor(() => callsB.length === beforeB + 2, '不同工作区写任务并发');
  assert.equal(callsB[beforeB + 1].task.id, wOther.id);
  callsB[beforeB + 1].release();
  await waitFor(() => scheduler.getTask(wOther.id).status === 'done', 'wOther 完成');

  // 释放 w1 后，同工作区的 w2 自动拉起
  callsA[beforeA].release();
  await waitFor(() => callsB.length === beforeB + 3, 'w1 结束后 w2 自动拉起');
  assert.equal(callsB[beforeB + 2].task.id, w2.id);
  callsB[beforeB + 2].release();
  await waitFor(() => scheduler.getTask(w2.id).status === 'done', 'w2 完成');
});

test('2 & 3. 限流冷却自动避让 + 临门一脚空闲重派（Late Binding）', async () => {
  saveSettings({ scheduleMode: 'collect', concurrency: 2 });
  workers.clearWorkerCooldown('coder-a');
  workers.clearWorkerCooldown('coder-b');

  // 限流冷却：pickWorker 自动避开冷却中的 coder-a
  workers.setWorkerCooldown('coder-a', { durationMs: 60_000, reason: 'Claude 5h 限额' });
  const catalog = workers.workerCatalog({ onlyAvailable: true });
  const picked = pickWorker({ text: '写一段代码重构', workers: catalog });
  assert.equal(picked.worker, 'coder-b', '路由应自动跳过冷却中的 coder-a');
  assert.match(picked.note, /冷却/);

  // 队列里非锁定的任务原本指给 coder-a，切回 auto 时临门重派给健康的 coder-b
  const beforeA = callsA.length;
  const beforeB = callsB.length;
  const flexible = scheduler.createTask({
    title: '可改派任务',
    prompt: '写代码',
    worker: 'coder-a',
    options: { workerPinned: false, workerCandidates: ['coder-a', 'coder-b'] }
  });
  // 点名锁定的任务在 coder-a 冷却期间不改派，等冷却结束再跑
  const pinned = scheduler.createTask({
    title: '锁定任务',
    prompt: '必须给 a',
    worker: 'coder-a',
    options: { workerPinned: true }
  });

  saveSettings({ scheduleMode: 'auto' });
  scheduler.kick();
  await waitFor(() => callsB.length === beforeB + 1, 'flexible 重派给 coder-b');
  assert.equal(callsB[beforeB].task.id, flexible.id);
  assert.equal(scheduler.getTask(flexible.id).worker, 'coder-b');
  assert.equal(callsA.length, beforeA, '冷却期 coder-a 不应拉起锁定任务');
  assert.equal(scheduler.getTask(pinned.id).status, 'queued');
  callsB[beforeB].release();
  await waitFor(() => scheduler.getTask(flexible.id).status === 'done', 'flexible 完成');

  // 解除冷却后，pinned 自动在 coder-a 上拉起
  workers.clearWorkerCooldown('coder-a');
  await waitFor(() => callsA.length === beforeA + 1, '解除冷却后 pinned 启动');
  assert.equal(callsA[beforeA].task.id, pinned.id);

  // coder-a 正忙时，新的未锁定候选任务临门重派给空闲的 coder-b
  const lateTask = scheduler.createTask({
    title: '忙时重派',
    prompt: '帮我查一下',
    worker: 'coder-a',
    options: { workerPinned: false, workerCandidates: ['coder-a', 'coder-b'] }
  });
  await waitFor(() => callsB.length === beforeB + 2, 'coder-a 忙时临门重派给 coder-b');
  assert.equal(callsB[beforeB + 1].task.id, lateTask.id);
  assert.equal(scheduler.getTask(lateTask.id).worker, 'coder-b');

  callsA[beforeA].release();
  callsB[beforeB + 1].release();
  await waitFor(() => scheduler.getTask(pinned.id).status === 'done' && scheduler.getTask(lateTask.id).status === 'done', '全部结束');
});

test('4. 只收不跑模式下：P1 紧急任务自动直通 + 批量立即执行自动接力', async () => {
  saveSettings({ scheduleMode: 'collect', autoRunP1: true, concurrency: 1 });
  const beforeA = callsA.length;

  const p2 = scheduler.createTask({ title: '普通任务', prompt: 'x', worker: 'coder-a', priority: 2 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(scheduler.getTask(p2.id).status, 'queued', 'collect 模式下 P2 保持排队');

  const p1 = scheduler.createTask({ title: '紧急任务', prompt: 'x', worker: 'coder-a', priority: 1 });
  await waitFor(() => callsA.length === beforeA + 1, 'autoRunP1 开启时 P1 立即执行');
  assert.equal(callsA[beforeA].task.id, p1.id);
  callsA[beforeA].release();
  await waitFor(() => scheduler.getTask(p1.id).status === 'done', 'p1 完成');

  // 关闭 autoRunP1，测试批量立即执行（选中 p2 和 p3，并发 1 自动接力，未选中的 p4 保持排队）
  saveSettings({ scheduleMode: 'collect', autoRunP1: false, concurrency: 1 });
  const p3 = scheduler.createTask({ title: '批量2', prompt: 'x', worker: 'coder-a', priority: 2 });
  const p4 = scheduler.createTask({ title: '未选中', prompt: 'x', worker: 'coder-a', priority: 2 });

  const batch = scheduler.batchStatus([p2.id, p3.id], 'start', { by: 'web' });
  assert.equal(batch.count, 2);
  await waitFor(() => callsA.length === beforeA + 2, 'p2 立即启动');
  assert.equal(callsA[beforeA + 1].task.id, p2.id);
  callsA[beforeA + 1].release();

  await waitFor(() => callsA.length === beforeA + 3, 'p2 完成后 p3 自动接力启动');
  assert.equal(callsA[beforeA + 2].task.id, p3.id);
  callsA[beforeA + 2].release();
  await waitFor(() => scheduler.getTask(p3.id).status === 'done', 'p3 完成');

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(scheduler.getTask(p4.id).status, 'queued', '未选中的 p4 仍然保持排队');
  scheduler.cancel(p4.id);
});

test('5. 手动开启的任务：在拍板与追问回复后自动继续执行，无需再次手动开启', async () => {
  saveSettings({ scheduleMode: 'collect', autoRunP1: false, concurrency: 2 });
  const beforeA = callsA.length;

  const manualTask = scheduler.createTask({ title: '手动开启的任务', prompt: '修 bug', worker: 'coder-a' });
  const untouched = scheduler.createTask({ title: '没手动开启的任务', prompt: '放着', worker: 'coder-b' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(scheduler.getTask(manualTask.id).status, 'queued');

  // 手动开启 manualTask
  scheduler.startTask(manualTask.id);
  await waitFor(() => callsA.length === beforeA + 1, '手动开启启动第 1 轮');

  // 第 1 轮返回需要拍板
  callsA[beforeA].release({
    status: 'needs_approval',
    summary: '需要确认方案',
    approval: { question: '选哪个方案？', options: ['方案 A', '方案 B'], custom: true }
  });
  await waitFor(() => scheduler.getTask(manualTask.id).status === 'waiting_approval', '进入等待拍板');
  const approvalId = scheduler.getTask(manualTask.id).approval_id;

  // 用户拍板后，即使仍在 collect 模式，也应自动续跑，无需再次手动开启
  scheduler.approve(approvalId, 0);
  await waitFor(() => callsA.length === beforeA + 2, '拍板后自动续跑第 2 轮');
  callsA[beforeA + 1].release({ status: 'done', summary: '按方案 A 做完第一轮', outcome: 'proposed' });
  await waitFor(() => scheduler.getTask(manualTask.id).status === 'done', '第 2 轮结束');

  // 即使切到 paused 模式，用户接着回复后依然自动续跑
  saveSettings({ scheduleMode: 'paused' });
  scheduler.continueTask(manualTask.id, '再补一下文档');
  await waitFor(() => callsA.length === beforeA + 3, '回复追问后自动续跑第 3 轮');
  callsA[beforeA + 2].release({ status: 'done', summary: '文档补好了' });
  await waitFor(() => scheduler.getTask(manualTask.id).status === 'done', '第 3 轮完成');

  // 没手动开启过的任务始终保持排队，不受影响
  assert.equal(scheduler.getTask(untouched.id).status, 'queued');
  scheduler.cancel(untouched.id);
  saveSettings({ scheduleMode: 'auto' });
});
