// 内置 Worker：Claude Code。调用本机 claude CLI 的非交互模式，用 stream-json 实时回传进度。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLineParser, describeEvent, describeActivities } from './stream.js';

const USAGE_LIMIT = /hit your .{0,20}limit|usage limit|rate limit|limit (?:reached|exceeded)|resets \d/i;

export function detect(config, { settings, which }) {
  const bin = which('claude');
  const available = Boolean(bin) && settings.claude?.enabled !== false;
  return { available, detail: available ? bin : '未安装或已禁用' };
}

/* ----------------------------- 模型与用量查询 ----------------------------- */

const CLAUDE_CONTROL_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];

function normalizeRateLimitWindows(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const info = item.rate_limit_info && typeof item.rate_limit_info === 'object' ? item.rate_limit_info : item;
    // 兼容按窗口字典 { five_hour: {...}, seven_day: {...} } 和单条 rate_limit_info 两种结构。
    for (const [key, label] of [['five_hour', '5小时'], ['seven_day', '周限额'], ['seven_day_opus', 'Opus 周限额'], ['seven_day_sonnet', 'Sonnet 周限额']]) {
      const bucket = info[key];
      if (!bucket || typeof bucket !== 'object') continue;
      const util = Number(bucket.utilization);
      const usedPct = Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round(util <= 1 ? util * 100 : util))) : null;
      const resetsRaw = bucket.resets_at ?? bucket.resetsAt;
      const resetsAt = resetsRaw ? new Date(typeof resetsRaw === 'number' && resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw).toISOString() : null;
      out.push({
        id: key,
        group: 'Claude',
        label,
        usedPct,
        remainingPct: usedPct === null ? null : 100 - usedPct,
        resetsAt,
        status: String(bucket.status || '')
      });
    }
    if (info.rateLimitType || info.rate_limit_type) {
      const type = String(info.rateLimitType || info.rate_limit_type);
      const label = /5h|five_hour/i.test(type) ? '5小时' : /7d|seven_day|week/i.test(type) ? '周限额' : type;
      const util = Number(info.utilization);
      const usedPct = Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round(util <= 1 ? util * 100 : util))) : null;
      const resetsRaw = info.resetsAt ?? info.resets_at;
      const resetsAt = resetsRaw ? new Date(typeof resetsRaw === 'number' && resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw).toISOString() : null;
      out.push({
        id: type,
        group: 'Claude',
        label,
        usedPct,
        remainingPct: usedPct === null ? null : 100 - usedPct,
        resetsAt,
        status: String(info.status || '')
      });
    }
  }
  const dedup = new Map();
  for (const w of out) dedup.set(w.id || w.label, w);
  return [...dedup.values()];
}

function readLocalStatsCache(home = os.homedir()) {
  try {
    const file = path.join(home, '.claude', 'stats-cache.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const daily = Array.isArray(data?.dailyModelTokens) ? data.dailyModelTokens : [];
    const recent = daily.slice(-7);
    let recent7dTokens = 0;
    for (const day of recent) {
      for (const count of Object.values(day?.tokensByModel || {})) {
        recent7dTokens += Number(count) || 0;
      }
    }
    return { lastComputedDate: data?.lastComputedDate || null, recent7dTokens };
  } catch {
    return null;
  }
}

/** 通过官方 stream-json initialize 握手拉取当前账号真实可用模型与订阅信息（零 token 消耗）。 */
export async function listModels(config, ctx = {}) {
  const bin = ctx.which?.('claude');
  if (!bin) throw new Error('没有找到 claude 命令');
  const initRes = await ctx.queryNdjson(bin, CLAUDE_CONTROL_ARGS, {
    timeoutMs: 12000,
    onStart: ({ send }) => {
      send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } });
    },
    onEvent: (event, { done, fail }) => {
      if (event?.type !== 'control_response' || event?.response?.request_id !== 'init') return;
      if (event.response.subtype !== 'success') {
        fail(new Error(event.response.error || 'Claude Code initialize 失败'));
        return;
      }
      done(event.response.response || {});
    }
  });
  const rawModels = Array.isArray(initRes?.models) ? initRes.models : [];
  const models = rawModels
    .filter((m) => m && typeof m === 'object' && m.value && m.value !== 'default')
    .map((m) => ({
      id: String(m.value),
      label: String(m.displayName || m.value),
      resolvedModel: String(m.resolvedModel || ''),
      description: String(m.description || ''),
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map(String) : []
    }));
  if (!models.length) throw new Error('Claude Code 没有返回可用模型列表');
  return {
    models,
    current: String(config?.model || '').trim(),
    plan: String(initRes?.account?.subscriptionType || ''),
    source: 'claude initialize'
  };
}

