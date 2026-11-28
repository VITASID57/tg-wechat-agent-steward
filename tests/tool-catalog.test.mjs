import test from 'node:test';
import assert from 'node:assert/strict';
import { toolInstructions, toolDetails, detailsToolName } from '../src/tools/tool-catalog.mjs';
import { completeToolCalls } from '../src/conversations/tool-turns.mjs';

test('compact menus preserve parameter names and validation, and expose the original explanation on demand', () => {
  const schema = { type: 'object', required: ['title', 'content'], properties: {
    title: { type: 'string', description: 'long explanation '.repeat(100), minLength: 1 },
    content: { type: 'string' }, shared: { type: 'boolean', default: false },
    scope: { enum: ['self', 'world'], description: 'scope meanings' },
    nested: { type: 'object', properties: { description: { type: 'string' } },
      dependentRequired: { title: ['description'] } },
  } };
  const tools = [{ name: 'remember', description: 'Save a memory', inputSchema: schema }];
  const menu = JSON.parse(toolInstructions(tools).split('\n').at(-1));
  assert.deepEqual(menu[0].inputSchema.required, schema.required);
  assert.ok(menu[0].inputSchema.properties.title);
  assert.equal(menu[0].inputSchema.properties.shared.default, false);
  assert.ok(menu[0].inputSchema.properties.nested.properties.description);
  assert.deepEqual(menu[0].inputSchema.properties.nested.dependentRequired, { title: ['description'] });
  assert.deepEqual(JSON.parse(toolDetails(tools, { name: 'remember' })).inputSchema, schema);
  assert.throws(() => toolDetails(tools, { name: 'disabled' }), /未在本轮/u);
  assert.notEqual(detailsToolName([...tools, { name: 'steward_tool_details' }]), 'steward_tool_details');
});

test('looking up a schema does not consume the allowed memory write and usage covers every model call', async () => {
  const tools = [{ name: 'remember', inputSchema: { type: 'object', properties: { content: { type: 'string' } } } }];
  const usage = { source: 'api', requests: 1, reportedRequests: 1, summaryRequests: 0,
    inputTokens: 10, outputTokens: 2, totalTokens: 12, partial: false };
  const call = (name, args) => `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
  const result = { text: call(detailsToolName(tools), { name: 'remember' }), sessionId: 's', usage };
  let modelCalls = 0, writes = 0;
  const answer = await completeToolCalls(result, { tools: { maxCalls: 1 } }, tools,
    { complete: async () => ({ text: modelCalls++ ? 'saved' : call('remember', { content: 'memory' }), sessionId: 's', usage }) },
    {}, { callForBot: async (_bot, name, args) => {
      assert.equal(name, 'remember'); assert.equal(args.content, 'memory'); writes++;
      return { output: 'saved', images: [], imageErrors: 0 };
    } });
  assert.equal(writes, 1);
  assert.equal(answer.text, 'saved');
  assert.equal(answer.usage.requests, 3);
  assert.equal(answer.usage.totalTokens, 36);
});
