// 调度器集成测试：用临时数据目录和假 Worker 插件，验证取消、超时、重试和按 Worker 限并发。
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-scheduler-'));
process.env.JINGJING_DATA_DIR = dataDir;

const { validateManifest } = await import('../src/plugin-spec.js');
const workers = await import('../src/workers.js');
const scheduler = await import('../src/scheduler.js');

test.after(() => removeTemp(dataDir));

function fakeWorker(id, worker, execute) {
  const manifest = validateManifest({ id, kind: 'worker', name: id, entry: 'index.js', worker });
  // 内存里的假插件没有入口文件，测试调度逻辑时在主线程执行；线程隔离单独测。
  workers.registerWorkerPlugin({ manifest, module: { execute }, dir: path.join(dataDir, 'plugins', id), isolate: false });
}

/** 一个手动放行的 Worker：execute 挂起，直到测试调用 release(result)。 */
function gatedWorker(id, worker = {}) {
  const calls = [];
  fakeWorker(id, worker, (task, ctx) => new Promise((resolve) => {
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
const status = (id) => scheduler.getTask(id).status;
const eventTypes = (id) => scheduler.taskEvents(id).map((e) => e.type);

test('取消后 Worker 再返回 failed，任务也不会被重试复活', async () => {
  const calls = gatedWorker('gate-cancel', { retries: 1 });
  const task = scheduler.createTask({ title: '取消', prompt: 'x', worker: 'gate-cancel' });
  await waitFor(() => calls.length === 1, 'Worker 开始执行');
  scheduler.cancel(task.id);
  assert.equal(calls[0].ctx.signal.aborted, true);
  calls[0].release({ status: 'failed', summary: '被中止' });
  await waitFor(() => scheduler.stats().running === 0, '槽位释放');
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(status(task.id), 'cancelled');
  assert.equal(calls.length, 1);
  assert.ok(!eventTypes(task.id).includes('task/retry'));
});

test('取消后 Worker 再返回 done，也不会覆盖成已完成', async () => {
  const calls = gatedWorker('gate-cancel-done');
  const task = scheduler.createTask({ title: '取消2', prompt: 'x', worker: 'gate-cancel-done' });
  await waitFor(() => calls.length === 1, 'Worker 开始执行');
  scheduler.cancel(task.id);
  calls[0].release({ status: 'done', summary: '其实做完了' });
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(status(task.id), 'cancelled');
});

test('超时：按 Worker 的 timeoutMinutes 中止，标记失败且不自动重试', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const calls = gatedWorker('gate-timeout', { timeoutMinutes: 1, retries: 2 });
    const task = scheduler.createTask({ title: '超时', prompt: 'x', worker: 'gate-timeout' });
    await waitFor(() => calls.length === 1, 'Worker 开始执行');
    mock.timers.tick(59 * 1000);
    await tick();
    assert.equal(status(task.id), 'running');
    mock.timers.tick(1000);
    await waitFor(() => status(task.id) === 'failed', '超时失败');
    assert.equal(calls[0].ctx.signal.reason, 'timeout');
    assert.match(scheduler.getTask(task.id).error, /超过 1 分钟/);
    assert.equal(calls.length, 1);
    assert.equal(scheduler.stats().running, 0);
  } finally {
    mock.timers.reset();
  }
});

test('重试次数由 Worker 声明；retryable: false 的失败不重试', async () => {
  let runs = 0;
  fakeWorker('flaky', { retries: 1 }, async () => { runs += 1; return { status: 'failed', summary: `第 ${runs} 次失败` }; });
  const task = scheduler.createTask({ title: '重试', prompt: 'x', worker: 'flaky' });
  await waitFor(() => status(task.id) === 'failed', '重试后失败');
  assert.equal(runs, 2);
  assert.equal(scheduler.getTask(task.id).attempts, 2);

  let fatalRuns = 0;
  fakeWorker('fatal', { retries: 3 }, async () => { fatalRuns += 1; return { status: 'failed', summary: '配置错误', retryable: false }; });
  const fatal = scheduler.createTask({ title: '不可重试', prompt: 'x', worker: 'fatal' });
  await waitFor(() => status(fatal.id) === 'failed', '直接失败');
  assert.equal(fatalRuns, 1);

  let defaultRuns = 0;
  fakeWorker('no-retry', {}, async () => { defaultRuns += 1; return { status: 'failed', summary: '失败' }; });
  const plain = scheduler.createTask({ title: '默认不重试', prompt: 'x', worker: 'no-retry' });
  await waitFor(() => status(plain.id) === 'failed', '默认失败');
  assert.equal(defaultRuns, 1);
});

test('按 Worker 限并发：一个 Worker 满了，不挡别的 Worker 的任务', async () => {
  const slow = gatedWorker('slow-agent', { concurrency: 1 });
  const quick = gatedWorker('quick-text', { concurrency: 2 });
  const a = scheduler.createTask({ title: 'slow-1', prompt: 'x', worker: 'slow-agent' });
  const b = scheduler.createTask({ title: 'slow-2', prompt: 'x', worker: 'slow-agent' });
  const c = scheduler.createTask({ title: 'quick-1', prompt: 'x', worker: 'quick-text' });
  await waitFor(() => slow.length === 1 && quick.length === 1, '两个 Worker 各跑一个');
  assert.equal(status(a.id), 'running');
  assert.equal(status(b.id), 'queued');
  assert.equal(status(c.id), 'running');

  slow[0].release({ status: 'done', summary: 'ok' });
  await waitFor(() => slow.length === 2, 'slow-2 接着跑');
  assert.equal(status(b.id), 'running');
  slow[1].release({ status: 'done', summary: 'ok' });
  quick[0].release({ status: 'done', summary: 'ok' });
  await waitFor(() => scheduler.stats().running === 0, '全部结束');
  assert.deepEqual([a, b, c].map((t) => status(t.id)), ['done', 'done', 'done']);
});

test('插件抛异常或返回非法结果时转成失败，不会卡住队列', async () => {
  fakeWorker('throws', {}, async () => { throw new Error('boom'); });
  fakeWorker('bad-result', {}, async () => ({ status: 'weird' }));
  const t1 = scheduler.createTask({ title: '抛异常', prompt: 'x', worker: 'throws' });
  const t2 = scheduler.createTask({ title: '坏结果', prompt: 'x', worker: 'bad-result' });
  await waitFor(() => status(t1.id) === 'failed' && status(t2.id) === 'failed', '两个都失败');
  assert.match(scheduler.getTask(t1.id).error, /boom/);
  assert.match(scheduler.getTask(t2.id).error, /未知状态/);
  assert.equal(scheduler.stats().running, 0);
});

test('内置 Worker 通过同一个加载器注册，并能在演示模式下执行', async () => {
  const errors = await workers.loadBuiltinWorkers();
  assert.deepEqual(errors, []);
  const avail = workers.availability();
  for (const id of ['llm', 'file', 'shell', 'claude', 'codex', 'dsh', 'agy']) {
    assert.equal(avail[id]?.source, 'builtin', id);
  }
  assert.equal(avail.memory, undefined, '记忆是静静内置的功能，不是 Worker');
  assert.equal(workers.defaultWorker(), 'llm');
  // 设置里指定了兜底 Worker：没指定 Worker 的任务（包括外部来源的）都交给它。
  const { saveSettings } = await import('../src/db.js');
  saveSettings({ fallbackWorker: 'file' });
  assert.equal(workers.defaultWorker(), 'file');
  saveSettings({ fallbackWorker: '' });
  assert.equal(workers.defaultWorker(), 'llm');
  const task = scheduler.createTask({ title: '回答问题', prompt: '总结一下', worker: 'llm' });
  await waitFor(() => status(task.id) === 'done', '问答 Worker 完成');
});

test('任务结论：done 后可以标完成/待确认，非法值和运行中的任务会被拒绝', async () => {
  fakeWorker('quick-outcome', { abilities: ['text'] }, async () => ({ status: 'done', summary: '好了' }));
  const task = scheduler.createTask({ title: '测试结论', prompt: '随便做点', worker: 'quick-outcome' });
  await waitFor(() => status(task.id) === 'done', '任务结束');

  assert.equal(scheduler.updateTask(task.id, { outcome: 'proposed' }).outcome, 'proposed');
  assert.ok(eventTypes(task.id).includes('task/outcome'));
  assert.equal(scheduler.updateTask(task.id, { outcome: 'completed' }).outcome, 'completed');
  assert.throws(() => scheduler.updateTask(task.id, { outcome: '半成品' }), /不认识的结论/);
  assert.equal(scheduler.updateTask(task.id, { outcome: null }).outcome, null);

  const gated = gatedWorker('slow-outcome', { abilities: ['text'] });
  const running = scheduler.createTask({ title: '跑着的任务', prompt: 'x', worker: 'slow-outcome' });
  await waitFor(() => status(running.id) === 'running', '开始执行');
  assert.throws(() => scheduler.updateTask(running.id, { outcome: 'completed' }), /正在执行|还没结束/);
  gated[0].release({ status: 'done', summary: 'ok' });
});

test('只跟踪：恢复调度后不会执行，点「开始执行」才交给 Worker', async () => {
  const { saveSettings } = await import('../src/db.js');
  const calls = gatedWorker('gate-held');
  saveSettings({ queuePaused: true });
  let a, b, c;
  try {
    a = scheduler.createTask({ title: '不想做的', prompt: 'x', worker: 'gate-held' });
    b = scheduler.createTask({ title: '也不想做', prompt: 'x', worker: 'gate-held' });
    c = scheduler.createTask({ title: '建时就只跟踪', prompt: 'x', worker: 'gate-held', held: true });
    assert.equal(status(c.id), 'held');
    assert.equal(scheduler.holdQueued(), 2);
    assert.equal(status(a.id), 'held');
    assert.equal(status(b.id), 'held');
    assert.equal(scheduler.stats().counts.held, 3);
    assert.equal(scheduler.stats().active, 0);
  } finally {
    saveSettings({ queuePaused: false });
  }
  scheduler.kick();
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(calls.length, 0, '恢复调度后只跟踪的任务不该被执行');

  // 只跟踪的不能接着做，也不能再次 release 非 held 的任务
  assert.throws(() => scheduler.continueTask(a.id, '接着'), /只跟踪/);

  scheduler.releaseTask(a.id);
  await waitFor(() => calls.length === 1, '开始执行后交给 Worker');
  assert.equal(calls[0].task.id, a.id);
  assert.throws(() => scheduler.holdTask(a.id), /正在执行/);
  assert.throws(() => scheduler.releaseTask(a.id), /不是只跟踪/);
  calls[0].release({ status: 'done', summary: 'ok' });
  await waitFor(() => status(a.id) === 'done', '完成');

  // 结束的卡也可以转为只跟踪；停掉只跟踪的卡走正常的取消
  scheduler.holdTask(a.id);
  assert.equal(status(a.id), 'held');
  assert.equal(scheduler.getTask(a.id).result, 'ok', '转只跟踪不清结果');
  scheduler.cancel(b.id);
  assert.equal(status(b.id), 'cancelled');
  assert.ok(eventTypes(c.id).includes('task/created'));
  assert.ok(eventTypes(b.id).includes('task/held'));
  assert.ok(eventTypes(a.id).includes('task/released'));
});

test('等拍板的任务转为只跟踪：审批作废', async () => {
  const calls = gatedWorker('gate-held-approval');
  const task = scheduler.createTask({ title: '问一下', prompt: 'x', worker: 'gate-held-approval' });
  await waitFor(() => calls.length === 1, 'Worker 开始执行');
  calls[0].release({ status: 'needs_approval', approval: { question: '做吗？', options: ['做', '不做'] } });
  await waitFor(() => status(task.id) === 'waiting_approval', '等拍板');
  const approvalId = scheduler.getTask(task.id).approval_id;
  scheduler.holdTask(task.id);
  assert.equal(status(task.id), 'held');
  assert.equal(scheduler.getApproval(approvalId).status, 'expired');
  assert.equal(scheduler.getTask(task.id).approval_id, null);
});

test('结论：Worker 用 [[OUTCOME]] 标记给出结论，记下并从结果里去掉；接着做时清空', async () => {
  fakeWorker('outcome-worker', {}, async () => ({ status: 'done', summary: '方案写好了，等你确认。\n[[OUTCOME]] proposed' }));
  const task = scheduler.createTask({ title: '出方案', prompt: 'x', worker: 'outcome-worker' });
  await waitFor(() => status(task.id) === 'done', '完成');
  const done = scheduler.getTask(task.id);
  assert.equal(done.outcome, 'proposed');
  assert.equal(done.result, '方案写好了，等你确认。');
  assert.ok(scheduler.taskEvents(task.id).some((e) => e.type === 'task/outcome' && e.data.by === 'worker'));

  fakeWorker('outcome-worker', {}, async () => ({ status: 'done', summary: '按确认的方案做完了。' }));
  scheduler.continueTask(task.id, '就按方案一');
  assert.equal(scheduler.getTask(task.id).outcome, null, '新的一轮开始，上一轮的结论作废');
  await waitFor(() => status(task.id) === 'done', '第二轮完成');
  assert.equal(scheduler.getTask(task.id).outcome, null);
});

test('只跟踪任务开始执行：返回 pump 后的实时状态、移出只跟踪计数并清空旧结论', async () => {
  const { saveSettings } = await import('../src/db.js');
  const { bus } = await import('../src/events.js');
  const calls = gatedWorker('gate-held-sync');
  const task = scheduler.createTask({ title: '有结论再只跟踪', prompt: 'x', worker: 'gate-held-sync' });
  await waitFor(() => calls.length === 1, '首次执行');
  calls[0].release({ status: 'done', summary: '方案待定', outcome: 'proposed' });
  await waitFor(() => status(task.id) === 'done', '首次完成');
  assert.equal(scheduler.getTask(task.id).outcome, 'proposed');

  scheduler.holdTask(task.id);
  const heldBefore = scheduler.stats().counts.held || 0;
  assert.equal(status(task.id), 'held');

  const statsEvents = [];
  const off = bus.on(({ type, payload }) => {
    if (type === 'stats/updated') statsEvents.push(payload);
  });
  try {
    const released = scheduler.releaseTask(task.id);
    assert.equal(released.status, 'running', 'releaseTask 应返回 pump 后的最新状态而非旧的 queued');
    assert.equal(released.outcome, null, '重新执行时应清空上一轮的结论');
    assert.equal(scheduler.stats().counts.held || 0, heldBefore - 1, '只跟踪计数应同步减一');
    assert.ok(statsEvents.length >= 1, '应推送 stats/updated');
    assert.equal(statsEvents.at(-1).counts.held || 0, heldBefore - 1);

    await waitFor(() => calls.length === 2, '第二次执行');
    calls[1].release({ status: 'done', summary: '重新做完了' });
    await waitFor(() => status(task.id) === 'done', '第二次完成');

    // 调度暂停时：仍应移出只跟踪并停在 queued
    scheduler.holdTask(task.id);
    const heldPausedBefore = scheduler.stats().counts.held || 0;
    saveSettings({ queuePaused: true });
    try {
      const queued = scheduler.releaseTask(task.id);
      assert.equal(queued.status, 'queued');
      assert.equal(scheduler.stats().counts.held || 0, heldPausedBefore - 1);
    } finally {
      saveSettings({ queuePaused: false });
    }
    scheduler.kick();
    await waitFor(() => calls.length === 3, '恢复调度后执行');
    calls[2].release({ status: 'done', summary: '完成' });
    await waitFor(() => status(task.id) === 'done', '第三次完成');

    // retryTask 对只跟踪任务同样移出只跟踪、更新 stats 并返回 pump 后的状态
    scheduler.holdTask(task.id);
    const heldRetryBefore = scheduler.stats().counts.held || 0;
    statsEvents.length = 0;
    const retried = scheduler.retryTask(task.id);
    assert.equal(retried.status, 'running');
    assert.equal(scheduler.stats().counts.held || 0, heldRetryBefore - 1);
    assert.ok(statsEvents.length >= 1);
    await waitFor(() => calls.length === 4, 'retry 后执行');
    calls[3].release({ status: 'done', summary: '重试完成' });
    await waitFor(() => status(task.id) === 'done', '重试完成');
  } finally {
    off();
  }
});

test('手动调度：暂停调度后可手动开启单个任务，不影响其他排队任务，并遵守并发上限', async () => {
  const { saveSettings } = await import('../src/db.js');
  const calls = gatedWorker('gate-manual', { concurrency: 1 });
  saveSettings({ queuePaused: true });
  try {
    const a = scheduler.createTask({ title: '排队 A', prompt: 'a', worker: 'gate-manual' });
    const b = scheduler.createTask({ title: '排队 B', prompt: 'b', worker: 'gate-manual' });
    const held = scheduler.createTask({ title: '只跟踪 C', prompt: 'c', worker: 'gate-manual', held: true });
    assert.equal(status(a.id), 'queued');
    assert.equal(status(b.id), 'queued');
    assert.equal(status(held.id), 'held');

    // 手动开启排队中的 A：立刻开始执行，B 保持 queued
    const started = scheduler.startTask(a.id);
    assert.equal(started.status, 'running');
    await waitFor(() => calls.length === 1, 'A 开始执行');
    assert.equal(calls[0].task.id, a.id);
    assert.equal(status(b.id), 'queued');
    assert.ok(scheduler.taskEvents(a.id).some((e) => e.type === 'task/started' && e.data?.manual === true));

    // Worker 并发已满（1）时再手动开启 B：拒绝，B 仍保持 queued
    assert.throws(() => scheduler.startTask(b.id), /并发上限|执行/);
    assert.equal(status(b.id), 'queued');

    // A 做完后，调度仍处于暂停状态，B 不会被自动拉起
    calls[0].release({ status: 'done', summary: 'A 做完了', outcome: 'completed' });
    await waitFor(() => status(a.id) === 'done', 'A 本轮结束');
    for (let i = 0; i < 15; i += 1) await tick();
    assert.equal(calls.length, 1, '暂停调度时不会自动拉起排队中的 B');
    assert.equal(status(b.id), 'queued');
    // 静静做完只能走进本轮已结束，即使 Worker 传了 completed 也不会归档
    assert.equal(scheduler.getTask(a.id).outcome, null);
    assert.equal(scheduler.getTask(a.id).archived, false);

    // 暂停调度时直接手动开启「只跟踪」任务 C
    const startedHeld = scheduler.startTask(held.id);
    assert.equal(startedHeld.status, 'running');
    await waitFor(() => calls.length === 2, 'C 手动开启执行');
    assert.equal(calls[1].task.id, held.id);
    calls[1].release({ status: 'done', summary: 'C 做完了' });
    await waitFor(() => status(held.id) === 'done', 'C 本轮结束');

    // 暂停调度时直接手动开启已结束的 A（重跑）
    const restarted = scheduler.startTask(a.id);
    assert.equal(restarted.status, 'running');
    await waitFor(() => calls.length === 3, 'A 手动重跑');
    calls[2].release({ status: 'done', summary: 'A 第二次做完' });
    await waitFor(() => status(a.id) === 'done', 'A 第二次结束');
    assert.equal(status(b.id), 'queued', 'B 全程未被自动调度');

    scheduler.cancel(b.id);
  } finally {
    saveSettings({ queuePaused: false });
  }
});

test('已完成归档：用户选已完成即归档不再展示；停下了与只跟踪也支持切到已完成并可恢复', async () => {
  fakeWorker('quick-archive', {}, async () => ({ status: 'done', summary: '做好了\n[[OUTCOME]] completed' }));
  const doneTask = scheduler.createTask({ title: '本轮结束任务', prompt: 'x', worker: 'quick-archive' });
  await waitFor(() => status(doneTask.id) === 'done', '任务本轮结束');
  assert.equal(scheduler.getTask(doneTask.id).outcome, null, '静静做完只能走进本轮已结束');
  assert.equal(scheduler.getTask(doneTask.id).archived, false);
  assert.ok(scheduler.listTasks({ limit: 200 }).some((t) => t.id === doneTask.id));

  // 用户手动选已完成 -> 归档，不再在任务列表展示
  const archivedDone = scheduler.updateTask(doneTask.id, { outcome: 'completed' });
  assert.equal(archivedDone.outcome, 'completed');
  assert.equal(archivedDone.archived, true);
  assert.ok(archivedDone.archived_at);
  assert.ok(!scheduler.listTasks({ limit: 200 }).some((t) => t.id === doneTask.id), '归档后不再在任务列表展示');
  assert.ok(scheduler.listTasks({ limit: 200, archived: true }).some((t) => t.id === doneTask.id), '在已归档列表可查到');

  // 停下了（cancelled）支持切到已完成并归档
  const cancelledTask = scheduler.createTask({ title: '停下的任务', prompt: 'x', worker: 'quick-archive', held: true });
  scheduler.cancel(cancelledTask.id);
  assert.equal(status(cancelledTask.id), 'cancelled');
  const archivedCancelled = scheduler.updateTask(cancelledTask.id, { outcome: 'completed' });
  assert.equal(archivedCancelled.outcome, 'completed');
  assert.equal(archivedCancelled.archived, true);
  assert.ok(!scheduler.listTasks({ limit: 200 }).some((t) => t.id === cancelledTask.id));

  // 只跟踪（held）支持切到已完成并归档
  const heldTask = scheduler.createTask({ title: '只跟踪任务', prompt: 'x', worker: 'quick-archive', held: true });
  const heldBefore = scheduler.stats().counts.held || 0;
  const archivedBefore = scheduler.stats().archived || 0;
  const archivedHeld = scheduler.updateTask(heldTask.id, { outcome: 'completed' });
  assert.equal(archivedHeld.outcome, 'completed');
  assert.equal(archivedHeld.archived, true);
  assert.ok(archivedHeld.finished_at);
  assert.ok(!scheduler.listTasks({ limit: 200 }).some((t) => t.id === heldTask.id));
  assert.equal(scheduler.stats().counts.held || 0, heldBefore - 1, '归档后不再计入只跟踪数量');
  assert.equal(scheduler.stats().archived, archivedBefore + 1);

  // 取消归档：恢复回任务列表并回到原状态（held / cancelled / done）
  const restoredHeld = scheduler.updateTask(heldTask.id, { archived: false });
  assert.equal(restoredHeld.archived, false);
  assert.equal(restoredHeld.outcome, null);
  assert.equal(restoredHeld.status, 'held');
  assert.ok(scheduler.listTasks({ limit: 200 }).some((t) => t.id === heldTask.id));

  const restoredCancelled = scheduler.updateTask(cancelledTask.id, { archived: false });
  assert.equal(restoredCancelled.archived, false);
  assert.equal(restoredCancelled.outcome, null);
  assert.equal(restoredCancelled.status, 'cancelled');
  assert.ok(scheduler.listTasks({ limit: 200 }).some((t) => t.id === cancelledTask.id));
});

test('优先级调整与拖拽排序：支持直接改优先级和拖拽重排，调度器按调整后的顺序执行', async () => {
  const { saveSettings } = await import('../src/db.js');
  const { bus } = await import('../src/events.js');
  const calls = gatedWorker('gate-prio', { concurrency: 1 });
  const reorderedEvents = [];
  const off = bus.on(({ type, payload }) => {
    if (type === 'tasks/reordered') reorderedEvents.push(payload.tasks);
  });

  saveSettings({ queuePaused: true });
  try {
    const t1 = scheduler.createTask({ title: '任务 1', prompt: '1', worker: 'gate-prio', priority: 2 });
    const t2 = scheduler.createTask({ title: '任务 2', prompt: '2', worker: 'gate-prio', priority: 2 });
    const t3 = scheduler.createTask({ title: '任务 3', prompt: '3', worker: 'gate-prio', priority: 3 });

    // 拖拽：把 t3 拖到 t1 前面并升为 P1，顺序变为 [t3, t1, t2]
    const prevUpdated = scheduler.getTask(t1.id).updated_at;
    const updated = scheduler.reorderTasks([t3.id, t1.id, t2.id], { movedId: t3.id, priority: 1 });
    assert.equal(updated.length, 3);
    assert.equal(scheduler.getTask(t3.id).priority, 1);
    assert.equal(scheduler.getTask(t3.id).sort_order, 10);
    assert.equal(scheduler.getTask(t1.id).sort_order, 20);
    assert.equal(scheduler.getTask(t2.id).sort_order, 30);
    assert.equal(scheduler.getTask(t1.id).updated_at, prevUpdated, '拖拽重排不污染未改动任务的 updated_at');
    assert.ok(reorderedEvents.length >= 1, '应推送 tasks/reordered 事件');
    assert.ok(scheduler.taskEvents(t3.id).some((e) => e.type === 'task/edited' && e.data?.from?.priority === 3 && e.data?.to?.priority === 1));

    // 同优先级内再拖拽：把 t2 拖到 t1 前面（两者都是 P2）
    scheduler.reorderTasks([t3.id, t2.id, t1.id], { movedId: t2.id, priority: 2 });
    assert.ok(scheduler.getTask(t2.id).sort_order < scheduler.getTask(t1.id).sort_order);

    // 列表返回顺序也按 priority ASC, sort_order ASC 排列
    const queuedInList = scheduler.listTasks({ limit: 200 }).filter((t) => [t1.id, t2.id, t3.id].includes(t.id));
    assert.deepEqual(queuedInList.map((t) => t.id), [t3.id, t2.id, t1.id]);

    // 恢复调度后，pump() 严格按拖拽后的顺序执行：t3 -> t2 -> t1
    saveSettings({ queuePaused: false });
    scheduler.kick();
    await waitFor(() => calls.length === 1, '第 1 个应先跑 t3');
    assert.equal(calls[0].task.id, t3.id);

    // 执行中的任务也支持只调整优先级（不报错）
    const raised = scheduler.updateTask(t3.id, { priority: 2 });
    assert.equal(raised.priority, 2);

    calls[0].release({ status: 'done', summary: 't3 ok' });
    await waitFor(() => calls.length === 2, '第 2 个应跑 t2');
    assert.equal(calls[1].task.id, t2.id);

    calls[1].release({ status: 'done', summary: 't2 ok' });
    await waitFor(() => calls.length === 3, '第 3 个应跑 t1');
    assert.equal(calls[2].task.id, t1.id);

    calls[2].release({ status: 'done', summary: 't1 ok' });
    await waitFor(() => status(t1.id) === 'done', '全部结束');
  } finally {
    saveSettings({ queuePaused: false });
    off();
  }
});

test('每轮结果保存与查询：多轮接着做、拍板续跑、执行中及老数据回填都能看全每轮结果', async () => {
  const { db } = await import('../src/db.js');
  const calls = gatedWorker('gate-rounds');
  const task = scheduler.createTask({ title: '多轮任务', prompt: '先出方案', worker: 'gate-rounds' });

  // 第 1 轮：产出超过 2500 字的完整方案（验证不被 2000 字截断），并停在待确认方案
  await waitFor(() => calls.length === 1, '第 1 轮开始');
  const round1Text = `第 1 轮完整方案：\n${'方案细节。'.repeat(600)}`;
  calls[0].release({ status: 'done', summary: round1Text, outcome: 'proposed' });
  await waitFor(() => status(task.id) === 'done', '第 1 轮结束');

  // 第 2 轮：主人接着做，Worker 问拍板并附带中间分析
  scheduler.continueTask(task.id, '按方案一实现并补测试');
  await waitFor(() => calls.length === 2, '第 2 轮开始');
  // 第 2 轮执行中时，第 1 轮结果仍完整可见，第 2 轮不会误把第 1 轮结果贴过来
  const midRounds = scheduler.taskRounds(task.id);
  assert.equal(midRounds.length, 2);
  assert.equal(midRounds[0].result, round1Text);
  assert.equal(midRounds[0].outcome, 'proposed');
  assert.equal(midRounds[1].status, 'running');
  assert.equal(midRounds[1].note, '追问：按方案一实现并补测试');
  assert.equal(midRounds[1].result, '');

  calls[1].release({
    status: 'needs_approval',
    summary: '第 2 轮初步排查：发现两种测试方案。',
    approval: { question: '用哪种方案？', options: ['方案 A', '方案 B'] }
  });
  await waitFor(() => status(task.id) === 'waiting_approval', '第 2 轮等拍板');

  // 第 3 轮：主人拍板后继续完成
  const approvalId = scheduler.getTask(task.id).approval_id;
  scheduler.approve(approvalId, 0);
  await waitFor(() => calls.length === 3, '第 3 轮开始');
  calls[2].release({ status: 'done', summary: '第 3 轮结果：已按方案 A 写完代码并跑通测试。' });
  await waitFor(() => status(task.id) === 'done', '第 3 轮结束');

  const allRounds = scheduler.taskRounds(task.id);
  assert.equal(allRounds.length, 3);
  assert.equal(allRounds[0].index, 1);
  assert.equal(allRounds[0].result, round1Text);
  assert.equal(allRounds[1].index, 2);
  assert.equal(allRounds[1].status, 'waiting_approval');
  assert.equal(allRounds[1].note, '追问：按方案一实现并补测试');
  assert.equal(allRounds[1].result, '第 2 轮初步排查：发现两种测试方案。');
  assert.equal(allRounds[2].index, 3);
  assert.equal(allRounds[2].status, 'done');
  assert.equal(allRounds[2].note, '拍板：方案 A');
  assert.equal(allRounds[2].result, '第 3 轮结果：已按方案 A 写完代码并跑通测试。');

  // 模拟升级前的老数据（task_runs.result / prompt_note 为空）：应能从事件和 transcript 自动回填
  db.prepare('UPDATE task_runs SET result = NULL, prompt_note = NULL WHERE task_id = ?').run(task.id);
  const legacyRounds = scheduler.taskRounds(task.id);
  assert.equal(legacyRounds.length, 3);
  assert.match(legacyRounds[0].result, /第 1 轮完整方案/);
  assert.equal(legacyRounds[1].note, '追问：按方案一实现并补测试');
  assert.equal(legacyRounds[2].note, '拍板：方案 A');
  assert.equal(legacyRounds[2].result, '第 3 轮结果：已按方案 A 写完代码并跑通测试。');
});

test('批量改状态：支持已完成归档、只跟踪、停下、重新排队、本轮已结束，不合规项自动跳过', async () => {
  const { saveSettings } = await import('../src/db.js');
  const calls = gatedWorker('gate-batch', { concurrency: 1 });
  saveSettings({ queuePaused: true });
  try {
    const tDone = scheduler.createTask({ title: '已跑完', prompt: 'x', worker: 'gate-batch' });
    const tHeld = scheduler.createTask({ title: '只跟踪', prompt: 'x', worker: 'gate-batch', held: true });
    const tCancel = scheduler.createTask({ title: '停下了', prompt: 'x', worker: 'gate-batch', held: true });
    const tQueued = scheduler.createTask({ title: '排队中', prompt: 'x', worker: 'gate-batch' });

    // 让 tDone 跑完一轮且带上 proposed 结论
    scheduler.startTask(tDone.id);
    await waitFor(() => calls.length === 1, 'tDone 开始');
    calls[0].release({ status: 'done', summary: '方案待定', outcome: 'proposed' });
    await waitFor(() => status(tDone.id) === 'done', 'tDone 结束');
    assert.equal(scheduler.getTask(tDone.id).outcome, 'proposed');

    scheduler.cancel(tCancel.id);
    assert.equal(status(tCancel.id), 'cancelled');

    // 校验非法参数
    assert.throws(() => scheduler.batchStatus([tDone.id], 'unknown'), /不支持/);
    assert.throws(() => scheduler.batchStatus([], 'completed'), /至少一个/);

    // 批量清除等待结论 -> 本轮已结束（只对 done 生效，其余自动跳过）
    const rRound = scheduler.batchStatus([tDone.id, tHeld.id], 'round_done');
    assert.equal(rRound.count, 1);
    assert.equal(rRound.skippedCount, 1);
    assert.equal(scheduler.getTask(tDone.id).outcome, null);

    // 批量标已完成（归档）：done / held / cancelled 成功并移出任务列表，queued 跳过
    const rComplete = scheduler.batchStatus([tDone.id, tHeld.id, tCancel.id, tQueued.id], 'completed');
    assert.equal(rComplete.count, 3);
    assert.equal(rComplete.skippedCount, 1);
    assert.equal(rComplete.skipped[0].id, tQueued.id);
    const activeIds = scheduler.listTasks({ limit: 200 }).map((t) => t.id);
    assert.ok(!activeIds.includes(tDone.id));
    assert.ok(!activeIds.includes(tHeld.id));
    assert.ok(!activeIds.includes(tCancel.id));
    assert.ok(activeIds.includes(tQueued.id));

    // 批量转为只跟踪：排队中 + 已归档的都能转回只跟踪并回到活跃列表
    const rHeld = scheduler.batchStatus([tQueued.id, tCancel.id], 'held');
    assert.equal(rHeld.count, 2);
    assert.equal(status(tQueued.id), 'held');
    assert.equal(status(tCancel.id), 'held');
    assert.equal(scheduler.getTask(tCancel.id).archived, false);

    // 批量重新排队（开始执行）：只跟踪 -> queued
    const rQueued = scheduler.batchStatus([tQueued.id, tCancel.id], 'queued');
    assert.equal(rQueued.count, 2);
    assert.equal(status(tQueued.id), 'queued');
    assert.equal(status(tCancel.id), 'queued');

    // 批量停下：queued -> cancelled
    const rCancelled = scheduler.batchStatus([tQueued.id, tCancel.id], 'cancelled');
    assert.equal(rCancelled.count, 2);
    assert.equal(status(tQueued.id), 'cancelled');
    assert.equal(status(tCancel.id), 'cancelled');
  } finally {
    saveSettings({ queuePaused: false });
  }
});
