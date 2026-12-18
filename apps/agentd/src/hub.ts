import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentCapabilities,
  AgentKind,
  AgentLimits,
  Approval,
  ApprovalDecision,
  ChatAgent,
  ChatItem,
  ChatSettings,
  ChatSummary,
  ClientMessage,
  PrefsState,
  ProjectInfo,
  SendPayload,
  ServerMessage,
  UserItem,
} from '@mcc-agents/protocol';
import { Chat, type ChatSink } from './chat.ts';
import { CHAT_ROOT, isChatDir, newChatDir } from './chat-dirs.ts';
import { config } from './config.ts';
import { logger } from './log.ts';
import { isOwnChatFolder, removeChatFolder, removeUploads, uploadsOf } from './delete.ts';
import { promoteMessage, moveProjectMessage, chatLabel, continueNote, handoffFile, handoffMessage } from './handoff.ts';
import { IMPORTED_READ_ONLY } from './imported/format.ts';
import { store, type ChatMeta } from './store.ts';
import { TelegramBridge, escapeHtml } from './telegram.ts';
import { TgApprovals } from './tg-approvals.ts';
import { stripContinueNote, textWithFiles, withContinueNote } from './uploads.ts';
import { cleanupModel, getLocalVoiceReady, openrouterKey, refreshLocalVoiceReady, voiceModel } from './voice.ts';
import { CLEANUP_MODELS, VOICE_MODELS } from '@mcc-agents/protocol';

const log = logger('hub');

function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function requireProjectDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Выберите папку проекта');
  const dir = path.resolve(trimmed);
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    throw new Error(`папка проекта не найдена: ${dir}`);
  }
  if (!st.isDirectory()) throw new Error(`указанный путь не является папкой: ${dir}`);
  if (isChatDir(dir) || canonicalPath(dir) === canonicalPath(CHAT_ROOT)) {
    throw new Error('Выберите папку проекта, а не папку бесед');
  }
  return dir;
}

export interface Adapter {
  readonly agent: ChatAgent;
  /** Fast local check before creating a conversation folder or a handoff file. */
  unavailableReason?(): string | undefined;
  list(): Promise<ChatSummary[]>;
  load(chat: Chat): Promise<void>;
  prepare(cwd: string, settings: ChatSettings): Promise<string>;
  /** A browser connected (opened the UI): a chance to refresh stale data, e.g. limits. */
  clientConnected?(): void;
  /** Delete the CLI's own session for good (history on disk) by the CLI's own means; the chat is not running. */
  remove(chat: Chat): Promise<void>;
  /** Copy the dialogue into a new session (up to, not including, the user message `beforeItemId`); returns its native id. */
  fork(chat: Chat, title: string, beforeItemId?: string): Promise<string>;
  send(chat: Chat, message: SendPayload, uuid: string, isNew: boolean): Promise<void>;
  interrupt(chat: Chat): Promise<void>;
  decide(chat: Chat, d: ApprovalDecision): Promise<void>;
  applySettings(chat: Chat, s: ChatSettings): Promise<void>;
  stopTask(chat: Chat, taskId: string): Promise<void>;
  release(chat: Chat): Promise<void>;
  capabilities(cwd: string): Promise<AgentCapabilities>;
  isLive(chat: Chat): boolean;
  shutdown(): void;
}

export interface Client {
  id: number;
  send(msg: ServerMessage): void;
  subs: Set<string>;
  visible: string | null;
}

export class Hub implements ChatSink {
  /** The enabled CLIs' adapters, plus `imported` (always there: imported chats need no CLI). */
  adapters: Record<ChatAgent, Adapter> = Object.create(null);
  private chats = new Map<string, Chat>();
  private clients = new Set<Client>();
  private pendingSummary = new Set<string>();
  private summaryTimer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshSoon: NodeJS.Timeout | null = null;
  private lastNotify = new Map<string, number>();
  private listErrors: Partial<Record<ChatAgent, string>> = {};
  /** Deleted for good: a list fetched before the deletion must not bring them back. */
  private deleting = false;
  private deleted = new Set<string>();
  /** Prevent concurrent duplicate handoffs/moves for the same chat. */
  private handoffsInFlight = new Set<string>();
  /** Short-lived reqId → created chatId cache for idempotent retry after transient disconnect. */
  private recentHandoffs = new Map<string, { chatId: string; at: number }>();
  readonly tg = new TelegramBridge();
  readonly tga: TgApprovals;

  constructor() {
    this.tga = new TgApprovals(this.tg, {
      peek: (id) => this.chats.get(id),
      decideFrom: (chat, d) => this.adapters[chat.agent].decide(chat, d),
    });
  }

  /** Start the Telegram bridge (reads ~/secrets) and tidy messages left from a previous run. */
  startTelegram() {
    this.probeLocalVoice();
    if (!config.telegram) return;
    this.tg.reload();
    this.tga.markStale().catch(() => {});
  }

  private probeLocalVoice() {
    refreshLocalVoiceReady()
      .then((changed) => {
        if (changed) this.broadcast({ t: 'prefs', prefs: this.prefsState() });
      })
      .catch(() => {});
  }

  /** Called periodically: pick up a token added with secret-set without a restart, and refresh local voice status. */
  tick() {
    this.probeLocalVoice();
    if (!config.telegram) return;
    const before = this.tg.ready;
    this.tg.maybeReload();
    if (before !== this.tg.ready) this.broadcast({ t: 'prefs', prefs: this.prefsState() });
  }

  prefsState(): PrefsState {
    return {
      ...store.prefs(),
      voiceModel: voiceModel(),
      voiceCleanupModel: cleanupModel(),
      telegramReady: this.tg.ready,
      voiceReady: !!openrouterKey(),
      localVoiceReady: getLocalVoiceReady(),
    };
  }

  register(a: Adapter) {
    this.adapters[a.agent] = a;
  }

  peek(id: string): Chat | undefined {
    return this.chats.get(id);
  }

