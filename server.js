import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOST, PORT, PUBLIC_DIR, DATA_DIR, DB_PATH } from './src/config.js';
import { db, getSettings, getSetting, saveSettings, seedIfEmpty, maskSettings } from './src/db.js';
import { bus } from './src/events.js';
import * as memory from './src/memory.js';
import * as memoryIndex from './src/memory-index.js';
import * as mind from './src/mind.js';
import * as persona from './src/persona.js';
import * as people from './src/people.js';
import * as scheduler from './src/scheduler.js';
import * as router from './src/router.js';
import * as channels from './src/channels.js';
import { availability, testWorker, listWorkerModels, getWorkerUsage, clearWorkerCooldown, saveWorkerConfig, moveWorker, reorderWorkers, isShippedWorker, unhideShippedWorkers, loadBuiltinWorkers, defaultWorker } from './src/workers.js';
import { capabilityCatalog } from './src/capabilities.js';
import * as workerRules from './src/worker-rules.js';
import * as workflows from './src/workflows.js';
import * as archive from './src/archive.js';
import * as forge from './src/plugin-forge.js';
import { chat as llmChat, listModels } from './src/llm.js';
import * as plugins from './src/plugins.js';
import * as discovery from './src/discovery.js';
import * as sourceLinks from './src/source-links.js';
import * as classification from './src/task-classification.js';
import * as knowledge from './src/knowledge.js';
import * as pluginDocs from './src/plugin-docs.js';
import { installPluginZip } from './src/plugin-install.js';
import * as auth from './src/auth.js';
import { installLogCapture, recentLogs } from './src/logger.js';
import { seed } from './src/seed.js';
import { VERSION } from './src/version.js';
import { activateOverlay } from './src/overlay.js';
import * as updates from './src/update.js';
import { acquireInstanceLock } from './src/instance-lock.js';

let shuttingDown = false;

// 被桌面 App 拉起时：App 没了（崩溃 / 被强制结束）就跟着退出，不留孤儿进程占着端口。
// 跑在热更新守护进程下面时也一样：守护进程被强制结束（Windows 上结束进程不会连带子进程），新版本跟着退出。
for (const [variable, who] of [['JINGJING_PARENT_PID', '桌面 App'], ['JINGJING_GUARD_PID', '守护进程']]) {
  const watched = Number(process.env[variable] || 0);
  if (watched <= 1 || watched === process.pid) continue;
  setInterval(() => {
    try {
      process.kill(watched, 0);
    } catch (err) {
      if (err.code === 'ESRCH') {
        console.log(`[server] ${who}已退出，服务随之停止`);
        shutdown();
      }
    }
  }, 3000).unref();
}

// 数据目录里若有已安装的新版本，先交接给子进程；父进程只负责守护与转发信号。
await activateOverlay();

installLogCapture();

// 同一个数据目录只能跑一个服务：否则第二个进程启动时会把第一个进程正在跑的任务当成被打断，再执行一遍。
const instanceLock = acquireInstanceLock(DATA_DIR);
if (!instanceLock.ok) {
  console.error(`静静已经在运行${instanceLock.pid ? `（进程 ${instanceLock.pid}）` : ''}，数据目录：${DATA_DIR}`);
  console.error('同一个数据目录只能跑一个服务。要再开一个，请用 JINGJING_DATA_DIR 指定别的数据目录。');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function fail(res, code, err) {
  json(res, err?.statusCode || code, { error: err instanceof Error ? err.message : String(err) });
}

async function readRawBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('插件包过大');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(text); } catch { throw new Error('请求体不是合法 JSON'); }
}

function bootstrap() {
  const settings = getSettings();
  return {
    settings: maskSettings(settings),
    sessionId: router.MAIN_SESSION,
    messages: router.messages(router.MAIN_SESSION, 120),
    tasks: scheduler.listTasks({ limit: 80 }),
    approvals: scheduler.pendingApprovals(),
    memories: memory.list({ limit: 100, domain: 'work' }),
    memoryStats: memory.allLayersStats({ domain: 'work' }),
    memoryDomains: memory.domainStats(),
    rules: router.listRules(),
    workerRules: workerRules.listWorkerRules(),
    workers: availability(),
    capabilities: capabilityCatalog(settings),
    workflows: workflows.overview(),
    pluginDrafts: forge.listDrafts(),
    stats: scheduler.stats(),
    plugins: plugins.listPlugins(),
    pluginErrors: plugins.pluginErrors(),
    categories: classification.listCategories(),
    channels: channels.channelStatus(),
    mind: mind.overview(),
    server: {
      now: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      version: VERSION,
      update: updates.status(),
      demo: settings.provider === 'demo'
    }
  };
}

function mergeSettingsPatch(patch, current) {
  const next = structuredClone(patch);
  if (next.apiKey === '••••••••') next.apiKey = current.apiKey;
  if (next.channels?.telegram?.token === '••••••••') {
    next.channels.telegram.token = current.channels?.telegram?.token || '';
  }
  return next;
}

/**
 * 主机上弹出系统的文件夹选择框用的命令：macOS 用 AppleScript，Windows 用 PowerShell 调 WinForms。
 * 选中时在 stdout 输出路径；取消时以非 0 退出。其他系统返回 null（界面上会退回手动填路径）。
 */
function folderPicker() {
  const prompt = '选择静静的工作区文件夹';
  if (process.platform === 'darwin') {
    return { cmd: '/usr/bin/osascript', args: ['-e', `POSIX path of (choose folder with prompt "${prompt}")`] };
  }
  if (process.platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      // 没有可见的父窗口时对话框可能被别的窗口挡住：给它一个置顶的（不显示的）父窗口。
      '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$dialog.Description = '${prompt}'`,
      '$dialog.ShowNewFolderButton = $true',
      'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath); exit 0 }',
      'exit 1'
    ].join('\n');
    return {
      cmd: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    };
  }
  return null;
}

/** 在系统的文件管理器里打开目录：macOS 是 Finder，Windows 是资源管理器。 */
function revealCommand(dir) {
  if (process.platform === 'darwin') return { cmd: '/usr/bin/open', args: [dir] };
  if (process.platform === 'win32') return { cmd: 'explorer.exe', args: [dir] };
  return null;
}

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return fail(res, 400, '请求地址不合法');
  }
  if (rel === '/') rel = '/index.html';
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== path.join(PUBLIC_DIR, 'index.html')) {
    return fail(res, 403, 'forbidden');
  }
  let file = full;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(rel)) return fail(res, 404, 'not found');
    file = path.join(PUBLIC_DIR, 'index.html');
  }
  const stat = fs.statSync(file);
  const ext = path.extname(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
  });
  // 读到一半出错（比如升级时文件被换掉）：断开这个连接就好，没有监听的 error 事件会让整个进程退出。
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

