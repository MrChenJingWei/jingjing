import path from 'node:path';
import { SANDBOX_DIR } from './config.js';
import { db, now, uid, getSettings, saveSettings, maskSettings, rowTask, rowApproval, event, transaction } from './db.js';
import { TASK_OUTCOMES as OUTCOMES } from './worker-runtime.js';
import { bus } from './events.js';
import * as memory from './memory.js';
import * as lifecycle from './lifecycle.js';
import * as workflows from './workflows.js';
import {
  runWorker, availability, isWorker, workerLimits, workerRecovery, workerLabelOf, defaultWorker,
  reportUrl, workerCatalog, terminateChildren, extraDirsFor,
  getWorkerCooldown, setWorkerCooldown, clearWorkerCooldown, onWorkerCooldownChange
} from './workers.js';
import { LEVELS, LEVEL_LABEL, effectivePermissions, workspaceFor, normalizeWorkspacePermission, requestFromDenials, describeRequest, isEmptyRequest, mergeGrant, mergeWorkspacePermission } from './permissions.js';
import { matchEntities } from './entities.js';
import { buildMemoryContext, injectionPayload } from './context.js';
import { namedWorker, handoffWorker, mostIdle, isCoolingDown } from './worker-routing.js';
import { ensureWorkerRule, listWorkerRules } from './worker-rules.js';
import * as channels from './channels.js';
import * as sourceLinks from './source-links.js';
import * as classification from './task-classification.js';

// taskId -> { controller, startedAt, worker, runId, report(body) }
const running = new Map();
const ABORTED = Symbol('aborted');
const HEARTBEAT_MS = 15 * 1000;
// 同一个任务连续被服务重启打断的次数上限，超过就停下，避免「崩溃 → 重启 → 再执行 → 再崩溃」。
export const MAX_RECOVERIES = 2;
// 服务正常退出时中止执行用的原因：任务保持 running，下次启动由 recover() 按 Worker 的恢复方式接着做。
const SHUTDOWN = 'shutdown';
const SHUTDOWN_NOTE = '服务退出时中断';
let pumping = false;
let stopping = false;
let heartbeatTimer = null;
const cooldownTimers = new Map(); // workerId -> Timeout
const WRITE_ABILITIES = new Set(['code', 'write-file', 'manage-files']);

function parseTaskOptions(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function patchTaskOptions(taskId, patch) {
  const row = db.prepare('SELECT options FROM tasks WHERE id = ?').get(taskId);
  if (!row) return;
  const next = { ...parseTaskOptions(row.options), ...patch };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) delete next[k];
  }
  db.prepare('UPDATE tasks SET options = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now(), taskId);
}

function taskWorkspaceKey(task, settings) {
  return path.resolve(task?.cwd || settings?.defaultCwd || SANDBOX_DIR);
}

/** 具有文件/代码写能力且本次权限不是只读的任务，视为「写任务」，需要参与同工作区互斥锁。 */
function isWritableTask(task, settings, catalog = null) {
  const level = effectivePermissions(task, settings).level;
  if (level === 'read') return false;
  const list = catalog || workerCatalog();
  const info = list.find((w) => w.id === task.worker);
  if (!info) return false;
  return (info.abilities || []).some((ab) => WRITE_ABILITIES.has(ab));
}

onWorkerCooldownChange((workerId, cooldown) => {
  const prev = cooldownTimers.get(workerId);
  if (prev) {
    clearTimeout(prev);
    cooldownTimers.delete(workerId);
  }
  if (!cooldown) {
    pump();
    return;
  }
  const delay = Math.max(200, Math.min(cooldown.until - Date.now() + 250, 2147483000));
  const timer = setTimeout(() => {
    cooldownTimers.delete(workerId);
    pump();
  }, delay);
  timer.unref?.();
  cooldownTimers.set(workerId, timer);
});

function emitTask(task) {
  bus.emit('task/updated', { task });
}

export function getTask(id) {
  const task = rowTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
  if (task) classification.attach(sourceLinks.attach([task]));
  return task;
}

/** 任务本身没变、但挂在它上面的东西（比如来源状态）变了：重新推一次，不改 updated_at。 */
export function touchTask(id) {
  const task = getTask(id);
  if (task) emitTask(task);
  return task;
}

// 归属变了（重算、手动归入、移出……）：重新推一次卡片。
classification.onTasksChanged(touchTask);

export function listTasks({ limit = 60, status, q = '', archived = false } = {}) {
  const archiveWhere = archived === 'all'
    ? ''
    : archived
      ? 'COALESCE(archived, 0) = 1'
      : 'COALESCE(archived, 0) = 0';
  let rows;
  if (status) {
    const where = archiveWhere ? `status = ? AND ${archiveWhere}` : 'status = ?';
    rows = db.prepare(`SELECT * FROM tasks WHERE ${where} ORDER BY created_at DESC LIMIT ?`).all(status, limit);
  } else if (archived === true) {
    rows = db.prepare(`
      SELECT * FROM tasks
      WHERE COALESCE(archived, 0) = 1
      ORDER BY COALESCE(archived_at, finished_at, updated_at) DESC
      LIMIT ?
    `).all(limit);
  } else {
    const where = archiveWhere ? `WHERE ${archiveWhere}` : '';
    rows = db.prepare(`
      SELECT * FROM tasks
      ${where}
      ORDER BY CASE status
        WHEN 'waiting_approval' THEN 0
        WHEN 'running' THEN 1
        WHEN 'queued' THEN 2
        WHEN 'held' THEN 3
        WHEN 'failed' THEN 4
        WHEN 'done' THEN 5
        ELSE 6 END,
        priority ASC,
        CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC,
        sort_order ASC,
        created_at DESC
      LIMIT ?
    `).all(limit);
  }
  const needle = String(q || '').trim().toLowerCase();
  const filtered = needle
    ? rows.filter((row) => `${row.title} ${row.prompt}`.toLowerCase().includes(needle))
    : rows;
  return classification.attach(sourceLinks.attach(filtered.map(rowTask)));
}

export function taskEvents(taskId, limit = 50) {
  return db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?')
    .all(taskId, limit)
    .map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : null }))
    .reverse();
}

const ACTIVITY_KINDS = new Set(['init', 'tool', 'text', 'denial', 'error', 'status']);
const ACTIVITY_STATES = new Set(['running', 'done', 'error', 'denied']);
const MAX_ACTIVITY_PER_TASK = 200;

function trimText(value, limit) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * 记一条 Worker 工作面板活动；带 seqKey 且同一次 run 里已有相同 key 时原地更新（如工具从 running → done + 输出）。
 */
export function recordActivity(taskId, runId, raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = ACTIVITY_KINDS.has(raw.kind) ? raw.kind : 'status';
  const state = ACTIVITY_STATES.has(raw.state) ? raw.state : null;
  const seqKey = raw.key ? String(raw.key).trim().slice(0, 120) : null;
  const tool = trimText(raw.tool, 60);
  const title = trimText(raw.title, 240);
  const input = trimText(raw.input, 800);
  const output = trimText(raw.output, 2400);
  const durationMs = Number.isFinite(Number(raw.durationMs)) && Number(raw.durationMs) >= 0 ? Math.round(Number(raw.durationMs)) : null;
  if (!title && !input && !output && !tool) return null;

  const stamp = now();
  let existing = null;
  if (seqKey && runId) {
    existing = db.prepare('SELECT * FROM task_activity WHERE task_id = ? AND run_id = ? AND seq_key = ? ORDER BY id DESC LIMIT 1')
      .get(taskId, runId, seqKey);
  }
  if (existing) {
    const next = {
      kind: raw.kind ? kind : existing.kind,
      state: state ?? existing.state,
      tool: tool ?? existing.tool,
      title: title ?? existing.title,
      input: input ?? existing.input,
      output: output ?? existing.output,
      duration_ms: durationMs ?? existing.duration_ms,
      updated_at: stamp
    };
    db.prepare(`
      UPDATE task_activity
      SET kind = ?, state = ?, tool = ?, title = ?, input = ?, output = ?, duration_ms = ?, updated_at = ?
      WHERE id = ?
    `).run(next.kind, next.state, next.tool, next.title, next.input, next.output, next.duration_ms, next.updated_at, existing.id);
    const item = db.prepare('SELECT * FROM task_activity WHERE id = ?').get(existing.id);
    bus.emit('task/activity', { taskId, item, update: true });
    return item;
  }

  const info = db.prepare(`
    INSERT INTO task_activity(task_id, run_id, seq_key, kind, state, tool, title, input, output, duration_ms, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(taskId, runId || null, seqKey, kind, state, tool, title, input, output, durationMs, stamp, stamp);
  const item = db.prepare('SELECT * FROM task_activity WHERE id = ?').get(info.lastInsertRowid);
  const count = db.prepare('SELECT COUNT(*) AS n FROM task_activity WHERE task_id = ?').get(taskId)?.n || 0;
  if (count > MAX_ACTIVITY_PER_TASK + 40) {
    db.prepare(`
      DELETE FROM task_activity
      WHERE task_id = ? AND id NOT IN (
        SELECT id FROM task_activity WHERE task_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(taskId, taskId, MAX_ACTIVITY_PER_TASK);
  }
  bus.emit('task/activity', { taskId, item, update: false });
  return item;
}

export function taskActivity(taskId, limit = MAX_ACTIVITY_PER_TASK) {
  return db.prepare('SELECT * FROM task_activity WHERE task_id = ? ORDER BY id DESC LIMIT ?')
    .all(taskId, limit)
    .reverse();
}

export function taskPermissions(taskId) {
  const task = getTask(taskId);
  if (!task) return null;
  return effectivePermissions(task, getSettings());
}

/**
 * 在任务工作面板里直接调整权限级别（只读 / 可改文件 / 改文件和跑命令）。
 * scope='workspace' 改整个工作区（以后这个工作区的任务都生效）；scope='task' 只改当前任务。
 */
export function setTaskPermission(taskId, { level, scope = 'task' } = {}) {
  const task = getTask(taskId);
  if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
  if (!LEVELS.includes(level)) throw Object.assign(new Error('不支持的权限级别'), { statusCode: 400 });
  const settings = getSettings();
  const ws = workspaceFor(task.cwd, settings);
  const toWorkspace = scope === 'workspace' && Boolean(ws);

  if (toWorkspace) {
    const workspaces = (settings.workspaces || []).map((item) => (item.id === ws.id
      ? { ...item, permission: normalizeWorkspacePermission({ ...(item.permission || {}), level }) }
      : item));
    saveSettings({ workspaces });
    bus.emit('settings/updated', { settings: maskSettings(getSettings()) });
  }

  const options = parseOptions(task.options);
  const nextPerm = { ...(options.permissions || {}) };
  if (toWorkspace) delete nextPerm.level;
  else nextPerm.level = level;
  const nextOptions = { ...options, permissions: nextPerm };
  db.prepare('UPDATE tasks SET options = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(nextOptions), now(), taskId);

  const label = LEVEL_LABEL[level] || level;
  recordActivity(taskId, null, {
    kind: 'status',
    state: 'done',
    title: toWorkspace ? `已将工作区「${ws.name}」权限调整为：${label}` : `已将本任务权限调整为：${label}`
  });
  const updated = getTask(taskId);
  emitTask(updated);
  return { task: updated, permissions: effectivePermissions(updated, getSettings()) };
}

export const taskRuns = lifecycle.listRuns;

/**
 * 任务的每一轮执行结果：优先读 task_runs 上保存的完整结果与本轮触发说明；
 * 升级前跑过的老任务自动从 task_events、resume_payload.followup.transcript 和 tasks.result 回填。
 */
export function taskRounds(taskId) {
  const task = getTask(taskId);
  if (!task) return [];
  const runs = lifecycle.listRuns(taskId);
  const events = db.prepare(`
    SELECT * FROM task_events
    WHERE task_id = ?
      AND type IN ('task/started', 'task/done', 'task/failed', 'task/cancelled', 'task/followup', 'task/retried', 'approval/resolved', 'task/waiting_approval')
    ORDER BY id ASC
  `).all(taskId).map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));

  const transcript = Array.isArray(task.resume_payload?.followup?.transcript)
    ? task.resume_payload.followup.transcript
    : [];

  if (runs.length) {
    const startIdx = runs.map((run) => events.findIndex((e) => e.type === 'task/started' && e.data?.runId === run.id));
    const rounds = runs.map((run, i) => {
      const fromIdx = startIdx[i] >= 0 ? startIdx[i] : 0;
      const nextStart = startIdx.slice(i + 1).find((idx) => idx >= 0);
      const toIdx = nextStart !== undefined ? nextStart : events.length;
      const win = startIdx[i] >= 0
        ? events.slice(fromIdx, toIdx)
        : events.filter((e) => e.created_at >= run.started_at && (!runs[i + 1] || e.created_at < runs[i + 1].started_at));
      const prevStart = i > 0 && startIdx[i - 1] >= 0 ? startIdx[i - 1] : 0;
      const beforeWin = startIdx[i] >= 0 ? events.slice(prevStart, fromIdx) : [];

      let note = run.prompt_note || null;
      if (!note) {
        const trigger = [...beforeWin].reverse().find((e) => ['task/followup', 'approval/resolved', 'task/retried'].includes(e.type));
        if (trigger?.type === 'task/followup' && trigger.data?.text) note = `追问：${trigger.data.text}`;
        else if (trigger?.type === 'approval/resolved' && trigger.data?.option) note = `拍板：${trigger.data.option}`;
        else if (trigger?.type === 'task/retried') note = '重跑';
      }

      const terminal = [...win].reverse().find((e) => ['task/done', 'task/failed', 'task/cancelled'].includes(e.type));
      let result = run.result || '';
      if (!result && terminal) {
        result = terminal.data?.summary || terminal.data?.error || terminal.data?.reason || '';
      }
      if (!result && run.error) result = run.error;

      const tr = transcript.find((t) => Number(t.round) === i + 1);
      if (tr?.result && tr.result.length > result.length) {
        result = tr.result;
      }

      return {
        index: i + 1,
        runId: run.id,
        worker: run.worker,
        status: run.status,
        outcome: run.outcome || (i === runs.length - 1 ? task.outcome || null : null),
        note,
        result: result || '',
        error: run.error || null,
        startedAt: run.started_at,
        finishedAt: run.finished_at || null
      };
    });

    const last = rounds[rounds.length - 1];
    if (last && last.status !== 'running' && task.result && task.result.length > last.result.length) {
      last.result = task.result;
    }
    return rounds;
  }

  const fallback = [];
  let current = null;
  for (const e of events) {
    if (e.type === 'task/followup') {
      current = { note: e.data?.text ? `追问：${e.data.text}` : null };
    } else if (['task/done', 'task/failed', 'task/cancelled'].includes(e.type)) {
      const status = e.type === 'task/done' ? 'done' : e.type === 'task/failed' ? 'failed' : 'cancelled';
      fallback.push({
        index: fallback.length + 1,
        runId: null,
        worker: task.worker,
        status,
        outcome: null,
        note: current?.note || null,
        result: e.data?.summary || e.data?.error || e.data?.reason || '',
        error: e.type === 'task/failed' ? (e.data?.error || null) : null,
        startedAt: e.created_at,
        finishedAt: e.created_at
      });
      current = null;
    }
  }
  if (fallback.length) {
    const last = fallback[fallback.length - 1];
    last.outcome = task.outcome || null;
    if (task.result && task.result.length > last.result.length) last.result = task.result;
    return fallback;
  }
  if (task.result) {
    return [{
      index: 1,
      runId: task.run_id || null,
      worker: task.worker,
      status: task.status,
      outcome: task.outcome || null,
      note: null,
      result: task.result,
      error: task.error || null,
      startedAt: task.started_at || task.created_at,
      finishedAt: task.finished_at || task.updated_at
    }];
  }
  return [];
}