  /** A CLI agent that is enabled here (not `imported`): new chats, handoffs, model picks. */
  private isAgent(a: unknown): a is AgentKind {
    return config.agents.includes(a as AgentKind) && !!this.adapters[a as AgentKind];
  }

  /** The chat's history was read again (an import replaced): open views get a fresh page. */
  reloaded(chat: Chat) {
    for (const c of this.clients) {
      if (c.subs.has(chat.id)) c.send({ t: 'snapshot', chatId: chat.id, state: { ...chat.snapshot(true), summary: this.decorate(chat.summary) } });
    }
    for (const other of this.chats.values()) {
      if (other.loaded && store.meta(other.id).handoffFrom === chat.id) {
        this.attachImported(other)
          .then(() => this.reloaded(other))
          .catch(() => {});
      }
    }
  }

  /**
   * A chat that continues an imported dialogue shows that dialogue above its own history (view only, `imported: true`)
   * with a divider. Kept apart from the chat's items: the CLI never had them, forks and deletion don't see them.
   */
  private async attachImported(chat: Chat) {
    const from = store.meta(chat.id).handoffFrom;
    const src = from?.startsWith('imported:') ? this.chats.get(from) : undefined;
    if (!src) {
      if (chat.prefixSize) chat.setPrefix([]);
      return;
    }
    try {
      await this.ensureLoaded(src);
    } catch (e) {
      log.warn(`${chat.id}: imported history ${src.id} not loaded`, e);
      return;
    }
    const id = (x: string) => `imp:${x}`;
    const prefix: ChatItem[] = src.state.items.map((it) => ({ ...it, id: id(it.id), parentId: it.parentId ? id(it.parentId) : it.parentId, imported: true }));
    prefix.push({
      kind: 'notice',
      id: id('end'),
      ts: chat.summary.createdAt,
      level: 'info',
      imported: true,
      text: `Выше — переписка, импортированная из ${chatLabel(src.summary)}. Дальше — продолжение в ${chatLabel(chat.summary)}.`,
    });
    chat.setPrefix(prefix);
  }

  // ------------------------------------------------------------ chat list

  private decorate(s: ChatSummary): ChatSummary {
    const meta = store.meta(s.id);
    const out = { ...s };
    if (meta.title) out.title = meta.title;
    out.pinned = !!meta.pinned;
    out.archived = !!meta.archived;
    out.deleted = !!meta.deleted;
    out.taskStage = meta.taskStage ?? undefined;
    const project = store.project(s.cwd);
    out.projectArchived = !!project.archived;
    out.projectDeleted = !!project.deleted;
    out.mode = s.agent === 'imported' ? (s.mode ?? 'code') : isChatDir(out.cwd) ? 'chat' : 'code';
    if (meta.web && out.origin !== 'web') out.origin = 'web';
    if (meta.forkOf) out.forkOf = meta.forkOf;
    if (meta.rewoundFrom) out.rewoundFrom = meta.rewoundFrom;
    if (meta.hidden) out.hidden = true;
    if (meta.archived) out.archived = true;
    if (meta.notifyDone) out.notifyDone = true;
    if (meta.handoffFrom) out.handoffFrom = meta.handoffFrom;
    if (meta.handoffTo) out.handoffTo = meta.handoffTo;
    out.unread = meta.lastSeen !== undefined && out.updatedAt > meta.lastSeen + 3000 && out.status === 'idle';
    return out;
  }