async function handleRequest(req, res) {
  // 只取路径和查询参数，不拿 Host 头拼地址：Host 是客户端随便填的，填个 `[` 就能让 new URL 抛异常。
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  if (!pathname.startsWith('/api/')) {
    if (pathname === '/pair') {
      const key = url.searchParams.get('key') || '';
      if (!auth.checkKey(key)) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<meta charset="utf-8"><p>配对码不正确。回到主机上的静静 App，复制配对码后重试。</p>');
      }
      auth.setSessionCookie(req, res);
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    return serveStatic(req, res, pathname);
  }

  const publicApis = new Set(['/api/health', '/api/auth/status', '/api/auth/login', '/api/auth/logout']);
  const hookMatch = pathname.match(/^\/api\/hooks\/([A-Za-z0-9_-]+)$/);
  // Worker 回传接口：不用配对码，只认这次执行的令牌（Authorization: Bearer <JINGJING_RUN_TOKEN>）。
  const runReportMatch = pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/report$/);
  if (!publicApis.has(pathname) && !hookMatch && !runReportMatch && !auth.isAuthorized(req)) {
    return json(res, 401, { error: '还没有配对', code: 'UNAUTHORIZED' });
  }

  try {
    if (runReportMatch) {
      if (req.method !== 'POST') return fail(res, 405, '回传接口只接受 POST');
      const header = String(req.headers.authorization || '');
      const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
      const body = await readBody(req);
      const result = scheduler.reportRun(runReportMatch[1], token, body);
      return json(res, result.ok ? 200 : result.code || 400, result);
    }

    if (hookMatch) {
      if (req.method !== 'POST') return fail(res, 405, 'Webhook 只接受 POST');
      const plugin = plugins.findWebhookPlugin(hookMatch[1]);
      if (!plugin) return fail(res, 401, 'Webhook 地址无效，或插件没有启用');
      if (typeof plugin.module.webhook !== 'function') return fail(res, 400, '这个插件没有实现 webhook()');
      const buffer = await readRawBody(req, 1024 * 1024);
      const raw = buffer.toString('utf8');
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = { text: raw };
      }
      // 插件把请求转成条目就回应；判断和建任务在后台做，发送方不会因为等模型超时而重发。
      const accepted = await discovery.receiveWebhook(plugin, {
        payload,
        headers: req.headers,
        rawBody: raw,
        query: Object.fromEntries(url.searchParams.entries()),
        method: req.method
      });
      return json(res, 200, accepted);
    }

    if (req.method === 'GET' && pathname === '/api/auth/status') {
      return json(res, 200, { authenticated: auth.isAuthorized(req), pairing: true });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(req);
      const limit = auth.rateLimit(req);
      if (!limit.ok) {
        return json(res, 429, { error: `尝试次数太多，请 ${limit.retryAfter} 秒后再试` });
      }
      if (!auth.login(req, res, body.key)) {
        return json(res, 401, { error: '配对码不正确' });
      }
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      auth.clearSessionCookie(req, res);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/auth/pairing') {
      return json(res, 200, auth.pairingInfo(req));
    }

    if (req.method === 'POST' && pathname === '/api/auth/rotate') {
      const key = auth.rotateAccessKey();
      auth.setSessionCookie(req, res, key);
      return json(res, 200, { key });
    }

    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      return json(res, 200, bootstrap());
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      // 浏览器对同一个站点的并发连接有限，按「同一个浏览器」（IP + UA）限制实时连接数，而不是全局限制。
      return bus.subscribe(res, { client: `${req.socket.remoteAddress || ''}|${req.headers['user-agent'] || ''}` });
    }

    if (req.method === 'POST' && pathname === '/api/system/pick-folder') {
      const picker = folderPicker();
      if (!picker) return fail(res, 400, '这台主机不支持弹出文件夹选择器（只有 macOS 和 Windows 可以）');
      try {
        const rawPath = await new Promise((resolve, reject) => {
          // 不加 windowsHide：它会让 Windows 把子进程的第一个窗口（也就是这个对话框）隐藏起来。
          // 子进程和服务共用控制台，本来也不会多弹出黑窗口。
          execFile(picker.cmd, picker.args, {
            timeout: 120000,
            maxBuffer: 1024 * 1024
          }, (err, stdout) => {
            if (err) reject(err);
            else resolve(String(stdout || '').trim());
          });
        });
        if (!rawPath) return fail(res, 400, '没有选择文件夹');
        // 去掉结尾的分隔符（/Users/me/ → /Users/me，D:\工作\ → D:\工作），根目录保持原样。
        const chosen = path.resolve(rawPath);
        let stat;
        try { stat = fs.statSync(chosen); } catch { return fail(res, 400, '选择的目录不存在'); }
        if (!stat.isDirectory()) return fail(res, 400, '选择的不是目录');
        return json(res, 200, { path: chosen });
      } catch (err) {
        if (err.killed) return fail(res, 408, '选择超时');
        return fail(res, 400, '已取消选择');
      }
    }

    // 桌面 App 关服务用：Windows 上没有能让 node 收尾的 SIGTERM，App 请服务自己走正常退出。
    // 只接受本机发来的请求（和其他接口一样要配对码）。
    if (req.method === 'POST' && pathname === '/api/system/shutdown') {
      const remote = String(req.socket.remoteAddress || '');
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return fail(res, 403, '只能在本机上关闭服务');
      json(res, 200, { ok: true });
      setImmediate(() => shutdown('api'));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        version: VERSION,
        overlay: process.env.JINGJING_OVERLAY_VERSION || null,
        uptime: process.uptime(),
        clients: bus.size
      });
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      const body = await readBody(req);
      console.log(`[chat] ${body.source || 'web'}: ${String(body.text || '').slice(0, 60)}`);
      const result = await router.handleMessage(body.text, {
        sessionId: body.sessionId || router.MAIN_SESSION,
        source: body.source || 'web',
        workspaceId: body.workspaceId || null
      });
      return json(res, 200, { ...result, stats: scheduler.stats() });
    }

    if (req.method === 'GET' && pathname === '/api/tasks') {
      const archivedParam = url.searchParams.get('archived');
      const archived = archivedParam === '1' || archivedParam === 'true' ? true : archivedParam === 'all' ? 'all' : false;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return json(res, 200, {
        tasks: scheduler.listTasks({
          limit,
          status: url.searchParams.get('status') || undefined,
          q: url.searchParams.get('q') || '',
          archived
        }),
        stats: scheduler.stats()
      });
    }

    if (req.method === 'POST' && pathname === '/api/tasks') {
      const body = await readBody(req);
      const task = scheduler.createTask({
        title: body.title || body.prompt,
        prompt: body.prompt || body.title,
        worker: body.worker || defaultWorker(),
        cwd: body.cwd,
        origin: 'manual',
        sessionId: router.MAIN_SESSION,
        priority: Number(body.priority || 2),
        held: body.held === true
      });
      return json(res, 200, { task });
    }

    // 把排队中的任务一次转为只跟踪：开调度前先拦下不想执行的。
    if (req.method === 'POST' && pathname === '/api/tasks/hold-queued') {
      const count = scheduler.holdQueued({ by: 'web' });
      return json(res, 200, { count, stats: scheduler.stats() });
    }

    // 批量修改任务状态（已完成归档 / 只跟踪 / 停下 / 重新排队 / 本轮已结束）。
    if (req.method === 'POST' && pathname === '/api/tasks/batch-status') {
      const body = await readBody(req);
      const result = scheduler.batchStatus(body.ids, body.action, { by: 'web' });
      return json(res, 200, result);
    }

    // 拖拽调整任务顺序与优先级：写回 sort_order（以及拖动的任务的 priority）。
    if (req.method === 'PUT' && pathname === '/api/tasks/order') {
      const body = await readBody(req);
      if (!Array.isArray(body.ids)) return json(res, 400, { error: '请传入任务顺序列表（ids）' });
      const tasks = scheduler.reorderTasks(body.ids, {
        movedId: body.movedId || null,
        priority: body.priority ?? null
      });
      return json(res, 200, { tasks });
    }

    // ---------------------------- 任务归类（docs/architecture/external.md） ----------------------------
    if (pathname === '/api/categories' && req.method === 'GET') {
      return json(res, 200, { categories: classification.listCategories({ axis: url.searchParams.get('axis') || null }) });
    }
    if (pathname === '/api/categories' && req.method === 'POST') {
      const body = await readBody(req);
      const category = classification.createCategory({ title: body.title });
      if (body.taskId) classification.assign(body.taskId, category.id);
      return json(res, 200, { category: classification.getCategory(category.id, { knowledgeOf: knowledge.listFor }), categories: classification.listCategories() });
    }
    const categoryMatch = pathname.match(/^\/api\/categories\/(cat_[A-Za-z0-9]+)(?:\/(merge|knowledge))?$/);
    if (categoryMatch) {
      const [, id, action] = categoryMatch;
      if (req.method === 'GET' && !action) return json(res, 200, { category: classification.getCategory(id, { knowledgeOf: knowledge.listFor }) });
      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        classification.renameCategory(id, body.title);
        return json(res, 200, { category: classification.getCategory(id, { knowledgeOf: knowledge.listFor }), categories: classification.listCategories() });
      }
      if (req.method === 'DELETE' && !action) {
        return json(res, 200, { ...classification.deleteCategory(id), categories: classification.listCategories() });
      }
      if (req.method === 'POST' && action === 'merge') {
        const body = await readBody(req);
        const into = classification.mergeCategories(id, body.into, { moveKnowledge: knowledge.moveScope });
        return json(res, 200, { category: classification.getCategory(into.id, { knowledgeOf: knowledge.listFor }), categories: classification.listCategories() });
      }
      if (action === 'knowledge') {
        const category = classification.getCategory(id);
        if (req.method === 'GET') return json(res, 200, { knowledge: knowledge.listFor(category.key) });
        if (req.method === 'POST') {
          const body = await readBody(req);
          const item = knowledge.record(category.key, { kind: body.kind, text: body.text, subject: body.subject, value: body.value, taskId: body.taskId || null });
          return json(res, 200, { item, knowledge: knowledge.listFor(category.key) });
        }
      }
    }
    const knowledgeMatch = pathname.match(/^\/api\/knowledge\/(kn_[A-Za-z0-9]+)$/);
    if (knowledgeMatch) {
      const [, id] = knowledgeMatch;
      if (req.method === 'PATCH') return json(res, 200, { item: knowledge.edit(id, await readBody(req)) });
      if (req.method === 'DELETE') return json(res, 200, knowledge.remove(id));
    }
    const classifyMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/classification(?:\/(auto|optout))?$/);
    if (classifyMatch) {
      const [, taskId, action] = classifyMatch;
      if (!scheduler.getTask(taskId)) return fail(res, 404, '任务不存在');
      const axis = url.searchParams.get('axis') || 'relation';
      if (req.method === 'POST' && !action) {
        const body = await readBody(req);
        if (body.key) classification.assignByKey(taskId, String(body.key));
        else classification.assign(taskId, body.categoryId);
      } else if (req.method === 'DELETE' && !action) {
        classification.unassign(taskId, axis);
      } else if (req.method === 'POST' && action === 'auto') {
        classification.restoreAuto(taskId, axis);
      } else if (req.method === 'POST' && action === 'optout') {
        classification.optOut(taskId, axis);
      } else {
        return fail(res, 405, '不支持的操作');
      }
      return json(res, 200, { task: scheduler.getTask(taskId), categories: classification.listCategories() });
    }
    if (pathname === '/api/classification/reconcile' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const result = classification.reconcile({ taskIds: Array.isArray(body.taskIds) ? body.taskIds : null, provider: body.provider || null });
      return json(res, 200, { ...result, categories: classification.listCategories() });
    }
    if (pathname === '/api/classification/plugins' && req.method === 'GET') {
      const list = plugins.listPlugins().map((plugin) => ({ id: plugin.id, label: plugin.label, pluginId: plugin.pluginId, source: plugin.source, enabled: plugin.enabled, ...classification.pluginSummary(plugin.id) }));
      return json(res, 200, { plugins: list, settings: classification.settings(), knowledge: knowledge.settings() });
    }
    const classifyPluginMatch = pathname.match(/^\/api\/classification\/plugins\/([^/]+)$/);
    if (classifyPluginMatch && req.method === 'PATCH') {
      const body = await readBody(req);
      const summary = classification.configurePlugin(classifyPluginMatch[1], { state: body.state, groupAt: body.groupAt });
      return json(res, 200, { plugin: summary, plugins: plugins.listPlugins(), categories: classification.listCategories() });
    }

    // 任务绑定的外部对象：手动刷新状态、停止 / 恢复跟踪、解除绑定。只改绑定，不改任务本身。
    const sourceMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/sources\/([^/]+)(?:\/(refresh))?$/);
    if (sourceMatch) {
      const [, taskId, linkId, action] = sourceMatch;
      if (!scheduler.getTask(taskId)) return fail(res, 404, '任务不存在');
      if (req.method === 'POST' && action === 'refresh') {
        const result = await discovery.refreshLink(taskId, linkId);
        return json(res, 200, { result, task: scheduler.touchTask(taskId) });
      }
      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        sourceLinks.setTracking(taskId, linkId, Boolean(body.tracking));
        return json(res, 200, { task: scheduler.touchTask(taskId) });
      }
      if (req.method === 'DELETE' && !action) {
        sourceLinks.unlink(taskId, linkId);
        return json(res, 200, { task: scheduler.touchTask(taskId) });
      }
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(approve|cancel|retry|learn|reply|continue|hold|release|start|permissions))?$/);
    if (taskMatch) {
      const [, id, action] = taskMatch;
      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        return json(res, 200, { task: scheduler.updateTask(id, body), stats: scheduler.stats() });
      }
      if (req.method === 'PUT' && action === 'permissions') {
        const body = await readBody(req);
        return json(res, 200, scheduler.setTaskPermission(id, body));
      }
      if (req.method === 'DELETE' && !action) {
        return json(res, 200, scheduler.deleteTask(id));
      }
      if (req.method === 'POST' && action === 'retry') {
        return json(res, 200, { task: scheduler.retryTask(id), stats: scheduler.stats() });
      }
      if (req.method === 'GET' && !action) {
        const task = scheduler.getTask(id);
        if (!task) return fail(res, 404, '任务不存在');
        const approval = task.approval_id ? scheduler.getApproval(task.approval_id) : null;
        return json(res, 200, {
          task,
          events: scheduler.taskEvents(id),
          activity: scheduler.taskActivity(id),
          permissions: scheduler.taskPermissions(id),
          approval,
          runs: scheduler.taskRuns(id),
          rounds: scheduler.taskRounds(id),
          links: scheduler.taskLinks(id)
        });
      }
      if (req.method === 'POST' && action === 'approve') {
        const body = await readBody(req);
        const task = scheduler.getTask(id);
        if (!task?.approval_id) return fail(res, 400, '这个任务没有待审批项');
        const result = scheduler.approve(task.approval_id, Number(body.choice), { by: body.by || 'web', answer: body.answer });
        return json(res, 200, result);
      }
      // 已经结束的卡：mode=same 在同一张卡上接着做，mode=new 另起一张连着的后续卡。
      if (req.method === 'POST' && action === 'continue') {
        const body = await readBody(req);
        const mode = body.mode === 'new' ? 'new' : 'same';
        const task = router.continueTask(id, body.text, { mode, worker: body.worker || null });
        return json(res, 200, { task, parent: mode === 'new' ? scheduler.getTask(id) : null, stats: scheduler.stats() });
      }
      if (req.method === 'POST' && action === 'reply') {
        const body = await readBody(req).catch(() => ({}));
        return json(res, 200, await discovery.replyToSource(id, { text: body.text, by: 'user' }));
      }
      if (req.method === 'POST' && action === 'cancel') {
        return json(res, 200, { task: scheduler.cancel(id) });
      }
      // 只跟踪：不执行，只看状态；release 交回调度器去做。
      if (req.method === 'POST' && action === 'hold') {
        return json(res, 200, { task: scheduler.holdTask(id, { by: 'web' }), stats: scheduler.stats() });
      }
      if (req.method === 'POST' && action === 'release') {
        return json(res, 200, { task: scheduler.releaseTask(id, { by: 'web' }), stats: scheduler.stats() });
      }
      // 手动调度开启单个任务：即使调度已暂停也能立即执行这一个任务。
      if (req.method === 'POST' && action === 'start') {
        return json(res, 200, { task: scheduler.startTask(id, { by: 'web' }), stats: scheduler.stats() });
      }
      if (req.method === 'POST' && action === 'learn') {
        const result = await router.proposeWorkflow(id, { force: true });
        return json(res, 200, { ...result, ...workflows.overview() });
      }
    }

    // 插件工坊：让静静写插件。安装只能由用户在界面上点「安装」触发。
    if (pathname === '/api/plugin-drafts' && req.method === 'GET') {
      return json(res, 200, { drafts: forge.listDrafts() });
    }
    if (pathname === '/api/plugin-drafts' && req.method === 'POST') {
      const body = await readBody(req);
      const draft = forge.createDraft({ kind: body.kind, request: body.request, sessionId: router.MAIN_SESSION });
      if (draft.taskId) {
        router.postAssistant(`好，我让编码 Worker 写一个${draft.kindLabel}：${draft.request.slice(0, 60)}。写完先自动检查，通过后你确认再安装。`, { kind: 'task', taskId: draft.taskId });
      }
      return json(res, 200, { draft, drafts: forge.listDrafts() });
    }
    const draftMatch = pathname.match(/^\/api\/plugin-drafts\/(d_[A-Za-z0-9]+)(?:\/(files|install|discard|retry|recheck))?$/);
    if (draftMatch) {
      const [, id, action] = draftMatch;
      if (req.method === 'GET' && !action) return json(res, 200, { draft: forge.getDraft(id) });
      if (req.method === 'GET' && action === 'files') return json(res, 200, { files: forge.draftFiles(id) });
      if (req.method === 'POST' && action === 'install') {
        const result = await forge.installDraft(id);
        return json(res, 200, { ...result, drafts: forge.listDrafts(), plugins: plugins.listPlugins(), workers: availability() });
      }
      if (req.method === 'POST' && action === 'discard') return json(res, 200, { draft: forge.discardDraft(id), drafts: forge.listDrafts() });
      if (req.method === 'POST' && action === 'retry') return json(res, 200, { draft: forge.retryDraft(id), drafts: forge.listDrafts() });
      if (req.method === 'POST' && action === 'recheck') return json(res, 200, { draft: await forge.recheckDraft(id), drafts: forge.listDrafts() });
    }

    if (pathname === '/api/workflows' && req.method === 'GET') {
      return json(res, 200, workflows.overview({ fresh: true }));
    }
    if (pathname === '/api/workflows/reload' && req.method === 'POST') {
      const overview = workflows.overview({ fresh: true });
      bus.emit('workflows/updated', overview);
      return json(res, 200, overview);
    }
    if (pathname === '/api/workflows' && req.method === 'POST') {
      const workflow = workflows.createWorkflow(await readBody(req));
      const overview = workflows.overview();
      bus.emit('workflows/updated', overview);
      return json(res, 200, { workflow, ...overview });
    }
    const workflowMatch = pathname.match(/^\/api\/workflows\/([a-f0-9]{12})(?:\/(status|auto))?$/);
    if (workflowMatch) {
      const [, id, action] = workflowMatch;
      if (req.method === 'GET' && !action) {
        const workflow = workflows.listWorkflows().find((item) => item.id === id);
        if (!workflow) return fail(res, 404, '工作流程不存在');
        return json(res, 200, { workflow, raw: workflows.readRaw(id) });
      }
      let workflow = null;
      if (req.method === 'PUT' && !action) workflow = workflows.updateRaw(id, (await readBody(req)).raw);
      else if (req.method === 'POST' && action === 'status') workflow = workflows.setStatus(id, (await readBody(req)).status);
      else if (req.method === 'POST' && action === 'auto') workflow = workflows.setAuto(id, (await readBody(req)).auto);
      else if (req.method === 'DELETE' && !action) workflows.deleteWorkflow(id);
      else return fail(res, 405, 'method not allowed');
      const overview = workflows.overview();
      bus.emit('workflows/updated', overview);
      return json(res, 200, { workflow, ...overview });
    }

    const approveMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
    if (approveMatch && req.method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, scheduler.approve(approveMatch[1], Number(body.choice), { by: body.by || 'web', answer: body.answer }));
    }

    if (req.method === 'GET' && pathname === '/api/memories/graph') {
      const domain = url.searchParams.get('domain') === 'persona' ? 'persona' : 'work';
      const limit = Math.min(200, Math.max(20, Number(url.searchParams.get('limit')) || 120));
      return json(res, 200, { graph: memory.graph({ domain, limit }) });
    }

    if (req.method === 'POST' && pathname === '/api/memories/index') {
      try {
        const result = await memoryIndex.indexSimilarMemories();
        return json(res, 200, { ok: true, ...result });
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/memories') {
      const q = url.searchParams.get('q');
      const layer = url.searchParams.get('layer') || undefined;
      // 记忆页按域看：work 业务（默认）/ persona 人格。
      const domain = url.searchParams.get('domain') === 'persona' ? 'persona' : 'work';
      // archived=1：看已经淡忘的。
      const archived = url.searchParams.get('archived') === '1';
      const items = q ? memory.search(q, 50, { domain, archived }) : memory.list({ layer, limit: 300, domain, archived });
      return json(res, 200, {
        memories: items,
        stats: memory.allLayersStats({ domain }),
        domains: memory.domainStats(),
        archived: memory.archivedCount({ domain })
      });
    }

    if (req.method === 'POST' && pathname === '/api/memories') {
      const body = await readBody(req);
      const item = memory.remember({
        text: body.text,
        layer: body.layer || 'semantic',
        kind: body.kind || 'note',
        tags: body.tags || [],
        importance: Number(body.importance ?? 0.6),
        source: 'manual',
        domain: body.domain === 'persona' ? 'persona' : 'work'
      });
      bus.emit('memory/created', { memory: item });
      return json(res, 200, { memory: item });
    }

    const memoryMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
    if (memoryMatch && req.method === 'DELETE') {
      const ok = memory.forget(memoryMatch[1]);
      bus.emit('memory/deleted', { id: memoryMatch[1] });
      return json(res, 200, { ok });
    }

    if (memoryMatch && req.method === 'PATCH') {
      const body = await readBody(req);
      const item = memory.update(memoryMatch[1], body);
      if (!item) return fail(res, 404, '记忆不存在');
      bus.emit('memory/updated', { memory: item });
      return json(res, 200, { memory: item });
    }

    // 静静的心智：心情、认识的人、反思、人设的历史。
    if (req.method === 'GET' && pathname === '/api/mind') {
      return json(res, 200, mind.overview());
    }

    if (req.method === 'POST' && pathname === '/api/mind/reflect') {
      const result = await mind.reflect({ manual: true });
      return json(res, 200, { result, mind: mind.overview() });
    }

    if (req.method === 'POST' && pathname === '/api/mind/mood/reset') {
      const { resetMood } = await import('./src/affect.js');
      resetMood();
      return json(res, 200, mind.overview());
    }

    // 合并同一个人：把 from 并进 :id。
    const mergeMatch = pathname.match(/^\/api\/people\/([^/]+)\/merge$/);
    if (mergeMatch && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const person = people.merge(decodeURIComponent(mergeMatch[1]), String(body.from || ''));
        bus.emit('mind/updated', { people: true });
        return json(res, 200, { person, mind: mind.overview() });
      } catch (err) {
        return fail(res, 400, err.message);
      }
    }
    // 解绑：把绑进 :id 的身份 alias 拆出来，重新当成一个人。
    const unbindMatch = pathname.match(/^\/api\/people\/([^/]+)\/unbind$/);
    if (unbindMatch && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const result = people.unbind(decodeURIComponent(unbindMatch[1]), String(body.alias || ''));
        bus.emit('mind/updated', { people: true });
        return json(res, 200, { ...result, mind: mind.overview() });
      } catch (err) {
        return fail(res, 400, err.message);
      }
    }
    // 主人说这两个不是同一个人：不再提示合并。
    if (req.method === 'POST' && pathname === '/api/people/distinct') {
      const body = await readBody(req);
      if (!people.markDistinct(String(body.a || ''), String(body.b || ''))) return fail(res, 400, '这两个人不对');
      bus.emit('mind/updated', { people: true });
      return json(res, 200, mind.overview());
    }

    const personMatch = pathname.match(/^\/api\/people\/([^/]+)$/);
    if (personMatch && req.method === 'PATCH') {
      const body = await readBody(req);
      const person = people.update(decodeURIComponent(personMatch[1]), body);
      if (!person) return fail(res, 404, '没有这个人');
      bus.emit('mind/updated', { people: true });
      return json(res, 200, { person, mind: mind.overview() });
    }
    if (personMatch && req.method === 'DELETE') {
      try {
        people.remove(decodeURIComponent(personMatch[1]));
      } catch (err) {
        return fail(res, 400, err.message);
      }
      bus.emit('mind/updated', { people: true });
      return json(res, 200, mind.overview());
    }

    if (req.method === 'POST' && pathname === '/api/persona/rollback') {
      const body = await readBody(req);
      persona.rollbackPersona(String(body.id || ''));
      return json(res, 200, { settings: maskSettings(getSettings()), mind: mind.overview() });
    }

    if (req.method === 'POST' && pathname === '/api/persona/proposal') {
      const body = await readBody(req);
      const result = mind.resolveProposal(Boolean(body.accept));
      return json(res, 200, { ...result, settings: maskSettings(getSettings()), mind: mind.overview() });
    }

    if (req.method === 'POST' && pathname === '/api/model/test') {
      const settings = getSettings();
      if (settings.provider === 'demo') {
        return json(res, 400, { ok: false, error: '当前是演示模式，请先在设置里选一个真实接口并保存' });
      }
      // Key 可以留空：本地网关和 Ollama 常常不鉴权，能不能用交给接口自己回答。
      const started = Date.now();
      try {
        const out = await llmChat({
          messages: [{ role: 'user', content: '只回复两个字：在线' }],
          maxTokens: 8,
          temperature: 0,
          system: '你是连通性测试助手，只输出要求的内容。'
        });
        return json(res, 200, {
          ok: true,
          provider: settings.provider,
          model: out.model,
          latencyMs: Date.now() - started,
          tokens: out.tokens,
          text: out.text.trim().slice(0, 80)
        });
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message, latencyMs: Date.now() - started });
      }
    }

    if (req.method === 'POST' && pathname === '/api/model/list') {
      try {
        const models = await listModels();
        return json(res, 200, { ok: true, models });
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/settings') {
      return json(res, 200, { settings: maskSettings(getSettings()), workers: availability(), workerRules: workerRules.listWorkerRules() });
    }

    if (req.method === 'PUT' && pathname === '/api/settings') {
      const body = await readBody(req);
      const current = getSettings();
      // 主人手动改了人设：先把改之前的那版留底（第一次用历史时），再记新的一版，和她自己改的放在一起，都能回退。
      const personaChanged = typeof body.persona === 'string' && body.persona.trim() && body.persona.trim() !== current.persona;
      if (personaChanged) persona.ensureInitialVersion();
      saveSettings(mergeSettingsPatch(body, current));
      const next = getSettings();
      if (personaChanged) {
        persona.recordPersonaVersion(next.persona, { source: 'manual' });
        bus.emit('mind/updated', { persona: next.persona });
      }
      const workspaceIds = new Set(next.workspaces.map((workspace) => workspace.id));
      for (const row of db.prepare('SELECT id, workspace_id FROM source_plugins').all()) {
        if (row.workspace_id && !workspaceIds.has(row.workspace_id)) {
          db.prepare('UPDATE source_plugins SET workspace_id = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
        }
      }
      channels.restartTelegram();
      bus.emit('settings/updated', { settings: maskSettings(next) });
      bus.emit('workflows/updated', workflows.overview({ fresh: true }));
      bus.emit('plugins/updated', { plugins: plugins.listPlugins(), errors: plugins.pluginErrors() });
      return json(res, 200, { settings: maskSettings(next), workers: availability(), workerRules: workerRules.listWorkerRules(), capabilities: capabilityCatalog(next) });
    }

    if (req.method === 'GET' && pathname === '/api/admin/overview') {
      const dbSize = [DB_PATH, `${DB_PATH}-wal`]
        .filter((file) => fs.existsSync(file))
        .reduce((sum, file) => sum + fs.statSync(file).size, 0);
      return json(res, 200, {
        version: VERSION,
        update: updates.status(),
        uptime: process.uptime(),
        node: process.version,
        db: { file: path.basename(DB_PATH), size: dbSize },
        sse: bus.size,
        stats: scheduler.stats(),
        workers: availability(),
        plugins: plugins.listPlugins().map((plugin) => ({
          id: plugin.id,
          name: plugin.name,
          enabled: plugin.enabled,
          status: plugin.status
        })),
        channels: channels.channelStatus(),
        settings: {
          provider: getSettings().provider,
          model: getSettings().model,
          scheduleMode: getSettings().scheduleMode,
          autoRunP1: Boolean(getSettings().autoRunP1),
          queuePaused: Boolean(getSettings().queuePaused),
          persona: getSettings().persona
        }
      });
    }

    if (req.method === 'GET' && pathname === '/api/admin/logs') {
      return json(res, 200, { logs: recentLogs(Number(url.searchParams.get('limit')) || 200) });
    }

    if (req.method === 'GET' && pathname === '/api/update/status') {
      return json(res, 200, updates.status());
    }

    if (req.method === 'GET' && pathname === '/api/update/check') {
      return json(res, 200, await updates.checkForUpdate({ force: url.searchParams.get('force') === '1' }));
    }

    if (req.method === 'POST' && pathname === '/api/update/apply') {
      const result = await updates.applyUpdate();
      console.log(`[update] 已安装 ${result.version}，重启后生效`);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/update/rollback') {
      const result = updates.rollbackUpdate();
      console.log(`[update] 已回退到 ${result.version}，重启后生效`);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/admin/queue') {
      const body = await readBody(req);
      const current = getSettings();
      const prevMode = current.scheduleMode;
      const mode = typeof body.mode === 'string' && ['auto', 'collect', 'paused'].includes(body.mode)
        ? body.mode
        : ('paused' in body ? (body.paused ? 'collect' : 'auto') : prevMode);
      const patch = { scheduleMode: mode };
      if ('autoRunP1' in body) patch.autoRunP1 = Boolean(body.autoRunP1);
      const updatedSettings = saveSettings(patch);
      if (mode === 'paused' && prevMode !== 'paused') {
        await discovery.stopLifecycles({ summary: '调度已全部暂停' });
        bus.emit('plugins/updated', { plugins: plugins.listPlugins(), errors: plugins.pluginErrors() });
      } else if (prevMode === 'paused' && mode !== 'paused') {
        discovery.startLifecycles()
          .then(() => bus.emit('plugins/updated', { plugins: plugins.listPlugins(), errors: plugins.pluginErrors() }))
          .catch((err) => console.warn('[plugin] 恢复长连接失败：', err.message));
        discovery.runAll().catch((err) => console.warn('[discovery] 恢复拉取失败：', err.message));
      }
      if (mode === 'auto' || (mode === 'collect' && updatedSettings.autoRunP1)) scheduler.kick();
      const stats = scheduler.stats();
      bus.emit('stats/updated', stats);
      return json(res, 200, {
        mode,
        autoRunP1: Boolean(updatedSettings.autoRunP1),
        paused: mode !== 'auto',
        sourcesPaused: mode === 'paused',
        stats
      });
    }

    if (req.method === 'GET' && pathname === '/api/admin/archives') {
      const q = url.searchParams.get('q');
      if (q) return json(res, 200, { results: archive.searchArchives(q) });
      return json(res, 200, {
        archives: archive.listArchives(),
        settings: getSettings().archive,
        lastRun: getSetting('archiveLastRun', null),
        pending: archive.collect().counts
      });
    }
    if (req.method === 'POST' && pathname === '/api/admin/archive') {
      const body = await readBody(req);
      const result = archive.archiveOld({ days: body.days, reason: 'manual' });
      bus.emit('stats/updated', scheduler.stats());
      return json(res, 200, { result, archives: archive.listArchives() });
    }
    const archiveMatch = pathname.match(/^\/api\/admin\/archives\/([^/]+)(?:\/restore)?$/);
    if (archiveMatch) {
      const name = decodeURIComponent(archiveMatch[1]);
      if (req.method === 'POST' && pathname.endsWith('/restore')) {
        const body = await readBody(req);
        const restored = archive.restoreTask(name, String(body.taskId || ''));
        const task = scheduler.getTask(String(body.taskId));
        if (task) bus.emit('task/created', { task });
        return json(res, 200, { restored, task });
      }
      if (req.method === 'GET') {
        const file = archive.archiveFile(name);
        const stat = fs.statSync(file);
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${name}"`,
          'Content-Length': stat.size,
          'Cache-Control': 'no-store'
        });
        return fs.createReadStream(file).pipe(res);
      }
    }

    if (req.method === 'GET' && pathname === '/api/admin/backup') {
      const stamp = new Date().toISOString().slice(0, 10);
      const snapshot = path.join(DATA_DIR, `backup-${Date.now()}.db`);
      try {
        db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
      } catch (err) {
        return fail(res, 500, `备份失败：${err.message}`);
      }
      const stat = fs.statSync(snapshot);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="jingjing-backup-${stamp}.db"`,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store'
      });
      const stream = fs.createReadStream(snapshot);
      const cleanup = () => fs.promises.unlink(snapshot).catch(() => {});
      stream.on('close', cleanup);
      stream.on('error', cleanup);
      stream.pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/admin/export') {
      const payload = {
        exportedAt: new Date().toISOString(),
        tasks: db.prepare('SELECT * FROM tasks').all(),
        memories: memory.list({ limit: 5000, domain: 'all' }),
        rules: router.listRules(),
        plugins: plugins.listPlugins(),
        settings: maskSettings(getSettings())
      };
      res.setHeader('Content-Disposition', 'attachment; filename="jingjing-export.json"');
      return json(res, 200, payload);
    }

    if (pathname === '/api/worker-rules' && req.method === 'GET') {
      return json(res, 200, { rules: workerRules.listWorkerRules() });
    }
    if (pathname === '/api/worker-rules' && req.method === 'POST') {
      const body = await readBody(req);
      const rule = workerRules.saveWorkerRule(null, body);
      return json(res, 200, { rule, rules: workerRules.listWorkerRules() });
    }
    const workerRuleMatch = pathname.match(/^\/api\/worker-rules\/([^/]+)(?:\/(move))?$/);
    if (workerRuleMatch) {
      const id = decodeURIComponent(workerRuleMatch[1]);
      const action = workerRuleMatch[2];
      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        const rule = workerRules.saveWorkerRule(id, body);
        return json(res, 200, { rule, rules: workerRules.listWorkerRules() });
      }
      if (req.method === 'DELETE' && !action) {
        return json(res, 200, { rules: workerRules.deleteWorkerRule(id) });
      }
      if (req.method === 'POST' && action === 'move') {
        const body = await readBody(req);
        return json(res, 200, { rules: workerRules.moveWorkerRule(id, body.direction === 'up' ? 'up' : 'down') });
      }
    }

    if (pathname === '/api/workers/order' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!Array.isArray(body.ids)) return json(res, 400, { error: '请传入 Worker 顺序列表（ids）' });
      const workers = reorderWorkers(body.ids);
      bus.emit('workers/updated', { workers });
      return json(res, 200, { workers });
    }

    const workerMatch = pathname.match(/^\/api\/workers\/([^/]+)(?:\/(test|move|models|usage))?$/);
    if (workerMatch) {
      const id = decodeURIComponent(workerMatch[1]);
      const action = workerMatch[2];
      if (req.method === 'GET' && action === 'models') {
        const refresh = url.searchParams.get('refresh') === '1';
        const result = await listWorkerModels(id, { refresh });
        return json(res, 200, result);
      }
      if (req.method === 'GET' && action === 'usage') {
        const refresh = url.searchParams.get('refresh') === '1';
        const result = await getWorkerUsage(id, { refresh });
        return json(res, 200, result);
      }
      if (req.method === 'PUT' && !action) {
        const body = await readBody(req);
        saveWorkerConfig(id, body);
        const workers = availability();
        bus.emit('workers/updated', { workers });
        return json(res, 200, { workers });
      }
      if (req.method === 'POST' && action === 'test') {
        const result = await testWorker(id);
        if (result.available && clearWorkerCooldown(id)) {
          bus.emit('workers/updated', { workers: availability() });
        }
        return json(res, 200, result);
      }
      if (req.method === 'POST' && action === 'move') {
        const body = await readBody(req);
        const workers = moveWorker(id, body.direction === 'up' ? 'up' : 'down');
        bus.emit('workers/updated', { workers });
        return json(res, 200, { workers });
      }
      if (req.method === 'DELETE' && !action) {
        if (isShippedWorker(id)) {
          return json(res, 400, { error: '内置和官方 Worker 不能删除，不用的话在设置里关掉开关即可。' });
        }
        plugins.removeWorkerPlugin(id);
        const workers = availability();
        bus.emit('workers/updated', { workers });
        return json(res, 200, { ok: true, workers });
      }
    }

    if (req.method === 'GET' && pathname === '/api/plugins') {
      return json(res, 200, { plugins: plugins.listPlugins(), errors: plugins.pluginErrors() });
    }

    if (req.method === 'POST' && pathname === '/api/plugins/reload') {
      await discovery.stopLifecycles();
      const list = await plugins.reloadPlugins();
      await discovery.startLifecycles();
      const errors = plugins.pluginErrors();
      bus.emit('plugins/updated', { plugins: list, errors });
      return json(res, 200, { plugins: list, workers: availability(), errors });
    }

    // 「怎么写插件」：随 App 发布的文档、官方例子源码（只读），以及把模板复制成「我的」插件。
    const docsMatch = pathname.match(/^\/api\/plugin-docs\/(source|worker)(?:\/(examples)\/([^/]+)|\/(template))?$/);
    if (docsMatch) {
      const [, kind, examplesPart, exampleId, templatePart] = docsMatch;
      if (req.method === 'GET' && !examplesPart && !templatePart) return json(res, 200, pluginDocs.guide(kind));
      if (req.method === 'GET' && examplesPart) return json(res, 200, pluginDocs.exampleFiles(kind, exampleId));
      if (req.method === 'POST' && templatePart) {
        const made = pluginDocs.createFromTemplate(kind);
        await discovery.stopLifecycles();
        const list = await plugins.reloadPlugins();
        await discovery.startLifecycles();
        const errors = plugins.pluginErrors();
        bus.emit('plugins/updated', { plugins: list, errors });
        return json(res, 200, {
          ...made,
          plugins: list,
          workers: availability(),
          errors,
          canReveal: Boolean(revealCommand(made.dir)),
          revealLabel: process.platform === 'win32' ? '在资源管理器中打开' : '在 Finder 中打开'
        });
      }
    }
    if (req.method === 'POST' && pathname === '/api/plugin-docs/reveal') {
      const body = await readBody(req);
      const dir = pluginDocs.userPluginDir(body.id);
      const reveal = revealCommand(dir);
      if (!reveal) return fail(res, 400, '只有 macOS 和 Windows 上能直接打开文件夹');
      // explorer.exe 打开成功也会返回 1，结果不看。
      execFile(reveal.cmd, reveal.args, () => {});
      return json(res, 200, { ok: true, dir });
    }

    if (req.method === 'POST' && pathname === '/api/plugins/install') {
      if (!String(req.headers['content-type'] || '').includes('zip')) {
        return fail(res, 400, '请上传 .zip 插件包');
      }
      const buffer = await readRawBody(req, 20 * 1024 * 1024);
      const installed = await installPluginZip(buffer);
      const list = await plugins.reloadPlugins();
      const errors = plugins.pluginErrors();
      bus.emit('plugins/updated', { plugins: list, errors });
      return json(res, 200, {
        plugin: list.find((plugin) => plugin.id === installed.id) || null,
        plugins: list,
        workers: availability(),
        errors
      });
    }

    const pluginRunsMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/runs$/);
    if (pluginRunsMatch && req.method === 'GET') {
      const id = decodeURIComponent(pluginRunsMatch[1]);
      return json(res, 200, { runs: plugins.listRuns(id, 20) });
    }

    const pluginItemsMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/items$/);
    if (pluginItemsMatch && req.method === 'GET') {
      const id = decodeURIComponent(pluginItemsMatch[1]);
      const items = discovery.recentItems(id, 20).map((row) => ({
        externalId: row.external_id,
        title: row.title,
        status: row.status,
        taskId: row.task_id,
        reason: row.decision_reason,
        eventType: row.event_type,
        hops: row.hops,
        url: row.url,
        occurredAt: row.occurred_at,
        createdAt: row.created_at
      }));
      return json(res, 200, { items });
    }

    const pluginInstancesMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/instances$/);
    if (pluginInstancesMatch && req.method === 'POST') {
      const body = await readBody(req);
      const plugin = plugins.createInstance(decodeURIComponent(pluginInstancesMatch[1]), body.label || '');
      const list = plugins.listPlugins();
      bus.emit('plugins/updated', { plugins: list, errors: plugins.pluginErrors() });
      return json(res, 200, { plugin, plugins: list, errors: plugins.pluginErrors() });
    }

    const filterFieldsMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/filter-fields$/);
    if (filterFieldsMatch && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      return json(res, 200, await discovery.pluginFilterFields(decodeURIComponent(filterFieldsMatch[1]), body.config || {}, body.item || null));
    }

    const pluginMatch = pathname.match(/^\/api\/plugins\/([^/]+)(?:\/(test|scan|fork|restore-official))?$/);
    if (pluginMatch) {
      const [, id, action] = pluginMatch;
      if (req.method === 'POST' && (action === 'fork' || action === 'restore-official')) {
        const plugin = plugins.getPlugin(id);
        if (!plugin) return fail(res, 404, '插件不存在');
        await discovery.stopLifecycles();
        let forkedId = null;
        try {
          if (action === 'fork') forkedId = plugins.forkOfficial(plugin.pluginId);
          else plugins.restoreOfficial(plugin.pluginId);
        } finally {
          await plugins.reloadPlugins();
          await discovery.startLifecycles();
        }
        const list = plugins.listPlugins();
        const errors = plugins.pluginErrors();
        bus.emit('plugins/updated', { plugins: list, errors });
        bus.emit('workers/updated', { workers: availability() });
        return json(res, 200, { plugins: list, errors, forkedId, workers: availability() });
      }
      if (req.method === 'PUT' && !action) {
        const body = await readBody(req);
        const plugin = plugins.savePlugin(id, body);
        // getPlugin() 上没有 lifecycle 字段，按 type 判断；停用时 restartLifecycle 会负责断开。
        // 只有启用状态或配置变了才重连；改名称、工作区、自动发回不必断开长连接。
        if (plugin?.type === 'stream' && (body.enabled !== undefined || body.config !== undefined)) await discovery.restartLifecycle(id);
        bus.emit('plugins/updated', { plugins: plugins.listPlugins(), errors: plugins.pluginErrors() });
        return json(res, 200, { plugin: plugins.listPlugins().find((item) => item.id === id) || plugin, errors: plugins.pluginErrors() });
      }
      if (req.method === 'DELETE' && !action) {
        if (discovery.isRunning(id)) {
          return fail(res, 400, '插件正在拉取，稍后再卸载');
        }
        await discovery.stopLifecycle(id, { mark: false });
        const removed = plugins.uninstallPlugin(id);
        const list = await plugins.reloadPlugins();
        const errors = plugins.pluginErrors();
        bus.emit('plugins/updated', { plugins: list, errors });
        return json(res, 200, { plugins: list, errors, purged: Boolean(removed.purged) });
      }
      if (req.method === 'POST' && action === 'test') {
        const body = await readBody(req).catch(() => ({}));
        const result = await discovery.testPlugin(id, body.config || {});
        return json(res, 200, result);
      }
      if (req.method === 'POST' && action === 'scan') {
        const result = await discovery.runPlugin(id, { force: true });
        return json(res, 200, { ...result, plugins: plugins.listPlugins(), errors: plugins.pluginErrors() });
      }
    }

    if (req.method === 'GET' && pathname === '/api/rules') {
      return json(res, 200, { rules: router.listRules() });
    }

    const ruleMatch = pathname.match(/^\/api\/rules\/([^/]+)\/toggle$/);
    if (ruleMatch && req.method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, { rules: router.setRuleEnabled(ruleMatch[1], Boolean(body.enabled)) });
    }

    if (req.method === 'POST' && pathname === '/api/rules') {
      const body = await readBody(req);
      return json(res, 200, { rules: router.saveRule(body) });
    }

    const ruleRun = pathname.match(/^\/api\/rules\/([^/]+)\/run$/);
    if (ruleRun && req.method === 'POST') {
      const result = await router.runRuleNow(ruleRun[1]);
      return json(res, 200, { result, rules: router.listRules() });
    }

    const ruleDelete = pathname.match(/^\/api\/rules\/([^/]+)$/);
    if (ruleDelete && req.method === 'DELETE') {
      return json(res, 200, { rules: router.deleteRule(ruleDelete[1]) });
    }

    if (req.method === 'POST' && pathname === '/api/channels/test') {
      const settings = getSettings();
      const fakeApproval = {
        id: 'test',
        question: '这是一条测试通知，收到说明通道是通的。',
        options: ['收到']
      };
      const deliveries = await channels.notifyApproval(fakeApproval, { title: '静静通道测试' });
      return json(res, 200, { deliveries, status: channels.channelStatus() });
    }

    return fail(res, 404, '接口不存在');
  } catch (err) {
    console.error('[api]', req.method, pathname, err.message);
    const badRequest = err instanceof URIError || err.message === '请求体不是合法 JSON';
    const status = Number(err.statusCode) || (badRequest ? 400 : 500);
    return fail(res, status, err);
  }
}

// 上面的 try 只包住 /api 的业务逻辑；解析地址、静态文件、配对校验都在它前面，而且不用配对就能走到。
// 这里兜住所有漏出来的异常：一个畸形请求最多换回一个错误码，不会让整个服务退出。
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[http]', req.method, req.url, err?.message || err);
    if (res.headersSent) return res.destroy();
    const badRequest = err instanceof URIError || err?.code === 'ERR_INVALID_URL';
    fail(res, badRequest ? 400 : 500, badRequest ? '请求地址不合法' : '服务内部错误');
  });
});

seedIfEmpty();
seed();
auth.getAccessKey();
await loadBuiltinWorkers();
plugins.seedBuiltins();
await plugins.reloadPlugins();
unhideShippedWorkers();
// 插件工坊：写好的插件通过对话卡片通知用户；用户点「安装」后重新加载插件。
forge.configure({
  post: (text, options) => router.postAssistant(text, options),
  reload: async () => {
    await discovery.stopLifecycles();
    const list = await plugins.reloadPlugins();
    await discovery.startLifecycles();
    bus.emit('plugins/updated', { plugins: list, errors: plugins.pluginErrors() });
    bus.emit('workers/updated', { workers: availability() });
  }
});
channels.setHandlers({
  onMessage: (text, meta) => router.handleMessage(text, { sessionId: router.MAIN_SESSION, source: meta.source }),
  onApproval: (approvalId, choice) => scheduler.approve(approvalId, choice, { by: 'telegram' })
});

// 先占住端口，再恢复和启动任务：端口起不来就直接退出，不去动库里的任务。
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。换一个：JINGJING_PORT=7778 npm start`);
  } else {
    console.error(err);
  }
  process.exit(1);
}
server.on('error', (err) => console.error('[server]', err));

