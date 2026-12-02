// 内置 Worker：Codex。调用本机 codex CLI 的 exec 模式。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function detect(config, { which }) {
  const bin = which('codex');
  return { available: Boolean(bin), detail: bin || '未安装' };
}

/* ----------------------------- 模型与用量查询 ----------------------------- */

function normalizeCodexModels(raw) {
  const items = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || item.model || item.slug || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : e?.reasoningEffort || e?.effort)).filter(Boolean)
      : Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels.map((e) => (typeof e === 'string' ? e : e?.effort)).filter(Boolean)
        : [];
    out.push({
      id,
      label: String(item.displayName || item.display_name || item.name || id),
      description: String(item.description || ''),
      efforts,
      default: Boolean(item.isDefault || item.is_default)
    });
  }
  return out;
}

function readCodexCacheModels(home = os.homedir()) {
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  for (const name of ['models_cache.json', 'models.json']) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(codexHome, name), 'utf8'));
      const models = normalizeCodexModels(data);
      if (models.length) return models;
    } catch { /* 继续找下一个缓存 */ }
  }
  return [];
}

function codexRpc(bin, method, params, ctx) {
  return ctx.queryNdjson(bin, ['app-server'], {
    timeoutMs: 12000,
    onStart: ({ send }) => {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'jingjing', version: '1.0.0' }, capabilities: {} }
      });
    },
    onEvent: (event, { send, done, fail }) => {
      if (event?.id === 1) {
        if (event.error) return fail(new Error(event.error.message || 'codex app-server initialize 失败'));
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        send({ jsonrpc: '2.0', id: 2, method, params: params || {} });
      } else if (event?.id === 2) {
        if (event.error) return fail(new Error(event.error.message || `${method} 失败`));
        done(event.result);
      }
    }
  });
}

/** 优先走 `codex app-server` 的 model/list 拉取账号真实模型，失败时回退读本地 models_cache.json。 */
export async function listModels(config, ctx = {}) {
  const bin = ctx.which?.('codex');
  if (!bin) throw new Error('没有找到 codex 命令');
  if (typeof ctx.queryNdjson === 'function') {
    try {
      const result = await codexRpc(bin, 'model/list', { limit: 100 }, ctx);
      const models = normalizeCodexModels(result);
      if (models.length) {
        return { models, current: String(config?.model || '').trim(), source: 'codex app-server' };
      }
    } catch { /* 兼容旧版 CLI，回退读本地缓存 */ }
  }
  const cached = readCodexCacheModels(ctx.home);
  if (cached.length) {
    return { models: cached, current: String(config?.model || '').trim(), source: 'codex models_cache' };
  }
  throw new Error('未能从 Codex 获取模型列表（请确认 codex 版本支持 app-server 或先运行一次 codex 登录）');
}

function codexWindowLabel(bucket, fallback) {
  const mins = Number(bucket?.windowDurationMins ?? bucket?.window_duration_mins);
  if (Number.isFinite(mins) && mins > 0) {
    if (mins <= 360) return `${Math.round(mins / 60)}小时`;
    if (mins >= 6 * 1440 && mins <= 8 * 1440) return '周限额';
    if (mins >= 1440) return `${Math.round(mins / 1440)}天`;
  }
  return fallback;
}

function normalizeCodexRateLimits(result) {
  const root = result?.rateLimits || result?.rate_limits || result || {};
  const windows = [];
  const pushBucket = (bucket, id, fallbackLabel, group = 'Codex') => {
    if (!bucket || typeof bucket !== 'object') return;
    const usedRaw = bucket.usedPercent ?? bucket.used_percent;
    const usedPct = Number.isFinite(Number(usedRaw)) ? Math.max(0, Math.min(100, Math.round(Number(usedRaw)))) : null;
    const resetsRaw = bucket.resetsAt ?? bucket.resets_at;
    const resetsAt = resetsRaw ? new Date(typeof resetsRaw === 'number' && resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw).toISOString() : null;
    windows.push({
      id,
      group,
      label: codexWindowLabel(bucket, fallbackLabel),
      usedPct,
      remainingPct: usedPct === null ? null : 100 - usedPct,
      resetsAt
    });
  };
  pushBucket(root.primary, 'primary', '5小时');
  pushBucket(root.secondary, 'secondary', '周限额');
  const plan = String(root.planType || root.plan_type || '').trim();
  return { plan: plan ? `Codex (${plan})` : 'Codex', windows };
}

