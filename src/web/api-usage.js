const format = (value) => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未提供';

export function renderApiUsage(lastChat, total) {
  const section = document.createElement('section');
  section.className = 'usage-dashboard';
  const title = document.createElement('h4');
  title.textContent = 'API 用量';
  section.append(title);
  const usage = lastChat?.lastUsage;
  if (usage?.source === 'api') {
    const when = lastChat.lastUsageAt ? new Date(lastChat.lastUsageAt).toLocaleString() : '时间未记录';
    paragraph(section, '最近一次成功处理 · ' + when);
    rows(section, [
      ['输入 tokens', usage.inputTokens], ['输出 tokens（含思考）', usage.outputTokens],
      ['其中缓存命中', usage.cachedInputTokens], ['其中思考', usage.reasoningTokens],
      ['缓存写入', usage.cacheWriteTokens], ['合计 tokens', usage.totalTokens],
      ['模型请求次数', usage.requests], ['其中摘要请求', usage.summaryRequests],
    ]);
    paragraph(section, `接口返回用量的请求 ${usage.reportedRequests}/${usage.requests}。缓存命中已包含在输入中，思考已包含在输出中。`);
    if (usage.partial) paragraph(section, '本次用量记录不完整，表中只累计已返回的数值。');
  } else paragraph(section, '新回复完成后，这里会显示提供方返回的用量。');
  if (total?.source === 'api') {
    rows(section, [['本地累计已报告 tokens', total.totalTokens], ['累计模型请求', total.requests]]);
    paragraph(section, '本地累计从此次功能上线后开始记录。金额和赠金余额由提供方账单确认。');
  }
  const context = lastChat?.lastContext;
  if (context) {
    paragraph(section, '最近请求的组成（字符数，与接口 token 用量分开）');
    rows(section, [['固定设定和工具', context.stable], ['历史和摘要', context.history],
      ['新增正文', context.current], ['当轮记忆和附加内容', context.attachments]]);
  }
  return section;
}

function rows(section, items) {
  const grid = document.createElement('dl');
  grid.className = 'api-usage-grid';
  for (const [label, value] of items) {
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = format(value);
    grid.append(term, detail);
  }
  section.append(grid);
}

function paragraph(host, text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  host.append(p);
}
