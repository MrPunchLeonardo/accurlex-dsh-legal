import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToolDefinitions } from '../src/index.js';

const END = 'OVER!!!!!!!!!!!!!!';
const line = obj => JSON.stringify(obj) + '\n';
const evidence = line({ heartbeat: true }) + line({ original_content: '合成依据' });
const review = { contract_text: '一份合成合同', standpoint: '合成立场' };
const calls = [
  ['legal_qa', { question: '合成问题' }],
  ['legal_qa', { question: '合成问题', mode: 'expert' }],
  ['law_search', { prompt: '合成检索' }],
  ['law_search', { prompt: '合成检索', mode: 'expert' }],
  ['document_draft', { prompt: '合成要求' }],
  ['contract_review', review],
  ['contract_review', { ...review, output_mode: 'json' }],
  ['account_usage', {}],
];

async function invoke(tool, args, payload, type = 'text/plain; charset=utf-8') {
  let attempts = 0;
  const tools = createToolDefinitions({}, {
    environment: { ACCURLEX_API_KEY: 'ak_live_' + 'synthetic_'.repeat(5) },
    fetchImpl: async () => {
      attempts++;
      return new Response(payload, { headers: { 'content-type': type } });
    },
  });
  const result = await tools.find(t => t.name === 'accurlex_' + tool).execute(args, {});
  assert.equal(attempts, 1);
  return result;
}

test('长合同的末行标记不参与 JSON 解析，保留法条和所有片段', async () => {
  const body = evidence + line({ data: '甲🙂' }).repeat(7332) + END;
  assert.equal(body.split('\n').length, 7335);
  const result = await invoke('contract_review', review, body);
  assert.equal(result.ok, true);
  assert.equal(result.content, '甲🙂'.repeat(7332));
  assert.equal(result.original_content, '合成依据');
});

test('合同标记独立成行、紧接末帧、CRLF、跨字节，正文内同名文本不变', async () => {
  const data = '正文🙂' + END;
  for (const sep of ['', '\n', '\r\n']) {
    const body = evidence + JSON.stringify({ data }) + sep + END + '\r\n  ';
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(body)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const result = await invoke('contract_review', review, stream, 'application/x-ndjson');
    assert.equal(result.ok, true);
    assert.equal(result.content, data);
  }
});

test('合同拒绝缺标记、重复、截断、乱序和空结果；仅显式 JSON 单包可免标记', async () => {
  const part = line({ data: '局部内容' });
  for (const payload of [part, part + END.slice(1), part + END + '\n' + END, part + END + '\n' + part,
    part + '{"data":"半个分片', evidence + END, END, part + ' [DONE]', '网关错误']) {
    const result = await invoke('contract_review', review, payload);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.content, /局部内容/);
  }
  const result = await invoke('contract_review', review, part, 'application/json');
  assert.equal(result.content, '局部内容');
});

test('修订格式异常不伪造成功，完整收到的审查内容可取回', async () => {
  for (const raw of ['{"metadata":{"overall_comment":"说明","revisions":[]}',
    '{"metadata":{"overall_comment":"说明"},"revisions":[null]}', '[]']) {
    const result = await invoke('contract_review', { ...review, output_mode: 'json' }, evidence + line({ data: raw }) + END);
    assert.equal(result.error.code, 'contract_json_parse_error');
    assert.equal(result.content, raw);
    assert.equal(result.result, null);
    assert.equal(result.original_content, '合成依据');
  }
});

for (const [tool, args] of calls) {
  test(tool + ' ' + (args.mode || args.output_mode || '') + ' 识别 HTTP 200 内的业务失败', async () => {
    const initial = evidence + line({ data: '不完整的内容' });
    const failure = line({ status: 'error', error_code: 'generation_incomplete', error: 'internal_error' });
    for (const [raw, code] of [
      [failure, 'generation_incomplete'],
      [initial + failure + (tool === 'contract_review' ? END : ''), 'generation_incomplete'],
      [initial + line({ error_code: 'API_CALL_FAILED' }) + line({ data: '迟到内容' }), 'API_CALL_FAILED'],
      [line({ status: 'error' }), 'internal_error'],
      [line({ error: { code: 'upstream_rejected' } }), 'upstream_rejected'],
    ]) {
      const result = await invoke(tool, args, raw);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.doesNotMatch(JSON.stringify(result), /不完整的内容|迟到内容/);
    }
  });
}

test('仅法条检索可单独交付依据，心跳、空白和无效用量均不算成功', async () => {
  for (const [tool, args] of calls) {
    const suffix = tool === 'contract_review' ? END : '';
    const onlyEvidence = await invoke(tool, args, evidence + suffix);
    assert.equal(onlyEvidence.ok, tool === 'law_search');
    for (const body of [line({ heartbeat: true }), line({ data: ' \t ' }), '{}', '[]', '"无效值"']) {
      assert.equal((await invoke(tool, args, body + suffix)).ok, false);
    }
  }
});

test('非合同流保留合法正文，不按文字或历史用量中的错误码判失败', async () => {
  for (const [tool, args] of calls.slice(0, 5)) {
    const data = 'error_code 和 API_CALL_FAILED 是文中示例' + END;
    const result = await invoke(tool, args, evidence + JSON.stringify({ error_code: '0', data }));
    assert.equal(result.content, data);
    assert.equal((await invoke(tool, args, evidence + '{"data":"一半')).ok, false);
  }
  const usage = await invoke('account_usage', {}, JSON.stringify({ summary: [], recent: [{ status: 'error', error_code: 'old' }] }), 'application/json');
  assert.equal(usage.ok, true);
  assert.equal(usage.recent.length, 1);
});

test('读取响应中途断开或取消时不返回部分成功，也不重试', async () => {
  for (const reason of ['AbortError', 'NetworkError']) {
    const stream = new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(evidence));
      c.error(new DOMException('合成中断', reason));
    } });
    const result = await invoke('document_draft', { prompt: '合成材料' }, stream);
    assert.equal(result.error.code, reason === 'AbortError' ? 'cancelled' : 'response_read_error');
  }
});
