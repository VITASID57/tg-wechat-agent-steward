import { createHash } from 'node:crypto';
import { assembleInstructions, assembleTurnPrompt } from '../prompt/assemble.mjs';
import { stripVoiceTags } from '../voice/speech-text.mjs';
import { mediaGuide } from '../media/automatic-tools.mjs';
import { toolInstructions } from '../tools/tool-catalog.mjs';
import { completeToolCalls } from './tool-turns.mjs';
import { mergeUsage, accumulateUsage } from '../engines/api/usage.mjs';

const HANDOFF_PROMPT = `请为下一段会话写一份简短交接摘要。只保留：正在聊的话题、双方已经确认的事实、未完成事项、需要延续的情绪与称呼。不要复述系统提示，不要添加新事实。直接输出摘要。`;

export class ConversationManager {
  constructor({ settingsStore, personaStore, controlPlaneStore = null, stateFile, engines, memoryProvider = null, toolBroker = null, stickerService = null }) {
    this.settingsStore = settingsStore;
    this.personaStore = personaStore;
    this.controlPlaneStore = controlPlaneStore;
    this.stateFile = stateFile;
    this.engines = engines;
    this.memoryProvider = memoryProvider;
    this.toolBroker = toolBroker;
    this.stickerService = stickerService;
    this.chatQueues = new Map();
  }

  reply(chatId, text, context = {}) {
    const key = this.#chatKey(context.botId, chatId);
    return this.#serial(key, () => this.#reply(chatId, text, context));
  }

