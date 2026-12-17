export class ResponseParseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ResponseParseError';
    this.code = code;
    this.status = 502;
    this.details = details;
  }
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const CONTRACT_END = 'OVER!!!!!!!!!!!!!!';

function remoteErrorOf(record) {
  const code = String(record?.error_code ?? '').trim();
  const explicit = code && !['0', 'ok', 'success', 'none', 'null'].includes(code.toLowerCase());
  if (!explicit && record?.status !== 'error' && !record?.error) return null;
  const fallback = typeof record.error === 'string' ? record.error : record.error?.code;
  return { code: explicit ? code : fallback || 'internal_error' };
}

function projectJsonValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ResponseParseError('invalid_json_record', '上游未返回 JSON 对象。');
  }
  return {
    format: 'json',
    value,
    data: asText(value.data ?? value.answer ?? value.content ?? value.text),
    originalContent: asText(value.original_content ?? value.originalContent),
    records: [value],
    remoteError: remoteErrorOf(value),
  };
}

function parseNdjson(text) {
  const records = [];
  const dataParts = [];
  const originalParts = [];
  let remoteError = null;
  const lines = text.split(/\r?\n/);

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      throw new ResponseParseError('invalid_ndjson', `第 ${index + 1} 行不是有效 JSON。`, {
        line: index + 1,
      });
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new ResponseParseError('invalid_ndjson_record', `第 ${index + 1} 行不是 JSON object。`, {
        line: index + 1,
      });
    }
    remoteError = remoteErrorOf(record);
    if (remoteError) break;
    if (record.heartbeat === true) continue;
    records.push(record);
    if (record.data !== undefined && record.data !== null) dataParts.push(asText(record.data));
    if (record.original_content !== undefined && record.original_content !== null) {
      originalParts.push(asText(record.original_content));
    }
  }

  if (records.length === 0 && !remoteError) {
    throw new ResponseParseError('empty_response', '上游返回为空。');
  }

  return {
    format: 'ndjson',
    value: records,
    data: dataParts.join(''),
    originalContent: originalParts.join(''),
    records,
    remoteError,
  };
}

export function parseResponseBody(text, contentType = '', { contractStream = false } = {}) {
  const wire = String(text ?? '').trimEnd();
  // 只识别合同响应最末尾的传输标记。保留 JSON 字符串内的同名文本。
  const ended = contractStream && wire.endsWith(CONTRACT_END);
  const raw = ended ? wire.slice(0, -CONTRACT_END.length) : wire;
  const trimmed = raw.trim();
  if (!trimmed) throw new ResponseParseError('empty_response', '上游返回为空。');

  let parsed;
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    if (/ndjson/i.test(contentType) || trimmed.includes('\n')) {
      parsed = parseNdjson(raw);
    } else {
      throw new ResponseParseError('invalid_json', '上游返回不是有效 JSON。');
    }
  }
  if (!parsed) parsed = projectJsonValue(value);
  // 兼容自定义代理明确返回的单包 JSON。流被截断时不能把部分意见当作成功。
  const single = parsed.format === 'json' && /^application\/json(?:\s*;|$)/i.test(contentType);
  if (contractStream && !ended && !single && !parsed.remoteError) {
    throw new ResponseParseError('incomplete_stream', '合同审查响应缺少结束标记，结果可能不完整。');
  }
  return parsed;
}
