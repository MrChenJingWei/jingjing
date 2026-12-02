// Antigravity CLI Worker：参数换算、stream-json 解析、会话续跑和被拦下的权限。
// 用假的 ctx.exec，不会调用真实的 agy。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLineParser, describeStep } from '../workers/agy/stream.js';
import { detect, execute, promptFor, permissionArgs, toAgyRules, argsFor, collectDenials, parseModelsOutput, listModels, parseUsageOutput, getUsage } from '../workers/agy/index.js';
import { extractApproval, estimateTokens, APPROVAL_GUIDE } from '../src/worker-runtime.js';

const line = (event) => `${JSON.stringify(event)}\n`;
const init = (model = 'gemini-4-argon-medium') => line({ type: 'init', cwd: '/tmp/ws', model, tools: [] });
const step = (name, parameters = {}, state = 'running') => line({
  type: 'step_update', step_index: 1, state, tool_name: name, tool_info: { parameters }
});
const result = (text, extra = {}) => line({
  type: 'result',
  status: 'SUCCESS',
  response: text,
  conversation_id: 'conv-1',
  duration_seconds: 3,
  num_turns: 2,
  usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 30 },
  ...extra
});

function fakeCtx({
  outputs,
  sessionId = null,
  recovery = null,
  resume = null,
  followup = null,
  permissions = { level: 'read' },
  config = {},
  extraDirs = [],
  timeoutMinutes = 60
}) {
  const calls = [];
  const emitted = [];
  const checkpoints = [];
  const ctx = {
    which: () => '/fake/agy',
    workspace: '/tmp/ws',
    sessionId,
    recovery,
    resume,
    followup,
    permissionNote: null,
    permissions,
    config,
    extraDirs,
    timeoutMinutes,
    approvalGuide: APPROVAL_GUIDE,
    emit: async (text) => { emitted.push(text); },
    checkpoint: async (data) => { checkpoints.push(data); return data; },
    exec: async (bin, args, { onOutput }) => {
      const output = outputs[calls.length] || { chunks: [], code: 0 };
      calls.push(args);
      // 故意把一行拆成两段，验证跨块拼接。
      for (const chunk of output.chunks) {
        const mid = Math.floor(chunk.length / 2);
        onOutput(chunk.slice(0, mid));
        onOutput(chunk.slice(mid));
      }
      return { code: output.code ?? 0, error: output.error, stdout: output.chunks.join(''), stderr: output.stderr || '' };
    },
    parseApproval: extractApproval,
    estimateTokens
  };
  return { ctx, calls, emitted, checkpoints };
}

test('detect：认 PATH 里的 agy', () => {
  const found = detect({}, { which: () => '/Users/me/.local/bin/agy' });
  assert.equal(found.available, true);
  assert.equal(found.detail, '/Users/me/.local/bin/agy');
  const missing = detect({}, { which: () => null });
  assert.equal(missing.available, false);
  assert.match(missing.detail, /agy/);
});

test('权限换算：Claude 的 Bash 规则 → agy 的 command 规则', () => {
  assert.deepEqual(
    toAgyRules(['Bash(git status:*)', 'Bash(git add:*)', 'Bash', 'Bash(git status:*)', 'Write', 'WebFetch(domain:example.com)']),
    ['command(git status)', 'command(git add)', 'command(*)'],
    '工具名规则不换算，重复的去掉'
  );

  const read = permissionArgs({ permissions: { level: 'read', allow: ['Bash(git diff:*)'] } });
  assert.deepEqual(read, ['--mode', 'plan', '--settings', JSON.stringify({ permissions: { allow: ['command(git diff)'] } })]);

  const edit = permissionArgs({ permissions: { level: 'edit', allow: [] }, extraDirs: ['/extra', '/extra'] });
  assert.deepEqual(edit, ['--mode', 'accept-edits', '--add-dir', '/extra']);

  const full = permissionArgs({ permissions: { level: 'full' } });
  assert.deepEqual(full, ['--dangerously-skip-permissions']);
});