/** 通过 `codex app-server` 的 account/rateLimits/read 获取账号实时限额窗口。 */
export async function getUsage(config, ctx = {}) {
  const bin = ctx.which?.('codex');
  if (!bin) throw new Error('没有找到 codex 命令');
  if (typeof ctx.queryNdjson === 'function') {
    try {
      const result = await codexRpc(bin, 'account/rateLimits/read', {}, ctx);
      const parsed = normalizeCodexRateLimits(result);
      return {
        ...parsed,
        stats: ctx.localStats || null,
        note: parsed.windows.length ? '' : '当前认证方式（如 API Key）未返回窗口限额',
        updatedAt: Date.now()
      };
    } catch (err) {
      return {
        plan: 'Codex',
        windows: [],
        stats: ctx.localStats || null,
        note: `暂无法读取实时限额（${err.message}）`,
        updatedAt: Date.now()
      };
    }
  }
  return {
    plan: 'Codex',
    windows: [],
    stats: ctx.localStats || null,
    note: '仅展示本机静静累计统计',
    updatedAt: Date.now()
  };
}

export async function execute(task, ctx) {
  const bin = ctx.which('codex');
  if (!bin) return { status: 'failed', retryable: false, summary: '没有找到 codex 命令。' };
  // 接着做的那一轮，task.prompt 里已经拼好了前几轮的结果（Codex 没有可续的会话）。
  const base = ctx.resume
    ? `${task.prompt}\n\n用户的${ctx.resume.answer ? `决定：${ctx.resume.answer}` : `选择：${ctx.resume.choice >= 0 ? ctx.resume.options?.[ctx.resume.choice] : '取消'}`}`
    : task.prompt;
  // 工作区挂的其他文件夹：Codex 在主目录里执行，指令里告诉它另外几个在哪。
  const dirs = (ctx.extraDirs || []).length ? `\n\n这个工作区还包括这些文件夹：\n${ctx.extraDirs.map((dir) => `- ${dir}`).join('\n')}` : '';
  const prompt = ctx.approvalGuide ? `${base}${dirs}\n\n${ctx.approvalGuide}` : `${base}${dirs}`;
  await ctx.emit('Codex 已启动…');
  // 静静明确允许改文件的任务才用 --full-auto（只能写工作目录）；其他任务按 codex 自己的默认沙箱。
  // `--` 之后都当成 prompt：以「-」开头的消息（比如 Markdown 列表）不会被当成命令行选项。
  // 可改文件 / 改文件和跑命令（或插件草稿任务）：--full-auto 让它在工作区里改文件、跑命令；只读时用 Codex 自己的默认沙箱。
  const level = ctx.permissions?.level || (ctx.options?.allowEdits ? 'edit' : 'read');
  const model = String(ctx.config?.model || '').trim();
  const effort = String(ctx.config?.effort || '').trim();
  const args = [
    'exec',
    ...(level !== 'read' ? ['--full-auto'] : []),
    '--skip-git-repo-check',
    ...(model ? ['-m', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
    '--',
    prompt
  ];
  const result = await ctx.exec(bin, args, { cwd: ctx.workspace });
  if (result.error === 'aborted') return { status: 'cancelled', summary: '任务已停止。' };
  const text = (result.stdout || result.stderr).trim() || `Codex 退出码 ${result.code}`;
  if (result.code !== 0) {
    if (/rate.?limit|usage.?limit|quota|too many requests|429/i.test(text)) {
      ctx.reportUsage?.({ rateLimited: true, limitMessage: text.slice(-240), updatedAt: Date.now() });
    }
    return { status: 'failed', summary: text.slice(-1200) };
  }
  const approval = ctx.parseApproval?.(text);
  if (approval) return { status: 'needs_approval', summary: approval.text, approval: approval.approval, tokens: ctx.estimateTokens(text) };
  return { status: 'done', summary: text, tokens: ctx.estimateTokens(text) };
}