/** 获取 Claude Code 的订阅、近 7 天统计以及最近一次任务捕获的实时限额状态。 */
export async function getUsage(config, ctx = {}) {
  const bin = ctx.which?.('claude');
  if (!bin) throw new Error('没有找到 claude 命令');
  let capturedInit = {};
  const { initRes, usageRes } = await ctx.queryNdjson(bin, CLAUDE_CONTROL_ARGS, {
    timeoutMs: 15000,
    onStart: ({ send }) => {
      send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } });
    },
    onEvent: (event, { send, done, fail }) => {
      if (event?.type !== 'control_response') return;
      const rid = event.response?.request_id;
      if (rid === 'init') {
        if (event.response.subtype !== 'success') {
          fail(new Error(event.response.error || 'Claude Code initialize 失败'));
          return;
        }
        capturedInit = event.response.response || {};
        send({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage' } });
      } else if (rid === 'usage') {
        const usage = event.response.subtype === 'success' ? (event.response.response || {}) : {};
        done({ initRes: capturedInit, usageRes: usage });
      }
    }
  });

  const plan = String(initRes?.account?.subscriptionType || usageRes?.subscription_type || '').trim();
  const liveWindows = normalizeRateLimitWindows(usageRes?.rate_limits);
  const runtime = ctx.lastRuntimeUsage || null;
  const cachedWindows = liveWindows.length ? liveWindows : normalizeRateLimitWindows(runtime?.rateLimits);
  const cacheStats = readLocalStatsCache(ctx.home);
  const day = usageRes?.behaviors?.day || {};
  const week = usageRes?.behaviors?.week || {};
  const stats = {
    todayRequests: Number(day.request_count) || 0,
    weekRequests: Number(week.request_count) || 0,
    weekSessions: Number(week.session_count) || 0,
    recent7dTokens: cacheStats?.recent7dTokens || 0,
    ...(ctx.localStats || {})
  };
  let note = '';
  if (runtime?.rateLimited && runtime?.limitMessage) {
    note = runtime.limitMessage;
  } else if (!cachedWindows.length && usageRes?.rate_limits_available) {
    note = 'Claude 订阅实时窗口百分比在下次执行任务后自动捕获更新';
  }
  return {
    plan: plan || 'Claude Code',
    windows: cachedWindows,
    rateLimited: Boolean(runtime?.rateLimited),
    stats,
    note,
    updatedAt: Date.now()
  };
}

function withGuide(prompt, ctx) {
  return ctx.approvalGuide ? `${prompt}\n\n${ctx.approvalGuide}` : prompt;
}

function promptFor(task, ctx) {
  if (ctx.recovery) {
    return '（静静：服务重启打断了你上一次的执行。请先检查已经完成的部分，然后从中断的地方继续完成原来的任务。）';
  }
  // 上一轮被权限拦下、主人放开后接着跑：只说这句，别把原任务再派一遍（会话里已经有了）。
  if (ctx.permissionNote && ctx.sessionId) return withGuide(ctx.permissionNote, ctx);
  const resume = ctx.resume;
  if (!resume) {
    // 主人在上一轮结果之后接着说：会话还在就只发这句话，Claude 记得前面做过什么；会话没了 task.prompt 里已经拼好了前几轮。
    if (ctx.followup?.text && ctx.sessionId) {
      return withGuide(`${ctx.followup.text}\n\n（静静：这是主人看完你上一轮的结果后接着说的，请在这个会话的基础上继续，已经做完的部分不要从头重做。）`, ctx);
    }
    return withGuide(task.prompt, ctx);
  }
  if (resume.answer) {
    return `${task.prompt}\n\n对「${resume.question}」，用户没有选给出的选项，而是这样决定：${resume.answer}\n请按用户的决定继续完成。`;
  }
  const picked = resume.choice >= 0 ? resume.options?.[resume.choice] ?? String(resume.choice) : '取消';
  return `${task.prompt}\n\n用户刚刚对「${resume.question}」选择了：${picked}。请在此基础上继续完成。`;
}

/**
 * 后台运行没人能点「允许」，要提示的操作都会被拒。权限只能在启动时给（宿主算好放在 ctx.permissions）：
 * 可改文件 → acceptEdits；改文件和跑命令 → 再放开 Bash；拍板时放开的命令逐条加进 --allowedTools。
 * 从不用 bypassPermissions。没给的仍然按主人自己的 Claude Code 配置来。
 */
export function permissionArgs(ctx) {
  const p = ctx.permissions || {};
  const level = p.level || (ctx.options?.allowEdits ? 'edit' : 'read');
  const args = [];
  if (level === 'edit' || level === 'full') args.push('--permission-mode', 'acceptEdits');
  const allowed = [...(level === 'full' ? ['Bash'] : []), ...(p.allow || [])];
  // --allowedTools 后面可以跟多个值，下一个以 -- 开头的参数为止；每条规则单独一个参数，规则里可以有空格。
  if (allowed.length) args.push('--allowedTools', ...allowed);
  // 工作区挂了多个文件夹、拍板时放开了工作区外的目录：都加进 Claude Code 能访问的目录。
  for (const dir of [...new Set([...(ctx.extraDirs || []), ...(p.dirs || [])])]) args.push('--add-dir', dir);
  return args;
}