  summaries(): ChatSummary[] {
    return [...this.chats.values()].map((c) => this.decorate(c.summary)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      for (const a of Object.values(this.adapters)) {
        let list: ChatSummary[];
        try {
          list = await a.list();
          delete this.listErrors[a.agent];
        } catch (e) {
          this.listErrors[a.agent] = (e as Error).message;
          log.warn(`list ${a.agent}`, e);
          continue;
        }
        const ids = new Set(list.map((s) => s.id));
        for (const s of list) {
          if (this.deleted.has(s.id)) continue;
          const chat = this.chats.get(s.id);
          if (!chat) {
            if (isOwnChatFolder(s.cwd) && store.meta(s.id).chatDir !== s.cwd) store.setMeta(s.id, { chatDir: s.cwd });
            this.chats.set(s.id, new Chat(s, this));
            this.summaryChanged(this.chats.get(s.id)!);
            continue;
          }
          const live = a.isLive(chat);
          const p: Partial<ChatSummary> = { title: s.title, cwd: s.cwd || chat.summary.cwd, model: s.model ?? chat.summary.model };
          // an imported chat: its file is the whole truth (a re-import may change the project, mode, dates)
          if (s.agent === 'imported') Object.assign(p, { cwd: s.cwd, mode: s.mode, imported: s.imported, updatedAt: s.updatedAt, createdAt: s.createdAt });
          if (s.updatedAt > chat.summary.updatedAt) p.updatedAt = s.updatedAt;
          if (!live) p.status = s.status;
          if (chat.summary.origin !== 'web') p.origin = s.origin;
          chat.setSummary(p);
        }
        // chats that vanished from disk (deleted) and are not live
        for (const [id, chat] of this.chats) {
          if (chat.agent === a.agent && !ids.has(id) && !a.isLive(chat) && Date.now() - chat.summary.createdAt > 120_000) {
            this.chats.delete(id);
            this.broadcast({ t: 'chatRemoved', chatId: id });
          }
        }
      }
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  scheduleRefresh() {
    if (this.refreshSoon) return;
    this.refreshSoon = setTimeout(() => {
      this.refreshSoon = null;
      this.refresh().catch(() => {});
    }, 1500);
  }

  projects(): ProjectInfo[] {
    const map = new Map<string, ProjectInfo>();
    const add = (p: string, at: number, count: number) => {
      if (store.project(p).deleted || store.project(p).archived) return;
      const cur = map.get(p);
      if (cur) {
        cur.lastActivity = Math.max(cur.lastActivity, at);
        cur.chatCount += count;
      } else map.set(p, { path: p, name: path.basename(p) || p, lastActivity: at, chatCount: count, isGit: false });
    };
    for (const root of config.projectRoots) {
      try {
        for (const d of fs.readdirSync(root, { withFileTypes: true })) {
          if (d.isDirectory() && !d.name.startsWith('.')) add(path.join(root, d.name), 0, 0);
        }
      } catch {}
    }
    // conversations (~/chat/…) are not projects
    for (const c of this.chats.values()) if (!store.meta(c.id).deleted && c.cwd && !isChatDir(c.cwd) && fs.existsSync(c.cwd)) add(c.cwd, c.summary.updatedAt, 1);
    map.delete(CHAT_ROOT);
    for (const p of map.values()) p.isGit = fs.existsSync(path.join(p.path, '.git'));
    return [...map.values()].sort((a, b) => b.lastActivity - a.lastActivity || a.name.localeCompare(b.name));
  }

  status() {
    let busy = 0;
    for (const c of this.chats.values()) {
      const s = c.summary.status;
      if (s === 'running' || s === 'waiting' || s === 'starting' || c.state.tasks.some((t) => t.status === 'running')) busy++;
    }
    return { agents: config.agents, defaultMode: config.defaultMode, listErrors: this.listErrors, chats: this.chats.size, clients: this.clients.size, busy };
  }

  // ------------------------------------------------------------ ChatSink

  toSubscribers(chat: Chat, msg: ServerMessage) {
    for (const c of this.clients) if (c.subs.has(chat.id)) c.send(msg);
  }

  summaryChanged(chat: Chat) {
    this.pendingSummary.add(chat.id);
    if (this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = null;
      const ids = [...this.pendingSummary];
      this.pendingSummary.clear();
      for (const id of ids) {
        const c = this.chats.get(id);
        if (c) this.broadcast({ t: 'chat', chat: this.decorate(c.summary) });
      }
    }, 150);
  }

  private visibleTo(chat: Chat) {
    for (const c of this.clients) if (c.visible === chat.id) return true;
    return false;
  }

  /**
   * No «Готово» in Telegram by default — only questions/approvals that wait for an answer (tg-approvals).
   * «Сообщить, когда закончит» (meta.notifyDone) asks for one message about the end of the turn; it switches off then.
   */
  turnFinished(chat: Chat, outcome: 'done' | 'error' | 'interrupted') {
    const asked = !!store.meta(chat.id).notifyDone;
    if (this.visibleTo(chat)) {
      store.setMeta(chat.id, { lastSeen: Date.now() + 5000 });
    } else if (asked && outcome !== 'interrupted') {
      this.notify(chat, outcome === 'done' ? '✅ Готово' : '⚠️ Ошибка', true);
    }
    if (asked && outcome !== 'interrupted') store.setMeta(chat.id, { notifyDone: undefined });
    this.summaryChanged(chat);
  }

  approvalAdded(chat: Chat, a: Approval) {
    // with the agents' bot: interactive message after the configured delay; without it — the old plain notice
    if (this.tga.active) this.tga.added(chat, a);
    else if (!this.visibleTo(chat)) this.notify(chat, `✋ Нужно подтверждение: ${a.title.slice(0, 120)}`);
  }

  approvalRemoved(chat: Chat, approvalId: string) {
    this.tga.removed(chat, approvalId);
  }

  private notify(chat: Chat, what: string, force = false) {
    const title = this.decorate(chat.summary).title;
    if (!config.notify) {
      // no external `notify` here (AGENTD_NOTIFY=0): an asked-for «Готово» goes through our own Telegram bot
      if (force && this.tg.ready) {
        log.info(`notify ${chat.id} via telegram: ${what}`);
        const url = `${config.publicUrl}/?chat=${encodeURIComponent(chat.id)}`;
        void this.tg.send(`${escapeHtml(what)}\n${chatLabel(chat.summary)} · ${escapeHtml(title.slice(0, 100))}`, [[{ text: 'Открыть чат', url }]]);
      }
      return;
    }
    const last = this.lastNotify.get(chat.id) ?? 0;
    if (!force && Date.now() - last < 20_000) return;
    this.lastNotify.set(chat.id, Date.now());
    log.info(`notify ${chat.id}: ${what}`);
    const text = `${what}\n${chatLabel(chat.summary)} · ${title.slice(0, 100)}\n${config.publicUrl}/?chat=${encodeURIComponent(chat.id)}`;
    try {
      const p = spawn(config.notifyBin, [text], { stdio: 'ignore' });
      p.on('error', (e) => log.warn('notify failed', e));
    } catch (e) {
      log.warn('notify failed', e);
    }
  }

  setLimits(l: AgentLimits) {
    store.setLimits(l);
    this.broadcast({ t: 'limits', limits: store.limits() });
  }

  // ------------------------------------------------------------ clients

  addClient(c: Client) {
    this.clients.add(c);
    for (const a of Object.values(this.adapters)) a.clientConnected?.();
    c.send({ t: 'hello', version: config.version, host: process.env.HOSTNAME ?? 'mcc', agents: config.agents, defaultMode: config.defaultMode });
    c.send({ t: 'chats', chats: this.summaries() });
    c.send({ t: 'limits', limits: store.limits() });
    c.send({ t: 'prefs', prefs: this.prefsState() });
    this.probeLocalVoice();
  }

  removeClient(c: Client) {
    this.clients.delete(c);
  }

  private broadcast(msg: ServerMessage) {
    for (const c of this.clients) c.send(msg);
  }

  async ensureLoaded(chat: Chat) {
    if (chat.loaded) return;
    if (!chat.loading) {
      chat.loading = this.adapters[chat.agent]
        .load(chat)
        .then(() => this.attachImported(chat))
        .then(() => {
          chat.loaded = true;
        })
        .finally(() => {
          chat.loading = null;
        });
    }
    await chat.loading;
  }

  private need(id: string): Chat {
    if (this.deleted.has(id)) throw new Error('Чат удаляется или уже удалён');
    const c = this.chats.get(id);
    if (!c) throw new Error('чат не найден');
    return c;
  }

  private userItem(id: string, m: SendPayload): UserItem {
    return {
      kind: 'user',
      id,
      ts: Date.now(),
      text: m.text,
      images: m.images?.length
        ? m.images.map((i) => ({ mediaType: i.mediaType, name: i.name, dataUrl: i.data.length < 600_000 ? `data:${i.mediaType};base64,${i.data}` : undefined }))
        : undefined,
      files: m.files?.length ? m.files : undefined,
    };
  }

  /** A new chat: prepare the CLI session, show it, send the first message. Returns the chat id and any send error. */
  private async startChat(
    client: Client,
    o: {
      reqId: string;
      agent: AgentKind;
      cwd: string;
      settings: ChatSettings;
      message: SendPayload;
      /** What the chat shows as the first message, when it differs from what the agent gets. */
      shown?: SendPayload;
      title?: string;
      meta?: Partial<ChatMeta>;
    },
  ): Promise<{ id: string; sendError?: Error }> {
    const adapter = this.adapters[o.agent];
    const settings: ChatSettings = { ...o.settings };
    const nativeId = await adapter.prepare(o.cwd, settings);
    const id = `${o.agent}:${nativeId}`;
    const now = Date.now();
    const firstLine = o.message.text.trim().split('\n')[0] || 'Новый чат';
    const customTitle = o.title?.trim().slice(0, 140) || undefined;
    const chat = new Chat(
      { id, agent: o.agent, nativeId, cwd: o.cwd, title: customTitle ?? firstLine.slice(0, 100), createdAt: now, updatedAt: now, status: 'starting', origin: 'web', model: settings.model },
      this,
    );
    chat.loaded = true;
    chat.state.settings = settings;
    this.chats.set(id, chat);
    store.setMeta(id, { web: true, settings, lastSeen: now, chatDir: isOwnChatFolder(o.cwd) ? o.cwd : undefined, ...(customTitle ? { title: customTitle } : {}), ...o.meta });
    store.setLastSettings(o.agent, settings);
    await this.attachImported(chat);
    client.subs.add(id);
    client.visible = id;
    this.summaryChanged(chat);
    client.send({ t: 'created', reqId: o.reqId, chatId: id });
    client.send({ t: 'snapshot', chatId: id, state: { ...chat.snapshot(), summary: this.decorate(chat.summary) } });
    const uuid = randomUUID();
    chat.upsert(this.userItem(uuid, o.shown ?? o.message));
    let sendError: Error | undefined;
    try {
      await adapter.send(chat, { ...o.message, text: textWithFiles(o.message), files: undefined }, uuid, true);
    } catch (e) {
      sendError = e as Error;
      chat.notice('error', sendError.message);
      chat.setStatus('error');
    }
    return { id, sendError };
  }

  async handle(client: Client, msg: ClientMessage) {
    if (msg.t === 'create' || msg.t === 'handoff' || msg.t === 'pick') {
      if (!this.isAgent(msg.agent)) throw new Error('неизвестный агент');
      const reason = this.adapters[msg.agent].unavailableReason?.();
      if (reason) throw new Error(reason);
    }
    switch (msg.t) {
      case 'ping':
        client.send({ t: 'pong' });
        return;
      case 'subscribe': {
        const chat = this.need(msg.chatId);
        client.subs.add(chat.id);
        try {
          await this.ensureLoaded(chat);
        } catch (e) {
          chat.state.error = `Не удалось загрузить историю: ${(e as Error).message}`;
        }
        if (client.subs.has(chat.id)) {
          const state = chat.snapshot(msg.paged, msg.fromId);
          client.send({ t: 'snapshot', chatId: chat.id, state: { ...state, summary: this.decorate(chat.summary) } });
        }
        return;
      }
      case 'history': {
        if (!client.subs.has(msg.chatId)) return;
        const chat = this.need(msg.chatId);
        if (chat.loading) await chat.loading.catch(() => {});
        if (!client.subs.has(chat.id)) return;
        const page = chat.historyBefore(msg.beforeId);
        if (page) client.send({ t: 'history', chatId: chat.id, beforeId: msg.beforeId, ...page });
        // A CLI reload can replace item ids. Never splice two different transcripts.
        else client.send({ t: 'snapshot', chatId: chat.id, state: { ...chat.snapshot(true), summary: this.decorate(chat.summary) } });
        return;
      }
      case 'unsubscribe':
        client.subs.delete(msg.chatId);
        return;
      case 'visible':
        client.visible = msg.chatId;
        if (msg.chatId && this.chats.has(msg.chatId)) this.seen(msg.chatId);
        return;
      case 'seen':
        this.seen(msg.chatId);
        return;
      case 'create': {
        if (msg.mode === 'chat') msg.cwd = newChatDir();
        else if (!msg.cwd || !fs.existsSync(msg.cwd)) throw new Error(`папка не найдена: ${msg.cwd}`);
        if (store.project(msg.cwd).deleted || store.project(msg.cwd).archived) store.setProject(msg.cwd, { deleted: false, archived: false });
        const title = typeof msg.title === 'string' ? msg.title.trim().slice(0, 140) || undefined : undefined;
        if (msg.taskStage !== undefined && msg.taskStage !== 'in-progress' && msg.taskStage !== 'done') {
          throw new Error('Неизвестный статус задачи');
        }
        const meta: Partial<ChatMeta> = {};
        if (msg.pinned) meta.pinned = true;
        if (msg.taskStage) meta.taskStage = msg.taskStage;
        await this.startChat(client, { reqId: msg.reqId, agent: msg.agent, cwd: msg.cwd, settings: msg.settings, message: msg.message, title, meta });
        return;
      }
      case 'handoff': {
        const now = Date.now();
        for (const [k, v] of this.recentHandoffs) if (now - v.at > 5 * 60_000) this.recentHandoffs.delete(k);
        const cached = msg.reqId ? this.recentHandoffs.get(msg.reqId) : undefined;
        if (cached && this.chats.has(cached.chatId)) {
          client.subs.add(cached.chatId);
          client.send({ t: 'created', reqId: msg.reqId, chatId: cached.chatId });
          return;
        }
        const src = this.need(msg.chatId);
        if (src.summary.status === 'running' || src.summary.status === 'starting' || src.summary.status === 'waiting')
          throw new Error('Агент ещё работает — дождитесь конца ответа или остановите его');
        if (src.state.tasks.some((t) => t.status === 'running'))
          throw new Error('В чате ещё идут фоновые задачи — дождитесь их завершения или остановите их');
        if (src.state.busyElsewhere)
          throw new Error('Сессия открыта в другом процессе — закройте его, прежде чем переносить чат');
        if (this.handoffsInFlight.has(src.id))
          throw new Error('Перенос этого чата уже выполняется — дождитесь завершения');
        this.handoffsInFlight.add(src.id);
        try {
          if (src.agent === 'imported' && (msg.message || !msg.cwd)) {
            await this.continueImported(client, src, msg);
            return;
          }
          const isImported = src.agent === 'imported';
          const fromTalk = !isImported && isChatDir(src.cwd);
          if (!msg.cwd && (!src.cwd || !fs.existsSync(src.cwd))) throw new Error(`папка чата не найдена: ${src.cwd}`);
          const cwd = msg.cwd ? requireProjectDir(msg.cwd) : src.cwd;
          const movingProject = !!msg.cwd && (isImported ? (src.summary.mode ?? 'code') === 'code' : !fromTalk);
          if (movingProject && src.cwd && canonicalPath(cwd) === canonicalPath(src.cwd)) {
            throw new Error('Чат уже находится в этом проекте — выберите другую папку');
          }
          // the history comes from disk (Claude .jsonl / Codex turns / agy session/load / imported json): the old agent's limits are not spent
          await this.ensureLoaded(src);
          const title = this.decorate(src.summary).title;
          const srcMeta = store.meta(src.id);
          const file = await handoffFile(src, title, cwd);
          const prevProject = msg.cwd ? { ...store.project(cwd) } : null;
          const unarchivedProject = !!msg.cwd && (!!prevProject?.deleted || !!prevProject?.archived);
          if (unarchivedProject) store.setProject(cwd, { deleted: false, archived: false });
          const nextMeta: Partial<ChatMeta> = {
            handoffFrom: src.id,
            ...(msg.cwd && srcMeta.pinned ? { pinned: true } : {}),
            ...(msg.cwd && srcMeta.taskStage ? { taskStage: srcMeta.taskStage } : {}),
          };
          const text = msg.cwd
            ? fromTalk && !isImported
              ? promoteMessage(src.agent, title, src.cwd, cwd, msg.note)
              : moveProjectMessage(src.summary, title, src.cwd, cwd, msg.note)
            : handoffMessage(src.agent as AgentKind, title, src.cwd, msg.note);
          log.info(`${movingProject ? 'move-project' : 'handoff'} ${src.id} → ${msg.agent} in ${cwd} (${src.state.items.length} items, ${file.size} B)`);
          let res: { id: string; sendError?: Error };
          try {
            res = await this.startChat(client, {
              reqId: msg.reqId,
              agent: msg.agent,
              cwd, // a conversation (~/chat/…) goes on in its own folder too, unless moved to a project
              settings: msg.settings,
              message: { text, files: [file] },
              title,
              meta: nextMeta,
            });
          } catch (e) {
            try {
              fs.rmSync(file.path, { force: true });
            } catch {}
            if (unarchivedProject && prevProject) store.setProject(cwd, prevProject);
            throw e;
          }
          if (!res.sendError) {
            if (movingProject) {
              store.setMeta(src.id, { handoffTo: res.id, archived: true, pinned: false, taskStage: null, notifyDone: undefined });
            } else {
              store.setMeta(src.id, { handoffTo: res.id });
            }
            if (msg.reqId) this.recentHandoffs.set(msg.reqId, { chatId: res.id, at: Date.now() });
          } else {
            this.chats
              .get(res.id)
              ?.notice('warn', 'Не удалось отправить историю новому агенту — исходный чат оставлен активным, его история не затронута.');
          }
          this.summaryChanged(src);
        } finally {
          this.handoffsInFlight.delete(src.id);
        }
        return;
      }
      case 'fork': {
        const src = this.need(msg.chatId);
        if (src.summary.status === 'running' || src.summary.status === 'starting' || src.summary.status === 'waiting')
          throw new Error('Агент ещё работает — дождитесь конца ответа или остановите его');
        const title = msg.title.trim().slice(0, 140) || src.summary.title;
        const nativeId = await this.adapters[src.agent].fork(src, title, msg.beforeItemId);
        const id = `${src.agent}:${nativeId}`;
        await this.refresh();
        if (!this.chats.has(id)) {
          // not listed yet (Codex may index a moment later): show it right away
          const now = Date.now();
          this.chats.set(id, new Chat({ ...src.summary, id, nativeId, title, createdAt: now, updatedAt: now, status: 'idle', origin: 'web' }, this));
        }
        const srcMeta = store.meta(src.id);
        store.setMeta(id, {
          web: true,
          title,
          settings: srcMeta.settings ?? src.state.settings,
          chatDir: srcMeta.chatDir,
          lastSeen: Date.now(),
          ...(msg.rewind ? { rewoundFrom: src.id } : { forkOf: src.id }),
        });
        if (msg.rewind) store.setMeta(src.id, { hidden: true });
        log.info(`${msg.rewind ? 'rewind' : 'fork'} ${src.id} → ${id}${msg.beforeItemId ? ` before ${msg.beforeItemId}` : ''}`);
        this.summaryChanged(this.chats.get(id)!);
        this.summaryChanged(src);
        client.send({ t: 'created', reqId: msg.reqId, chatId: id });
        return;
      }
      case 'unrewind': {
        const chat = this.need(msg.chatId);
        const orig = store.meta(chat.id).rewoundFrom;
        if (!orig || !this.chats.has(orig)) throw new Error('исходный чат не найден');
        store.setMeta(orig, { hidden: false });
        store.setMeta(chat.id, { hidden: true });
        log.info(`unrewind ${chat.id} → ${orig}`);
        this.summaryChanged(this.chats.get(orig)!);
        this.summaryChanged(chat);
        return;
      }
      case 'delete': {
        if (this.deleting) throw new Error('Дождитесь завершения удаления');
        if (msg.confirm !== this.decorate(this.need(msg.chatId).summary).title) throw new Error('Введите название чата для подтверждения');
        this.deleting = true;
        try {
          const chatIds = await this.deleteChat(msg.chatId);
          client.send({ t: 'deleted', reqId: msg.reqId, chatIds });
        } finally {
          this.deleting = false;
        }
        return;
      }
      case 'send': {
        const chat = this.need(msg.chatId);
        if (chat.agent === 'imported') throw new Error(IMPORTED_READ_ONLY);
        // writing to an archived chat brings it back to the list
        if (store.meta(chat.id).archived) {
          store.setMeta(chat.id, { archived: undefined });
          this.summaryChanged(chat);
        }
        await this.ensureLoaded(chat);
        const uuid = randomUUID();
        chat.upsert(this.userItem(uuid, msg.message));
        this.seen(chat.id);
        try {
          await this.adapters[chat.agent].send(chat, { ...msg.message, text: textWithFiles(msg.message), files: undefined }, uuid, false);
        } catch (e) {
          chat.notice('error', (e as Error).message);
          if (chat.summary.status === 'starting' || chat.summary.status === 'running') chat.setStatus('idle');
        }
        return;
      }
      case 'interrupt':
        await this.adapters[this.need(msg.chatId).agent].interrupt(this.need(msg.chatId));
        return;
      case 'decide': {
        const chat = this.need(msg.chatId);
        const a = chat.state.approvals.find((x) => x.id === msg.decision.approvalId);
        this.tga.record(chat.id, msg.decision, 'web', a);
        await this.adapters[chat.agent].decide(chat, msg.decision);
        return;
      }
      case 'pick': {
        const s: ChatSettings = { ...store.lastSettings(msg.agent) };
        if (msg.settings.model !== undefined) s.model = msg.settings.model || undefined;
        if (msg.settings.effort !== undefined) s.effort = msg.settings.effort || undefined;
        store.setLastSettings(msg.agent, s);
        return;
      }
      case 'prefs': {
        const p = msg.prefs;
        if (p.telegramDelaySec !== undefined) {
          const n = Math.round(Number(p.telegramDelaySec));
          if (!Number.isFinite(n) || n < 0 || n > 24 * 3600) throw new Error('неверная задержка');
          store.setPrefs({ telegramDelaySec: n });
        }
        if (p.voiceModel !== undefined) {
          if (!VOICE_MODELS.some((v) => v.id === p.voiceModel)) throw new Error('неизвестная модель распознавания');
          store.setPrefs({ voiceModel: p.voiceModel });
        }
        if (p.voiceAutoSend !== undefined) store.setPrefs({ voiceAutoSend: !!p.voiceAutoSend });
        if (p.voiceCleanup !== undefined) store.setPrefs({ voiceCleanup: !!p.voiceCleanup });
        if (p.voiceTranslate !== undefined) store.setPrefs({ voiceTranslate: !!p.voiceTranslate });
        if (p.voiceCleanupModel !== undefined) {
          if (!CLEANUP_MODELS.some((v) => v.id === p.voiceCleanupModel)) throw new Error('неизвестная модель для исправления текста');
          store.setPrefs({ voiceCleanupModel: p.voiceCleanupModel });
        }
        if (p.newChatPinned !== undefined) store.setPrefs({ newChatPinned: !!p.newChatPinned });
        if (p.newChatInProgress !== undefined) store.setPrefs({ newChatInProgress: !!p.newChatInProgress });
        this.broadcast({ t: 'prefs', prefs: this.prefsState() });
        return;
      }
      case 'settings': {
        const chat = this.need(msg.chatId);
        if (chat.agent === 'imported') throw new Error(IMPORTED_READ_ONLY);
        const next = { ...chat.state.settings, ...msg.settings };
        await this.adapters[chat.agent].applySettings(chat, msg.settings);
        chat.patch({ settings: next });
        store.setMeta(chat.id, { settings: next });
        store.setLastSettings(chat.agent, next);
        return;
      }
      case 'stopTask': {
        const chat = this.need(msg.chatId);
        await this.adapters[chat.agent].stopTask(chat, msg.taskId);
        return;
      }
      case 'meta': {
        const chat = this.need(msg.chatId);
        const patch: Partial<ChatMeta> = {};
        if (msg.taskStage !== undefined) {
          if (msg.taskStage !== null && msg.taskStage !== 'done' && msg.taskStage !== 'in-progress') throw new Error('Неизвестный статус задачи');
          patch.taskStage = msg.taskStage;
        }
        if (msg.pinned !== undefined) patch.pinned = msg.pinned;
        if (msg.title !== undefined) patch.title = msg.title.trim() || undefined;
        if (msg.notifyDone !== undefined) patch.notifyDone = msg.notifyDone || undefined;
        if (msg.archived !== undefined) {
          patch.archived = msg.archived || undefined;
          // an archived chat is out of the way: not pinned either
          if (msg.archived) patch.pinned = false;
        }
        store.setMeta(chat.id, patch);
        this.summaryChanged(chat);
        return;
      }
      case 'removeChat': {
        const chat = this.need(msg.chatId);
        if (msg.confirm !== this.decorate(chat.summary).title) throw new Error('Введите название чата для подтверждения');
        this.requireIdle([chat]);
        store.setMeta(chat.id, { deleted: true, pinned: false });
        this.summaryChanged(chat);
        return;
      }
      case 'projectMeta': {
        const chats = [...this.chats.values()].filter((chat) => chat.cwd === msg.cwd);
        if (!chats.length) throw new Error('Проект не найден');
        if (msg.confirm !== path.basename(msg.cwd)) throw new Error('Введите название папки проекта для подтверждения');
        if (!['archive', 'restore', 'delete'].includes(msg.action)) throw new Error('Неизвестное действие проекта');
        if (msg.action === 'delete') {
          this.requireIdle(chats);
          for (const chat of chats) store.setMeta(chat.id, { deleted: true, pinned: false });
        }
        store.setProject(msg.cwd, { archived: msg.action === 'archive', deleted: msg.action === 'delete' });
        for (const chat of chats) this.summaryChanged(chat);
        return;
      }
      case 'release': {
        const chat = this.need(msg.chatId);
        await this.adapters[chat.agent].release(chat);
        return;
      }
    }
  }

  private requireIdle(chats: Chat[]) {
    if (chats.some((chat) => this.busy(chat))) {
      throw new Error('Сначала завершите активные задачи');
    }
  }

  /**
   * Go on with an imported dialogue in a real agent: a new chat (in the picked project, or a fresh conversation folder)
   * whose first message is the user's own, with the whole history attached as a file and a hidden note on how to read it.
   * The imported chat stays as it was; it can be continued again, with any agent.
   */
  private async continueImported(client: Client, src: Chat, msg: Extract<ClientMessage, { t: 'handoff' }>) {
    const m = msg.message;
    if (!m || (!m.text.trim() && !m.files?.length && !m.images?.length)) throw new Error('Напишите сообщение — с него разговор и продолжится');
    const mode = src.summary.mode ?? 'code';
    let cwd: string;
    if (mode === 'code') {
      const want = msg.cwd || src.cwd;
      if (!want) throw new Error('Выберите проект, в котором продолжить');
      cwd = requireProjectDir(want);
    } else {
      cwd = newChatDir();
    }
    await this.ensureLoaded(src);
    const title = this.decorate(src.summary).title;
    const file = await handoffFile(src, title, mode === 'chat' ? '' : cwd);
    const prevProject = mode === 'code' ? { ...store.project(cwd) } : null;
    const unarchivedProject = mode === 'code' && (!!prevProject?.deleted || !!prevProject?.archived);
    if (unarchivedProject) store.setProject(cwd, { deleted: false, archived: false });
    log.info(`continue ${src.id} → ${msg.agent} in ${cwd} (${src.state.items.length} items, ${file.size} B)`);
    const shown: SendPayload = { ...m, text: stripContinueNote(m.text), files: [file, ...(m.files ?? [])] };
    let res: { id: string; sendError?: Error };
    try {
      res = await this.startChat(client, {
        reqId: msg.reqId,
        agent: msg.agent,
        cwd,
        settings: msg.settings,
        message: { ...shown, text: withContinueNote(continueNote(src.summary, title, cwd, mode), shown.text) },
        shown,
        title,
        meta: { handoffFrom: src.id },
      });
    } catch (e) {
      try {
        fs.rmSync(file.path, { force: true });
      } catch {}
      if (unarchivedProject && prevProject) store.setProject(cwd, prevProject);
      throw e;
    }
    if (!res.sendError) {
      store.setMeta(src.id, { handoffTo: res.id });
      if (msg.reqId) this.recentHandoffs.set(msg.reqId, { chatId: res.id, at: Date.now() });
    }
    this.summaryChanged(src);
  }

  private busy(c: Chat): boolean {
    const s = c.summary.status;
    return s === 'running' || s === 'starting' || s === 'waiting' || c.state.tasks.some((t) => t.status === 'running');
  }

  /**
   * Delete a chat for good: the CLI session (adapter.remove), our metadata, the uploads only it used and its conversation
   * folder (~/chat/…) when no other chat works there. Hidden rollback relatives (the original a rollback replaced, a rollback
   * that was undone) are the same dialogue and go too. Returns the ids deleted.
   */
  private async deleteChat(id: string): Promise<string[]> {
    const target = this.need(id);
    const meta = store.allMeta();
    const set = new Map<string, Chat>([[id, target]]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [cid, c] of this.chats) {
        if (set.has(cid) || !store.meta(cid).hidden) continue;
        const m = store.meta(cid);
        if ((m.rewoundFrom && set.has(m.rewoundFrom)) || [...set.keys()].some((k) => meta[k]?.rewoundFrom === cid)) {
          set.set(cid, c);
          grew = true;
        }
      }
    }
    this.requireIdle([...set.values()]);
    // Codex refuses to delete a thread its forks still reference: say which ones, before anything is deleted
    const forks = [...this.chats.values()].filter((c) => {
      if (set.has(c.id) || c.agent !== 'codex') return false;
      const m = store.meta(c.id);
      return (m.forkOf && set.get(m.forkOf)?.agent === 'codex') || (m.rewoundFrom && set.get(m.rewoundFrom)?.agent === 'codex');
    });
    if (forks.length)
      throw new Error(`Codex не даёт удалить чат, пока есть его ветки — сначала удалите их: ${forks.map((c) => `«${this.decorate(c.summary).title}»`).join(', ')}`);

    // uploads: this dialogue's, minus those its other branches (forks copy the history) still show
    const files = new Map<string, Set<string>>();
    for (const c of set.values()) {
      try {
        await this.ensureLoaded(c);
        files.set(c.id, uploadsOf(c));
      } catch (e) {
        log.warn(`delete ${c.id}: history not loaded, uploads kept`, e);
      }
    }
    const keep = new Set<string>();
    const family = new Set<string>(set.keys());
    for (let grew = true; grew; ) {
      grew = false;
      for (const cid of this.chats.keys()) {
        if (family.has(cid)) continue;
        const m = store.meta(cid);
        const linked = [m.forkOf, m.rewoundFrom].some((x) => x && family.has(x)) || [...family].some((k) => meta[k]?.forkOf === cid || meta[k]?.rewoundFrom === cid);
        if (linked) {
          family.add(cid);
          grew = true;
        }
      }
    }
    for (const cid of family) {
      const c = this.chats.get(cid);
      if (!c || set.has(cid)) continue;
      try {
        await this.ensureLoaded(c);
        for (const f of uploadsOf(c)) keep.add(f);
      } catch {
        for (const f of [...files.values()].flatMap((x) => [...x])) keep.add(f); // unknown: keep all
      }
    }

    // children first: a rollback / fork before the chat it came from (Codex needs that order)
    const left = new Map(set);
    const done: Chat[] = [];
    let failure: Error | null = null;
    while (left.size) {
      const next = [...left.values()].find((c) => ![...left.keys()].some((k) => k !== c.id && (meta[k]?.rewoundFrom === c.id || meta[k]?.forkOf === c.id))) ?? [...left.values()][0];
      left.delete(next.id);
      try {
        this.requireIdle([next]);
        this.deleted.add(next.id);
        await this.adapters[next.agent].remove(next);
        done.push(next);
      } catch (e) {
        this.deleted.delete(next.id);
        left.set(next.id, next);
        failure = new Error(`Не удалось удалить «${this.decorate(next.summary).title}»: ${(e as Error).message}`);
        break;
      }
    }
    // Older handoffs predate chatDir. Remember the absent partner's folder before forget() unlinks the pair.
    const disabled = (cid: string) => !this.adapters[cid.split(':', 1)[0] as ChatAgent];
    for (const c of done) {
      if (isOwnChatFolder(c.cwd)) {
        const m = store.meta(c.id);
        for (const other of [m.handoffFrom, m.handoffTo]) {
          if (other && disabled(other) && !meta[other]?.chatDir) store.setMeta(other, { chatDir: c.cwd });
        }
        for (const [cid, other] of Object.entries(meta)) {
          if (other.handoffFrom === c.id && disabled(cid) && !other.chatDir) store.setMeta(cid, { chatDir: c.cwd });
        }
      }
      this.chats.delete(c.id);
      store.forget(c.id);
      this.lastNotify.delete(c.id);
      this.pendingSummary.delete(c.id);
      for (const cl of this.clients) {
        cl.subs.delete(c.id);
        if (cl.visible === c.id) cl.visible = null;
      }
      this.broadcast({ t: 'chatRemoved', chatId: c.id });
    }
    // an imported chat is gone: the chats that continued it no longer show its dialogue above their own
    if (done.some((c) => c.agent === 'imported')) {
      for (const other of this.chats.values()) {
        if (other.loaded && other.prefixSize) this.attachImported(other).then(() => this.reloaded(other)).catch(() => {});
      }
    }
    for (const c of left.values()) for (const f of files.get(c.id) ?? []) keep.add(f);
    const gone = new Set<string>();
    for (const c of done) for (const f of files.get(c.id) ?? []) if (!keep.has(f)) gone.add(f);
    const nFiles = removeUploads(gone);
    // the conversation folder: only when no chat is left in it (a handoff goes on in the same folder) and every list is known
    const folders = new Set(done.filter((c) => this.decorate(c.summary).mode === 'chat').map((c) => c.cwd).filter(isOwnChatFolder));
    for (const dir of folders) {
      if (Object.entries(meta).some(([cid, m]) => m.chatDir === dir && disabled(cid))) {
        log.info(`delete: folder ${dir} kept — shared with a disabled agent`);
        continue;
      }
      const users = [...this.chats.values()].filter((c) => c.cwd && (path.resolve(c.cwd) === path.resolve(dir) || path.resolve(c.cwd).startsWith(path.resolve(dir) + path.sep)));
      if (users.length) {
        log.info(`delete: folder ${dir} kept — still used by ${users.map((c) => c.id).join(', ')}`);
        continue;
      }
      if (Object.keys(this.listErrors).length) {
        log.warn(`delete: folder ${dir} kept — chat lists incomplete (${Object.keys(this.listErrors).join(', ')})`);
        continue;
      }
      try {
        removeChatFolder(dir);
      } catch (e) {
        log.warn(`delete: folder ${dir}`, e);
      }
    }
    log.info(`deleted ${done.map((c) => c.id).join(', ') || '—'}; uploads ${nFiles}; folders ${[...folders].join(', ') || '—'}`);
    if (failure) throw failure;
    return done.map((c) => c.id);
  }

