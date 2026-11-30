// 解析 `agy -p --output-format stream-json` 的逐行 JSON 事件（NDJSON）。
// 事件形状（1.5.x）：init / step_update / result；result 就是 --output-format json 的那份结果对象。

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

/** 一次工具调用写成一句人能看懂的进度；没有值得显示的内容时返回 null。 */
export function describeTool(name, input = {}) {
  const detail = short(input.command || input.file_path || input.path || input.query || '', 60);
  switch (name) {
    case 'run_command': return detail ? `运行 ${detail}` : null;
    case 'write_file': return input.file_path || input.path ? `写入 ${baseName(input.file_path || input.path)}` : null;
    case 'read_file': return input.file_path || input.path ? `读取 ${baseName(input.file_path || input.path)}` : null;
    default: return name ? `使用 ${name}` : null;
  }
}

/** 一条事件对应的进度文字；init 报启动，step_update 报它在干什么，其余的交给调用方。 */
export function describeStep(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'init') {
    const model = event.model ? `（${event.model}）` : '';
    return `Antigravity 已启动${model}，正在读取上下文…`;
  }
  if (event.type !== 'step_update') return null;
  // 只报「开始做」，做完的那条不再重复一遍；不同版本 state 的写法不一样，按关键词认。
  if (/complete|success|fail|error|cancel/i.test(String(event.state || ''))) return null;
  return describeTool(String(event.tool_name || ''), event.tool_info?.parameters || {});
}
