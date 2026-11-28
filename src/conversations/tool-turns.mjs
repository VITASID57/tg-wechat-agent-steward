import { detailsToolName, toolDetails } from '../tools/tool-catalog.mjs';
import { mergeUsage } from '../engines/api/usage.mjs';

export async function completeToolCalls(result, bot, tools, engine, request, toolBroker) {
    const allowed = new Set(tools.map((tool) => tool.name));
    const images = [...(result.images || [])];
    let usage = result.usage;
    let detailCalls = 0;
    let externalCalls = 0;
    let imageErrors = result.imageErrors || 0;
    for (let index = 0; index < bot.tools.maxCalls + 2; index += 1) {
      const call = parseToolRequest(result.text);
      if (!call) break;
      let output;
      try {
        if (call.name === detailsToolName(tools)) {
          if (++detailCalls > 2) break;
          output = toolDetails(tools, call.arguments);
        } else {
          if (externalCalls >= bot.tools.maxCalls) break;
          externalCalls += 1;
          if (!allowed.has(call.name)) throw new Error('本轮未开放这个工具');
          const media = await toolBroker.callForBot(bot, call.name, call.arguments);
          output = media.output;
          images.push(...media.images.slice(0, 10 - images.length));
          imageErrors += media.imageErrors;
        }
      } catch (error) { output = `工具未执行：${error.message}`; }
      result = await engine.complete({ ...request, sessionId: result.sessionId,
        prompt: `工具 ${call.name} 的结果如下。请根据结果回答用户，不要伪造未返回的信息。\n${serializeToolResult(output, call.name === detailsToolName(tools))}` });
      usage = mergeUsage(usage, result.usage);
      images.push(...(result.images || []).slice(0, 10 - images.length));
      imageErrors += result.imageErrors || 0;
    }
    const text = parseToolRequest(result.text) ? (images.length ? '' : '这轮工具调用次数已用完。') : result.text;
    return { ...result, text, images, imageErrors, usage };
}

function parseToolRequest(text) { const match = String(text).trim().match(/^<tool_call>([\s\S]+)<\/tool_call>$/u); if (!match) return null; try { const value = JSON.parse(match[1]); return typeof value?.name === 'string' && value.arguments && typeof value.arguments === 'object' ? value : null; } catch { return null; } }
function serializeToolResult(value, details = false) { const text = typeof value === 'string' ? value : JSON.stringify(value); return !details && text.length > 12_000 ? `${text.slice(0, 12_000)}…` : text; }
