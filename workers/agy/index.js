// 内置 Worker：Antigravity CLI（agy）。用 `agy -p` 在任务工作区里跑一次任务。
// agy 是 Google Antigravity 的命令行 Agent：--output-format stream-json 给逐行事件，
// --conversation <id> 接着上次的会话；第一次用要先在终端里跑一次 agy 完成登录，
// 无头模式不读桌面 App 的登录状态。
import { createLineParser, describeStep, describeActivity, eventKind, extractStep, extractResult, extractConversationId } from './stream.js';

// 被权限拦下的那一步：换成宿主认识的工具名和参数，宿主才能算出「要放开什么」。
const TOOL_TO_PERMISSION = {
  run_command: 'Bash',
  write_file: 'Write',
  write_to_file: 'Write',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  sed_file: 'Edit',
  read_file: 'Read',
  view_file: 'Read'
};
const ACTION_TO_PERMISSION = { command: 'Bash', write_file: 'Write', edit_file: 'Edit', read_file: 'Read' };
const PARAM_KEY = { Bash: 'command', Write: 'file_path', Edit: 'file_path', Read: 'file_path' };
const DENIED_RE = /permission|denied|not allowed|no permission/i;
const DENIED_CMD_RE = /denied permission to run command:\s*\n?([^\n]+)/i;
const BASH_RULE_RE = /^Bash(?:\(([^()]*)\))?$/;

export function detect(config, { which } = {}) {
  const bin = which?.('agy');
  return { available: Boolean(bin), detail: bin || '没有找到 agy 命令（Antigravity CLI）' };
}

/* ----------------------------- 模型与用量查询 ----------------------------- */

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;

/** 解析 `agy models` 输出：每行「<id>  <显示名>」，兼容行首 spinner 覆盖（\r）与 ANSI 转义。 */
export function parseModelsOutput(stdout = '') {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split('\n')) {
    const cleaned = rawLine.replace(ANSI_RE, '').split('\r').pop().trim();
    if (!cleaned || /^fetching\b/i.test(cleaned)) continue;
    const match = cleaned.match(/^([a-z0-9][a-z0-9._-]{1,80})(?:\s+(.+))?$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = String(match[2] || '').trim() || id;
    if (seen.has(id)) continue;
    seen.add(id);
    const hasEffortSuffix = EFFORT_SUFFIX_RE.test(id);
    models.push({
      id,
      label,
      hasEffortSuffix,
      efforts: hasEffortSuffix ? [] : ['low', 'medium', 'high', 'xhigh', 'max']
    });
  }
  return models;
}

/** 获取当前 agy 账号真实可用的模型列表。 */
export async function listModels(config, ctx = {}) {
  const bin = ctx.which?.('agy');
  if (!bin) throw new Error('没有找到 agy 命令');
  const res = await ctx.exec(bin, ['models'], { timeoutMs: 20000 });
  const models = parseModelsOutput(res.stdout);
  if (!models.length) {
    const tail = String(res.stderr || res.stdout || '').replace(ANSI_RE, '').trim().slice(-240);
    throw new Error(tail || 'agy models 没有返回可用模型（请确认已在终端完成 agy 登录）');
  }
  return {
    models,
    current: String(config?.model || '').trim(),
    source: 'agy models'
  };
}

function normalizeResetTime(raw) {
  const text = String(raw || '').trim();
  if (!text || text.startsWith('1970-01-01')) return null;
  const ts = Date.parse(text);
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null;
}

function windowLabel(bucket) {
  const w = String(bucket?.window || '').toLowerCase();
  if (w === '5h' || /five\s*hour/i.test(bucket?.name || '')) return '5小时';
  if (w === 'weekly' || /week/i.test(bucket?.name || '')) return '周限额';
  return String(bucket?.name || bucket?.id || '限额');
}

/** 解析 `agy -p "/usage" --output-format json` 的结构化配额输出。 */
export function parseUsageOutput(stdout = '') {
  const envelope = parseEnvelope(stdout);
  const data = envelope?.command?.data;
  if (!data || !Array.isArray(data.groups)) return null;
  const windows = [];
  for (const group of data.groups) {
    const groupName = String(group?.name || '').trim();
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const frac = Number(bucket?.remaining_fraction);
      const remainingPct = Number.isFinite(frac) ? Math.max(0, Math.min(100, Math.round(frac * 100))) : null;
      windows.push({
        id: String(bucket?.id || ''),
        group: groupName,
        label: windowLabel(bucket),
        remainingPct,
        usedPct: remainingPct === null ? null : 100 - remainingPct,
        resetsAt: normalizeResetTime(bucket?.reset_time),
        description: String(bucket?.description || '').trim()
      });
    }
  }
  return {
    plan: 'Antigravity',
    windows,
    note: String(data.description || '').trim()
  };
}