async function runOnce(bin, task, ctx, { resumeId, prompt }) {
  // 新会话预先指定 session id 并存为断点：服务重启后可以 --resume 接着跑，而不是从头再来。
  const sessionId = resumeId || crypto.randomUUID();
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
  if (resumeId) args.push('--resume', resumeId);
  else args.push('--session-id', sessionId);
  const model = String(ctx.config?.model || '').trim();
  if (model) args.push('--model', model);
  const effort = String(ctx.config?.effort || '').trim();
  if (effort) args.push('--effort', effort);
  args.push(...permissionArgs(ctx));
  await ctx.checkpoint({ sessionId });

  let final = null;
  let current = sessionId;
  const rateLimits = [];
  const parser = createLineParser((event) => {
    if (event.type === 'system' && event.subtype === 'init' && event.session_id && event.session_id !== current) {
      current = event.session_id;
      ctx.checkpoint({ sessionId: current }).catch(() => {});
    }
    if (event.type === 'rate_limit_event' && event.rate_limit_info) {
      rateLimits.push(event.rate_limit_info);
    }
    if (event.type === 'result') final = event;
    const text = describeEvent(event);
    const items = describeActivities(event);
    if (text) {
      ctx.emit(text, items.length === 1 ? { activity: items[0] } : { activity: false });
      if (items.length > 1) items.forEach((item) => ctx.activity?.(item));
    } else if (items.length) {
      items.forEach((item) => ctx.activity?.(item));
    }
  });
  // 权限已经在启动参数里（permissionArgs）；运行中没人能点「允许」，被拦下的操作会走拍板流程。
  const result = await ctx.exec(bin, args, { cwd: ctx.workspace, onOutput: (chunk) => parser.push(chunk) });
  parser.flush();
  return { result, final, rateLimits, sessionId: final?.session_id || current };
}

function usageTokensFromFinal(final) {
  const u = final?.usage;
  if (u && typeof u === 'object') {
    const sum = (Number(u.input_tokens) || 0)
      + (Number(u.output_tokens) || 0)
      + (Number(u.cache_read_input_tokens) || 0)
      + (Number(u.cache_creation_input_tokens) || 0);
    if (sum > 0) return sum;
  }
  return 0;
}

export async function execute(task, ctx) {
  const bin = ctx.which('claude');
  if (!bin || ctx.settings.claude?.enabled === false) {
    return { status: 'failed', retryable: false, summary: '没有找到 claude 命令，或在设置里禁用了 Claude Code。' };
  }

  await ctx.emit('Claude Code 启动中…');
  let run = await runOnce(bin, task, ctx, { resumeId: ctx.sessionId, prompt: promptFor(task, ctx) });
  if (run.result.error === 'aborted') return { status: 'cancelled', summary: '任务已停止。' };

  // 断点里的会话还没真正建立（比如刚启动就被打断）：换一个新会话从头执行。
  const output = `${run.result.stderr}\n${run.result.stdout}`;
  if (!run.final && ctx.sessionId && /No conversation found|session.*not found/i.test(output)) {
    await ctx.emit('之前的会话不存在，重新开始执行…');
    run = await runOnce(bin, task, { ...ctx, recovery: null }, { resumeId: null, prompt: withGuide(task.prompt, ctx) });
    if (run.result.error === 'aborted') return { status: 'cancelled', summary: '任务已停止。' };
  }

  const { final, rateLimits, sessionId } = run;
  if (rateLimits?.length) {
    ctx.reportUsage?.({ rateLimits, rateLimited: false, limitMessage: '', updatedAt: Date.now() });
  }
  if (!final) {
    const tail = (run.result.stderr || run.result.stdout || '').slice(-800);
    return { status: 'failed', summary: `Claude Code 没有返回结果（退出码 ${run.result.code}）。\n${tail}` };
  }
  const text = String(final.result || '').trim();
  // 被拦下的操作：交给宿主问主人要不要放开，放开后接着这个会话做。
  const permissionDenials = Array.isArray(final.permission_denials) ? final.permission_denials : [];
  const cost = Number(final.total_cost_usd) || 0;
  const tokens = usageTokensFromFinal(final) || ctx.estimateTokens(text);
  if (final.is_error || (final.subtype && final.subtype !== 'success')) {
    // 用量到上限时 subtype 仍是 success，只有 is_error 和结果文字能看出来；马上重试也没用。
    if (USAGE_LIMIT.test(text)) {
      ctx.reportUsage?.({ rateLimits, rateLimited: true, limitMessage: text.slice(-240), updatedAt: Date.now() });
      return { status: 'failed', retryable: false, summary: `Claude Code 的用量到上限了，等额度恢复后再试。\n${text.slice(-300)}`, sessionId, cost, tokens };
    }
    const kind = final.subtype && final.subtype !== 'success' ? `（${final.subtype}）` : '';
    return { status: 'failed', summary: `Claude Code 执行出错${kind}。\n${text.slice(-800)}`, sessionId, cost, tokens };
  }
  const approval = ctx.parseApproval(text);
  if (approval) {
    return { status: 'needs_approval', summary: approval.text, approval: approval.approval, sessionId, tokens, cost, permissionDenials };
  }
  return { status: 'done', summary: text || 'Claude Code 没有输出文字结果。', sessionId, tokens, cost, permissionDenials };
}
