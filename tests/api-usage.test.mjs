import test from 'node:test';
import assert from 'node:assert/strict';
import { apiUsage, usageMeter, mergeUsage, accumulateUsage } from '../src/engines/api/usage.mjs';
import { HttpChatEngine } from '../src/engines/api/http-chat-engine.mjs';

test('OpenAI caching and reasoning remain subsets of the authoritative input/output total', () => {
  const usage = apiUsage({ usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 50 }, completion_tokens_details: { reasoning_tokens: 20 } } }, 'openai-compatible');
  assert.deepEqual(usage, { inputTokens: 100, outputTokens: 30, cachedInputTokens: 50,
    cacheWriteTokens: null, reasoningTokens: 20, totalTokens: 130 });
});

test('Gemini includes thought output and Anthropic accounts for cache input', () => {
  const gemini = apiUsage({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40,
    candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 150 } }, 'vertex-ai');
  assert.equal(gemini.outputTokens, 50);
  assert.equal(gemini.totalTokens, 150);
  const anthropic = apiUsage({ usage: { input_tokens: 10, output_tokens: 20,
    cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } }, 'anthropic-compatible');
  assert.equal(anthropic.inputTokens, 80);
  assert.equal(anthropic.totalTokens, 100);
});

test('missing usage is explicit and summary requests are counted separately', () => {
  const meter = usageMeter();
  meter.record(null);
  meter.record({ inputTokens: 10, outputTokens: 0, totalTokens: 10 }, 'summary');
  const usage = meter.result();
  assert.equal(usage.requests, 2); assert.equal(usage.reportedRequests, 1);
  assert.equal(usage.summaryRequests, 1); assert.equal(usage.partial, true);
  assert.equal(usage.cachedInputTokens, null);
  assert.equal(mergeUsage(usage, usage).totalTokens, 20);
  assert.deepEqual(accumulateUsage(usage, { total: { totalTokens: 1000 } }), usage);
});

test('the normal API entry point returns usage and the actual request composition', async () => {
  let session;
  const engine = new HttpChatEngine({ connection: { id: 'c', kind: 'openai-compatible', baseUrl: 'https://fixture.test', options: {} },
    secret: 'fixture', sessions: { create: async (_id, instructions) => { session = { instructions, messages: [], connectionId: 'c' }; return 's'; },
      get: async () => session, append: async (_id, ...messages) => { session.messages.push(...messages); } },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'reply' } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }) });
  const result = await engine.complete({ prompt: 'memory + hello', historyText: 'hello', instructions: 'persona', settings: { model: 'fixture' } });
  assert.equal(result.usage.totalTokens, 110);
  assert.equal(result.contextUsage.current, 5);
  assert.equal(result.contextUsage.attachments, 9);
  const summary = await engine.complete({ sessionId: result.sessionId, prompt: 'summarize', instructions: 'summary',
    settings: { model: 'fixture' }, usageStage: 'summary' });
  assert.equal(summary.usage.summaryRequests, 1);
  assert.equal(summary.usage.requests, 1);
});