scheduler.init();
// 记忆的实体引用：老库第一次启动时在后台补一遍（幂等；补过之后只在新记忆写入时更新）。
setTimeout(() => {
  try {
    const added = memory.backfillMemoryRefs();
    if (added) console.log(`[memory] 补了 ${added} 条记忆的实体引用`);
  } catch (err) {
    console.warn('[memory] 补记忆的实体引用失败：', err.message);
  }
}, 3000).unref();

// 记忆的相似边（可选，默认关）：开了 embedding 后每 30 分钟索引一批，找说法不同但意思近的记忆。
const runMemoryIndex = () => {
  memoryIndex.indexSimilarMemories()
    .then((result) => { if (result.linked) console.log(`[memory] 相似边 +${result.linked}`); })
    .catch((err) => console.warn('[memory] 相似边索引失败：', err.message));
};
setTimeout(runMemoryIndex, 2 * 60 * 1000).unref();
setInterval(runMemoryIndex, 30 * 60 * 1000).unref();
// 每 6 小时检查一次，每天最多自动归档一次；启动一分钟后先检查一次。
const runArchive = () => {
  try { archive.maybeAutoArchive(); } catch (err) { console.warn('[archive] 自动归档失败：', err.message); }
};
setTimeout(runArchive, 60 * 1000).unref();
setInterval(runArchive, 6 * 60 * 60 * 1000).unref();
// 归类：启动后重算一遍，之后每天一次（重算 + 回收空的自动分类，连带它的自动知识）。
const runClassification = () => {
  try {
    classification.reconcile();
    classification.maintain({ dropKnowledge: knowledge.dropScope });
  } catch (err) {
    console.warn('[classification] 维护失败：', err.message);
  }
};
setTimeout(runClassification, 30 * 1000).unref();
setInterval(runClassification, 24 * 60 * 60 * 1000).unref();
router.startProactiveLoop();
discovery.start();
channels.restartTelegram();
// 长连接不等：某一条连不上或卡住，不影响服务本身。
discovery.startLifecycles().catch((err) => console.warn('[plugin] 启动长连接失败：', err.message));

