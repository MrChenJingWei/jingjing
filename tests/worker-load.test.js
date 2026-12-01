// 派活时看负载：同开销、同来源的 Worker 之间挑空闲的那个；负载推不翻更便宜的开销，也推不翻点名。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-worker-load-'));
process.env.JINGJING_DATA_DIR = dataDir;

const { validateManifest } = await import('../src/plugin-spec.js');
const workers = await import('../src/workers.js');
const scheduler = await import('../src/scheduler.js');
const { pickWorker, describeWorker, mostIdle } = await import('../src/worker-routing.js');

test.after(() => removeTemp(dataDir));

const CODE_ABILITIES = ['code', 'write-file', 'manage-files', 'text'];

/** 一个能写代码的 Worker；over 里可以放 cost / load / available。 */
const coder = (id, label, over = {}) => ({
  id,
  label,
  abilities: CODE_ABILITIES,
  cost: 4,
  source: 'builtin',
  available: true,
  keywords: id,
  aliases: [id],
  ...over
});

const claudeBusy = coder('claude', 'Claude Code', { load: { running: 1, queued: 0, concurrency: 1 } });
const claudeIdle = coder('claude', 'Claude Code', { load: { running: 0, queued: 0, concurrency: 1 } });
const dshIdle = coder('dsh', 'DeepSeek Harness', { load: { running: 0, queued: 0, concurrency: 1 } });
const llmBusy = {
  id: 'llm', label: '问答', abilities: ['text'], cost: 1, source: 'builtin', available: true,
  load: { running: 2, queued: 0, concurrency: 2 }
};

test('同开销同能力：一个忙、一个空，派给空闲的那个，并说清楚为什么', () => {
  const picked = pickWorker({ text: '修复登录页的 bug', workers: [claudeBusy, dshIdle] });
  assert.equal(picked.worker, 'dsh');
  assert.match(picked.note, /「Claude Code」1 个在跑，这次交给空闲的/);

  // 两个都在忙时，还是挑更空的那个，措辞跟着变。
  const dshQueued = coder('dsh', 'DeepSeek Harness', { load: { running: 1, queued: 0, concurrency: 1 } });
  const claudeSwamped = coder('claude', 'Claude Code', { load: { running: 1, queued: 2, concurrency: 1 } });
  const busier = pickWorker({ text: '修复登录页的 bug', workers: [claudeSwamped, dshQueued] });
  assert.equal(busier.worker, 'dsh');
  assert.match(busier.note, /「Claude Code」1 个在跑、2 个排队，这次交给更空的/);
});

test('都空闲时保持原来的顺序（按 id 兜底，结果稳定）', () => {
  const picked = pickWorker({ text: '修复登录页的 bug', workers: [claudeIdle, dshIdle] });
  assert.equal(picked.worker, 'claude');
  assert.equal(picked.note, '');
});

test('空闲优先：便宜的 Worker 再忙，也让给空闲的（跨开销也算）', () => {
  const picked = pickWorker({ text: '随便聊聊', workers: [llmBusy, claudeIdle] });
  assert.equal(picked.worker, 'claude');
  assert.match(picked.note, /「问答」2 个在跑，这次交给空闲的/);
});

test('都空闲时才按开销挑便宜的', () => {
  const llmIdle = { ...llmBusy, load: { running: 0, queued: 0, concurrency: 2 } };
  const picked = pickWorker({ text: '随便聊聊', workers: [llmIdle, claudeIdle] });
  assert.equal(picked.worker, 'llm');
  assert.equal(picked.note, '');
});

test('便宜的 Worker 忙时，简单的写文件也能落到空闲的编码 Agent', () => {
  const fileBusy = {
    id: 'file', label: '文件生成', abilities: ['write-file'], cost: 1, source: 'builtin', available: true,
    load: { running: 1, queued: 1, concurrency: 2 }
  };
  const picked = pickWorker({ text: '生成一个 a.md 文件', workers: [fileBusy, claudeIdle] });
  assert.equal(picked.worker, 'claude');
  assert.match(picked.note, /「文件生成」/);
});