/** 零 token 消耗查询 agy 实时模型配额（5 小时 / 周窗口）。 */
export async function getUsage(config, ctx = {}) {
  const bin = ctx.which?.('agy');
  if (!bin) throw new Error('没有找到 agy 命令');
  const res = await ctx.exec(bin, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '15s'], { timeoutMs: 25000 });
  const parsed = parseUsageOutput(res.stdout);
  if (!parsed) {
    const tail = String(res.stderr || res.stdout || '').replace(ANSI_RE, '').trim().slice(-240);
    throw new Error(tail || '未能读取 agy 配额信息');
  }
  return {
    ...parsed,
    stats: ctx.localStats || null,
    updatedAt: Date.now()
  };
}

/* -------------------------------- 指令 -------------------------------- */

/** 只读权限时补一句：plan 模式下不说清楚，它会把结论写成计划文档让主人点「继续」。
 *  任务本身就要改东西时不说这句——让它去试，被拦下后宿主会停下来问主人要不要放开。 */
const WORK_HINT = /(写|编写|生成|创建|新建|保存|导出|修改|改成|改一下|实现|修复|重构|删除|移动|重命名|提交|推送|部署|跑|执行)/;

function guideFor(ctx, task) {
  const level = (ctx.permissions || {}).level || (ctx.options?.allowEdits ? 'edit' : 'read');
  const asking = WORK_HINT.test(`${task?.title || ''}\n${task?.prompt || ''}`);
  const readOnly = level === 'read' && !asking
    ? '（静静：这次是只读权限，不要改文件、不要跑需要主人放开的命令；结论直接写在回复里，不要另写计划文档让主人点「继续」。）'
    : '';
  return [ctx.approvalGuide, readOnly].filter(Boolean).join('\n\n');
}

function withGuide(prompt, ctx, task) {
  const guide = guideFor(ctx, task);
  return guide ? `${prompt}\n\n${guide}` : prompt;
}

/** 这一轮交给 agy 的指令：续会话时只说新的一句话，别把原任务再派一遍。 */
export function promptFor(task, ctx) {
  if (ctx.recovery) {
    return withGuide(ctx.sessionId
      ? '（静静：服务重启打断了你上一次的执行。请先检查已经完成的部分，然后从中断的地方继续完成原来的任务。）'
      : `（静静：服务重启打断了你上一次的执行，之前没留下会话。请先检查工作区里已经做完的部分，不要重做，然后继续完成。）\n\n${task.prompt}`, ctx, task);
  }
  // 上一轮被权限拦下、主人放开后接着跑：会话里已经有原任务，只说这句。
  if (ctx.permissionNote && ctx.sessionId) return withGuide(ctx.permissionNote, ctx, task);
  const resume = ctx.resume;
  if (!resume) {
    if (ctx.followup?.text && ctx.sessionId) {
      return withGuide(`${ctx.followup.text}\n\n（静静：这是主人看完你上一轮的结果后接着说的，请在这个会话的基础上继续，已经做完的部分不要从头重做。）`, ctx, task);
    }
    return withGuide(task.prompt, ctx, task);
  }
  const decided = resume.answer
    ? `主人没有选给出的选项，而是这样决定：${resume.answer}`
    : `主人选择了：${resume.choice >= 0 ? resume.options?.[resume.choice] ?? String(resume.choice) : '取消'}`;
  return withGuide(ctx.sessionId
    ? `上一轮你问「${resume.question}」，${decided}。请按主人的决定继续完成。`
    : `${task.prompt}\n\n上一轮你问「${resume.question}」，${decided}。请按主人的决定完成这个任务，不要再问同一个问题。`, ctx, task);
}

/* -------------------------------- 权限 -------------------------------- */

/**
 * 宿主的规矩是 Claude Code 的写法（Bash(git status:*)），agy 认的是命令开头（command(git status)）。
 * 只换算命令这一类：别的工具规则 agy 不认，留给它自己的设置。
 */
