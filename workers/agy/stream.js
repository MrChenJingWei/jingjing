// 解析 `agy -p --output-format stream-json` 的逐行 JSON 事件（NDJSON）。
// agy 1.5.x 实际输出嵌套结构：{"event":"init"|"step_update"|"result","init"|...:{...}}；
// 同时兼容旧/扁平结构：{"type":"init"|"step_update"|"result",...}。

/** 事件类型：兼容 {"event":"..."} 和 {"type":"..."}。 */
export function eventKind(event) {
  return String(event?.event || event?.type || '');
}

/** 拆出 init 负载。 */
export function extractInit(event) {
  if (event?.init && typeof event.init === 'object') return event.init;
  return event && typeof event === 'object' ? event : {};
}

/** 拆出 step_update 负载。 */
export function extractStep(event) {
  if (event?.step_update && typeof event.step_update === 'object') return event.step_update;
  return event && typeof event === 'object' ? event : {};
}

/** 拆出 result 负载（匹配 --output-format json 的结果对象）。 */
export function extractResult(event) {
  if (event?.result && typeof event.result === 'object') return event.result;
  return event && typeof event === 'object' ? event : null;
}

/** 从任意事件里取出 conversation_id。 */
export function extractConversationId(event) {
  if (!event || typeof event !== 'object') return '';
  return String(
    event.conversation_id
    || event.result?.conversation_id
    || event.step_update?.conversation_id
    || event.init?.conversation_id
    || ''
  ).trim();
}

/** 按行切分 stdout，把每行 JSON 交给 onEvent；不是 JSON 的行忽略。 */
export function createLineParser(onEvent) {
  let buffer = '';
  const handle = (line) => {
    const text = line.trim();
    if (!text) return;
    try {
      const event = JSON.parse(text);
      if (event && typeof event === 'object') onEvent(event);
    } catch { /* 非 JSON 行（日志、提示）忽略 */ }
  };
  return {
    push(chunk) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    },
    flush() {
      if (buffer) handle(buffer);
      buffer = '';
    }
  };
}

const short = (value, n = 60) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

const baseName = (file) => String(file || '').split(/[\\/]/).filter(Boolean).pop() || file;

function paramCommand(input = {}) {
  return input.command || input.CommandLine || '';
}

function paramPath(input = {}) {
  return input.file_path || input.path || input.Path || input.TargetFile || input.AbsolutePath || input.DirectoryPath || input.SearchPath || '';
}

/** 一次工具调用写成一句人能看懂的进度；没有值得显示的内容时返回 null。 */
export function describeTool(name, input = {}) {
  const cmd = paramCommand(input);
  const file = paramPath(input);
  const detail = short(cmd || file || input.query || input.Query || '', 60);
  switch (name) {
    case 'run_command': return detail ? `运行 ${detail}` : null;
    case 'write_file':
    case 'write_to_file':
      return file ? `写入 ${baseName(file)}` : null;
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
      return file ? `编辑 ${baseName(file)}` : null;
    case 'read_file':
    case 'view_file':
      return file ? `读取 ${baseName(file)}` : null;
    default: return name ? `使用 ${name}` : null;
  }
}

/** 一条事件对应的进度文字；init 报启动，step_update 报它在干什么，其余的交给调用方。 */
export function describeStep(event) {
  if (!event || typeof event !== 'object') return null;
  const kind = eventKind(event);
  if (kind === 'init') {
    const info = extractInit(event);
    const model = info.model || event.model ? `（${info.model || event.model}）` : '';
    return `Antigravity 已启动${model}，正在读取上下文…`;
  }
  if (kind !== 'step_update') return null;
  const step = extractStep(event);
  if (step.step_type && step.step_type !== 'tool') return null;
  // 只报「开始做」，做完的那条不再重复一遍；不同版本 state 的写法不一样，按关键词认。
  if (/done|complete|success|fail|error|cancel/i.test(String(step.state || ''))) return null;
  const toolName = String(step.tool_name || step.tool_info?.name || '');
  if (!toolName) return null;
  return describeTool(toolName, step.tool_info?.parameters || {});
}

const DENIED_TEXT_RE = /permission|denied|not allowed|no permission/i;

function flattenStrings(value, depth = 0, out = []) {
  if (!value || depth > 3) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) flattenStrings(item, depth + 1, out);
  else if (typeof value === 'object') for (const item of Object.values(value)) flattenStrings(item, depth + 1, out);
  return out;
}

function summarizeInput(input = {}) {
  const cmd = paramCommand(input);
  if (cmd) return String(cmd).trim();
  const file = paramPath(input);
  if (file) return String(file).trim();
  if (input.query || input.Query) return String(input.query || input.Query).trim();
  try {
    const keys = Object.keys(input || {});
    if (!keys.length) return '';
    return JSON.stringify(input).slice(0, 400);
  } catch {
    return '';
  }
}

/** 把 agy stream-json 事件转成工作面板用的结构化活动项；不值得入面板的（如逐字 delta）返回 null。 */
export function describeActivity(event) {
  if (!event || typeof event !== 'object') return null;
  const kind = eventKind(event);
  if (kind === 'init') {
    const info = extractInit(event);
    const model = info.model || event.model ? `（${info.model || event.model}）` : '';
    return {
      key: 'init',
      kind: 'init',
      state: 'done',
      title: `Antigravity 已启动${model}`,
      input: info.cwd || ''
    };
  }
  if (kind !== 'step_update') return null;
  const step = extractStep(event);
  if (step.step_type && step.step_type !== 'tool') return null;
  const toolName = String(step.tool_name || step.tool_info?.name || '');
  if (!toolName) return null;
  const info = step.tool_info || {};
  const params = info.parameters || {};
  const rawState = String(step.state || '');
  const output = flattenStrings([info.error, info.result, info.output]).join('\n').trim();
  let state = 'running';
  if (output && DENIED_TEXT_RE.test(output)) state = 'denied';
  else if (info.error || /fail|error/i.test(rawState)) state = 'error';
  else if (/done|complete|success|cancel/i.test(rawState)) state = 'done';
  const durationMs = Number.isFinite(Number(step.duration_seconds)) ? Math.round(Number(step.duration_seconds) * 1000) : undefined;
  return {
    key: step.step_index !== undefined && step.step_index !== null ? `step-${step.step_index}` : undefined,
    kind: state === 'denied' ? 'denial' : 'tool',
    state,
    tool: toolName,
    title: describeTool(toolName, params) || `使用 ${toolName}`,
    input: summarizeInput(params),
    output: output || undefined,
    durationMs
  };
}