export function pendingApprovals() {
  return db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC")
    .all()
    .map(rowApproval);
}

export function getApproval(id) {
  return rowApproval(db.prepare('SELECT * FROM approvals WHERE id = ?').get(id));
}

export function stats() {
  const counts = Object.fromEntries(
    db.prepare('SELECT status, COUNT(*) AS c FROM tasks WHERE COALESCE(archived, 0) = 0 GROUP BY status').all().map((r) => [r.status, r.c])
  );
  const archived = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE COALESCE(archived, 0) = 1').get().c;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const doneToday = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE (status = 'done' OR outcome = 'completed') AND COALESCE(archived_at, finished_at) >= ?")
    .get(today.toISOString()).c;
  const tokens = db.prepare('SELECT COALESCE(SUM(tokens),0) AS t, COALESCE(SUM(cost),0) AS c FROM tasks').get();
  const memories = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c;
  const currentSettings = getSettings();
  const scheduleMode = currentSettings.scheduleMode || (currentSettings.queuePaused ? 'collect' : 'auto');
  return {
    counts,
    archived,
    active: (counts.queued || 0) + (counts.running || 0) + (counts.waiting_approval || 0),
    doneToday,
    tokens: tokens.t,
    cost: tokens.c,
    memories,
    pendingApprovals: db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE status='pending'").get().c,
    running: running.size,
    scheduleMode,
    autoRunP1: Boolean(currentSettings.autoRunP1),
    paused: scheduleMode !== 'auto',
    sourcesPaused: scheduleMode === 'paused'
  };
}

export function createTask({
  title,
  prompt,
  worker = null,
  cwd = '',
  origin = 'chat',
  sessionId = null,
  ruleId = null,
  priority = 2,
  source = null,
  groupKey = '',
  hops = 0,
  workflowId = null,
  workflowName = '',
  // 传给 Worker 的运行选项（ctx.options），比如插件草稿任务的 { allowEdits: true }。
  options = null,
  // 来源插件给的回传地址：任务结果可以发回原会话（见 discovery.replyToSource）。
  replyTo = null,
  // 建好先停下问主人（比如外部消息点名了别的 Worker）：{ question, options, choices, progress }。
  // choices[i] 是选第 i 项时做什么：{ worker, rule? } 交给它（rule 顺手建一条分配规则），或 { cancel: true }。
  hold = null,
  // 任务之间的流转：从哪张卡另起的（parentId）、怎么接上的（linkKind，目前只有 followup）。
  parentId = null,
  linkKind = null,
  // 绑定的外部对象（见 source-links.linkFromItem），和任务在同一个事务里写入；sourceLinks 是多条。
  sourceLink = null,
  sourceLinksList = null,
  // 派活的人（people.id）：外部来源里说这件事的人。另起的后续卡不传时沿用上一张的。
  requester = null,
  // 只跟踪、不执行：建成 held，调度器不会去取，等主人点「开始执行」。
  held = false
}) {
  const chosen = worker || defaultWorker(workerLoad());
  if (!chosen) {
    const err = new Error('本机没有可用的 Worker，先在设置里启用或安装一个');
    err.statusCode = 400;
    throw err;
  }
  if (!isWorker(chosen)) {
    const err = new Error('未知的 Worker');
    err.statusCode = 400;
    throw err;
  }
  const settings = getSettings();
  const id = uid('t_');
  const stamp = now();
  const cleanTitle = String(title || prompt || '未命名任务').slice(0, 80);
  const approvalId = hold ? uid('a_') : null;
  const askedBy = requester || (parentId ? db.prepare('SELECT requester FROM tasks WHERE id = ?').get(parentId)?.requester : null) || null;
  transaction(() => {
    db.prepare(`
      INSERT INTO tasks(id, title, prompt, worker, cwd, status, priority, origin, rule_id, session_id, group_key, hops, workflow_id, options, reply_to, approval_id, progress, parent_id, link_kind, requester, recoveries, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)
    `).run(
      id, cleanTitle, String(prompt || cleanTitle), chosen,
      cwd || settings.defaultCwd || '', hold ? 'waiting_approval' : held ? 'held' : 'queued', priority, origin, ruleId, sessionId,
      groupKey || null, Math.max(0, Number(hops) || 0), workflowId || null,
      options ? JSON.stringify(options) : null, replyTo ? JSON.stringify(replyTo) : null,
      approvalId, hold ? hold.progress || '等你决定交给谁' : null,
      parentId || null, parentId ? linkKind || 'followup' : null, askedBy, stamp, stamp
    );
    event(id, 'task/created', {
      worker: chosen, origin, title: cleanTitle, source,
      ...(held && !hold ? { held: true } : {}),
      ...(workflowId ? { workflowId, workflow: workflowName } : {}),
      ...(parentId ? { parentId, linkKind: linkKind || 'followup' } : {})
    });
    for (const link of [sourceLink, ...(sourceLinksList || [])].filter(Boolean)) sourceLinks.insertLink(id, link);
    if (hold) {
      db.prepare(`
        INSERT INTO approvals(id, task_id, question, options, status, kind, custom, meta, created_at)
        VALUES(?,?,?,?, 'pending', 'routing', 0, ?, ?)
      `).run(approvalId, id, hold.question, JSON.stringify(hold.options), JSON.stringify({ choices: hold.choices }), stamp);
      event(id, 'task/waiting_approval', { approvalId, question: hold.question, options: hold.options, kind: 'routing' });
    }
  });
  const task = getTask(id);
  bus.emit('task/created', { task });
  if (hold) {
    const approval = getApproval(approvalId);
    bus.emit('approval/created', { approval, task });
    channels.notifyApproval(approval, task).catch((err) => console.warn('[channel]', err.message));
  } else if (task.status === 'queued') {
    pump();
  }
  return task;
}

export function findMergeableTask({ groupKey, worker, cwd }) {
  if (!groupKey) return null;
  const row = db.prepare(`
    SELECT * FROM tasks
    WHERE status IN ('queued', 'held') AND COALESCE(archived, 0) = 0 AND group_key = ? AND worker = ? AND COALESCE(cwd, '') = COALESCE(?, '')
    ORDER BY created_at ASC LIMIT 1
  `).get(groupKey, worker, cwd || '');
  return row ? rowTask(row) : null;
}

export function mergeTask(taskId, { text = '', title = '', source = '', replyTo = null, sourceLink = null } = {}) {
  const task = getTask(taskId);
  if (!task || !['queued', 'held'].includes(task.status)) return null;
  const addition = `\n\n--- 合并的新事件${title ? `：${title}` : ''} ---\n${String(text || '').slice(0, 3000)}`;
  if (task.prompt.length < 30000) {
    db.prepare('UPDATE tasks SET prompt = ?, updated_at = ? WHERE id = ?')
      .run(task.prompt + addition, now(), taskId);
  }
  // 合并进来的新消息更晚：结果发回最近一条消息所在的会话。
  if (replyTo) db.prepare('UPDATE tasks SET reply_to = ? WHERE id = ?').run(JSON.stringify(replyTo), taskId);
  event(taskId, 'task/merged', { title, source });
  // 合并进来的那条外部对象也绑到这张卡上：一张卡可以对应多条来源。
  if (sourceLink) sourceLinks.insertLink(taskId, sourceLink);
  const updated = getTask(taskId);
  emitTask(updated);
  return updated;
}