console.log('');
console.log(`  静静 · 本地个人 AI 工作站 · v${VERSION}`);
console.log(`  → http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
console.log(`  数据目录：${DATA_DIR}`);
const bootProvider = getSettings().provider;
console.log(`  运行模式：${bootProvider === 'openai' ? 'OpenAI 兼容接口' : bootProvider === 'ollama' ? 'Ollama' : '演示模式（无需 API Key）'}`);
if (process.env.JINGJING_OVERLAY_VERSION) console.log(`  热更新版本：${process.env.JINGJING_OVERLAY_VERSION}（数据目录）`);
console.log(`  配对码文件：${auth.accessKeyPath()}`);
console.log('');

/**
 * 正常退出：先停掉新的轮询和重连，中止正在跑的任务并结束它们的子进程（整组），关掉长连接，再退出。
 * 被中止的任务保持 running，下次启动由 recover() 按 Worker 的恢复方式接着做。
 */
async function shutdown(signal = 'exit') {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n静静先休息了。${signal === 'exit' ? '' : `（${signal}）`}`);
  // 不管收尾卡在哪，最多等 4 秒。
  setTimeout(() => process.exit(0), 4000).unref();
  discovery.stop();
  channels.stopTelegram();
  await Promise.allSettled([scheduler.shutdown(), discovery.stopLifecycles()]);
  server.close();
  server.closeAllConnections?.();
  process.exit(0);
}

// Windows 没有 SIGTERM：Ctrl+C 是 SIGINT，Ctrl+Break 是 SIGBREAK，关掉控制台窗口是 SIGHUP（之后约 10 秒会被系统结束）。
for (const sig of process.platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => shutdown(sig));
}
