import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiSessionStore } from '../src/engines/api/session-store.mjs';
import { HttpChatEngine } from '../src/engines/api/http-chat-engine.mjs';
import { contextSize, historyMessages } from '../src/engines/api/context-window.mjs';

function fixture(kind = 'openai-compatible', respond = () => 'reply') {
  let value = { sessions: {} };
  const file = { read: async () => structuredClone(value), update: async (fn) => { value = await fn(structuredClone(value)); } };
  const sessions = new ApiSessionStore(file);
  const requests = [];
  const engine = new HttpChatEngine({
    connection: { id: 'test', kind, baseUrl: 'https://example.test', options: {} },
    secret: 'fixture', sessions,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const text = respond(body, requests.length);
      if (text instanceof Response) return text;
      return kind === 'vertex-ai' ? Response.json({ candidates: [{ content: { parts: [{ text }] } }] })
        : Response.json({ choices: [{ message: { content: text } }] });
    },
  });
  const run = (extra) => engine.complete({ prompt: 'current', instructions: 'persona', settings: { model: 'fixture' }, ...extra });
  return { sessions, requests, engine, run };
}

test('legacy sticker-only turns replay their dialogue without the old candidate list', () => {
  const messages = [{ role: 'user', content: '\n\n[可选表情]\ncandidates\n\n【对方的消息】\nhello' }];
  assert.deepEqual(historyMessages({ messages }), [{ role: 'user', content: 'hello' }]);
  assert.ok(messages[0].content.includes('candidates'));
});

for (const kind of ['openai-compatible', 'vertex-ai']) {
  test(kind + ' sends current memory once and restores legacy conversations without replaying old memory', async () => {
    const { sessions, requests, run } = fixture(kind);
    const id = await sessions.create('test', 'persona');
    const old = '【外置记忆提供的相关上下文】\n' + 'old-memory'.repeat(3000) + '\n\n【对方的消息】\nold dialogue';
    await sessions.append(id, { role: 'user', content: old }, { role: 'assistant', content: 'old reply' });
    await run({ sessionId: id, prompt: '【外置记忆提供的相关上下文】\nnew-memory\n\n【对方的消息】\nhello', historyText: 'hello' });
    const body = JSON.stringify(requests[0]);
    assert.ok(!body.includes('old-memory'));
    assert.ok(body.includes('old dialogue') && body.includes('new-memory'));
    await run({ sessionId: id });
    assert.ok(!JSON.stringify(requests[1]).includes('new-memory'));
    assert.equal((await sessions.get(id)).messages[0].content, old);
  });
}

test('explicit dialogue metadata preserves quoted prompt markers', async () => {
  const { requests, run } = fixture();
  const quote = '【外置记忆提供的相关上下文】\nthis is a quotation\n\n【对方的消息】\nquoted text';
  const first = await run({ prompt: 'dynamic memory\n' + quote, historyText: quote });
  await run({ sessionId: first.sessionId });
  assert.equal(requests[1].messages[1].content, quote);
});

test('handoff summaries survive later API turns and legacy session restoration', async () => {
  const { sessions, run, requests } = fixture();
  const first = await run({ historySummary: 'retained handoff', historyText: 'hello' });
  await run({ sessionId: first.sessionId });
  assert.ok(JSON.stringify(requests[1]).includes('retained handoff'));
  const legacy = await sessions.create('test', 'persona');
  await sessions.append(legacy, { role: 'user', content: '【上一会话交接】\nlegacy handoff\n\n【外置记忆提供的相关上下文】\nold memory\n\n【对方的消息】\nhello' },
    { role: 'assistant', content: 'reply' });
  await run({ sessionId: legacy });
  assert.ok(JSON.stringify(requests[2]).includes('legacy handoff'));
  assert.ok(!JSON.stringify(requests[2]).includes('old memory'));
});

test('large existing personas have room for history without being silently truncated', async () => {
  const { requests, run } = fixture();
  const instructions = 'persona'.repeat(10_000);
  await run({ instructions });
  assert.equal(requests[0].messages[0].content, instructions);
});

test('automatic compaction checkpoints bounded batches, keeps raw archive, and survives reopening', async () => {
  const { sessions, requests, run } = fixture('openai-compatible', (body) =>
    body.messages[0].content.startsWith('整理聊天') ? 'summary of older dialogue' : 'reply');
  const id = await sessions.create('test', 'persona');
  for (let n = 0; n < 30; n++) await sessions.append(id,
    { role: 'user', content: '中'.repeat(1000) + n, historyText: '中'.repeat(1000) + n },
    { role: 'assistant', content: 'reply' + n });
  const result = await run({ sessionId: id });
  const saved = await sessions.get(id);
  assert.equal(saved.messages.length, 62);
  assert.ok(saved.contextStart > 0);
  assert.ok(requests.length > 2);
  assert.equal(result.usage.summaryRequests, requests.length - 1);
  assert.equal(result.usage.requests, requests.length);
  for (const request of requests) {
    assert.ok(contextSize(JSON.stringify(request)) < 48_000 - 8192);
  }
  const before = requests.length;
  await run({ sessionId: id });
  assert.equal(requests.length, before + 1);
  assert.ok(JSON.stringify(requests.at(-1)).includes(saved.contextSummary));
});

test('summary failure keeps the old checkpoint and full transcript for retry', async () => {
  const { sessions, engine } = fixture('openai-compatible', () => Response.json({ error: { message: 'down' } }, { status: 503 }));
  const id = await sessions.create('test', 'persona');
  await sessions.append(id, { role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' });
  await assert.rejects(engine.compact(id, { model: 'fixture' }), /503/u);
  const saved = await sessions.get(id);
  assert.equal(saved.contextStart, undefined);
  assert.equal(saved.messages.length, 2);
});

test('context overflow compacts and retries once without duplicating the current turn', async () => {
  let normal = 0;
  const { sessions, run } = fixture('openai-compatible', (body) => {
    if (body.messages[0].content.startsWith('整理聊天')) return 'summary';
    if (++normal === 1) return Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 });
    return 'recovered';
  });
  const id = await sessions.create('test', 'persona');
  await sessions.append(id, { role: 'user', content: 'past' }, { role: 'assistant', content: 'reply' });
  assert.equal((await run({ sessionId: id })).text, 'recovered');
  assert.equal(normal, 2);
  assert.equal((await sessions.get(id)).messages.length, 4);
});

test('a single oversized exchange is summarized in bounded Unicode-safe segments', async () => {
  const { sessions, requests, engine } = fixture('vertex-ai', () => 'summary');
  const id = await sessions.create('test', 'persona');
  const text = ('中😀"\n').repeat(10_000);
  await sessions.append(id, { role: 'user', content: text, historyText: text },
    { role: 'assistant', content: 'reply' });
  await engine.compact(id, { model: 'fixture' });
  const saved = await sessions.get(id);
  assert.equal(saved.contextStart, 2);
  assert.equal(saved.messages[0].content, text);
  assert.ok(requests.length > 2);
  for (const request of requests) {
    assert.ok(contextSize(JSON.stringify(request)) < 48_000 - 8192);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(JSON.stringify(request)));
  }
});