/** 更新任务字段；改 status 时必须符合生命周期规则。 */
function setStatus(taskId, patch) {
  if (patch.status) {
    const current = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId)?.status;
    if (current) lifecycle.assertTransition(taskId, current, patch.status);
  }
  const fields = Object.keys(patch);
  const values = fields.map((f) => patch[f]);
  db.prepare(`UPDATE tasks SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...values, now(), taskId);
  return getTask(taskId);
}

function resumePayload(taskId, extra = {}) {
  return JSON.stringify({ ...(getTask(taskId)?.resume_payload || {}), ...extra });
}

/**
 * 任务走到终态（done / failed / cancelled）的唯一出口。
 * 写状态和事件放在一个事务里，然后统一推送、发 task/finished、通知、更新统计。
 * 不管是 Worker 返回、超时、异常、用户取消、拍板次数超限还是重启后放弃，
 * 下游（流程统计、自动发回原会话、插件工坊）都只需要听 task/finished。
 */
function finalize(taskId, status, patch = {}, { type = `task/${status}`, data = null } = {}) {
  const task = transaction(() => {
    setStatus(taskId, { progress: null, finished_at: now(), ...patch, status });
    event(taskId, type, data);
    return getTask(taskId);
  });
  emitTask(task);
  bus.emit('task/finished', { task });
  // 用户自己停掉的不用再通知一遍；完成和失败才发到通知通道。
  if (status !== 'cancelled') channels.notifyTask(task).catch((err) => console.warn('[channel]', err.message));
  bus.emit('stats/updated', stats());
  return task;
}

function finishCancelled(taskId) {
  // cancel() 已经把状态写成 cancelled；这里只兜底，绝不覆盖成其他状态。
  const current = getTask(taskId);
  if (current?.status === 'running') {
    finalize(taskId, 'cancelled', { result: '已停止' }, { data: { reason: 'aborted' } });
  } else {
    emitTask(current);
  }
}

function finishTimeout(task, limits) {
  const message = `超过 ${limits.timeoutMinutes} 分钟还没跑完，已停止。超时不会自动重试；可以在 Worker 配置里调大超时后手动重试。`;
  finalize(task.id, 'failed', {
    attempts: (task.attempts || 0) + 1,
    error: message,
    result: message
  }, { data: { error: message, timeout: true } });
}

/** 中止原因 → 这次执行的结局：超时、服务退出（任务保持 running 等重启后恢复）、其他都算取消。 */
function abortOutcome(reason) {
  if (reason === 'timeout') return 'timeout';
  if (reason === SHUTDOWN) return 'interrupted';
  return 'cancelled';
}

function finishAborted(task, limits, outcome) {
  if (outcome === 'timeout') finishTimeout(task, limits);
  else if (outcome === 'cancelled') finishCancelled(task.id);
  // interrupted：什么都不改，recover() 会接手。
}

function ensureHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    if (running.size) lifecycle.heartbeat([...running.values()].map((item) => item.runId));
  }, HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

/** 习惯允许自动拍板时，按习惯里记下的选择替用户回答。 */
function autoApprove(task, approvalId) {
  if (!task.workflow_id) return false;
  const workflow = workflows.getWorkflow(task.workflow_id);
  const approval = getApproval(approvalId);
  const answer = workflows.autoAnswer(workflow, approval);
  if (answer === null) return false;
  // 放到下一轮事件循环：先让「等你拍板」的状态和事件完整落库、推送出去。
  setImmediate(() => {
    try {
      const current = getApproval(approvalId);
      if (current?.status !== 'pending') return;
      approve(approvalId, answer, { by: 'habit' });
      bus.emit('approval/auto', {
        task: getTask(task.id),
        workflow: { id: workflow.id, name: workflow.name },
        question: approval.question,
        option: approval.options[answer]
      });
    } catch (err) {
      console.warn('[workflow] 自动拍板失败：', err.message);
    }
  });
  return true;
}

/** 任务上的 options 存在库里是 JSON 字符串，也兼容已经解析过的对象。 */
function parseOptions(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

/**
 * 被权限拦下的操作 → 还要主人放开什么；已经放开过的会从 effectivePermissions 里滤掉，
 * 所以同样的请求不会问第二遍。
 */
function permissionRequestFor(task, result, settings) {
  const denials = Array.isArray(result.permissionDenials) ? result.permissionDenials : [];
  if (!denials.length) return null;
  const cwd = task.cwd || settings.defaultCwd || '';
  const request = requestFromDenials(denials, {
    workspace: cwd,
    extraDirs: extraDirsFor(cwd, settings),
    granted: effectivePermissions(task, settings)
  });
  return isEmptyRequest(request) ? null : request;
}

/**
 * 有操作被拦下：停下来问主人。选项按「只这一次 / 以后这个工作区都允许 / 不放开」给，
 * 选完由 approve() 把放开的内容记到任务或工作区上，再接着这个会话重跑。
 */
function askPermission(task, result, request, settings) {
  const permissions = effectivePermissions(task, settings);
  const workspace = (settings.workspaces || []).find((ws) => ws.id === permissions.workspaceId) || null;
  // 命令规则和「可改文件」能记在工作区上；只是要用工作区外的目录时，「以后都允许」没有可记的东西。
  const persistable = Boolean(workspace && (request.edit || request.rules.length));
  const blocked = describeRequest(request, { workspace: task.cwd || '' });
  const options = ['只放开这一次'];
  const choices = ['task'];
  if (persistable) {
    options.push(`以后「${workspace.name}」都允许`);
    choices.push('workspace');
  }
  options.push('不放开');
  choices.push('deny');
  const question = `「${workerLabelOf(task.worker)}」有几项操作被权限拦下了（后台执行时没人能点「允许」）：${blocked.join('；')}。`;
  const approvalId = uid('a_');
  transaction(() => {
    db.prepare(`
      INSERT INTO approvals(id, task_id, question, options, status, kind, custom, meta, created_at)
      VALUES(?,?,?,?, 'pending', 'permission', 0, ?, ?)
    `).run(approvalId, task.id, question, JSON.stringify(options), JSON.stringify({
      request,
      choices,
      workspaceId: workspace?.id || null,
      summary: String(result.summary || '').slice(0, 4000),
      sessionId: result.sessionId || null,
      tokens: result.tokens || 0,
      cost: result.cost || 0
    }), now());
    setStatus(task.id, {
      status: 'waiting_approval',
      approval_id: approvalId,
      result: result.summary || '',
      progress: '有几项操作被拦下了，等你决定要不要放开',
      tokens: (task.tokens || 0) + (result.tokens || 0),
      cost: (task.cost || 0) + (result.cost || 0),
      resume_payload: resumePayload(task.id, result.sessionId ? { session_id: result.sessionId } : {})
    });
    event(task.id, 'task/waiting_approval', { approvalId, question, options, kind: 'permission' });
  });
  recordActivity(task.id, null, {
    kind: 'denial',
    state: 'denied',
    title: '操作被权限拦下，等待你放开',
    output: blocked.join('\n')
  });
  const approval = getApproval(approvalId);
  bus.emit('approval/created', { approval, task: getTask(task.id) });
  emitTask(getTask(task.id));
  // 不走 autoApprove：权限不能由习惯替主人放开。
  channels.notifyApproval(approval, getTask(task.id)).catch((err) => console.warn('[channel]', err.message));
  return approval;
}

async function execute(task, { manual = false, by = 'user' } = {}) {
  const settings = getSettings();
  const limits = workerLimits(task.worker);
  const controller = new AbortController();
  // 服务重启后带着断点恢复：只在这一次执行里传给 Worker，之后清掉标记。
  const recovery = task.resume_payload?.recovered || null;
  // 上一轮被权限拦下、主人放开后接着跑：这句提示只用一次（Worker 用它代替任务原文继续会话）。
  const permissionNote = task.resume_payload?.permission_note || null;
  const resume = task.resume_payload?.approval || null;
  const followup = task.resume_payload?.followup || null;
  const promptNote = permissionNote
    ? '权限放开后继续'
    : resume
      ? `拍板：${resume.answer || resume.options?.[resume.choice] || ''}`
      : recovery
        ? '服务重启后恢复继续'
        : followup?.text
          ? `追问：${followup.text}`
          : null;
  const run = lifecycle.startRun(task, { promptNote });
  if (recovery) {
    const { recovered: _drop, ...rest } = task.resume_payload;
    db.prepare('UPDATE tasks SET resume_payload = ? WHERE id = ?').run(JSON.stringify(rest), task.id);
  }
  if (permissionNote) {
    const { permission_note: _drop, ...rest } = task.resume_payload;
    db.prepare('UPDATE tasks SET resume_payload = ? WHERE id = ?').run(JSON.stringify(rest), task.id);
  }

  const onActivity = (item) => {
    if (controller.signal.aborted || !item || typeof item !== 'object') return;
    lifecycle.heartbeat([run.id]);
    recordActivity(task.id, run.id, item);
  };
  let lastProgress = '';
  const onProgress = (message, meta = {}) => {
    if (controller.signal.aborted) return;
    const text = String(message ?? '').trim();
    const activity = meta && typeof meta.activity === 'object' ? meta.activity : null;
    lifecycle.heartbeat([run.id]);
    if (activity) {
      recordActivity(task.id, run.id, activity);
    }
    if (!text || lastProgress === text) return;
    lastProgress = text;
    if (!activity && meta?.activity !== false) {
      recordActivity(task.id, run.id, { kind: 'status', title: text });
    }
    db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(text, now(), task.id);
    bus.emit('task/progress', { taskId: task.id, message: text, meta });
  };
  const checkpoint = (data) => {
    // 已经取消 / 超时的执行不再写断点：不理会 signal 的 Worker 迟到的断点会污染重试后的新一轮。
    if (controller.signal.aborted) throw new Error('这次执行已经结束，断点不再保存');
    const merged = lifecycle.saveCheckpoint(run.id, data);
    const extra = { checkpoint: merged };
    if (typeof data.sessionId === 'string' && data.sessionId) extra.session_id = data.sessionId;
    db.prepare('UPDATE tasks SET resume_payload = ? WHERE id = ?').run(resumePayload(task.id, extra), task.id);
    return merged;
  };
  // 回传接口（/api/runs/:id/report）进来的上报统一走这里。
  const report = (body = {}) => {
    if (body.checkpoint !== undefined) checkpoint(body.checkpoint);
    if (typeof body.message === 'string' && body.message.trim()) {
      onProgress(body.message.trim().slice(0, 300), body.progress && typeof body.progress === 'object' ? body.progress : {});
    }
    lifecycle.heartbeat([run.id]);
  };

  const workspaceKey = taskWorkspaceKey(task, settings);
  const writable = isWritableTask(task, settings);
  running.set(task.id, {
    controller,
    startedAt: Date.now(),
    worker: task.worker,
    workspace: workspaceKey,
    writable,
    title: task.title || '',
    runId: run.id,
    report
  });
  ensureHeartbeat();
  const timer = setTimeout(() => controller.abort('timeout'), limits.timeoutMinutes * 60 * 1000);
  timer.unref?.();
  setStatus(task.id, {
    status: 'running',
    started_at: now(),
    progress: `已交给「${workerLabelOf(task.worker)}」，等待 Worker 回传进度…`,
    error: null
  });
  event(task.id, 'task/started', {
    worker: task.worker,
    attempt: task.attempts + 1,
    runId: run.id,
    ...(recovery ? { recovery: true } : {}),
    ...(manual ? { manual: true, by } : {})
  });
  emitTask(getTask(task.id));

  // 取消或超时时不再等 Worker：即使插件不理会 signal，也能立刻释放槽位，且不会回头覆盖状态。
  const aborted = new Promise((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
  });

  let outcome = 'failed';
  let outcomeError = null;
  let runResult = null;
  let runOutcome = null;
  try {
    // 任务在哪个工作区里跑、说到哪些项目/人/工具/文件：这些都算「触达点」，参与记忆召回。
    // 和对话用同一套装配：常驻 + 按需 + token 预算；Worker 拿到的 ctx.memories 就是这份。
    const recallRefs = matchEntities(`${task.title} ${task.prompt}`, { settings, cwd: task.cwd });
    const memoryBundle = buildMemoryContext({ query: `${task.title} ${task.prompt}`, refs: recallRefs, settings });
    // 只有 llm Worker 会把 ctx.memories 拼进提示词；记一份「这次注入了什么、为什么」方便复盘。
    if (task.worker === 'llm') {
      const payload = injectionPayload(memoryBundle, 'worker');
      if (payload) event(task.id, 'memory/injected', payload);
    }
    const work = Promise.resolve().then(() => runWorker(withFollowup(getTask(task.id)), {
      signal: controller.signal,
      resume,
      recovery,
      followup: followup ? { round: followup.round, text: followup.text } : null,
      // 权限放开后接着跑：让 Worker 用这句话代替任务原文，别从头重做。
      permissionNote,
      // Worker 只拿业务记忆；静静的人格记忆不进任务。
      memories: memoryBundle.items,
      tasks: listTasks({ limit: 10 }),
      onProgress,
      onActivity,
      checkpoint,
      run: { id: run.id, token: run.token, reportUrl: reportUrl(run.id) }
    }));
    work.catch(() => {});
    const result = await Promise.race([work, aborted]);

    if (result === ABORTED || controller.signal.aborted) {
      outcome = abortOutcome(controller.signal.reason);
      finishAborted(task, limits, outcome);
      if (outcome === 'timeout') {
        runResult = `超过 ${limits.timeoutMinutes} 分钟还没跑完，已停止。超时不会自动重试；可以在 Worker 配置里调大超时后手动重试。`;
      } else if (outcome === 'cancelled') {
        runResult = getTask(task.id)?.result || '已停止';
      }
      return;
    }

    if (result.status === 'needs_approval') {
      outcome = 'waiting_approval';
      runResult = result.summary || '';
      const approvalId = uid('a_');
      const options = result.approval?.options || ['继续', '取消'];
      transaction(() => {
        db.prepare(`
          INSERT INTO approvals(id, task_id, question, options, status, kind, custom, created_at)
          VALUES(?,?,?,?, 'pending', 'worker', ?, ?)
        `).run(approvalId, task.id, result.approval?.question || '要继续吗？', JSON.stringify(options), result.approval?.custom === true ? 1 : 0, now());
        setStatus(task.id, {
          status: 'waiting_approval',
          approval_id: approvalId,
          result: result.summary || '',
          progress: '等你拍板',
          tokens: task.tokens + (result.tokens || 0),
          cost: (task.cost || 0) + (result.cost || 0),
          resume_payload: resumePayload(task.id, result.sessionId ? { session_id: result.sessionId } : {})
        });
        event(task.id, 'task/waiting_approval', { approvalId, question: result.approval?.question, options });
      });
      const approval = getApproval(approvalId);
      bus.emit('approval/created', { approval, task: getTask(task.id) });
      emitTask(getTask(task.id));
      if (!autoApprove(getTask(task.id), approvalId)) {
        channels.notifyApproval(approval, getTask(task.id)).catch((err) => console.warn('[channel]', err.message));
      }
      return;
    }

    if (result.status === 'cancelled') {
      outcome = 'cancelled';
      runResult = result.summary || '已取消';
      finalize(task.id, 'cancelled', {
        result: result.summary || '已取消',
        tokens: task.tokens + (result.tokens || 0)
      }, { data: { summary: result.summary } });
      return;
    }

    if (result.status === 'failed') {
      outcomeError = result.summary;
      runResult = result.summary || '';
      const attempts = (task.attempts || 0) + 1;
      const usage = {
        tokens: task.tokens + (result.tokens || 0),
        cost: (task.cost || 0) + (result.cost || 0)
      };
      // 只有 Worker 声明了重试次数、且没有标记 retryable: false 时才自动重试。
      if (result.retryable !== false && attempts <= limits.retries) {
        setStatus(task.id, {
          status: 'queued',
          attempts,
          error: result.summary,
          progress: '准备重试…',
          started_at: null,
          ...usage
        });
        event(task.id, 'task/retry', { attempt: attempts, error: result.summary });
        emitTask(getTask(task.id));
      } else {
        finalize(task.id, 'failed', {
          attempts,
          error: result.summary,
          result: result.summary,
          ...usage
        }, { data: { error: result.summary } });
      }
      return;
    }

    // done：有操作被权限拦下时先问主人要不要放开；放开后接着这次的会话继续，不当成做完。
    const permissionRequest = permissionRequestFor(task, result, settings);
    if (permissionRequest) {
      outcome = 'waiting_approval';
      runResult = result.summary || '';
      askPermission(task, result, permissionRequest, settings);
      return;
    }
    outcome = 'done';
    clearWorkerCooldown(task.worker);
    const summary = result.summary || '完成';
    // 静静做完只能进入「本轮已结束」或「等你处理」的中间结论（proposed / partial / blocked）；
    // 最终「已完成（归档）」只能由主人手动确认，Worker 不得自行标记 completed。
    const declared = result.outcome && result.outcome !== 'completed' ? result.outcome : null;
    runResult = summary;
    runOutcome = declared;
    if (declared) event(task.id, 'task/outcome', { from: task.outcome || null, to: declared, by: 'worker' });
    finalize(task.id, 'done', {
      result: summary,
      error: null,
      outcome: declared,
      recoveries: 0,
      tokens: task.tokens + (result.tokens || 0),
      cost: (task.cost || 0) + (result.cost || 0),
      resume_payload: resumePayload(task.id, result.sessionId ? { session_id: result.sessionId } : {})
    }, { data: { summary: summary.slice(0, 2000), tokens: result.tokens || 0 } });

    if (settings.autoRemember && summary && summary.length > 20 && task.origin !== 'seed') {
      // 这条结果记在当前任务的工作区下：以后在同一个项目里干活能把它捞出来。
      const wsRefs = matchEntities('', { settings, cwd: task.cwd }).filter((ref) => ref.kind === 'workspace');
      const remembered = memory.write({
        text: `任务「${task.title}」的结果：${summary.slice(0, 400)}`,
        layer: 'episodic',
        kind: 'task_result',
        tags: [task.worker],
        importance: 0.4,
        source: 'scheduler',
        refs: wsRefs
      });
      // 结果和这次用到的背景记忆连边：下次想起背景，就能顺着边找到这条结果。
      if (remembered) {
        if (memoryBundle?.items?.length) {
          memory.linkMemories(remembered.id, memoryBundle.items.map((item) => item.id), 'same_task', 0.6);
        }
        // 同一个工作区里的结果按时间串起来：before 边让「上一次做完之后发生了什么」也能联想。
        const workspaceKey = wsRefs.find((ref) => ref.kind === 'workspace')?.key;
        const previous = memory.previousTaskResult(remembered.id, workspaceKey);
        if (previous) memory.linkBefore(previous, remembered.id);
      }
    }
  } catch (err) {
    outcomeError = err.message;
    if (controller.signal.aborted) {
      outcome = abortOutcome(controller.signal.reason);
      finishAborted(task, limits, outcome);
      if (outcome === 'cancelled') runResult = getTask(task.id)?.result || '已停止';
    } else if (getTask(task.id)?.status === 'running') {
      runResult = `执行出错：${err.message}`;
      finalize(task.id, 'failed', {
        error: err.message,
        result: runResult
      }, { data: { error: err.message } });
    }
  } finally {
    clearTimeout(timer);
    lifecycle.finishRun(run.id, outcome, outcome === 'interrupted' ? SHUTDOWN_NOTE : outcomeError, {
      result: runResult,
      outcome: runOutcome
    });
    running.delete(task.id);
    pump();
    bus.emit('stats/updated', stats());
  }
}

/**
 * 每个 Worker 现在有多忙：在跑几个、排队几个、自己的并发上限、最近一次接活的时间。
 * 派活时用它挑空闲的 Worker（worker-routing.js 的 byPreference）：谁空谁上；
 * 一样空时按「最久没接活」轮转，所以最近一次接活要看所有任务，而不只是还在跑的。
 */
export function workerLoad() {
  const active = db.prepare(`
    SELECT worker,
      SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
    FROM tasks
    WHERE status IN ('running', 'queued')
    GROUP BY worker
  `).all();
  // 「最近一次接活」看所有任务（只跟踪的不算：它是主人放着的卡，不是 Worker 接的活），
  // 全闲时用它轮转，不然永远按 id 挑同一个。
  const recent = db.prepare(
    "SELECT worker, MAX(created_at) AS last_at FROM tasks WHERE status <> 'held' GROUP BY worker"
  ).all();
  const out = {};
  const entry = (worker) => {
    if (!out[worker]) {
      out[worker] = {
        running: 0,
        queued: 0,
        concurrency: Math.max(1, Number(workerLimits(worker).concurrency) || 1),
        lastAt: ''
      };
    }
    return out[worker];
  };
  for (const row of active) {
    const item = entry(row.worker);
    item.running = Number(row.running) || 0;
    item.queued = Number(row.queued) || 0;
  }
  for (const row of recent) {
    if (row.worker) entry(row.worker).lastAt = row.last_at || '';
  }
  return out;
}

/**
 * 临门一脚空闲重派（Late Binding）：
 * 仅对「未点名锁定（workerPinned === false）或有多个候选（workerCandidates）」且尚未建立会话的排队任务生效。
 * 当原定 Worker 满载、正在限流冷却或不可用时，尝试改派给此刻空闲、健康且能力完全覆盖的同类 Worker。
 */
function pickLateBoundWorker(task, opts, { perWorker, catalog }) {
  if (task.resume_payload?.session_id) return null;
  const candidates = Array.isArray(opts.workerCandidates) ? opts.workerCandidates.filter(Boolean) : [];
  if (opts.workerPinned !== false && candidates.length <= 1) return null;
  const current = catalog.find((w) => w.id === task.worker);
  const currentBusy = (perWorker.get(task.worker) || 0) >= workerLimits(task.worker).concurrency;
  const currentCooling = Boolean(getWorkerCooldown(task.worker));
  const currentUnavailable = !current || current.available === false;
  if (!currentBusy && !currentCooling && !currentUnavailable) return null;

  const requiredAbilities = Array.isArray(opts.requiredAbilities) && opts.requiredAbilities.length
    ? opts.requiredAbilities
    : (current?.abilities?.includes('code') ? ['code'] : (current?.abilities || []));
  const requiredCaps = Array.isArray(opts.requiredCapabilities) ? opts.requiredCapabilities : [];

  const pool = catalog.filter((w) => {
    if (!w || w.id === task.worker || w.available === false) return false;
    if (candidates.length > 1 && !candidates.includes(w.id)) return false;
    if (isCoolingDown(w) || getWorkerCooldown(w.id)) return false;
    if ((perWorker.get(w.id) || 0) >= workerLimits(w.id).concurrency) return false;
    if (!requiredAbilities.every((ab) => (w.abilities || []).includes(ab))) return false;
    if (requiredCaps.length && !requiredCaps.every((cap) => (w.capabilities || []).includes(cap))) return false;
    return true;
  });
  if (!pool.length) return null;
  const picked = mostIdle(pool);
  if (!picked) return null;
  return {
    worker: picked.id,
    reason: currentCooling ? 'cooldown' : currentUnavailable ? 'unavailable' : 'busy'
  };
}

function pump() {
  if (pumping || stopping) return;
  const settings = getSettings();
  const mode = settings.scheduleMode || (settings.queuePaused ? 'collect' : 'auto');
  const allowAutoAll = mode === 'auto';
  const allowAutoP1 = mode === 'collect' && Boolean(settings.autoRunP1);
  pumping = true;
  try {
    const limit = Math.max(1, Math.min(4, settings.concurrency || 2));
    if (running.size >= limit) return;
    const perWorker = new Map();
    const busyWriteWorkspaces = new Set();
    for (const item of running.values()) {
      perWorker.set(item.worker, (perWorker.get(item.worker) || 0) + 1);
      if (item.writable && item.workspace) busyWriteWorkspaces.add(item.workspace);
    }
    const queued = db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'queued'
      ORDER BY priority ASC, CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, created_at ASC
      LIMIT 200
    `).all();
    if (!queued.length) return;
    const catalog = workerCatalog({ load: workerLoad() });
    for (const row of queued) {
      if (running.size >= limit) break;
      const opts = parseTaskOptions(row.options);
      const canRun = allowAutoAll
        || Boolean(opts.autoResume)
        || (allowAutoP1 && Number(row.priority || 2) <= 1);
      if (!canRun) continue;

      const parsed = rowTask(row);
      let targetWorker = parsed.worker;
      const reassigned = pickLateBoundWorker(parsed, opts, { perWorker, catalog });
      if (reassigned) {
        targetWorker = reassigned.worker;
      }

      // 冷却中或并发已满的 Worker 跳过，让后面其他可跑的任务先执行。
      if (getWorkerCooldown(targetWorker)) continue;
      if ((perWorker.get(targetWorker) || 0) >= workerLimits(targetWorker).concurrency) continue;

      // 同工作区写操作互斥锁：同一个目录最多同时跑 1 个可写任务，只读任务不受限。
      const candidateTask = targetWorker === parsed.worker ? parsed : { ...parsed, worker: targetWorker };
      const writable = isWritableTask(candidateTask, settings, catalog);
      const wsKey = writable ? taskWorkspaceKey(candidateTask, settings) : null;
      if (writable && wsKey && busyWriteWorkspaces.has(wsKey)) continue;

      // 原子占位，避免重复调度；如果临门重派了 Worker，一并写回数据库。
      const changed = db.prepare(
        "UPDATE tasks SET status = 'running', worker = ?, updated_at = ? WHERE id = ? AND status = 'queued'"
      ).run(targetWorker, now(), row.id).changes;
      if (!changed) continue;
      if (reassigned) {
        event(row.id, 'task/reassigned', { from: parsed.worker, to: targetWorker, reason: reassigned.reason });
      }
      perWorker.set(targetWorker, (perWorker.get(targetWorker) || 0) + 1);
      if (writable && wsKey) busyWriteWorkspaces.add(wsKey);
      execute({ ...parsed, worker: targetWorker });
    }
  } finally {
    pumping = false;
  }
}