test('命令行：续会话、模型 / 推理强度、打印超时早一分钟', () => {
  const base = { permissions: { level: 'read' }, config: { model: 'gemini-4-argon-medium', effort: 'high' }, timeoutMinutes: 60 };

  const fresh = argsFor({ prompt: '修 bug' }, { ...base, sessionId: null }, { prompt: '修 bug' });
  assert.deepEqual(fresh.slice(0, 4), ['-p', '修 bug', '--output-format', 'stream-json']);
  assert.ok(!fresh.includes('--conversation'));
  assert.deepEqual(fresh.slice(fresh.indexOf('--model')), ['--model', 'gemini-4-argon-medium', '--effort', 'high', '--print-timeout', '59m']);

  const resumed = argsFor({ prompt: '接着做' }, { ...base, sessionId: 'conv-9' });
  assert.equal(resumed[resumed.indexOf('--conversation') + 1], 'conv-9');

  // 超时只有 1 分钟时不设打印超时，交给调度器统一中止。
  assert.ok(!argsFor({ prompt: 'x' }, { ...base, timeoutMinutes: 1 }).includes('--print-timeout'));
});

test('只读权限会把「结论写在回复里」说清楚；要改东西的任务和可改文件时不说', () => {
  const read = promptFor({ prompt: '看一下这段代码' }, { permissions: { level: 'read' }, approvalGuide: APPROVAL_GUIDE });
  assert.match(read, /只读权限/);
  assert.ok(read.includes('[[APPROVAL]]'));

  // 任务本身就要写东西：不劝它别改，让它去试，被拦下后宿主会停下来问主人。
  const writing = promptFor({ prompt: '写一份 README' }, { permissions: { level: 'read' }, approvalGuide: '' });
  assert.doesNotMatch(writing, /只读权限/);

  const edit = promptFor({ prompt: '改一下这段代码' }, { permissions: { level: 'edit' }, approvalGuide: '' });
  assert.doesNotMatch(edit, /只读权限/);
});

test('按行解析 stream-json，忽略非 JSON 行，并认出进度', () => {
  const events = [];
  const parser = createLineParser((event) => events.push(event));
  parser.push('{"type":"ini');
  parser.push('t"}\n不是 JSON\n{"type":"res');
  parser.push('ult"}');
  parser.flush();
  assert.deepEqual(events.map((event) => event.type), ['init', 'result']);

  assert.match(describeStep({ type: 'init', model: 'gemini-4-argon-medium' }), /已启动（gemini-4-argon-medium）/);
  assert.equal(describeStep({ type: 'step_update', tool_name: 'run_command', tool_info: { parameters: { command: 'npm test' } } }), '运行 npm test');
  assert.equal(describeStep({ type: 'step_update', tool_name: 'read_file', state: 'completed', tool_info: { parameters: { file_path: '/x/app.js' } } }), null, '做完的那条不重复报');
  assert.equal(describeStep({ type: 'step_update', tool_name: 'mystery_tool' }), '使用 mystery_tool');
  assert.equal(describeStep({ type: 'other' }), null);
});

test('新会话：实时回传进度，返回结果、会话 id 和用量', async () => {
  const { ctx, calls, emitted, checkpoints } = fakeCtx({
    outputs: [{ chunks: [init(), step('run_command', { command: 'npm test' }), step('read_file', { file_path: '/x/app.js' }), result('改好了')] }]
  });
  const out = await execute({ prompt: '修 bug' }, ctx);

  const args = calls[0];
  assert.deepEqual(args.slice(0, 4), ['-p', args[1], '--output-format', 'stream-json']);
  assert.match(args[1], /^修 bug/);
  assert.ok(args[1].includes('[[APPROVAL]]'), '拍板约定跟着指令带过去');
  assert.ok(emitted.includes('Antigravity 启动中…'));
  assert.ok(emitted.includes('运行 npm test'));
  assert.ok(emitted.includes('读取 app.js'));
  assert.deepEqual(checkpoints, [{ sessionId: 'conv-1' }], '结果里的会话 id 存成断点');

  assert.equal(out.status, 'done');
  assert.equal(out.summary, '改好了');
  assert.equal(out.sessionId, 'conv-1');
  assert.equal(out.tokens, 30);
});

