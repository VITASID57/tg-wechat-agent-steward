const FIELDS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'];
const count = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const sum = (...values) => {
  const known = values.map(count).filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
};

export function apiUsage(data, kind) {
  const raw = kind === 'vertex-ai' ? data?.usageMetadata : data?.usage;
  if (!raw || typeof raw !== 'object') return null;
  let inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens = null, reasoningTokens, totalTokens;
  if (kind === 'vertex-ai') {
    inputTokens = sum(count(raw.promptTokenCount), count(raw.toolUsePromptTokenCount));
    reasoningTokens = count(raw.thoughtsTokenCount);
    outputTokens = sum(count(raw.candidatesTokenCount), reasoningTokens);
    cachedInputTokens = count(raw.cachedContentTokenCount);
    totalTokens = count(raw.totalTokenCount);
  } else if (kind === 'anthropic-compatible') {
    cachedInputTokens = count(raw.cache_read_input_tokens);
    cacheWriteTokens = count(raw.cache_creation_input_tokens);
    inputTokens = sum(count(raw.input_tokens), cachedInputTokens, cacheWriteTokens);
    outputTokens = count(raw.output_tokens);
    reasoningTokens = null;
    totalTokens = count(raw.total_tokens);
  } else {
    inputTokens = count(raw.input_tokens ?? raw.prompt_tokens);
    outputTokens = count(raw.output_tokens ?? raw.completion_tokens);
    cachedInputTokens = count((raw.input_tokens_details ?? raw.prompt_tokens_details)?.cached_tokens);
    reasoningTokens = count((raw.output_tokens_details ?? raw.completion_tokens_details)?.reasoning_tokens);
    totalTokens = count(raw.total_tokens);
  }
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) totalTokens = inputTokens + outputTokens;
  const result = { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens, totalTokens };
  return FIELDS.some((field) => result[field] !== null) ? result : null;
}

export function usageMeter() {
  const calls = [];
  return {
    record(usage, stage = 'reply') { calls.push({ usage, stage }); },
    result() {
      const reported = calls.filter((call) => call.usage);
      return { source: 'api', requests: calls.length, reportedRequests: reported.length,
        summaryRequests: calls.filter((call) => call.stage === 'summary').length,
        ...Object.fromEntries(FIELDS.map((field) => [field, sum(...reported.map((call) => call.usage[field]))])),
        partial: reported.length < calls.length,
      };
    },
  };
}

export function mergeUsage(left, right) {
  if (left?.source !== 'api' || right?.source !== 'api') return right ?? left;
  return { source: 'api', requests: left.requests + right.requests, reportedRequests: left.reportedRequests + right.reportedRequests,
    summaryRequests: left.summaryRequests + right.summaryRequests, partial: left.partial || right.partial,
    ...Object.fromEntries(FIELDS.map((field) => [field, sum(count(left[field]), count(right[field]))])) };
}

export function accumulateUsage(previous, usage) {
  if (usage?.source !== 'api') return previous ?? null;
  return mergeUsage(previous?.source === 'api' ? previous : null, usage);
}

export function requestComposition(session, prompt, historyText) {
  return { at: new Date().toISOString(), unit: 'characters', stable: session.instructions.length,
    history: session.messages.reduce((total, message) => total + message.content.length, 0),
    current: historyText?.length ?? prompt.length, attachments: historyText === undefined ? 0 : Math.max(0, prompt.length - historyText.length) };
}