/**
 * 接收 Worker 通过回传接口上报的进度 / 断点 / 心跳。
 * 返回 { ok } ；这次执行已结束（比如被取消）时返回 { ok: false, stop: true }，告诉对方停下。
 */
export function reportRun(runId, token, body = {}) {
  const check = lifecycle.verifyRun(runId, token);
  if (!check.ok) return { ok: false, code: check.code, error: check.error, stop: check.code === 409 };
  const live = running.get(check.run.task_id);
  if (!live || live.runId !== runId || live.controller.signal.aborted) {
    return { ok: false, code: 409, error: '这次执行已经结束', stop: true };
  }
  try {
    live.report(body);
  } catch (err) {
    return { ok: false, code: 400, error: err.message };
  }
  return { ok: true };
}

export const MAX_ANSWER = 500;

/**
 * 用户拍板。choice 是选项下标（< 0 表示取消）；answer 是用户不选选项、自己写的决定。
 * 自己写的决定只在 Worker 允许时接受（approval.custom）；传给 Worker 时追加在 options 末尾、choice 指向它，
 * 只认 options[choice] 的 Worker 不用改也能拿到这句话，认识 answer 的 Worker 可以单独措辞。
 */
export function approve(approvalId, choice, { by = 'user', answer = '' } = {}) {
  const approval = getApproval(approvalId);
  if (!approval) {
    const err = new Error('这条审批已经失效了（页面可能不是最新的），刷新一下就能看到最新状态');
    err.statusCode = 409;
    throw err;
  }
  if (approval.status !== 'pending') {
    const err = new Error('这条审批已经处理过了，刷新一下看看结果');
    err.statusCode = 409;
    throw err;
  }
  const task = getTask(approval.task_id);
  if (!task) throw new Error('任务不存在');

  const custom = String(answer ?? '').trim();
  if (custom && !approval.custom) {
    throw Object.assign(new Error('这个问题只能从给出的选项里选'), { statusCode: 400 });
  }
  if (custom.length > MAX_ANSWER) {
    throw Object.assign(new Error(`决定写得太长了（最多 ${MAX_ANSWER} 字）`), { statusCode: 400 });
  }
  const index = custom ? approval.options.length : Number(choice);
  if (!custom && (!Number.isInteger(index) || index >= approval.options.length)) {
    throw Object.assign(new Error('没有这个选项'), { statusCode: 400 });
  }
  const resolved = index >= 0 ? 'approved' : 'rejected';
  const resolveRow = () => db.prepare('UPDATE approvals SET status = ?, choice = ?, answer = ?, resolved_at = ? WHERE id = ?')
    .run(resolved, index, custom || null, now(), approvalId);
  const done = (updated) => {
    bus.emit('approval/resolved', { approval: getApproval(approvalId), task: updated });
    if (!['done', 'failed', 'cancelled'].includes(updated.status)) emitTask(updated);
    pump();
    return { approval: getApproval(approvalId), task: updated };
  };

  // 服务重启后问的「重新执行 / 放弃」：不是 Worker 的问题，选择不能当成 Worker 的拍板结果传下去。
  if (approval.kind === 'recovery') {
    const resolvedEvent = { approvalId, choice: index, option: approval.options[index] ?? null, by, kind: 'recovery' };
    if (index === 0) {
      transaction(() => {
        resolveRow();
        setStatus(task.id, { status: 'queued', approval_id: null, progress: '按你的选择重新执行…', started_at: null });
        event(task.id, 'approval/resolved', resolvedEvent);
      });
      return done(getTask(task.id));
    }
    transaction(() => {
      resolveRow();
      event(task.id, 'approval/resolved', resolvedEvent);
    });
    return done(finalize(task.id, 'cancelled', { approval_id: null, result: '服务重启后你选择了放弃' }, { data: { reason: 'recovery declined' } }));
  }

  // 宿主替你问的「交给谁」：选的是 Worker，不是给 Worker 的答复，所以不传给 Worker、也不算拍板次数。
  if (approval.kind === 'routing') {
    const pick = index >= 0 ? approval.meta?.choices?.[index] : { cancel: true };
    const resolvedEvent = { approvalId, choice: index, option: approval.options[index] ?? null, by, kind: 'routing' };
    if (!pick || pick.cancel) {
      transaction(() => {
        resolveRow();
        event(task.id, 'approval/resolved', resolvedEvent);
      });
      return done(finalize(task.id, 'cancelled', { approval_id: null, result: '你选择了不处理' }, { data: { reason: 'routing declined' } }));
    }
    if (!isWorker(pick.worker)) {
      throw Object.assign(new Error(`「${workerLabelOf(pick.worker)}」已经不在了，换一个选项`), { statusCode: 409 });
    }
    let rule = null;
    transaction(() => {
      resolveRow();
      if (pick.rule) rule = ensureWorkerRule({ ...pick.rule, worker: pick.worker });
      setStatus(task.id, {
        status: 'queued',
        worker: pick.worker,
        approval_id: null,
        progress: `按你的选择交给「${workerLabelOf(pick.worker)}」，准备开始…`
      });
      if (pick.worker !== task.worker) {
        event(task.id, 'task/edited', { fields: ['worker'], from: { worker: task.worker }, to: { worker: pick.worker }, by: 'routing' });
      }
      event(task.id, 'approval/resolved', { ...resolvedEvent, ...(rule ? { rule: { id: rule.id, name: rule.name } } : {}) });
    });
    if (rule) bus.emit('worker-rules/updated', { rules: listWorkerRules() });
    return done(getTask(task.id));
  }

  // 被权限拦下的操作：把主人放开的范围记到任务（或工作区）上，再带着这个会话重跑一轮。
  if (approval.kind === 'permission') {
    const meta = approval.meta || {};
    const request = meta.request && typeof meta.request === 'object' ? meta.request : null;
    const action = meta.choices?.[index] || 'deny';
    const resolvedEvent = { approvalId, choice: index, option: approval.options[index] ?? null, by, kind: 'permission' };
    if (!request || action === 'deny') {
      const blocked = request ? describeRequest(request, { workspace: task.cwd || '' }) : [];
      const note = blocked.length ? `（没有放开的操作：\n${blocked.map((line) => `- ${line}`).join('\n')}）` : '';
      const text = [String(task.result || meta.summary || '').trim(), note].filter(Boolean).join('\n\n');
      transaction(() => {
        resolveRow();
        event(task.id, 'approval/resolved', resolvedEvent);
      });
      // 主人选择不放开：这轮就停在这里，和「选了不处理」一样算停止，不算完成。
      return done(finalize(task.id, 'cancelled', { approval_id: null, result: text }, { data: { summary: text.slice(0, 2000), permission: 'denied' } }));
    }
    const nextHops = (task.hops || 0) + 1;
    const limit = getSettings().maxHops || 6;
    if (nextHops > limit) {
      const message = `已经来回放开权限 ${nextHops - 1} 次还没做完，为避免无限循环已停止。可以把要求说得更具体后手动重试。`;
      transaction(() => {
        resolveRow();
        event(task.id, 'approval/resolved', resolvedEvent);
      });
      return done(finalize(task.id, 'failed', { approval_id: null, error: message, result: message }, { data: { error: '权限放开次数超过上限', hops: nextHops } }));
    }
    // 「以后都允许」把改文件和命令规则记在工作区上；工作区外的目录换了任务未必还要，记在当前任务上。
    const toWorkspace = action === 'workspace' && Boolean(meta.workspaceId);
    if (toWorkspace) {
      const settings = getSettings();
      const workspaces = (settings.workspaces || []).map((ws) => (ws.id === meta.workspaceId
        ? { ...ws, permission: mergeWorkspacePermission(ws.permission, request) }
        : ws));
      saveSettings({ workspaces });
      bus.emit('settings/updated', { settings: maskSettings(getSettings()) });
    }
    const options = parseOptions(task.options);
    const grant = mergeGrant(options.permissions?.grant, toWorkspace ? { ...request, rules: [] } : request);
    const blocked = describeRequest(request, { workspace: task.cwd || '' });
    const note = blocked.length
      ? `已经放开了刚才被拦下的操作（${blocked.join('；')}）。请接着原来的任务继续，已经做完的部分不要重做。`
      : '被拦下的操作已经放开了，请接着原来的任务继续，已经做完的部分不要重做。';
    transaction(() => {
      resolveRow();
      setStatus(task.id, {
        status: 'queued',
        hops: nextHops,
        approval_id: null,
        progress: '权限放开了，接着这次的会话继续…',
        options: JSON.stringify({ ...options, permissions: { ...(options.permissions || {}), grant } }),
        resume_payload: JSON.stringify({ ...(task.resume_payload || {}), permission_note: note })
      });
      event(task.id, 'approval/resolved', resolvedEvent);
      event(task.id, 'task/permission-granted', {
        edit: Boolean(grant.edit),
        rules: request.rules,
        dirs: request.dirs,
        scope: toWorkspace ? 'workspace' : 'task'
      });
    });
    recordActivity(task.id, null, {
      kind: 'status',
      state: 'done',
      title: `${toWorkspace ? '工作区已放开权限' : '已临时放开权限'}，继续执行`,
      output: blocked.join('\n')
    });
    return done(getTask(task.id));
  }

  const settings = getSettings();
  const hops = (task.hops || 0) + 1;
  if (hops > (settings.maxHops || 6)) {
    const message = `已经来回拍板 ${hops - 1} 次还没做完，为避免无限追问已停止。可以把要求说得更具体后手动重试。`;
    transaction(() => {
      resolveRow();
      event(task.id, 'approval/resolved', { approvalId, choice: index, option: custom || (approval.options[index] ?? null), by });
    });
    return done(finalize(task.id, 'failed', { approval_id: null, error: message, result: message }, { data: { error: '恢复次数超过上限', hops } }));
  }

  // 自己写的决定里点名了另一个可用的 Worker（比如「用 claude 通过 tapd 查」）：改派给它接着做。
  // 主人自己的回复认口语别名（「改用 deepseek 去做」→ DeepSeek Harness）；Worker 给的选项只认明确换人的说法。
  const catalog = workerCatalog();
  const named = custom
    ? namedWorker(custom, catalog, { aliases: true })
    : handoffWorker(approval.options[index], catalog);
  const handoff = named && named.id !== task.worker ? named : null;
  const payload = { ...(getTask(task.id)?.resume_payload || {}) };
  if (handoff) {
    // 会话和断点属于原来的 Worker，换人后从头开始，带上原任务和你的决定。
    delete payload.session_id;
    delete payload.checkpoint;
  }
  transaction(() => {
    resolveRow();
    setStatus(task.id, {
      status: 'queued',
      hops,
      ...(handoff ? { worker: handoff.id } : {}),
      progress: handoff
        ? `按你的决定改派给「${handoff.label || handoff.id}」，准备继续…`
        : by === 'habit' ? '按习惯自动拍板，准备继续…' : '收到你的选择，准备继续…',
      approval_id: null,
      resume_payload: JSON.stringify({
        ...payload,
        approval: {
          question: approval.question,
          options: custom ? [...approval.options, custom] : approval.options,
          choice: index,
          ...(custom ? { answer: custom } : {})
        }
      })
    });
    if (handoff) {
      event(task.id, 'task/edited', { fields: ['worker'], from: { worker: task.worker }, to: { worker: handoff.id }, by: 'approval' });
    }
    event(task.id, 'approval/resolved', {
      approvalId,
      choice: index,
      option: custom || (approval.options[index] ?? null),
      by,
      ...(custom ? { custom: true } : {})
    });
  });
  return done(getTask(task.id));
}

