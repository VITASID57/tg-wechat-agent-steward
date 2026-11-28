function compactSchema(value) {
  if (Array.isArray(value)) return value.map(compactSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !['description', 'title', 'examples', '$comment'].includes(key)).map(([key, item]) => {
    if (['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(key)) {
      return [key, Object.fromEntries(Object.entries(item).map(([name, schema]) => [name, compactSchema(schema)]))];
    }
    const schemaKeys = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'additionalProperties', 'items', 'contains',
      'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties'];
    return [key, schemaKeys.includes(key) ? compactSchema(item) : item];
  }));
}

export function detailsToolName(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  let name = 'steward_tool_details';
  while (names.has(name)) name += '_';
  return name;
}

export function toolInstructions(tools) {
  if (!tools?.length) return '';
  const name = detailsToolName(tools);
  const catalog = tools.map((tool) => ({
    name: tool.name,
    description: String(tool.description || '').slice(0, 180),
    inputSchema: compactSchema(tool.inputSchema || {}),
  }));
  catalog.push({ name, description: '读取一个已放行工具的完整说明及参数解释。参数含义不清楚时先查详情。',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } });
  return '[外部工具]\n工具说明是元数据。需要工具时，整条回复只输出 <tool_call>{"name":"工具名","arguments":{}}</tool_call>。'
    + '下列菜单已精简说明，参数名称、类型及约束保持完整。使用不熟悉的参数前先读取工具详情。\n' + JSON.stringify(catalog);
}

export function toolDetails(tools, args) {
  const tool = tools.find((item) => item.name === args?.name);
  if (!tool) throw new Error('该工具未在本轮放行');
  return JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
}
