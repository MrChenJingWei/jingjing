import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWorkspacePermission } from './permissions.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const DATA_DIR = process.env.JINGJING_DATA_DIR
  ? path.resolve(process.env.JINGJING_DATA_DIR)
  : path.join(ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'jingjing.db');
export const SANDBOX_DIR = path.join(DATA_DIR, 'sandbox');

export const HOST = process.env.JINGJING_HOST || '127.0.0.1';
export const PORT = Number(process.env.JINGJING_PORT || 7777);

export const DEFAULT_SETTINGS = {
  assistantName: '静静',
  userName: '你',
  // demo（本地模拟）| openai（OpenAI 兼容接口：DeepSeek、Kimi、GLM、中转站、本地网关都走这条）| ollama
  provider: 'demo',
  model: 'deepseek-chat',
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  ollamaUrl: 'http://127.0.0.1:11434',
  temperature: 0.6,
  proactive: true,
  concurrency: 2,
  defaultCwd: SANDBOX_DIR,
  workspaces: [
    { id: 'default', name: '默认工作区', path: SANDBOX_DIR }
  ],
  defaultWorkspaceId: 'default',
  autoRemember: true,
  // 没有流程、规则、点名时交给谁。空 = 自动（最便宜的文本 Worker）；指定的 Worker 不可用时也回到自动。
  fallbackWorker: '',
  maxHops: 6,
  // 额外读取工作流程（.md）的文件夹；<data>/workflows 总会被读取。
  workflowDirs: [],
  // 已结束超过 afterDays 天的任务和旧消息，打包到 <data>/archive 后从数据库清理。
  archive: { enabled: true, afterDays: 90 },
  // 任务归类（docs/architecture/external.md）：总开关开着时手动归类可用；自动归类按来源实例单独开，默认全关。
  classification: {
    enabled: true,
    maxGroupSize: 30,
    emptyAutoCategoryTtlDays: 30,
    shadow: { minHours: 24, minCards: 10 },
    notify: true
  },
  // 分类域上的知识：只进 prompt，不进路由。B 档（从结果里抽的）默认要人确认才会注入。
  knowledge: {
    enabled: true,
    extract: 'rules',
    autoConfirm: false,
    inject: { limit: 8, chars: 1200 },
    includeAncestors: true,
    promoteAt: 3
  },
  // 记忆的可选增强：本地 embedding 开着时，后台把记忆向量化，找出相似记忆连边（只走 Ollama，默认关）。
  memory: {
    embedding: { enabled: false, model: '' }
  },
  queuePaused: false,
  // 调度模式：auto（获取来源任务并自动执行）/ collect（获取来源任务，新任务只排队）/ paused（不获取来源任务也不自动执行）
  scheduleMode: 'auto',
  // 「只收不跑」模式下是否允许 P1（紧急）任务自动直通执行
  autoRunP1: false,
  persona: '平静、具体、不奉承，像一个可靠的同事。',
  // 静静的心智：记住聊过的事、有心情、认得人、每天反思一次。
  mind: {
    // 人设怎么进化：auto 她反思后自己改（留历史可回退）；propose 先在对话里提议，你点头才改；off 只有你能改。
    evolve: 'auto',
    // 每天几点反思：把这一天的经历整理成长期记忆、更新对人的印象、决定要不要调整自己。
    reflectAt: '03:30',
    // 有心情：心情随对话和任务变化，自然地影响语气；关掉后始终平静。
    moods: true
  },
  channels: {
    telegram: { enabled: false, token: '', chatId: '' },
    feishu: { enabled: false, webhook: '' },
    webhook: { enabled: false, url: '' },
    // 桌面 App（macOS / Windows）的系统通知：窗口在最前面时也弹。关掉就只在窗口不在前台时弹。
    desktop: { whenFrontmost: true }
  },
  claude: {
    enabled: true
  }
};

/**
 * 运行模式只有三种；旧版本把“OpenAI 兼容接口”存成 deepseek，读取时统一成 openai，
 * 这样已经存下的配置和会话不用迁移也能继续用。
 */
export function normalizeProvider(value) {
  if (value === 'ollama') return 'ollama';
  if (value === 'openai' || value === 'deepseek') return 'openai';
  return 'demo';
}

export const SCHEDULE_MODES = ['auto', 'collect', 'paused'];

/** 统一换算当前调度模式：兼容旧版只有 queuePaused 布尔值的配置。 */
export function normalizeScheduleMode(settingsOrMode, { queuePaused } = {}) {
  if (typeof settingsOrMode === 'string') {
    if (SCHEDULE_MODES.includes(settingsOrMode)) return settingsOrMode;
    return queuePaused ? 'collect' : 'auto';
  }
  const s = settingsOrMode && typeof settingsOrMode === 'object' ? settingsOrMode : {};
  const raw = s.scheduleMode;
  const paused = queuePaused !== undefined ? Boolean(queuePaused) : Boolean(s.queuePaused);
  if (SCHEDULE_MODES.includes(raw)) {
    if (raw === 'auto' && paused) return 'collect';
    return raw;
  }
  return paused ? 'collect' : 'auto';
}

export function normalizeWorkspaces(settings) {
  const list = Array.isArray(settings.workspaces) ? settings.workspaces : [];
  const cleaned = [];
  const ids = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    const name = String(item.name || '').trim();
    const dir = String(item.path || '').trim();
    if (!id || !name || !dir || ids.has(id)) continue;
    ids.add(id);
    const aliases = Array.isArray(item.aliases)
      ? [...new Set(item.aliases.map((alias) => String(alias || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 8)
      : [];
    // extraPaths：同一个工作区还要用到的其他文件夹（比如前后端分在两个仓库）。任务在 path（主目录）里执行，
    // 能访问额外目录的 Worker（Claude Code 的 --add-dir）一并放开，其他 Worker 在指令里知道它们在哪。
    const extraPaths = Array.isArray(item.extraPaths)
      ? [...new Set(item.extraPaths.map((p) => String(p || '').trim()).filter((p) => p && p !== dir))].slice(0, 12)
      : [];
    // permission：这个工作区里 Worker 能做什么（见 permissions.js）；只读、没放开命令时不存。
    const permission = normalizeWorkspacePermission(item.permission);
    cleaned.push({ id, name: name.slice(0, 60), path: dir, ...(extraPaths.length ? { extraPaths } : {}), ...(aliases.length ? { aliases } : {}), ...(permission ? { permission } : {}) });
  }
  if (!cleaned.length) {
    cleaned.push({
      id: 'default',
      name: '默认工作区',
      path: String(settings.defaultCwd || SANDBOX_DIR)
    });
  }
  settings.workspaces = cleaned;
  if (!cleaned.some((item) => item.id === settings.defaultWorkspaceId)) {
    settings.defaultWorkspaceId = cleaned[0].id;
  }
  return settings;
}

export const TASK_STATUS = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等你拍板',
  done: '已完成',
  failed: '失败了',
  cancelled: '已取消'
};

