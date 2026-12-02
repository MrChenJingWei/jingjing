// 任务列表的「分组方式」：同一批任务按状态、来源、外部状态、执行者、时间分成几段。
// 这里只管怎么分、怎么排、每段叫什么；行和段头怎么画在 tasks.js。按归类分组沿用 classify.js 的渲染。
import { state, workerLabel, workerGlyph } from './core.js';
import { awaitingReply, endsWithQuestion } from './reply-detect.js';

export { awaitingReply, endsWithQuestion };

// 这些结论本身就是「等你」：方案待确认、只做完一部分、卡住了等你决定。
export const OUTCOMES_NEEDING_YOU = new Set(['proposed', 'partial', 'blocked']);

/**
 * 做完一轮后还要不要主人接着处理：Worker 或主人给了结论就按结论；
 * 没给结论时看结果的收尾是不是在等回话（问了问题、给了可选的下一步、留了要定的事）。
 */
export function needsYou(task) {
  if (task.status !== 'done') return false;
  if (task.outcome) return OUTCOMES_NEEDING_YOU.has(task.outcome);
  return endsWithQuestion(task.result);
}

export const SOURCE_STATUS_LABEL = {
  open: '待处理',
  in_progress: '进行中',
  blocked: '阻塞',
  review: '待确认',
  done: '已完成',
  cancelled: '已关闭',
  unknown: '未知'
};

export const PRIORITY_LEVELS = [
  { value: 1, tag: 'P1', label: '紧急', full: 'P1 · 紧急（最高）', tone: 'danger' },
  { value: 2, tag: 'P2', label: '常规', full: 'P2 · 常规（默认）', tone: 'normal' },
  { value: 3, tag: 'P3', label: '较低', full: 'P3 · 较低', tone: 'muted' },
  { value: 4, tag: 'P4', label: '低', full: 'P4 · 低', tone: 'muted' },
  { value: 5, tag: 'P5', label: '最低', full: 'P5 · 最低', tone: 'faint' }
];

export function priorityMeta(value) {
  const n = Math.min(5, Math.max(1, Math.round(Number(value)) || 2));
  return PRIORITY_LEVELS[n - 1];
}

/** 优先级高的在前；同一优先级内，手动拖拽排过序的按 sort_order 排在前面。 */
export function comparePriorityOrder(a, b) {
  const pa = priorityMeta(a.priority).value;
  const pb = priorityMeta(b.priority).value;
  if (pa !== pb) return pa - pb;
  const sa = a.sort_order == null ? Number.MAX_SAFE_INTEGER : Number(a.sort_order);
  const sb = b.sort_order == null ? Number.MAX_SAFE_INTEGER : Number(b.sort_order);
  if (sa !== sb) return sa - sb;
  return 0;
}

/** 任务来源：插件 id、对话、手动、自动化。 */
export function sourceKey(task) {
  const origin = String(task.origin || '');
  if (origin.startsWith('plugin:')) return origin.slice('plugin:'.length);
  if (origin.startsWith('rule:') || task.rule_id) return '__automation';
  if (origin === 'schedule') return '__automation';
  if (origin === 'web') return 'chat';
  return origin || 'chat';
}

export function sourceName(key) {
  if (key === '__automation') return '自动化';
  const plugin = (state.plugins || []).find((item) => item.id === key);
  if (plugin) return plugin.label || plugin.name || key;
  return { chat: '对话', manual: '手动', proactive: '规则发现', seed: '演示数据' }[key] || key;
}

/*
 * 按状态：按「这件事要你做什么」分五段，从上到下越来越不用操心。
 * 静静做完只能走进「本轮已结束」，主人选了「已完成」会归档、不再在任务列表展示；
 * 「停下了」单独分段，不再和「本轮已结束」堆在一起。
 */
