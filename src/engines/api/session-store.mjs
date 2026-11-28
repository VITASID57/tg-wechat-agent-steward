import { randomUUID } from 'node:crypto';

export class ApiSessionStore {
  constructor(file) { this.file = file; }
  async get(id) { return (await this.file.read()).sessions?.[id] ?? null; }
  async create(connectionId, instructions, contextSummary = '') {
    const id = randomUUID();
    await this.file.update((state = { sessions: {} }) => ({ ...state, sessions: { ...(state.sessions ?? {}),
      [id]: { connectionId, instructions, messages: [], ...(contextSummary ? { contextSummary } : {}),
        createdAt: new Date().toISOString() } } }));
    return id;
  }
  async append(id, ...messages) {
    await this.file.update((state = { sessions: {} }) => {
      const current = state.sessions?.[id];
      if (!current) return state;
      return { ...state, sessions: { ...state.sessions, [id]: { ...current, messages: [...current.messages, ...messages] } } };
    });
  }

  async checkpoint(id, { start, summary, expectedStart }) {
    await this.file.update((state) => {
      const session = state.sessions?.[id];
      if (!session || (session.contextStart ?? 0) !== expectedStart) {
        throw new Error('会话整理状态已变化，请重试。');
      }
      return { ...state, sessions: { ...state.sessions,
        [id]: { ...session, contextStart: start, contextSummary: summary } } };
    });
  }
}