  async newSession(chatId, botId = 'bot-default', { carrySummary = false } = {}) {
    const key = this.#chatKey(botId, chatId);
    return this.#serial(key, async () => {
      const chat = await this.#getChat(key);
      let handoff = '';
      let summaryUsage;
      if (carrySummary) {
        if (chat?.sessionId) {
          const runtime = await this.#runtime(botId, { allowIncomplete: true });
          handoff = await summarizeSession(chat, await this.#sessionRuntime(chat, runtime), (usage) => { summaryUsage = usage; });
        } else {
          handoff = chat?.handoff ?? '';
        }
        if (!handoff.trim()) return { ok: false, reason: 'no-session' };
      }
      await this.#setChat(key, { ...chat, sessionId: null, handoff, lastError: null,
        ...(summaryUsage ? { lastUsage: summaryUsage, lastUsageAt: new Date().toISOString(),
          usageTotal: accumulateUsage(chat?.usageTotal, summaryUsage) } : {}) });
      return { ok: true };
    });
  }

  async compact(chatId, botId = 'bot-default') {
    const key = this.#chatKey(botId, chatId);
    return this.#serial(key, async () => {
      const chat = await this.#getChat(key);
      if (!chat?.sessionId) return { ok: false, reason: 'no-session' };
      const runtime = await this.#runtime(botId);
      const prior = await this.#sessionRuntime(chat, runtime);
      const result = await prior.engine.compact(chat.sessionId, prior.settings);
      if (result.ok) {
        if (result.usage) await this.#updateChat(key, (current) => ({ ...current, lastUsage: result.usage,
          lastUsageAt: new Date().toISOString(), lastContext: result.contextUsage,
          usageTotal: accumulateUsage(current.usageTotal, result.usage) }));
        return result;
      }
      let summaryUsage;
      const handoff = await summarizeSession(chat, prior, (usage) => { summaryUsage = usage; });
      await this.#updateChat(key, (current) => ({ ...current, sessionId: null, handoff,
        lastUsage: summaryUsage, lastUsageAt: new Date().toISOString(), usageTotal: accumulateUsage(current.usageTotal, summaryUsage) }));
      return { ok: true, mode: 'handoff' };
    });
  }

  async stop(chatId, botId = 'bot-default') {
    const requestKey = this.#chatKey(botId, chatId);
    const runtime = await this.#runtime(botId); const chat = await this.#getChat(requestKey);
    const connection = runtime.state?.connections.find((item) => item.id === chat?.connectionId) ?? runtime.connection;
    const engine = connection ? await this.engines.forConnection(connection) : this.engines.get(chat?.engine ?? runtime.settings.engine);
    return engine.stop(chat?.sessionId ?? null, requestKey);
  }

  async status(chatId, botId = 'bot-default') {
    const runtime = await this.#runtime(botId); const chat = await this.#getChat(this.#chatKey(botId, chatId));
    return { configured: { engine: runtime.connection?.kind ?? runtime.settings.engine,
      connectionId: runtime.connection?.id ?? null, model: runtime.settings.model, effort: runtime.settings.effort,
      runtimeMode: runtime.settings.runtimeMode }, chat: chat ?? null };
  }

  async usage(botId = 'bot-default') {
    const runtime = await this.#runtime(botId);
    return (runtime.connection ? await this.engines.forConnection(runtime.connection) : this.engines.get(runtime.settings.engine)).usage(runtime.settings);
  }

  async diagnostics(botId = 'bot-default') {
    const runtime = await this.#runtime(botId, { allowIncomplete: true });
    const chats = (await this.stateFile.read()).chats ?? {};
    const chat = Object.entries(chats).filter(([key]) => key.startsWith(`${botId}:`))
      .map(([, value]) => value).sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)))[0] ?? null;
    const tools = runtime.bot?.tools?.enabled ? await this.toolBroker?.listForBot(runtime.bot).catch(() => []) : [];
    const instructions = [assembleInstructions({ persona: runtime.persona, profile: runtime.profile,
      settings: runtime.settings, context: { surface: runtime.settings.channel } }), mediaGuide(runtime.bot), toolInstructions(tools)].filter(Boolean).join('\n\n');
    const dynamicExample = assembleTurnPrompt({ message: '（本轮收到的消息）',
      memory: runtime.bot?.memoryConnectionId ? '（外置记忆按本轮话题读取后放在这里）' : '',
      stickerInstructions: runtime.bot?.stickers?.enabled ? '（本轮相关表情候选放在这里）' : '' });
    return {
      configured: { engine: runtime.connection?.kind ?? '未配置连接',
        model: runtime.settings.model, effort: runtime.settings.effort, runtimeMode: runtime.settings.runtimeMode },
      prompt: { stable: instructions, dynamicExample, stableTokens: estimateTokens(instructions), toolCharacters: toolInstructions(tools).length,
        dynamicTokens: estimateTokens(dynamicExample) },
      tools: tools.map((item) => ({ name: item.name, connectionName: item.connectionName || '' })),
      localUsage: Object.entries(chats).filter(([key]) => key.startsWith(`${botId}:`))
        .reduce((total, [, item]) => accumulateUsage(total, item.usageTotal), null),
      lastChat: chat ? { lastMessageAt: chat.lastMessageAt, messageCount: chat.messageCount,
        lastUsage: chat.lastUsage, lastUsageAt: chat.lastUsageAt, lastContext: chat.lastContext, lastError: chat.lastError } : null,
      nativeLayer: nativeLayer(runtime.connection?.kind ?? runtime.settings.engine, runtime.settings.runtimeMode),
    };
  }

  async runtimeStatus() {
    const state = await this.stateFile.read();
    return state.runtime ?? null;
  }

  async #reply(chatId, text, context) {
    const botId = context.botId ?? 'bot-default'; const key = this.#chatKey(botId, chatId);
    const [runtime, current] = await Promise.all([this.#runtime(botId), this.#getChat(key)]);
    const { settings, persona, profile, connection } = runtime;
    const tools = runtime.bot?.tools?.enabled ? await this.toolBroker?.listForBot(runtime.bot).catch(() => []) : [];
    const catalog = toolInstructions(tools);
    const media = mediaGuide(runtime.bot);
    const toolRevision = catalog || media ? createHash('sha256').update(`${catalog}\n${media}`).digest('hex').slice(0, 16) : '';
    const personaVersion = profile
      ? `${profile.id}:${profile.revision}:${runtime.bot?.updatedAt ?? ''}:${connection?.updatedAt ?? ''}${toolRevision ? `:${toolRevision}` : ''}`
      : persona.id;
    const transition = current && ((connection ? current.connectionId !== connection.id : current.engine !== settings.engine)
      || current.personaId !== personaVersion);
    let handoffUsage;
    const handoff = transition ? await this.#createHandoff(current, runtime, (usage) => { handoffUsage = usage; }) : (current?.handoff ?? '');
    const sessionId = transition ? null : (current?.sessionId ?? null);
    const memory = await this.memoryProvider?.beforeReply?.({ chatId, text, context, settings, current });
    const instructions = [assembleInstructions({ persona, profile, settings, context }), media, catalog].filter(Boolean).join('\n\n');
    const stickerCandidates = await this.stickerService?.candidates(runtime.bot, text, current).catch(() => []) ?? [];
    const engine = connection ? await this.engines.forConnection(connection) : this.engines.get(settings.engine);
    const prompt = assembleTurnPrompt({ message: text, handoff: engine.transientContext ? '' : handoff, memory: memory?.text ?? '',
      stickerInstructions: this.stickerService?.instructions(stickerCandidates) ?? '' });
    try {
      let result = await engine.complete({ sessionId, prompt, historyText: text, historySummary: handoff, settings, instructions, requestKey: key });
      if (tools.length) result = await completeToolCalls(result, runtime.bot, tools, engine, { settings, instructions, requestKey: key }, this.toolBroker);
      result.usage = mergeUsage(handoffUsage, result.usage);
      const stickerResult = this.stickerService?.extract(result.text, stickerCandidates) ?? { text: result.text, sticker: null };
      result = { ...result, text: stickerResult.text, sticker: stickerResult.sticker };
      result = { ...result, text: stripVoiceTags(result.text), ...(context.voiceGuide ? { speechText: result.text } : {}) };
      const chat = {
        engine: connection?.kind ?? settings.engine, connectionId: connection?.id ?? null,
        sessionId: result.sessionId, personaId: personaVersion,
        model: settings.model, effort: settings.effort, handoff: '',
        lastMessageAt: new Date().toISOString(), messageCount: (current?.messageCount ?? 0) + 1,
        recentStickerIds: result.sticker?.id ? [result.sticker.id, ...(current?.recentStickerIds ?? []).filter((id) => id !== result.sticker.id)].slice(0, 6) : (current?.recentStickerIds ?? []),
        lastUsage: result.usage ?? null, lastUsageAt: new Date().toISOString(), lastContext: result.contextUsage ?? null, lastError: null,
        usageTotal: accumulateUsage(current?.usageTotal, result.usage),
      };
      await this.#setChat(key, chat);
      await this.stateFile.update((state = { chats: {} }) => ({
        ...state,
        runtime: { engine: connection?.kind ?? settings.engine,
          model: settings.model || 'backend-default',
          effort: settings.effort || 'backend-default',
          verifiedAt: chat.lastMessageAt,
          sessionId: result.sessionId, botId,
        },
        runtimeByBot: { ...(state.runtimeByBot ?? {}), [botId]: {
          engine: connection?.kind ?? settings.engine, connectionId: connection?.id ?? null,
          model: settings.model || 'backend-default', effort: settings.effort || 'backend-default',
          verifiedAt: chat.lastMessageAt, sessionId: result.sessionId,
        } },
      }));
      if (result.text.trim()) await this.memoryProvider?.afterReply?.({ chatId, text, reply: result.text, context, settings, chat });
      return result;
    } catch (error) {
      await this.#updateChat(key, (chat) => ({ ...chat, lastError: error.message, lastMessageAt: new Date().toISOString() }));
      throw error;
    }
  }

  async #createHandoff(chat, runtime, onUsage) {
    if (!chat?.sessionId) return chat?.handoff ?? '';
    try {
      return await summarizeSession(chat, await this.#sessionRuntime(chat, runtime), onUsage);
    } catch {
      return '上一会话因切换或配置变更结束。请自然接续用户当前消息；不确定的历史细节先询问或检索，不要编造。';
    }
  }

  async #sessionRuntime(chat, runtime) {
    const connection = runtime.state?.connections.find((item) => item.id === chat.connectionId);
    if (chat.connectionId && !connection) throw new Error('旧会话的连接已移除，无法整理上文。');
    const engine = connection ? await this.engines.forConnection(connection) : this.engines.get(chat.engine);
    const settings = connection ? connectionSettings(runtime.bot, connection) : runtime.settings;
    return { engine, settings: { ...settings, engine: chat.engine, model: chat.model ?? '', effort: chat.effort ?? '' } };
  }

  async #getChat(chatId) {
    const state = await this.stateFile.read();
    return state.chats?.[String(chatId)] ?? null;
  }

  async #setChat(chatId, chat) {
    return this.stateFile.update((state = { chats: {} }) => ({
      ...state, chats: { ...(state.chats ?? {}), [String(chatId)]: chat },
    }));
  }

  async #updateChat(chatId, update) {
    const current = await this.#getChat(chatId) ?? {};
    return this.#setChat(chatId, update(current));
  }

  async #runtime(botId, { allowIncomplete = false } = {}) {
    if (!this.controlPlaneStore) {
      const [settings, personaState] = await Promise.all([this.settingsStore.get(), this.personaStore.get()]);
      return { settings, persona: personaState.current, profile: null, connection: null, state: null };
    }
    const state = await this.controlPlaneStore.get();
    const bot = state.bots.find((item) => item.id === botId);
    if (!bot) throw Object.assign(new Error('找不到这个 Bot'), { statusCode: 404 });
    const connection = state.connections.find((item) => item.id === bot.chat.connectionId);
    const savedProfile = state.profiles.find((item) => item.id === bot.profileId);
    if ((!connection || !savedProfile) && !allowIncomplete) throw new Error('Bot 的连接或人物档案不完整');
    const profile = savedProfile ?? { id: 'profile-unconfigured', revision: 0, blocks: [] };
    const settings = connectionSettings(bot, connection);
    return { settings, persona: { id: `${profile.id}:${profile.revision}`, text: '' }, profile, connection, state, bot };
  }

  #chatKey(botId = 'bot-default', chatId) { return `${botId}:${chatId}`; }

  #serial(chatId, task) {
    const key = String(chatId);
    const previous = this.chatQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    const tracked = next.finally(() => {
      if (this.chatQueues.get(key) === tracked) this.chatQueues.delete(key);
    });
    this.chatQueues.set(key, tracked);
    return tracked;
  }
}