export const SECTIONS = [
  {
    id: 'attention', label: '要你处理 · 排队', tileLabel: '处理/排队', tone: 'warm', glyph: 'waiting_approval',
    test: (t) => t.status === 'waiting_approval' || t.status === 'failed' || needsYou(t) || t.status === 'queued',
    rank: (t) => (t.status === 'waiting_approval' ? 0 : t.status === 'failed' ? 1 : t.status === 'queued' ? 3 : 2)
  },
  { id: 'doing', label: '在做', tone: 'run', glyph: 'running', test: (t) => t.status === 'running', rank: () => 0 },
  { id: 'held', label: '只跟踪', tone: 'muted', glyph: 'held', hint: '不执行，只看来源状态', test: (t) => t.status === 'held', foldAt: 6 },
  {
    id: 'finished', label: '本轮已结束', tileLabel: '本轮结束', tone: 'ok', glyph: 'done',
    hint: '确认做完后点状态选「已完成」归档',
    test: (t) => t.status === 'done', foldAt: 6, by: (t) => t.finished_at || t.updated_at || t.created_at
  },
  {
    id: 'stopped', label: '停下了', tone: 'faint', glyph: 'cancelled',
    hint: '已中止，可重试或切到「已完成」归档',
    test: () => true, foldAt: 6, by: (t) => t.finished_at || t.updated_at || t.created_at
  }
];

export function sectionOf(task) {
  return SECTIONS.find((section) => section.test(task));
}

const SECTION_RANK = Object.fromEntries(SECTIONS.map((section, i) => [section.id, i]));
const stamp = (t) => Date.parse(t.updated_at || t.created_at) || 0;

/** 非「按状态」的分组里，段内也是要你处理的排在前面，其次在做、只跟踪、本轮已结束、停下了；同档按优先级和手动顺序排。 */
function byUrgency(a, b) {
  const sa = sectionOf(a);
  const sb = sectionOf(b);
  return (SECTION_RANK[sa.id] - SECTION_RANK[sb.id])
    || ((sa.rank?.(a) ?? 0) - (sb.rank?.(b) ?? 0))
    || comparePriorityOrder(a, b)
    || stamp(b) - stamp(a);
}

/** 一段里最急的那张决定这段排第几：有要你处理的段排在前面，其次看数量。 */
function byGroupUrgency(a, b) {
  const top = (g) => Math.min(...g.list.map((t) => SECTION_RANK[sectionOf(t).id]));
  return (top(a) - top(b)) || b.list.length - a.list.length || a.label.localeCompare(b.label, 'zh');
}

function firstLink(task) {
  return (task.sources || [])[0] || null;
}

const EXTERNAL_ORDER = ['blocked', 'open', 'in_progress', 'review', 'done', 'cancelled', 'unknown', 'none'];

const DAY = 24 * 60 * 60 * 1000;
function timeBucket(task, at = Date.now()) {
  const t = stamp(task);
  const today = new Date(at);
  today.setHours(0, 0, 0, 0);
  const start = today.getTime();
  if (t >= start) return 'today';
  if (t >= start - DAY) return 'yesterday';
  if (t >= start - 6 * DAY) return 'week';
  if (t >= start - 29 * DAY) return 'month';
  return 'older';
}
const TIME_GROUPS = [
  ['today', '今天'], ['yesterday', '昨天'], ['week', '这一周'], ['month', '这个月'], ['older', '更早']
];

/**
 * 分组方式。bucket(tasks) 返回排好序的段：{ key, label, tone?, badge?, hint?, foldAt?, list }。
 * category（按归类）由 classify.js 渲染，这里只占个位置。
 */
