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