test('全闲时有显式顺序（order）的按从上到下优先级派活；忙的让给空闲的', () => {
  const workbuddyFirst = coder('workbuddy', 'WorkBuddy', {
    source: 'plugin',
    cost: 5,
    order: 0,
    load: { running: 0, queued: 0, concurrency: 1, lastAt: '2026-11-30T09:00:00Z' }
  });
  const agySecond = coder('agy', 'Antigravity CLI', {
    source: 'builtin',
    cost: 4,
    order: 1,
    load: { running: 0, queued: 0, concurrency: 1, lastAt: '' }
  });

  // 都空闲：排在上面的插件 Worker 优先，不被更便宜、内置或「更久没接活」反超。
  const idlePick = pickWorker({ text: '修复登录页的 bug', workers: [agySecond, workbuddyFirst] });
  assert.equal(idlePick.worker, 'workbuddy');
  assert.equal(idlePick.note, '');

  // 排第一的忙、排第二的空闲：空闲优先，且说明高优先级的正在忙。
  const workbuddyBusy = { ...workbuddyFirst, load: { running: 1, queued: 0, concurrency: 1 } };
  const busyPick = pickWorker({ text: '修复登录页的 bug', workers: [workbuddyBusy, agySecond] });
  assert.equal(busyPick.worker, 'agy');
  assert.match(busyPick.note, /「WorkBuddy」1 个在跑，这次交给空闲的/);
});

test('全闲且没有顺序信息时按「最久没接活」兜底轮转', () => {
  const agyUsed = coder('agy', 'Antigravity CLI', { load: { running: 0, queued: 0, concurrency: 1, lastAt: '2026-11-30T03:00:00Z' } });
  const claudeUsed = coder('claude', 'Claude Code', { load: { running: 0, queued: 0, concurrency: 1, lastAt: '2026-11-30T02:00:00Z' } });
  const dshNever = coder('dsh', 'DeepSeek Harness', { load: { running: 0, queued: 0, concurrency: 1, lastAt: '' } });
  assert.equal(pickWorker({ text: '修复登录页的 bug', workers: [agyUsed, claudeUsed] }).worker, 'claude', '更久没接活的先上');
  assert.equal(pickWorker({ text: '修复登录页的 bug', workers: [agyUsed, claudeUsed, dshNever] }).worker, 'dsh', '从没接活的先试一次');
  assert.equal(pickWorker({ text: '修复登录页的 bug', workers: [agyUsed, claudeUsed] }).note, '', '轮转不需要解释');
});

test('流程写了多个 Worker：在候选里挑最空闲的，而不是固定压第一个', () => {
  const busyA = coder('code-a', 'A', { order: 0, load: { running: 1, queued: 0, concurrency: 1 } });
  const idleB = coder('code-b', 'B', { order: 1, load: { running: 0, queued: 0, concurrency: 1 } });
  assert.equal(mostIdle([busyA, idleB]).id, 'code-b');
  assert.equal(mostIdle([idleB, busyA]).id, 'code-b', '候选顺序不影响结果');

  const idleA = { ...busyA, load: { running: 0, queued: 0, concurrency: 1 } };
  assert.equal(mostIdle([idleB, idleA]).id, 'code-a', '都空闲时按设置页顺序，结果稳定');
  assert.equal(mostIdle([]), null);
  assert.equal(mostIdle([null, undefined]), null);
});

test('模型提名了忙的那个、同开销的兄弟闲着：派活时改交给空闲的', () => {
  const picked = pickWorker({
    text: '改一下这个函数',
    requested: 'claude',
    decided: true,
    workers: [claudeBusy, dshIdle]
  });
  assert.equal(picked.worker, 'dsh');
  assert.equal(picked.reason, 'load');
  assert.match(picked.note, /1 个在跑/);

  // 都闲着就尊重模型的选择。
  assert.equal(pickWorker({
    text: '改一下这个函数',
    requested: 'claude',
    decided: true,
    workers: [claudeIdle, dshIdle]
  }).worker, 'claude');

  // 空闲优先也跨开销：空闲但更贵的 Worker 照样接走（代价是花钱）。
  const pricey = { ...dshIdle, cost: 5 };
  assert.equal(pickWorker({
    text: '改一下这个函数',
    requested: 'claude',
    decided: true,
    workers: [claudeBusy, pricey]
  }).worker, 'dsh');
});