export const DIMENSIONS = [
  {
    id: 'status', label: '状态',
    bucket(tasks) {
      return SECTIONS.map((section) => {
        const list = tasks.filter((t) => sectionOf(t) === section);
        const at = (t) => Date.parse(section.by ? section.by(t) : t.updated_at || t.created_at) || 0;
        list.sort((a, b) => {
          const rankDiff = (section.rank?.(a) ?? 0) - (section.rank?.(b) ?? 0);
          if (rankDiff) return rankDiff;
          const prioDiff = comparePriorityOrder(a, b);
          if (prioDiff) return prioDiff;
          // 排队中与调度器 pump() 一致：同优先级按创建时间先到先做。
          if (a.status === 'queued' && b.status === 'queued') {
            return (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0);
          }
          return at(b) - at(a);
        });
        return { key: section.id, label: section.label, tone: section.tone, glyph: section.glyph, hint: section.hint, foldAt: section.foldAt, list };
      });
    }
  },
  {
    id: 'priority', label: '优先级',
    bucket(tasks) {
      return PRIORITY_LEVELS.map((p) => ({
        key: `p${p.value}`,
        priority: p.value,
        label: `${p.tag} · ${p.label}`,
        badge: p.tag,
        tone: p.tone === 'danger' ? 'warm' : p.tone === 'faint' ? 'faint' : '',
        hint: p.value === 1 ? '最高，优先调度' : p.value === 5 ? '最低' : '',
        list: tasks.filter((t) => priorityMeta(t.priority).value === p.value).sort(byUrgency)
      }));
    }
  },
  {
    id: 'source', label: '来源',
    bucket(tasks) {
      const groups = new Map();
      for (const t of tasks) {
        const key = sourceKey(t);
        if (!groups.has(key)) groups.set(key, { key, label: sourceName(key), badge: sourceName(key).slice(0, 1).toUpperCase(), list: [] });
        groups.get(key).list.push(t);
      }
      return [...groups.values()].map((g) => ({ ...g, list: g.list.sort(byUrgency) })).sort(byGroupUrgency);
    }
  },
  {
    id: 'external', label: '外部状态',
    bucket(tasks) {
      const groups = new Map();
      for (const t of tasks) {
        const link = firstLink(t);
        const key = link ? link.status?.category || 'unknown' : 'none';
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: key === 'none' ? '没关联外部单子' : `外部${SOURCE_STATUS_LABEL[key] || key}`,
            dot: key,
            foldAt: ['done', 'cancelled', 'none'].includes(key) ? 6 : 0,
            list: []
          });
        }
        groups.get(key).list.push(t);
      }
      return [...groups.values()]
        .map((g) => ({ ...g, list: g.list.sort(byUrgency) }))
        .sort((a, b) => EXTERNAL_ORDER.indexOf(a.key) - EXTERNAL_ORDER.indexOf(b.key));
    }
  },
  { id: 'category', label: '归类', delegated: true },
  {
    id: 'worker', label: '执行者',
    bucket(tasks) {
      const groups = new Map();
      for (const t of tasks) {
        const key = t.worker || 'none';
        if (!groups.has(key)) groups.set(key, { key, label: key === 'none' ? '未指定' : workerLabel(key), badge: key === 'none' ? '?' : workerGlyph(key), list: [] });
        groups.get(key).list.push(t);
      }
      return [...groups.values()].map((g) => ({ ...g, list: g.list.sort(byUrgency) })).sort(byGroupUrgency);
    }
  },
  {
    id: 'time', label: '时间',
    bucket(tasks) {
      const at = Date.now();
      return TIME_GROUPS.map(([key, label]) => ({
        key,
        label,
        foldAt: key === 'older' || key === 'month' ? 6 : 0,
        list: tasks.filter((t) => timeBucket(t, at) === key).sort((a, b) => stamp(b) - stamp(a))
      }));
    }
  }
];

export function dimension(id) {
  return DIMENSIONS.find((d) => d.id === id) || DIMENSIONS[0];
}

/** 「只看这一组」：当前分组方式下，这张卡属于哪一组。 */
export function groupKeyOf(by, task) {
  if (by === 'status') return sectionOf(task).id;
  if (by === 'priority') return `p${priorityMeta(task.priority).value}`;
  if (by === 'source') return sourceKey(task);
  if (by === 'external') {
    const link = firstLink(task);
    return link ? link.status?.category || 'unknown' : 'none';
  }
  if (by === 'worker') return task.worker || 'none';
  if (by === 'time') return timeBucket(task);
  return null;
}