export function toAgyRules(rules = []) {
  const out = [];
  for (const rule of rules) {
    const match = BASH_RULE_RE.exec(String(rule || '').trim());
    if (!match) continue;
    const command = String(match[1] || '').replace(/:\*$/, '').trim();
    const value = !command || command === '*' ? 'command(*)' : `command(${command})`;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * 后台运行没人能点「允许」，权限只能在启动时给（宿主算好放在 ctx.permissions）：
 * 只读 → plan 模式；可改文件 → accept-edits，放开的命令逐条写进 permissions.allow；
 * 完整权限 → agy 没有更细的「放开全部命令」开关，用它的 --dangerously-skip-permissions。
 */
export function permissionArgs(ctx) {
  const p = ctx.permissions || {};
  const level = p.level || (ctx.options?.allowEdits ? 'edit' : 'read');
  const args = [];
  if (level === 'full') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--mode', level === 'read' ? 'plan' : 'accept-edits');
    const rules = toAgyRules(p.allow || []);
    if (rules.length) args.push('--settings', JSON.stringify({ permissions: { allow: rules } }));
  }
  // 工作区挂了多个文件夹、拍板时放开了工作区外的目录：都加进 agy 的可用目录。
  for (const dir of [...new Set([...(ctx.extraDirs || []), ...(p.dirs || [])])].filter(Boolean)) args.push('--add-dir', dir);
  return args;
}

/** 一次执行的完整命令行；conversation 是这次要接的会话（没有就开新的）。 */
export function argsFor(task, ctx, { prompt = promptFor(task, ctx), conversation = ctx.sessionId } = {}) {
  const args = ['-p', prompt, '--output-format', 'stream-json'];
  const session = String(conversation || '').trim();
  if (session) args.push('--conversation', session);
  args.push(...permissionArgs(ctx));
  const model = String(ctx.config?.model || '').trim();
  if (model) args.push('--model', model);
  const effort = String(ctx.config?.effort || '').trim();
  if (effort) args.push('--effort', effort);
  // 调度器会在 timeoutMinutes 时中止整组进程；早一分钟让 agy 自己收尾，别留半截输出。
  const minutes = Number(ctx.timeoutMinutes);
  if (Number.isFinite(minutes) && minutes > 1) args.push('--print-timeout', `${Math.round(minutes) - 1}m`);
  return args;
}

/* -------------------------------- 结果 -------------------------------- */

function collectStrings(value, depth = 0, out = []) {
  if (!value || depth > 3) return out;
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, depth + 1, out);
  } else if (typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, depth + 1, out);
  }
  return out;
}

function denialMessage(info = {}) {
  return collectStrings([info.error, info.result, info.output]).join('\n');
}

/**
 * 被拦下的操作 → 宿主认识的形状 { tool_name, tool_input }。
 * 逐行的 step 里带着参数（命令、文件），能照着换算成具体的放开规则；
 * 只报了「哪类操作被拦下」的版本就只能给个工具名。
 */