export const TASK_OUTCOMES = OUTCOMES;

export function updateTask(taskId, patch = {}) {
  const task = getTask(taskId);
  if (!task) throw new Error('任务不存在');
  const patchKeys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  const onlyPriority = patchKeys.length > 0 && patchKeys.every((k) => k === 'priority' || k === 'sort_order');
  if (task.status === 'running' && !onlyPriority) throw new Error('任务正在执行，先停止再修改');
  const fields = {};
  if (patch.title !== undefined) fields.title = String(patch.title).slice(0, 120);
  if (patch.prompt !== undefined) fields.prompt = String(patch.prompt);
  if (patch.worker !== undefined) {
    if (!isWorker(patch.worker)) throw new Error('未知的 Worker');
    fields.worker = patch.worker;
  }
  if (patch.priority !== undefined) {
    const nextPriority = Math.min(5, Math.max(1, Math.round(Number(patch.priority)) || 2));
    fields.priority = nextPriority;
    if (patch.sort_order === undefined && nextPriority !== task.priority) {
      fields.sort_order = null;
    }
  }
  if (patch.sort_order !== undefined) {
    fields.sort_order = patch.sort_order === null ? null : Math.round(Number(patch.sort_order));
  }
  if (patch.cwd !== undefined) fields.cwd = String(patch.cwd);
  const canSetOutcome = ['done', 'failed', 'cancelled', 'held'].includes(task.status);
  if (patch.outcome !== undefined) {
    const value = patch.outcome === null || patch.outcome === '' ? null : String(patch.outcome);
    if (value && !TASK_OUTCOMES.includes(value)) throw Object.assign(new Error('不认识的结论'), { statusCode: 400 });
    if (!canSetOutcome) {
      throw Object.assign(new Error('任务还在进行中，先停止或等这轮跑完再标记结论'), { statusCode: 409 });
    }
    fields.outcome = value;
    if (value === 'completed') {
      fields.archived = 1;
      fields.archived_at = now();
      if (!task.finished_at) fields.finished_at = now();
    } else if (task.archived) {
      fields.archived = 0;
      fields.archived_at = null;
    }
  }
  if (patch.archived !== undefined) {
    const wantArchived = Boolean(patch.archived);
    if (wantArchived) {
      if (!canSetOutcome) {
        throw Object.assign(new Error('任务还在进行中，不能归档'), { statusCode: 409 });
      }
      fields.archived = 1;
      fields.archived_at = now();
      if (fields.outcome === undefined) fields.outcome = 'completed';
      if (!task.finished_at) fields.finished_at = now();
    } else {
      fields.archived = 0;
      fields.archived_at = null;
      if (fields.outcome === undefined && task.outcome === 'completed') fields.outcome = null;
    }
  }
  if (!Object.keys(fields).length) return task;
  const optionPatch = {};
  if (fields.worker !== undefined && fields.worker !== task.worker) optionPatch.workerPinned = true;
  if (fields.outcome === 'completed' || fields.archived === 1) optionPatch.autoResume = false;
  if (Object.keys(optionPatch).length) {
    fields.options = JSON.stringify({ ...parseTaskOptions(task.options), ...optionPatch });
  }
  const archiveChanged = fields.archived !== undefined && Boolean(fields.archived) !== Boolean(task.archived);
  db.prepare(`UPDATE tasks SET ${Object.keys(fields).map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...Object.values(fields), now(), taskId);
  if (fields.priority !== undefined && task.status === 'queued') pump();
  if (fields.outcome !== undefined) {
    event(taskId, 'task/outcome', {
      from: task.outcome || null,
      to: fields.outcome,
      ...(fields.archived === 1 ? { archived: true } : {})
    });
  }
  if (archiveChanged) {
    event(taskId, fields.archived ? 'task/archived' : 'task/unarchived', { by: 'user', from: task.status });
  }
  const from = {};
  const to = {};
  if (fields.worker && fields.worker !== task.worker) { from.worker = task.worker; to.worker = fields.worker; }
  if (fields.priority !== undefined && fields.priority !== task.priority) { from.priority = task.priority; to.priority = fields.priority; }
  event(taskId, 'task/edited', {
    fields: Object.keys(fields),
    ...(Object.keys(from).length ? { from, to } : {})
  });
  const updated = getTask(taskId);
  emitTask(updated);
  if (archiveChanged) {
    bus.emit(updated.archived ? 'task/archived' : 'task/unarchived', { task: updated });
    bus.emit('stats/updated', stats());
  }
  return updated;
}

/**
 * 拖拽调整任务顺序与优先级：按前端排好的 ids 依次写 sort_order（不改 updated_at，保留原本的时间显示）；
 * 若传入 movedId 和 priority，同时更新该任务的优先级并记一条时间线事件。
 */
export function reorderTasks(ids = [], { movedId = null, priority = null } = {}) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!unique.length && !movedId) throw Object.assign(new Error('请传入要排序的任务列表（ids）'), { statusCode: 400 });
  const nextPriority = priority !== null && priority !== undefined
    ? Math.min(5, Math.max(1, Math.round(Number(priority)) || 2))
    : null;
  const touched = [];
  transaction(() => {
    const updateOrder = db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ?');
    for (let i = 0; i < unique.length; i += 1) {
      const id = unique[i];
      const changed = updateOrder.run((i + 1) * 10, id).changes;
      if (changed) touched.push(id);
    }
    if (movedId && nextPriority !== null) {
      const current = db.prepare('SELECT id, priority FROM tasks WHERE id = ?').get(movedId);
      if (current && current.priority !== nextPriority) {
        db.prepare('UPDATE tasks SET priority = ? WHERE id = ?').run(nextPriority, movedId);
        event(movedId, 'task/edited', {
          fields: ['priority'],
          from: { priority: current.priority },
          to: { priority: nextPriority }
        });
        if (!touched.includes(movedId)) touched.push(movedId);
      }
    }
  });
  const tasks = touched.map((id) => getTask(id)).filter(Boolean);
  if (tasks.length) bus.emit('tasks/reordered', { tasks });
  return tasks;
}

export function retryTask(taskId) {
  const task = getTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status === 'running') throw new Error('任务正在执行，先停止再重试');
  transaction(() => {
    if (task.approval_id) {
      db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(now(), task.approval_id);
    }
    setStatus(taskId, {
      status: 'queued',
      attempts: 0,
      hops: 0,
      recoveries: 0,
      approval_id: null,
      error: null,
      result: null,
      outcome: null,
      archived: 0,
      archived_at: null,
      progress: '重新排队…',
      started_at: null,
      finished_at: null,
      // 会话和断点从头来；但「接着做」的这一轮要求要留着，重试的是最近这一轮。
      resume_payload: JSON.stringify(task.resume_payload?.followup ? { followup: task.resume_payload.followup } : {})
    });
    event(taskId, 'task/retried', { by: 'user' });
  });
  emitTask(getTask(taskId));
  pump();
  bus.emit('stats/updated', stats());
  return getTask(taskId);
}

/**
 * 手动调度开启单个任务：即使调度已暂停（queuePaused），也能手动启动指定任务。
 * 不会恢复自动调度，其他排队的任务仍保持等待。
 * 支持 queued（直接开始）、held（解除只跟踪并开始）、done/failed/cancelled（重新执行并立即开始）。
 */
export function startTask(taskId, { by = 'user' } = {}) {
  if (stopping) throw Object.assign(new Error('服务正在退出，无法开启任务'), { statusCode: 409 });
  const task = getTask(taskId);
  if (!task) throw notFound();
  if (task.status === 'running') throw Object.assign(new Error('任务已经在执行中'), { statusCode: 409 });
  if (task.status === 'waiting_approval') throw Object.assign(new Error('任务正在等你拍板，先处理审批再继续'), { statusCode: 409 });

  const settings = getSettings();
  const limit = Math.max(1, Math.min(4, settings.concurrency || 2));
  if (running.size >= limit) {
    throw Object.assign(new Error(`当前已有 ${running.size} 个任务在执行（上限 ${limit} 个），先等一个结束或停止后再手动开启`), { statusCode: 409 });
  }
  let workerRunning = 0;
  for (const item of running.values()) {
    if (item.worker === task.worker) workerRunning += 1;
  }
  const workerCap = workerLimits(task.worker).concurrency;
  if (workerRunning >= workerCap) {
    throw Object.assign(new Error(`「${workerLabelOf(task.worker)}」正在执行 ${workerRunning} 个任务（并发上限 ${workerCap}），等它空出来再手动开启`), { statusCode: 409 });
  }
  if (isWritableTask(task, settings)) {
    const wsKey = taskWorkspaceKey(task, settings);
    const conflict = [...running.values()].find((item) => item.writable && item.workspace === wsKey);
    if (conflict) {
      throw Object.assign(new Error(`工作区「${path.basename(wsKey)}」正在执行写任务「${conflict.title || '进行中任务'}」，避免同时改动冲突，请等它结束后再开启`), { statusCode: 409 });
    }
  }
  // 用户显式手动开启某个 Worker 时，顺手解除其冷却限制。
  clearWorkerCooldown(task.worker);

  if (task.status === 'held') {
    transaction(() => {
      setStatus(taskId, {
        status: 'queued',
        attempts: 0,
        hops: 0,
        recoveries: 0,
        error: null,
        outcome: null,
        archived: 0,
        archived_at: null,
        progress: '手动开启，准备执行…',
        started_at: null,
        finished_at: null
      });
      event(taskId, 'task/released', { by, manual: true });
    });
  } else if (['done', 'failed', 'cancelled'].includes(task.status)) {
    transaction(() => {
      if (task.approval_id) {
        db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'")
          .run(now(), task.approval_id);
      }
      setStatus(taskId, {
        status: 'queued',
        attempts: 0,
        hops: 0,
        recoveries: 0,
        approval_id: null,
        error: null,
        result: null,
        outcome: null,
        archived: 0,
        archived_at: null,
        progress: '手动开启，准备执行…',
        started_at: null,
        finished_at: null,
        resume_payload: JSON.stringify(task.resume_payload?.followup ? { followup: task.resume_payload.followup } : {})
      });
      event(taskId, 'task/retried', { by, manual: true });
    });
  }

  // 手动开启的任务打上 autoResume 标记：后续停下来等你拍板或本轮结束后你再回复，会自动继续跑，不用再次点手动开启。
  patchTaskOptions(taskId, { autoResume: true });
  const changed = db.prepare(
    "UPDATE tasks SET status = 'running', archived = 0, archived_at = NULL, updated_at = ? WHERE id = ? AND status = 'queued'"
  ).run(now(), taskId).changes;
  if (!changed) {
    throw Object.assign(new Error('任务状态已变化，请刷新后再试'), { statusCode: 409 });
  }
  const fresh = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  execute(rowTask(fresh), { manual: true, by });
  bus.emit('stats/updated', stats());
  return getTask(taskId);
}

/* ----------------------------- 只跟踪 ----------------------------- */

const notFound = () => Object.assign(new Error('任务不存在'), { statusCode: 404 });

/**
 * 转为只跟踪：留在列表里、来源状态照常同步，但调度器不会执行它。
 * 正在执行的不行（先停止）；等拍板的会作废那条审批。
 */
export function holdTask(taskId, { by = 'user' } = {}) {
  const task = getTask(taskId);
  if (!task) throw notFound();
  if (task.status === 'held') return task;
  if (task.status === 'running') {
    throw Object.assign(new Error('任务正在执行，先停止再转为只跟踪'), { statusCode: 409 });
  }
  transaction(() => {
    if (task.approval_id) {
      db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(now(), task.approval_id);
    }
    setStatus(taskId, {
      status: 'held',
      approval_id: null,
      progress: null,
      archived: 0,
      archived_at: null,
      options: JSON.stringify({ ...parseTaskOptions(task.options), autoResume: false }),
      ...(task.outcome === 'completed' ? { outcome: null } : {})
    });
    event(taskId, 'task/held', { from: task.status, by });
  });
  const updated = getTask(taskId);
  if (task.approval_id) bus.emit('approval/resolved', { approval: getApproval(task.approval_id), task: updated });
  emitTask(updated);
  bus.emit('stats/updated', stats());
  return updated;
}

/** 把所有排队中的任务一次转为只跟踪：开调度之前先把不想跑的拦下来。返回转了几个。 */
export function holdQueued({ by = 'user' } = {}) {
  const ids = db.prepare("SELECT id FROM tasks WHERE status = 'queued'").all().map((row) => row.id);
  const held = [];
  transaction(() => {
    for (const id of ids) {
      // 逐个再确认一次：pump 可能刚好占走了某一个。
      const changed = db.prepare("UPDATE tasks SET status = 'held', progress = NULL, updated_at = ? WHERE id = ? AND status = 'queued'")
        .run(now(), id).changes;
      if (!changed) continue;
      event(id, 'task/held', { from: 'queued', by, bulk: true });
      held.push(id);
    }
  });
  for (const id of held) emitTask(getTask(id));
  if (held.length) bus.emit('stats/updated', stats());
  return held.length;
}

const BATCH_ACTIONS = new Set(['completed', 'held', 'cancelled', 'queued', 'round_done', 'start']);

/**
 * 批量修改任务状态：
 * - start：批量立即执行（给选中项打上 autoResume 并排入执行，绕过「只收不跑」暂停；受并发/工作区写锁约束的任务自动依次接力）；
 * - completed：标为已完成并归档（支持 done / failed / cancelled / held）；
 * - held：转为只跟踪（非 running）；
 * - cancelled：停下（进行中或只跟踪）；
 * - queued：开始执行 / 重新排队（只跟踪或已结束/停下/失败）；
 * - round_done：恢复为「本轮已结束」（清除 done 任务上的等待结论）。
 * 不满足条件或已处于目标状态的单条会跳过并说明原因，不中断整批操作。
 */
export function batchStatus(ids = [], action, { by = 'user' } = {}) {
  if (!BATCH_ACTIONS.has(action)) {
    throw Object.assign(new Error('不支持的批量状态操作'), { statusCode: 400 });
  }
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 200);
  if (!unique.length) {
    throw Object.assign(new Error('先勾选至少一个任务'), { statusCode: 400 });
  }
  const updated = [];
  const skipped = [];
  for (const id of unique) {
    const task = getTask(id);
    if (!task) {
      skipped.push({ id, title: '', reason: '任务不存在' });
      continue;
    }
    try {
      if (action === 'completed') {
        if (!['done', 'failed', 'cancelled', 'held'].includes(task.status)) {
          skipped.push({ id, title: task.title, reason: '还在进行中，先停止再标完成' });
          continue;
        }
        if (task.archived && task.outcome === 'completed') {
          skipped.push({ id, title: task.title, reason: '已经是已完成（已归档）' });
          continue;
        }
        updated.push(updateTask(id, { outcome: 'completed' }));
      } else if (action === 'held') {
        if (task.status === 'running') {
          skipped.push({ id, title: task.title, reason: '正在执行，先停止' });
          continue;
        }
        if (task.status === 'held' && !task.archived) {
          skipped.push({ id, title: task.title, reason: '已经是只跟踪' });
          continue;
        }
        updated.push(holdTask(id, { by }));
      } else if (action === 'cancelled') {
        if (['done', 'failed', 'cancelled'].includes(task.status)) {
          skipped.push({ id, title: task.title, reason: '任务已结束' });
          continue;
        }
        updated.push(cancel(id, '批量停止'));
      } else if (action === 'queued') {
        if (task.status === 'held') {
          updated.push(releaseTask(id, { by }));
        } else if (['done', 'failed', 'cancelled'].includes(task.status)) {
          updated.push(retryTask(id));
        } else {
          const reason = task.status === 'running' ? '正在执行' : task.status === 'queued' ? '已在排队' : '正在等你拍板';
          skipped.push({ id, title: task.title, reason });
        }
      } else if (action === 'round_done') {
        if (task.status !== 'done') {
          skipped.push({ id, title: task.title, reason: '只有做完一轮的任务可设为本轮已结束' });
          continue;
        }
        if (!task.outcome && !task.archived) {
          skipped.push({ id, title: task.title, reason: '已经是本轮已结束' });
          continue;
        }
        updated.push(updateTask(id, { outcome: null }));
      } else if (action === 'start') {
        if (task.status === 'running') {
          skipped.push({ id, title: task.title, reason: '已在执行中' });
          continue;
        }
        if (task.status === 'waiting_approval') {
          skipped.push({ id, title: task.title, reason: '正在等你拍板，先处理审批' });
          continue;
        }
        patchTaskOptions(id, { autoResume: true });
        if (task.status === 'held') {
          updated.push(releaseTask(id, { by }));
        } else if (['done', 'failed', 'cancelled'].includes(task.status)) {
          updated.push(retryTask(id));
        } else {
          // queued：直接标记 autoResume 并留给下面统一 pump()，避免超过并发上限时报错。
          emitTask(getTask(id));
          updated.push(getTask(id));
        }
      }
    } catch (err) {
      skipped.push({ id, title: task.title, reason: err.message });
    }
  }
  if (action === 'start' && updated.length) {
    pump();
    bus.emit('stats/updated', stats());
  }
  return { updated, skipped, count: updated.length, skippedCount: skipped.length, stats: stats() };
}

/** 只跟踪的任务交给 Worker 去做：回到排队，结果、会话这些都留着。 */
export function releaseTask(taskId, { by = 'user' } = {}) {
  const task = getTask(taskId);
  if (!task) throw notFound();
  if (task.status !== 'held') {
    throw Object.assign(new Error('这个任务不是只跟踪状态'), { statusCode: 409 });
  }
  transaction(() => {
    setStatus(taskId, {
      status: 'queued',
      attempts: 0,
      hops: 0,
      recoveries: 0,
      error: null,
      outcome: null,
      archived: 0,
      archived_at: null,
      progress: '开始执行，排队中…',
      started_at: null,
      finished_at: null
    });
    event(taskId, 'task/released', { by });
  });
  emitTask(getTask(taskId));
  pump();
  bus.emit('stats/updated', stats());
  return getTask(taskId);
}

/* ----------------------------- 接着做 / 另起一张 ----------------------------- */

export const MAX_FOLLOWUP = 4000;
const TRANSCRIPT_KEEP = 4;
const TURN_CHARS = 3000;
const TERMINAL = ['done', 'failed', 'cancelled'];

function clip(text, max) {
  const value = String(text || '').trim();
  return value.length > max ? `${value.slice(0, max)}…（后面省略）` : value;
}

function followupText(text) {
  const value = String(text ?? '').trim();
  if (!value) throw Object.assign(new Error('先写下要接着做什么'), { statusCode: 400 });
  if (value.length > MAX_FOLLOWUP) {
    throw Object.assign(new Error(`写得太长了（最多 ${MAX_FOLLOWUP} 字）`), { statusCode: 400 });
  }
  return value;
}

/**
 * 交给 Worker 的任务：有「接着做」时把指令换成「原指令 + 前几轮 + 这次的话」。
 * 不认识 ctx.followup 的 Worker 不用改也能接上；能续会话的 Worker（Claude Code）可以只发这次的话。
 */
export function withFollowup(task) {
  const f = task?.resume_payload?.followup;
  if (!f?.text) return task;
  const parts = [task.prompt];
  for (const turn of f.transcript || []) {
    const head = turn.ask ? `--- 第 ${turn.round} 轮：主人追问「${turn.ask}」---` : `--- 第 ${turn.round} 轮 ---`;
    const label = turn.status === 'failed' ? '出错' : turn.status === 'cancelled' ? '中途停了' : '结果';
    parts.push(`${head}\n${label}：\n${turn.result || '（没有结果）'}`);
  }
  parts.push(`--- 第 ${f.round} 轮：主人现在接着说 ---\n${f.text}\n\n请在前面的基础上继续，已经做完的部分不要从头重做。`);
  return { ...task, prompt: parts.join('\n\n') };
}

/**
 * 在同一张卡上接着做：保留 Worker 的会话，把这次的话作为新一轮交给它。
 * worker：主人在这轮里点了别的 Worker（「改用 deepseek 查」）时改派给它；
 * 会话和断点属于原来的 Worker，换人后从头开始，前几轮说过的话留在 transcript 里。
 */
export function continueTask(taskId, text, { by = 'user', worker = null } = {}) {
  const task = getTask(taskId);
  if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
  if (!TERMINAL.includes(task.status)) {
    const why = task.status === 'waiting_approval' ? '它在等你拍板，直接回答它的问题就行'
      : task.status === 'held' ? '它是只跟踪的，先点「开始执行」' : '它还在做，等它停下再接着说';
    throw Object.assign(new Error(why), { statusCode: 409 });
  }
  const ask = followupText(text);
  const from = task.worker;
  const next = worker && worker !== from ? worker : null;
  if (next && !isWorker(next)) throw Object.assign(new Error('换的这个 Worker 不在本机'), { statusCode: 400 });
  const payload = task.resume_payload || {};
  const prev = payload.followup || null;
  const round = (prev?.round || 1) + 1;
  const transcript = [
    ...(prev?.transcript || []),
    { round: round - 1, ask: prev?.text || null, status: task.status, result: clip(task.result || task.error, TURN_CHARS) }
  ].slice(-TRANSCRIPT_KEEP);
  const { approval: _a, checkpoint: _c, recovered: _r, permission_note: _p, ...rest } = payload;
  if (next) {
    // 会话和断点属于原来的 Worker，换人后不能拿去续。
    delete rest.session_id;
    delete rest.checkpoint;
  }
  transaction(() => {
    if (task.approval_id) {
      db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(now(), task.approval_id);
    }
    setStatus(taskId, {
      status: 'queued',
      // 续接是主人正在等的活，直接排到队首。
      priority: 1,
      ...(next ? { worker: next } : {}),
      attempts: 0,
      hops: 0,
      recoveries: 0,
      approval_id: null,
      error: null,
      outcome: null,
      archived: 0,
      archived_at: null,
      progress: next ? `按你说的改用「${workerLabelOf(next)}」，准备接着做…` : '收到，接着做…',
      started_at: null,
      finished_at: null,
      resume_payload: JSON.stringify({ ...rest, followup: { round, text: ask, transcript, at: now() } })
    });
    if (next) event(taskId, 'task/edited', { fields: ['worker'], from: { worker: from }, to: { worker: next } });
    event(taskId, 'task/followup', { text: ask, round, by, from: task.status });
  });
  emitTask(getTask(taskId));
  pump();
  bus.emit('stats/updated', stats());
  return getTask(taskId);
}

/** 另起一张接着做的卡：带上上一张的指令和结果，默认同一个 Worker、同一个工作目录。 */
export function spawnFollowup(parentId, text, { worker = null, cwd = null, title = '', by = 'user' } = {}) {
  const parent = getTask(parentId);
  if (!parent) throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
  const ask = followupText(text);
  const chosen = worker || (isWorker(parent.worker) ? parent.worker : null);
  const prompt = [
    `接着之前的任务「${parent.title}」做。`,
    `原来的指令：\n${clip(parent.prompt, TURN_CHARS)}`,
    parent.result || parent.error
      ? `${parent.status === 'failed' ? '上一张卡出错了' : '上一张卡的结果'}：\n${clip(parent.result || parent.error, TURN_CHARS)}`
      : '',
    `这次要做的：\n${ask}`
  ].filter(Boolean).join('\n\n');
  const firstLine = ask.split('\n').find((line) => line.trim()) || ask;
  const task = createTask({
    title: String(title || '').trim() || firstLine.slice(0, 30),
    prompt,
    worker: chosen,
    cwd: cwd ?? parent.cwd,
    origin: parent.origin,
    sessionId: parent.session_id,
    // 后续卡也是续接，排到队首，不用等原来的优先级。
    priority: 1,
    replyTo: parent.reply_to || null,
    parentId: parent.id,
    linkKind: 'followup',
    // 后续卡继承上一张绑定的外部对象：修复卡 → 验证卡都挂在同一个外部单子下。
    sourceLinksList: (parent.sources || []).map((link) => ({
      provider: link.provider,
      providerLabel: link.providerLabel,
      externalId: link.externalId,
      externalType: link.externalType,
      title: link.title,
      url: link.url,
      status: link.status,
      tracking: link.tracking,
      nodeKey: link.nodeKey || null
    }))
  });
  event(parent.id, 'task/spawned', { taskId: task.id, title: task.title, by });
  emitTask(getTask(parent.id));
  return task;
}

/** 卡与卡的流转：上一张（parent）和从它另起的后续卡（children）。 */
export function taskLinks(taskId) {
  const task = getTask(taskId);
  if (!task) return { parent: null, children: [] };
  const brief = (row) => (row ? { id: row.id, title: row.title, status: row.status, link_kind: row.link_kind || null, created_at: row.created_at } : null);
  const parent = task.parent_id
    ? brief(db.prepare('SELECT id, title, status, link_kind, created_at FROM tasks WHERE id = ?').get(task.parent_id)) || { id: task.parent_id, title: null, status: 'deleted' }
    : null;
  const children = db.prepare('SELECT id, title, status, link_kind, created_at FROM tasks WHERE parent_id = ? ORDER BY created_at ASC').all(taskId).map(brief);
  return { parent, children };
}

export function deleteTask(taskId) {
  const task = getTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status === 'running') throw new Error('任务正在执行，先停止再删除');
  transaction(() => {
    db.prepare('DELETE FROM approvals WHERE task_id = ?').run(taskId);
    db.prepare('DELETE FROM task_events WHERE task_id = ?').run(taskId);
    db.prepare('DELETE FROM task_activity WHERE task_id = ?').run(taskId);
    db.prepare('DELETE FROM task_runs WHERE task_id = ?').run(taskId);
    // 绑定跟着任务走；source_items 是去重账本，留着，免得同一条外部单子又建一张卡。
    sourceLinks.deleteForTask(taskId);
    // 归属和卡级抑制是 task 级意图，跟着卡删；分类项本身留着（可能转 dormant）。
    classification.forgetTask(taskId);
    db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  });
  bus.emit('task/deleted', { id: taskId, task });
  bus.emit('stats/updated', stats());
  return { ok: true };
}

export function cancel(taskId, reason = '用户取消') {
  const task = getTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (['done', 'failed', 'cancelled'].includes(task.status)) return task;

  const live = running.get(taskId);
  if (task.approval_id) {
    db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(now(), task.approval_id);
  }
  patchTaskOptions(taskId, { autoResume: false });
  const updated = finalize(taskId, 'cancelled', { result: reason }, { data: { reason } });
  if (task.approval_id) bus.emit('approval/resolved', { approval: getApproval(task.approval_id), task: updated });
  // 先把状态写成 cancelled 再中止：执行那边收尾时看到的已经是终态，不会再覆盖。
  if (live) live.controller.abort('cancelled');
  return updated;
}

/**
 * 服务退出前调用：中止所有正在执行的任务并结束它们的子进程（整组），最多等 graceMs。
 * 任务状态保持 running、运行记录记为 interrupted，下次启动由 recover() 按 Worker 声明的恢复方式接着做；
 * 正常退出打断的不算进「连续被重启打断」的次数。
 */
export async function shutdown({ graceMs = 1500 } = {}) {
  stopping = true;
  for (const item of running.values()) item.controller.abort(SHUTDOWN);
  await terminateChildren(graceMs);
  // 让每个执行的收尾（运行记录记为 interrupted）先跑完。
  await new Promise((resolve) => setImmediate(resolve));
}

function ranFor(iso) {
  const seconds = Math.max(0, Math.round((iso ? Date.now() - new Date(iso).getTime() : 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

/**
 * 服务重启后还原被打断的任务。按 Worker 声明的恢复方式处理：
 * - resume：有断点就带着断点重新入队，Worker 从断点继续；没有断点按 ask 处理；
 * - restart：直接重新入队；
 * - ask：挂起，问用户「重新执行 / 放弃」。
 * 每个任务连续被打断超过 MAX_RECOVERIES 次就标记失败；服务正常退出（shutdown()）打断的不计数，
 * 只有崩溃、被强制结束这类没来得及收尾的才算，用来防止「崩溃 → 重启 → 再执行 → 再崩溃」。
 */
export function recover() {
  const stuck = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all().map(rowTask);
  for (const task of stuck) {
    const run = task.run_id ? lifecycle.getRun(task.run_id) : null;
    const graceful = run?.status === 'interrupted';
    if (run) lifecycle.finishRun(run.id, 'interrupted', '服务重启时中断');
    const recoveries = (task.recoveries || 0) + (graceful ? 0 : 1);
    const policy = isWorker(task.worker) ? workerRecovery(task.worker) : 'ask';
    const checkpoint = run?.checkpoint || task.resume_payload?.checkpoint || null;
    const ran = ranFor(run?.started_at || task.started_at);

    if (recoveries > MAX_RECOVERIES) {
      const message = `服务连续 ${recoveries} 次重启都打断了这个任务，为避免反复执行已停止。确认没问题后可以手动重试。`;
      finalize(task.id, 'failed', { recoveries, error: message, result: message }, { data: { error: message, recovery: true } });
      continue;
    }

    if ((policy === 'resume' && checkpoint) || policy === 'restart') {
      const mode = policy === 'restart' ? 'restart' : 'resume';
      setStatus(task.id, {
        status: 'queued',
        recoveries,
        started_at: null,
        progress: mode === 'resume' ? '服务重启，准备从断点继续…' : '服务重启，重新执行…',
        resume_payload: mode === 'resume'
          ? resumePayload(task.id, {
            recovered: { at: now(), runId: run?.id || null, checkpoint },
            ...(typeof checkpoint?.sessionId === 'string' && checkpoint.sessionId ? { session_id: checkpoint.sessionId } : {})
          })
          : JSON.stringify(task.resume_payload || {})
      });
      event(task.id, 'task/recovered', { reason: 'server restart', mode, runId: run?.id || null });
      continue;
    }

    const approvalId = uid('a_');
    const options = ['重新执行', '放弃'];
    const question = `服务重启时「${task.title}」正在由「${workerLabelOf(task.worker)}」执行（已运行约 ${ran}），可能已经做了一部分。要怎么处理？`;
    transaction(() => {
      db.prepare(`
        INSERT INTO approvals(id, task_id, question, options, status, kind, created_at)
        VALUES(?,?,?,?, 'pending', 'recovery', ?)
      `).run(approvalId, task.id, question, JSON.stringify(options), now());
      setStatus(task.id, { status: 'waiting_approval', recoveries, approval_id: approvalId, progress: '服务重启，等你决定是否重跑' });
      event(task.id, 'task/recovered', { reason: 'server restart', mode: 'ask', runId: run?.id || null });
      event(task.id, 'task/waiting_approval', { approvalId, question, options });
    });
    const approval = getApproval(approvalId);
    bus.emit('approval/created', { approval, task: getTask(task.id) });
    channels.notifyApproval(approval, getTask(task.id)).catch(() => {});
  }
  if (stuck.length) console.log(`[scheduler] 已还原 ${stuck.length} 个被重启打断的任务`);
  return stuck.length;
}

export function init() {
  recover();
  pump();
  bus.emit('stats/updated', stats());
}

export function kick() {
  pump();
}

export { availability };