function connectionSettings(bot, connection) {
  const options = connection?.options ?? {};
  return {
    engine: connection?.kind ?? 'unconfigured', model: bot.chat.model, effort: bot.chat.effort,
    connectionId: connection?.id ?? null, runtimeMode: options.runtimeMode === 'agent' ? 'agent' : 'chat',
    workingDirectory: options.workingDirectory ?? '',
    codex: { sandbox: options.sandbox ?? 'read-only', approvalPolicy: options.approvalPolicy ?? 'never' },
    claude: { tools: options.tools ?? [], allowedTools: options.allowedTools ?? [], disallowedTools: options.disallowedTools ?? [], mcpConfigPath: options.mcpConfigPath ?? '' },
    channel: bot.channel?.type ?? 'telegram',
    telegram: { groupMode: bot.telegram.groupMode, splitParagraphs: bot.telegram.splitParagraphs },
  };
}

async function summarizeSession(chat, { engine, settings }, onUsage) {
  try {
    const result = await engine.complete({
      sessionId: chat.sessionId, prompt: HANDOFF_PROMPT, settings,
      instructions: '你正在整理本会话的交接摘要。不要执行工具。', requestKey: `handoff:${chat.sessionId}`, usageStage: 'summary',
    });
    onUsage?.(result.usage);
    if (result.text?.trim()) return result.text;
  } catch (error) {
    throw new Error('未能生成会话摘要，旧会话已保留。', { cause: error });
  }
  throw new Error('会话摘要为空，旧会话已保留。');
}

function estimateTokens(value) { return Math.ceil(String(value || '').length / 3); }
function nativeLayer(engine, mode) {
  if (engine === 'unconfigured') return '尚未配置模型连接；保存并分配连接后，这里会显示实际运行环境。';
  if (mode === 'agent') return '完整 Agent：会继承部署环境中该 CLI 可发现的项目规则、设置、Skills 与原生工具。';
  if (engine === 'codex') return '纯聊天：使用独立 Codex Home 与空工作目录，不继承部署环境的 AGENTS.md。';
  if (engine === 'claude') return '纯聊天：替换 Claude Code 默认系统提示，并关闭 CLAUDE.md、自动记忆与用户设置来源。';
  if (engine === 'grok-build') return '纯聊天：使用独立 Grok Home、空工作目录并移除内置工具；Grok 安装包自带的技能提示仍可能存在，且无法由管家关闭。';
  return 'API 聊天：管家只发送用户启用的人物模块与功能协议。';
}