  private seen(id: string) {
    const chat = this.chats.get(id);
    if (!chat) return;
    const wasUnread = this.decorate(chat.summary).unread;
    store.setMeta(id, { lastSeen: Date.now() });
    if (wasUnread) this.summaryChanged(chat);
  }

  /** Free memory of chats nobody looks at; let idle Codex threads go. */
  sweep() {
    const now = Date.now();
    for (const chat of this.chats.values()) {
      if (!chat.loaded) continue;
      let watched = false;
      for (const c of this.clients) if (c.subs.has(chat.id)) watched = true;
      if (watched || now - chat.lastActivity < 10 * 60_000) continue;
      const a = this.adapters[chat.agent];
      // Codex only: closing an Antigravity session (session/close) also kills its background tasks (dev servers, long
      // commands) — seen in agy's log 2026-11-23 — so its sessions stay open
      if (chat.agent === 'codex' && a.isLive(chat) && chat.summary.status === 'idle') {
        a.release(chat).catch(() => {});
        continue;
      }
      if (!a.isLive(chat)) {
        chat.resetItems([]);
        chat.setPrefix([]);
        chat.loaded = false;
      }
    }
  }

  shutdown() {
    this.tg.stop();
    for (const a of Object.values(this.adapters)) a.shutdown();
  }
}
