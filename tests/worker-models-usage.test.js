// 编码 Worker 的真实模型查询、模型切换参数、用量/限额查询与宿主层缓存测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute as codexExecute, listModels as codexListModels, getUsage as codexGetUsage } from '../workers/codex/index.js';
import { estimateTokens, extractApproval } from '../src/worker-runtime.js';
import { validateManifest } from '../src/plugin-spec.js';
import { removeTemp } from './temp.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-worker-models-'));
process.env.JINGJING_DATA_DIR = dataDir;
test.after(() => removeTemp(dataDir));

test('四个编码 Worker 的 plugin.json 配置均通过 manifest 校验', () => {
  for (const id of ['agy', 'claude', 'codex', 'dsh']) {
    const file = path.resolve('workers', id, 'plugin.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const valid = validateManifest(raw, id);
    assert.equal(valid.id, id);
    assert.ok(valid.config.some((f) => f.key === 'model'), `${id} 应声明 model 配置字段`);
  }
});

test('codex：execute 透传 -m 与 model_reasoning_effort，支持 app-server 与缓存查询模型和限额', async () => {
  const calls = [];
  const res = await codexExecute({ prompt: '修一下样式' }, {
    which: () => '/fake/codex',
    workspace: '/tmp/ws',
    permissions: { level: 'edit' },
    config: { model: 'gpt-5.4-codex', effort: 'high' },
    emit: async () => {},
    exec: async (bin, args) => {
      calls.push(args);
      return { code: 0, stdout: '改好了', stderr: '' };
    },
    parseApproval: extractApproval,
    estimateTokens
  });
  assert.equal(res.status, 'done');
  assert.equal(calls[0][calls[0].indexOf('-m') + 1], 'gpt-5.4-codex');
  assert.equal(calls[0][calls[0].indexOf('-c') + 1], 'model_reasoning_effort="high"');

  const fakeRpc = async (bin, args, { onStart, onEvent }) => {
    assert.deepEqual(args, ['app-server']);
    let resolved;
    const send = (msg) => {
      if (msg.method === 'initialize') {
        onEvent({ id: msg.id, result: {} }, { send, done: (v) => { resolved = v; }, fail: (e) => { throw e; } });
      } else if (msg.method === 'model/list') {
        onEvent({
          id: msg.id,
          result: {
            data: [
              { id: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }
            ]
          }
        }, { send, done: (v) => { resolved = v; }, fail: (e) => { throw e; } });
      } else if (msg.method === 'account/rateLimits/read') {
        onEvent({
          id: msg.id,
          result: {
            rateLimits: {
              planType: 'plus',
              primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796200000 },
              secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1796700000 }
            }
          }
        }, { send, done: (v) => { resolved = v; }, fail: (e) => { throw e; } });
      }
    };
    onStart({ send, done: (v) => { resolved = v; }, fail: (e) => { throw e; } });
    return resolved;
  };

  const models = await codexListModels({ model: 'gpt-5.4-codex' }, { which: () => '/fake/codex', queryNdjson: fakeRpc });
  assert.equal(models.models.length, 1);
  assert.deepEqual(models.models[0].efforts, ['low', 'high']);
  assert.equal(models.source, 'codex app-server');

  const usage = await codexGetUsage({}, { which: () => '/fake/codex', queryNdjson: fakeRpc, localStats: { localTasks: 1, localTokens: 500 } });
  assert.equal(usage.plan, 'Codex (plus)');
  assert.equal(usage.windows.length, 2);
  assert.equal(usage.windows[0].remainingPct, 75);
  assert.equal(usage.windows[0].label, '5小时');
  assert.equal(usage.windows[1].remainingPct, 60);
  assert.equal(usage.windows[1].label, '周限额');

  // app-server 失败时回退读本地 ~/.codex/models_cache.json
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-codex-home-'));
  try {
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.codex', 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'gpt-5.3-codex', display_name: 'GPT-5.3 Codex' }]
    }));
    const savedCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const fallback = await codexListModels({}, {
        which: () => '/fake/codex',
        home: fakeHome,
        queryNdjson: async () => { throw new Error('unsupported'); }
      });
      assert.equal(fallback.source, 'codex models_cache');
      assert.equal(fallback.models[0].id, 'gpt-5.3-codex');
    } finally {
      if (savedCodexHome !== undefined) process.env.CODEX_HOME = savedCodexHome;
    }
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('宿主层 workers.js：availability 暴露能力标记，listWorkerModels / getWorkerUsage 命中缓存且支持强制刷新', async () => {
  const workers = await import('../src/workers.js');
  let modelCalls = 0;
  let usageCalls = 0;
  workers.registerWorkerPlugin({
    manifest: validateManifest({
      id: 'mock-coder',
      name: 'Mock Coder',
      entry: 'index.js',
      kind: 'worker',
      worker: { abilities: ['code'] },
      config: [{ key: 'model', label: '模型', type: 'text' }]
    }, 'mock-coder'),
    dir: os.tmpdir(),
    isolate: false,
    module: {
      detect: () => ({ available: true, detail: 'ok' }),
      execute: async () => ({ status: 'done', summary: 'ok' }),
      listModels: async (cfg) => {
        modelCalls += 1;
        return { models: [{ id: `m-${modelCalls}`, label: `Model ${modelCalls}` }], current: cfg.model || '', source: 'mock' };
      },
      getUsage: async (cfg, ctx) => {
        usageCalls += 1;
        return { plan: 'Pro', windows: [{ id: '5h', label: '5小时', remainingPct: 80 }], stats: ctx.localStats, updatedAt: Date.now() };
      }
    }
  });

  const avail = workers.availability();
  assert.equal(avail['mock-coder'].supportsModels, true);
  assert.equal(avail['mock-coder'].supportsUsage, true);

  const m1 = await workers.listWorkerModels('mock-coder');
  const m2 = await workers.listWorkerModels('mock-coder');
  assert.equal(modelCalls, 1, '第二次应命中缓存');
  assert.equal(m2.cached, true);
  assert.equal(m1.models[0].id, 'm-1');

  // 只改 model 配置时不应清空账号模型列表缓存
  workers.saveWorkerConfig('mock-coder', { config: { model: 'm-1' } });
  const m3 = await workers.listWorkerModels('mock-coder');
  assert.equal(modelCalls, 1, '切模型不重复拉账号列表');
  assert.equal(m3.current, 'm-1');

  const m4 = await workers.listWorkerModels('mock-coder', { refresh: true });
  assert.equal(modelCalls, 2, 'refresh=true 强制重新拉取');
  assert.equal(m4.models[0].id, 'm-2');

  const u1 = await workers.getWorkerUsage('mock-coder');
  const u2 = await workers.getWorkerUsage('mock-coder');
  assert.equal(usageCalls, 1);
  assert.equal(u2.cached, true);
  assert.equal(u1.windows[0].remainingPct, 80);

  await workers.getWorkerUsage('mock-coder', { refresh: true });
  assert.equal(usageCalls, 2);
});