test('接着做 / 重启恢复：用 --conversation 接上原来的会话', async () => {
  const followup = fakeCtx({
    sessionId: 'conv-1',
    followup: { round: 2, text: '再补一个测试' },
    outputs: [{ chunks: [result('补好了')] }]
  });
  await execute({ prompt: '原来的任务' }, followup.ctx);
  const args = followup.calls[0];
  assert.equal(args[args.indexOf('--conversation') + 1], 'conv-1');
  assert.match(args[1], /^再补一个测试/);
  assert.doesNotMatch(args[1], /原来的任务/, '会话还在就只发新的一句');

  const recovered = fakeCtx({
    sessionId: 'conv-1',
    recovery: { checkpoint: { sessionId: 'conv-1' } },
    outputs: [{ chunks: [result('接着做完了')] }]
  });
  const out = await execute({ prompt: '修 bug' }, recovered.ctx);
  assert.equal(recovered.calls[0][recovered.calls[0].indexOf('--conversation') + 1], 'conv-1');
  assert.match(recovered.calls[0][1], /服务重启打断了你上一次的执行/);
  assert.equal(out.status, 'done');
});

test('结果里的审批标记：停下来等主人拍板', async () => {
  const asking = fakeCtx({
    outputs: [{ chunks: [result('要覆盖吗\n[[APPROVAL]] {"question":"要覆盖 a.js 吗？","options":["覆盖","跳过"]}')] }]
  });
  const out = await execute({ prompt: 'x' }, asking.ctx);
  assert.equal(out.status, 'needs_approval');
  assert.equal(out.approval.question, '要覆盖 a.js 吗？');
  assert.equal(out.approval.custom, true);
});

test('被权限拦下：从被拦的那一步交出具体命令，宿主才能问主人要不要放开', async () => {
  const deniedStep = line({
    type: 'step_update',
    step_index: 2,
    state: 'error',
    tool_name: 'run_command',
    tool_info: {
      parameters: { command: 'git push origin main' },
      error: { type: 'permission', message: 'command requires the "command" permission' }
    }
  });
  const { ctx } = fakeCtx({
    outputs: [{ chunks: [deniedStep, result('', { denied_actions: [{ action: 'command', display_name: 'RunCommand' }] })] }]
  });
  const out = await execute({ prompt: '推一下代码' }, ctx);
  assert.equal(out.status, 'done');
  assert.deepEqual(out.permissionDenials, [{ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }]);
  assert.match(out.summary, /被拦下/);

  // 只报了「哪类操作」的版本：给个工具名，宿主至少能问「要不要放开改文件」。
  assert.deepEqual(collectDenials({ denied_actions: [{ action: 'write_file' }] }, []), [{ tool_name: 'Write', tool_input: {} }]);
  assert.deepEqual(collectDenials({ denied_actions: [] }, []), []);
});

test('失败：打印超时、模型写错、没有结果、被停止', async () => {
  const timeout = fakeCtx({
    outputs: [{ code: 3, chunks: [result('', { status: 'ERROR', error: 'deadline exceeded', finished_reason: 'print_timeout' })] }]
  });
  const printed = await execute({ prompt: 'x' }, timeout.ctx);
  assert.equal(printed.status, 'failed');
  assert.equal(printed.retryable, false);
  assert.match(printed.summary, /打印超时/);

  const invalid = fakeCtx({
    outputs: [{ code: 1, chunks: [result('', { status: 'ERROR', error: 'invalid model selection (foo)' })] }]
  });
  const badModel = await execute({ prompt: 'x' }, invalid.ctx);
  assert.equal(badModel.status, 'failed');
  assert.match(badModel.summary, /执行出错（ERROR）[\s\S]*invalid model selection/);

  const crashed = fakeCtx({ outputs: [{ code: 2, chunks: [], stderr: 'boom' }] });
  const failed = await execute({ prompt: 'x' }, crashed.ctx);
  assert.equal(failed.status, 'failed');
  assert.match(failed.summary, /没有返回结果.*退出码 2[\s\S]*boom/);

  const aborted = fakeCtx({ outputs: [{ code: -2, error: 'aborted', chunks: [] }] });
  const stopped = await execute({ prompt: 'x' }, aborted.ctx);
  assert.equal(stopped.status, 'cancelled');
});