export function collectDenials(envelope = {}, events = []) {
  const out = [];
  const seen = new Set();
  const add = (tool, input = {}) => {
    const value = Object.fromEntries(Object.entries(input).filter(([, v]) => v));
    const key = `${tool}|${JSON.stringify(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ tool_name: tool, tool_input: value });
  };
  for (const event of events) {
    const step = extractStep(event);
    const info = step?.tool_info;
    if (!info) continue;
    const message = denialMessage(info);
    if (!message || !DENIED_RE.test(message)) continue;
    const toolName = step.tool_name || info.name;
    const tool = TOOL_TO_PERMISSION[toolName] || (DENIED_CMD_RE.test(message) ? 'Bash' : null);
    if (!tool) continue;
    const params = info.parameters || {};
    let value = String(
      params.command
      || params.CommandLine
      || params.file_path
      || params.path
      || params.Path
      || params.TargetFile
      || params.AbsolutePath
      || ''
    ).trim();
    if (!value && tool === 'Bash') {
      const match = DENIED_CMD_RE.exec(message);
      if (match) value = String(match[1] || '').trim();
    }
    value = value.slice(0, 600);
    add(tool, value ? { [PARAM_KEY[tool]]: value } : {});
  }
  if (out.length) return out;
  for (const item of Array.isArray(envelope?.denied_actions) ? envelope.denied_actions : []) {
    const tool = ACTION_TO_PERMISSION[item?.action];
    if (tool) add(tool, {});
  }
  return out;
}

function parseEnvelope(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object') return null;
    return eventKind(value) === 'result' ? extractResult(value) : value;
  } catch {
    return null;
  }
}

async function runOnce(bin, args, ctx, remember) {
  const events = [];
  let final = null;
  const parser = createLineParser((event) => {
    events.push(event);
    if (eventKind(event) === 'result') final = extractResult(event);
    const cid = extractConversationId(event);
    if (cid) remember(cid);
    const text = describeStep(event);
    const activity = describeActivity(event);
    if (text) ctx.emit?.(text, activity ? { activity } : {});
    else if (activity) ctx.activity?.(activity);
  });
  const result = await ctx.exec(bin, args, { cwd: ctx.workspace, onOutput: (chunk) => parser.push(chunk) });
  parser.flush();
  // 不是逐行事件的版本：整个 stdout 就是一个 JSON 结果。
  const envelope = final || parseEnvelope(result.stdout);
  return { result, envelope, events };
}

export async function execute(task, ctx) {
  const bin = ctx.which?.('agy');
  if (!bin) {
    return {
      status: 'failed',
      retryable: false,
      summary: '没有找到 agy 命令。先装 Antigravity CLI（curl -fsSL https://antigravity.google/cli/install.sh | bash），再在这个账号的终端里跑一次 agy 完成登录。'
    };
  }

  await ctx.emit?.('Antigravity 启动中…');
  let conversation = String(ctx.sessionId || '').trim();
  const remember = (id) => {
    const value = String(id || '').trim();
    if (!value || value === conversation) return;
    conversation = value;
    // 存进任务断点：服务重启后调度器会带着它重新排队，上面就会用 --conversation 继续。
    try { ctx.checkpoint?.({ sessionId: value }); } catch { /* 这次执行已经结束，断点不再保存 */ }
  };
  const run = (prompt, session) => runOnce(bin, argsFor(task, ctx, { prompt, conversation: session }), ctx, remember);

  let current = await run(promptFor(task, ctx), conversation);
  if (current.result.error === 'aborted') return { status: 'cancelled', summary: '任务已停止。' };

  // 断点里的会话已经不在了（换过账号、清理过）：换一个新会话，用原始指令从头执行一次。
  const output = `${current.result.stderr}\n${current.result.stdout}`;
  if (!current.envelope && conversation && /conversation[^\n]*(?:not found|not exist|unknown)|no such conversation/i.test(output)) {
    await ctx.emit?.('之前的会话不在了，重新开始执行…');
    conversation = '';
    current = await run(withGuide(task.prompt, ctx, task), '');
    if (current.result.error === 'aborted') return { status: 'cancelled', summary: '任务已停止。' };
  }

  const envelope = current.envelope;
  if (!envelope) {
    const tail = (current.result.stderr || current.result.stdout || '').slice(-800).trim();
    return {
      status: 'failed',
      summary: `Antigravity 没有返回结果（退出码 ${current.result.code}）。${tail ? `\n${tail}` : ''}`
    };
  }

  const status = String(envelope.status || '').toUpperCase();
  const text = String(envelope.response || '').trim();
  const sessionId = envelope.conversation_id || conversation || null;
  const tokens = Number(envelope.usage?.total_tokens) || ctx.estimateTokens(text);
  const permissionDenials = collectDenials(envelope, current.events);

  if (['CANCELED', 'CANCELLED', 'INTERRUPTED'].includes(status)) {
    return { status: 'cancelled', summary: text || '任务已停止。', sessionId, tokens, permissionDenials };
  }
  if (status !== 'SUCCESS' && (status || envelope.error)) {
    if (String(envelope.finished_reason || '') === 'print_timeout') {
      return {
        status: 'failed',
        retryable: false,
        summary: `Antigravity 到了自己的打印超时，这一轮没跑完。可以调大这个 Worker 的超时后重试。${text ? `\n${text.slice(-300)}` : ''}`,
        sessionId,
        tokens
      };
    }
    // 额度、模型名写错这类马上重试也没用；编码任务本来也不自动重试。
    const errText = String(envelope.error || text || '').slice(-800);
    if (/quota|rate.?limit|usage.?limit|exhausted|too many requests|429/i.test(errText)) {
      ctx.reportUsage?.({ rateLimited: true, limitMessage: errText.slice(-240), updatedAt: Date.now() });
    }
    return {
      status: 'failed',
      retryable: false,
      summary: `Antigravity 执行出错（${status || 'ERROR'}）。\n${errText}`,
      sessionId,
      tokens
    };
  }

  const approval = ctx.parseApproval?.(text);
  if (approval) {
    return {
      status: 'needs_approval',
      summary: approval.text,
      approval: approval.approval,
      sessionId,
      tokens,
      permissionDenials
    };
  }
  if (!text && permissionDenials.length) {
    return {
      status: 'done',
      summary: `Antigravity 有 ${permissionDenials.length} 项操作被拦下了（后台没人能点「允许」），这一轮没有产出结果。可以在设置里给这个工作区放开相应权限，或把任务权限提到「完整」后再试。`,
      sessionId,
      tokens,
      permissionDenials
    };
  }
  return {
    status: 'done',
    summary: text || 'Antigravity 没有输出文字结果。',
    sessionId,
    tokens,
    permissionDenials
  };
}