test('点名是明确意图：主人说用 claude，它再忙也照旧', () => {
  const picked = pickWorker({ text: '用 claude 修这个 bug', workers: [claudeBusy, dshIdle] });
  assert.equal(picked.worker, 'claude');
  assert.equal(picked.reason, 'keywords');
  assert.equal(picked.note, '');
});

test('给模型看的 Worker 说明里带出现在忙不忙，没有负载数据时不出现', () => {
  assert.match(describeWorker(claudeBusy), /\[现在：1 个在跑\]/);
  assert.match(describeWorker(dshIdle), /\[现在：空闲\]/);
  assert.doesNotMatch(describeWorker({ ...claudeIdle, load: undefined }), /现在：/);
});

/* ------------------------------ 调度器里的负载 ------------------------------ */

function fakeWorker(id, name, worker, execute) {
  const manifest = validateManifest({ id, kind: 'worker', name, entry: 'index.js', worker });
  workers.registerWorkerPlugin({ manifest, module: { execute }, dir: path.join(dataDir, 'plugins', id), isolate: false });
}

/** 一个手动放行的 Worker：execute 挂起，直到测试调用 release(result)。 */
function gatedWorker(id, name, worker) {
  const calls = [];
  fakeWorker(id, name, worker, (task, ctx) => new Promise((resolve) => {
    calls.push({ task, ctx, release: resolve });
  }));
  return calls;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(fn, label = '条件', ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

test('负载 = 在跑 + 排队（只跟踪的不算），派活时挑空闲的那个', async () => {
  const limits = { abilities: CODE_ABILITIES, cost: 4, concurrency: 1, timeoutMinutes: 5 };
  const claudeCalls = gatedWorker('claude', 'Claude Code', limits);
  gatedWorker('dsh', 'DeepSeek Harness', limits);

  const first = scheduler.createTask({ title: '编码一', prompt: '修 bug', worker: 'claude' });
  await waitFor(() => claudeCalls.length === 1, 'claude 开始执行');
  const second = scheduler.createTask({ title: '编码二', prompt: '修 bug', worker: 'claude' });
  // 只跟踪的卡不占并发，也不该算进负载。
  scheduler.createTask({ title: '只跟踪', prompt: '修 bug', worker: 'claude', held: true });

  const load = scheduler.workerLoad();
  assert.equal(load.claude.running, 1);
  assert.equal(load.claude.queued, 1);
  assert.equal(load.dsh, undefined, '没接活的 Worker 不出现在负载里');

  const picked = pickWorker({
    text: '修复登录页的 bug',
    workers: workers.workerCatalog({ load })
  });
  assert.equal(picked.worker, 'dsh');
  assert.match(picked.note, /Claude Code/);

  scheduler.cancel(second.id);
  claudeCalls[0].release({ status: 'done', summary: 'ok' });
  await waitFor(() => scheduler.stats().running === 0, '槽位释放');
  const after = scheduler.workerLoad().claude;
  assert.equal(after.running, 0);
  assert.equal(after.queued, 0);
  assert.ok(after.lastAt, '跑过的 Worker 记下最近一次接活');
  assert.equal(scheduler.getTask(first.id).status, 'done');
  // 都空闲后，按 Worker 列表从上到下的顺序优先（当前 claude 在 dsh 上面）。
  const next = pickWorker({ text: '修复登录页的 bug', workers: workers.workerCatalog({ load: scheduler.workerLoad() }) });
  assert.equal(next.worker, 'claude');

  // 把 dsh 上移到 claude 上面：列表顺序和全闲派活优先级一起变。
  const moved = workers.moveWorker('dsh', 'up');
  assert.deepEqual(Object.keys(moved), ['dsh', 'claude']);
  assert.equal(moved.dsh.order, 0);
  assert.equal(moved.claude.order, 1);
  const afterMove = pickWorker({ text: '修复登录页的 bug', workers: workers.workerCatalog({ load: scheduler.workerLoad() }) });
  assert.equal(afterMove.worker, 'dsh');

  // reorderWorkers 支持一次性拖拽重排，并持久化到数据库。
  const reordered = workers.reorderWorkers(['claude', 'dsh']);
  assert.deepEqual(Object.keys(reordered), ['claude', 'dsh']);
  const afterReorder = pickWorker({ text: '修复登录页的 bug', workers: workers.workerCatalog({ load: scheduler.workerLoad() }) });
  assert.equal(afterReorder.worker, 'claude');
});