test('兼容 agy 1.5.x 真实嵌套 stream-json 格式：init / step_update / result 与权限拦截', async () => {
  const realInit = line({
    event: 'init',
    conversation_id: 'conv-real-1',
    init: { cwd: '/tmp/ws', model: 'gemini-4-neon', tools: ['run_command', 'write_file'] }
  });
  const userStep = line({
    event: 'step_update',
    step_update: { conversation_id: 'conv-real-1', step_index: 0, state: 'DONE', step_type: 'user_input' }
  });
  const toolActive = line({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-real-1',
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'write_file',
      tool_info: { name: 'write_file', parameters: { Path: '/tmp/ws/a.js' } }
    }
  });
  const toolDone = line({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-real-1',
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'write_file',
      tool_info: { name: 'write_file', parameters: { Path: '/tmp/ws/a.js' } }
    }
  });
  const deniedTool = line({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-real-1',
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        result: {
          error: 'Denied permission to run command:\ngit status && rg timezone src/\nDo not attempt to circumvent this denial.'
        }
      }
    }
  });
  const delta = line({
    event: 'step_update',
    step_update: { conversation_id: 'conv-real-1', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '我先查一下' }
  });
  const realResult = line({
    event: 'result',
    result: {
      conversation_id: 'conv-real-1',
      status: 'SUCCESS',
      response: '我先查一下时区相关代码。\n',
      duration_seconds: 14.8,
      num_turns: 1,
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      denied_actions: [{ action: 'command', display_name: 'Bash' }]
    }
  });

  const { ctx, emitted, checkpoints } = fakeCtx({
    outputs: [{ chunks: [realInit, userStep, toolActive, toolDone, deniedTool, delta, realResult] }]
  });
  const out = await execute({ prompt: '修复时区校验' }, ctx);

  assert.equal(out.status, 'done');
  assert.equal(out.summary, '我先查一下时区相关代码。');
  assert.equal(out.sessionId, 'conv-real-1');
  assert.equal(out.tokens, 120);
  assert.deepEqual(checkpoints, [{ sessionId: 'conv-real-1' }]);
  assert.deepEqual(emitted, [
    'Antigravity 启动中…',
    'Antigravity 已启动（gemini-4-neon），正在读取上下文…',
    '写入 a.js'
  ]);
  assert.deepEqual(out.permissionDenials, [
    { tool_name: 'Bash', tool_input: { command: 'git status && rg timezone src/' } }
  ]);
});

test('listModels 与 getUsage：解析 agy models 和 /usage 结构化配额输出', async () => {
  const rawModels = '\r⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator        Orchestrator (Carbon)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n';
  const parsed = parseModelsOutput(rawModels);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].id, 'gemini-4-neon-high');
  assert.equal(parsed[0].label, 'Gemini 4 Neon (High)');
  assert.equal(parsed[0].hasEffortSuffix, true);
  assert.deepEqual(parsed[0].efforts, []);
  assert.equal(parsed[1].hasEffortSuffix, false);
  assert.ok(parsed[1].efforts.includes('high'));

  const resModels = await listModels({ model: 'gemini-4-neon-high' }, {
    which: () => '/fake/agy',
    exec: async (bin, args) => {
      assert.deepEqual(args, ['models']);
      return { code: 0, stdout: rawModels, stderr: '' };
    }
  });
  assert.equal(resModels.models.length, 3);
  assert.equal(resModels.current, 'gemini-4-neon-high');
  assert.equal(resModels.source, 'agy models');

  const usageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Within each group, models share limits.',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.96, reset_time: '2026-12-02T05:06:23Z' },
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.892, reset_time: '2026-12-08T06:07:06Z' }
            ]
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
            ]
          }
        ]
      }
    }
  });
  const parsedUsage = parseUsageOutput(usageJson);
  assert.equal(parsedUsage.windows.length, 3);
  assert.equal(parsedUsage.windows[0].remainingPct, 96);
  assert.equal(parsedUsage.windows[0].label, '5小时');
  assert.equal(parsedUsage.windows[1].remainingPct, 89);
  assert.equal(parsedUsage.windows[2].resetsAt, null, '1970 占位重置时间应忽略');

  const resUsage = await getUsage({}, {
    which: () => '/fake/agy',
    localStats: { localTasks: 5, localTokens: 12000 },
    exec: async (bin, args) => {
      assert.deepEqual(args.slice(0, 4), ['-p', '/usage', '--output-format', 'json']);
      return { code: 0, stdout: usageJson, stderr: '' };
    }
  });
  assert.equal(resUsage.windows.length, 3);
  assert.equal(resUsage.stats.localTasks, 5);
});
