'use client';

import { useSyncExternalStore } from 'react';
import { AGENTS, HISTORY_PAGE_SIZE } from '@mcc-agents/protocol';
import { checkAuth } from '@/lib/auth';
import { haptic, hapticTick } from '@/lib/native';
import type {
  AgentKind,
  AgentLimits,
  ApprovalDecision,
  ChatItem,
  ChatMode,
  ChatSettings,
  ChatSnapshot,
  ChatSummary,
  ClientMessage,
  Prefs,
  PrefsState,
  SendPayload,
  ServerMessage,
  TaskStage,
} from '@mcc-agents/protocol';

export type Route = { kind: 'chat'; chatId: string } | { kind: 'new'; cwd?: string; agent?: AgentKind; mode?: ChatMode; draft?: string } | { kind: 'home' };

/** Last mode the user was in ("Чат" / "Код"): used when the route itself doesn't say. */
function storedMode(fallback: ChatMode): ChatMode {
  const saved = localStorage.getItem('mode');
  return saved === 'chat' || saved === 'code' ? saved : fallback;
}

/** Mode of what is on screen: the open chat's own mode, or the one in the address. */
export function modeOf(s: { route: Route; chats: Record<string, ChatSummary>; mode: ChatMode }): ChatMode {
  if (s.route.kind === 'chat') return s.chats[s.route.chatId]?.mode ?? s.mode;
  if (s.route.kind === 'new' && s.route.mode) return s.route.mode;
  return s.mode;
}

export interface ChatViewState extends ChatSnapshot {
  loadingOlder?: boolean;
}

interface State {
  connected: boolean;
  everConnected: boolean;
  agents: AgentKind[];
  chats: Record<string, ChatSummary>;
  limits: AgentLimits[];
  states: Record<string, ChatViewState>;
  route: Route;
  prefs: PrefsState | null;
  /** Remembered mode; what is shown is modeOf(state). */
  mode: ChatMode;
}

type Listener = () => void;

function routeFromUrl(): Route {
  if (typeof window === 'undefined') return { kind: 'home' };
  const u = new URL(window.location.href);
  const chat = u.searchParams.get('chat');
  if (chat) return { kind: 'chat', chatId: chat };
  const mode = u.searchParams.get('mode');
  const m = mode === 'chat' || mode === 'code' ? mode : u.searchParams.has('cwd') ? 'code' : undefined;
  if (u.searchParams.has('new') || m)
    return { kind: 'new', cwd: u.searchParams.get('cwd') ?? undefined, agent: (u.searchParams.get('agent') as AgentKind) ?? undefined, mode: m, draft: u.searchParams.get('draft') ?? undefined };
  return { kind: 'home' };
}

function urlFor(r: Route): string {
  if (r.kind === 'chat') return `/?chat=${encodeURIComponent(r.chatId)}`;
  if (r.kind === 'new') {
    const p = new URLSearchParams({ new: '1' });
    if (r.draft) p.set('draft', r.draft);
    if (r.mode) p.set('mode', r.mode);
    if (r.cwd) p.set('cwd', r.cwd);
    if (r.agent) p.set('agent', r.agent);
    return `/?${p}`;
  }
  return '/';
}

class Store {
  state: State = { connected: false, everConnected: false, agents: AGENTS, chats: {}, limits: [], states: {}, route: { kind: 'home' }, prefs: null, mode: 'code' };
  private listeners = new Set<Listener>();
  private ws: WebSocket | null = null;
  private retry = 500;
  /** Last message from the server (pongs included): a socket that went quiet is dead, not idle. */
  private lastHeard = 0;
  private hiddenAt = 0;
  private pongCheck = 0;
  private retryTimer = 0;
  private subs = new Set<string>();
  private idx: Record<string, Map<string, number>> = {};
  private waitingCreate = new Map<string, (chatId: string | null, err?: string) => void>();
  private pendingDeltas = new Map<string, Map<string, string>>();
  private raf = 0;
  private started = false;
  private visibleChat: string | null = null;
  errorHandler: ((m: string) => void) | null = null;

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(p: Partial<State>) {
    this.state = { ...this.state, ...p };
    for (const l of this.listeners) l();
  }

  start() {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;
    this.set({ mode: storedMode('code') });
    this.applyRoute(routeFromUrl());
    window.addEventListener('popstate', () => this.applyRoute(routeFromUrl()));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.hiddenAt = Date.now();
      this.sendVisible();
      if (document.visibilityState === 'visible') this.wake();
    });
    window.addEventListener('focus', () => {
      this.sendVisible();
      if (document.visibilityState === 'visible') this.wake();
    });
    window.addEventListener('online', () => this.wake());
    this.connect();
  }

  // ------------------------------------------------------------ routing

  navigate(r: Route, opts: { replace?: boolean } = {}) {
    const url = urlFor(r);
    if (opts.replace) window.history.replaceState(null, '', url);
    else if (window.location.pathname + window.location.search !== url) window.history.pushState(null, '', url);
    this.applyRoute(r);
  }

  /** Open a panel address (`/?chat=…`, `/?new=1&…`) — commands from the Android app. */
  openUrl(path: string) {
    const u = new URL(path, window.location.origin);
    if (u.origin !== window.location.origin) return;
    const url = u.pathname + u.search;
    if (window.location.pathname + window.location.search !== url) window.history.pushState(null, '', url);
    this.applyRoute(routeFromUrl());
  }

  private applyRoute(r: Route) {
    const prev = this.state.route;
    if (prev.kind === 'chat' && (r.kind !== 'chat' || r.chatId !== prev.chatId)) this.unsubscribeChat(prev.chatId);
    this.set({ route: r });
    this.rememberMode();
    if (r.kind === 'chat') {
      this.subscribeChat(r.chatId);
      this.lastChat[this.state.chats[r.chatId]?.mode ?? this.state.mode] = r.chatId;
    }
    this.sendVisible();
  }

  private lastChat: Partial<Record<ChatMode, string>> = {};

  /** The open chat's mode became known (list arrived after the page opened on ?chat=…). */
  private syncOpenChatMode() {
    const r = this.state.route;
    if (r.kind !== 'chat') return;
    const m = this.state.chats[r.chatId]?.mode;
    if (!m) return;
    this.lastChat[m] = r.chatId;
    this.rememberMode();
  }

  private rememberMode() {
    const m = modeOf(this.state);
    if (m !== this.state.mode) {
      this.set({ mode: m });
      localStorage.setItem('mode', m);
    }
  }

  /** "Чат | Код" switch: back to the chat last open in that mode, or a new one. */
  switchMode(m: ChatMode) {
    localStorage.setItem('mode', m);
    this.set({ mode: m });
    const last = this.lastChat[m];
    if (last && this.state.chats[last]) this.navigate({ kind: 'chat', chatId: last });
    else this.navigate({ kind: 'new', mode: m });
  }

  private sendVisible() {
    const r = this.state.route;
    const v = r.kind === 'chat' && document.visibilityState === 'visible' ? r.chatId : null;
    this.visibleChat = v;
    this.send({ t: 'visible', chatId: v });
  }

  // ------------------------------------------------------------ socket

  private connect() {
    if (this.ws) return;
    clearTimeout(this.retryTimer); // wake() may get here before the scheduled retry: one socket, not two
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 500;
      this.lastHeard = Date.now();
      this.set({ connected: true, everConnected: true });
      for (const id of this.subs) this.raw({ t: 'subscribe', chatId: id, paged: true, fromId: this.state.states[id]?.items[0]?.id });
      this.sendVisible();
    };
    ws.onmessage = (e) => {
      this.lastHeard = Date.now();
      try {
        this.onMessage(JSON.parse(e.data));
      } catch (err) {
        console.error('bad message', err);
      }
    };
    ws.onclose = () => {
      clearInterval(ping);
      this.ws = null;
      this.set({ connected: false });
      this.failWaiting('Соединение с сервером прервано');
      if (this.retry >= 2000) checkAuth();
      this.retryTimer = window.setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 8000);
    };
    ws.onerror = () => ws.close();
    // keep the socket from idling out behind proxies; also detect dead links on mobile
    const ping = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || ws !== this.ws) return clearInterval(ping);
      // two pings without a pong: the link is gone even though the socket still says OPEN
      if (document.visibilityState === 'visible' && Date.now() - this.lastHeard > 45_000) return this.reconnect();
      this.raw({ t: 'ping' });
    }, 20_000);
  }

  /**
   * Back on screen / network changed. After sleep the socket often still says OPEN but is dead (the phone froze the
   * app, the server dropped it, the FIN never arrived) and only a TCP timeout — minutes — would tell. So: away for a
   * while → new socket right away; briefly → ping and reconnect unless the server answers quickly.
   */
  wake() {
    const ws = this.ws;
    if (!ws) return this.connect();
    if (ws.readyState !== WebSocket.OPEN) return;
    const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;
    if (away > 30_000) return this.reconnect();
    const sent = Date.now();
    this.raw({ t: 'ping' });
    clearTimeout(this.pongCheck);
    this.pongCheck = window.setTimeout(() => {
      if (this.ws === ws && this.lastHeard < sent) this.reconnect();
    }, 2500);
  }

  /** Reject any pending request-response calls when the socket drops (a new socket won't receive their replies). */
  private failWaiting(reason: string) {
    for (const [reqId, cb] of this.waitingCreate) {
      this.waitingCreate.delete(reqId);
      cb(null, reason);
    }
  }

  /** Drop the current socket without waiting for it to close and connect again (subscriptions are resent on open). */
  private reconnect() {
    const ws = this.ws;
    clearTimeout(this.pongCheck);
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {}
    }
    this.ws = null;
    this.failWaiting('Соединение с сервером прервано');
    this.retry = 500;
    this.connect();
  }

  private raw(m: ClientMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  send(m: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case 'hello': {
        const agents = m.agents?.length ? m.agents : AGENTS;
        const { route, everConnected } = this.state;
        const mode = everConnected ? this.state.mode : (route.kind === 'new' && route.mode) || storedMode(m.defaultMode ?? 'code');
        // A daemon restart can disable an agent while a browser still has its chat open.
        const states = Object.fromEntries(
          Object.entries(this.state.states).filter(([, s]) => s.summary.agent === 'imported' || agents.includes(s.summary.agent)),
        );
        this.set({ agents, mode, states, everConnected: true });
        return;
      }
      case 'chats': {
        const chats: Record<string, ChatSummary> = {};
        for (const c of m.chats) chats[c.id] = c;
        this.set({ chats, everConnected: true });
        this.syncOpenChatMode();
        return;
      }
      case 'chat': {
        const was = this.state.chats[m.chat.id]?.status;
        if (m.chat.id === this.visibleChat && was && was !== m.chat.status) {
          if (m.chat.status === 'waiting' || m.chat.status === 'error') haptic('warning');
          else if (m.chat.status === 'idle' && (was === 'running' || was === 'starting')) haptic('success');
        }
        this.set({ chats: { ...this.state.chats, [m.chat.id]: m.chat } });
        const st = this.state.states[m.chat.id];
        if (st) this.setChatState(m.chat.id, { ...st, summary: m.chat });
        if (this.state.route.kind === 'chat' && this.state.route.chatId === m.chat.id) {
          if (m.chat.deleted || m.chat.projectDeleted) this.navigate({ kind: 'new', mode: m.chat.mode });
          else this.syncOpenChatMode();
        }
        return;
      }
      case 'chatRemoved': {
        const gone = this.state.chats[m.chatId];
        const chats = { ...this.state.chats };
        delete chats[m.chatId];
        const states = { ...this.state.states };
        delete states[m.chatId];
        delete this.idx[m.chatId];
        this.subs.delete(m.chatId);
        this.set({ chats, states });
        // the open chat was deleted (here or on another device): to a new chat of the same mode
        if (this.state.route.kind === 'chat' && this.state.route.chatId === m.chatId) this.navigate({ kind: 'new', mode: gone?.mode ?? this.state.mode }, { replace: true });
        // its unsent draft too — after the composer has unmounted (it saves the draft then)
        setTimeout(() => {
          try {
            localStorage.removeItem(`draft:${m.chatId}`);
          } catch {}
        }, 1000);
        return;
      }
      case 'limits':
        this.set({ limits: m.limits });
        return;
      case 'prefs':
        this.set({ prefs: m.prefs });
        return;
      case 'snapshot': {
        if (!this.subs.has(m.chatId)) return;
        this.pendingDeltas.delete(m.chatId);
        this.replaceItems(m.chatId, m.state);
        return;
      }
      case 'history': {
        const st = this.state.states[m.chatId];
        if (!this.subs.has(m.chatId) || !st?.loadingOlder || !st.history || st.items[0]?.id !== m.beforeId) return;
        this.replaceItems(m.chatId, {
          ...st,
          items: [...m.items, ...st.items],
          history: { ...st.history, remaining: m.remaining },
          loadingOlder: false,
        });
        return;
      }
      case 'item':
        this.flushDeltas();
        this.applyItem(m.chatId, m.item, m.index);
        return;
      case 'delta': {
        // A page arriving before the next animation frame already includes this delta.
        if (!this.idx[m.chatId]?.has(m.itemId)) return;
        let per = this.pendingDeltas.get(m.chatId);
        if (!per) this.pendingDeltas.set(m.chatId, (per = new Map()));
        per.set(m.itemId, (per.get(m.itemId) ?? '') + m.text);
        if (m.chatId === this.visibleChat) {
          // only the answer text, not streaming command output
          const i = this.idx[m.chatId]?.get(m.itemId);
          if (i !== undefined && this.state.states[m.chatId]?.items[i]?.kind === 'assistant') hapticTick();
        }
        if (!this.raf) this.raf = requestAnimationFrame(() => this.flushDeltas());
        return;
      }
      case 'state': {
        const st = this.state.states[m.chatId];
        if (st) this.setChatState(m.chatId, { ...st, ...m.patch });
        return;
      }
      case 'created': {
        const cb = this.waitingCreate.get(m.reqId);
        this.waitingCreate.delete(m.reqId);
        cb?.(m.chatId);
        return;
      }
      case 'deleted': {
        const cb = this.waitingCreate.get(m.reqId);
        this.waitingCreate.delete(m.reqId);
        cb?.(m.chatIds[0] ?? '');
        return;
      }
      case 'error': {
        if (m.reqId && this.waitingCreate.has(m.reqId)) {
          this.waitingCreate.get(m.reqId)?.(null, m.message);
          this.waitingCreate.delete(m.reqId);
          return;
        }
        this.errorHandler?.(m.message);
        return;
      }
      default:
        return;
    }
  }

  private replaceItems(id: string, st: ChatViewState) {
    const map = new Map<string, number>();
    st.items.forEach((it, i) => map.set(it.id, i));
    this.idx[id] = map;
    this.setChatState(id, st);
  }

  private setChatState(id: string, st: ChatViewState) {
    this.set({ states: { ...this.state.states, [id]: st } });
  }

  private applyItem(chatId: string, item: ChatItem, index?: number) {
    const st = this.state.states[chatId];
    if (!st) return;
    // An older tool may finish in the background. Its page will carry the latest result.
    if (index !== undefined && index < (st.history?.remaining ?? 0)) return;
    const map = (this.idx[chatId] ??= new Map());
    const items = st.items.slice();
    const i = map.get(item.id);
    if (i === undefined) {
      map.set(item.id, items.length);
      items.push(item);
    } else items[i] = item;
    this.setChatState(chatId, { ...st, items });
  }

  private flushDeltas() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (!this.pendingDeltas.size) return;
    let states = this.state.states;
    for (const [chatId, per] of this.pendingDeltas) {
      const st = states[chatId];
      const map = this.idx[chatId];
      if (!st || !map) continue;
      const items = st.items.slice();
      for (const [itemId, text] of per) {
        const i = map.get(itemId);
        if (i === undefined) continue;
        const it = items[i];
        if (it.kind === 'assistant' || it.kind === 'thinking') items[i] = { ...it, text: it.text + text };
        else if (it.kind === 'tool') items[i] = { ...it, output: (it.output ?? '') + text };
      }
      states = { ...states, [chatId]: { ...st, items } };
    }
    this.pendingDeltas.clear();
    this.set({ states });
  }

  // ------------------------------------------------------------ actions

  subscribeChat(id: string) {
    this.subs.add(id);
    this.send({ t: 'subscribe', chatId: id, paged: true });
  }

  loadOlder(chatId: string) {
    const st = this.state.states[chatId];
    if (!this.subs.has(chatId) || !st?.history?.remaining || st.loadingOlder) return;
    if (this.send({ t: 'history', chatId, beforeId: st.items[0].id })) {
      this.setChatState(chatId, { ...st, loadingOlder: true });
    }
  }

  unsubscribeChat(id: string) {
    this.subs.delete(id);
    this.send({ t: 'unsubscribe', chatId: id });
    // Keep the first page for instant back-navigation, not a long scrollback.
    const st = this.state.states[id];
    if (st && (st.loadingOlder || st.items.length > HISTORY_PAGE_SIZE)) {
      const states = { ...this.state.states };
      delete states[id];
      delete this.idx[id];
      this.set({ states });
    }
  }

  create(
    agent: AgentKind,
    cwd: string,
    settings: ChatSettings,
    message: SendPayload,
    mode: ChatMode = 'code',
    opts?: { title?: string; pinned?: boolean; taskStage?: TaskStage },
  ): Promise<string> {
    const reqId = Math.random().toString(36).slice(2);
    const title = opts?.title?.trim() || undefined;
    return new Promise((resolve, reject) => {
      if (
        !this.send({
          t: 'create',
          reqId,
          agent,
          cwd,
          settings,
          message,
          mode,
          ...(title ? { title } : {}),
          ...(opts?.pinned ? { pinned: true } : {}),
          ...(opts?.taskStage ? { taskStage: opts.taskStage } : {}),
        })
      )
        return reject(new Error('Нет соединения с сервером'));
      const timer = setTimeout(() => {
        this.waitingCreate.delete(reqId);
        reject(new Error('Сервер не ответил'));
      }, 60_000);
      this.waitingCreate.set(reqId, (id, err) => {
        clearTimeout(timer);
        if (id) {
          this.subs.add(id);
          resolve(id);
        } else reject(new Error(err ?? 'Не удалось создать чат'));
      });
    });
  }

  /** Branch a chat (dialogue only). `rewind`: the branch replaces it in the list, the original can be brought back. */
  fork(chatId: string, title: string, beforeItemId?: string, rewind = false): Promise<string> {
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      if (!this.send({ t: 'fork', reqId, chatId, title, beforeItemId, rewind })) return reject(new Error('Нет соединения с сервером'));
      const timer = setTimeout(() => {
        this.waitingCreate.delete(reqId);
        reject(new Error('Сервер не ответил'));
      }, 60_000);
      this.waitingCreate.set(reqId, (id, err) => {
        clearTimeout(timer);
        if (id) resolve(id);
        else reject(new Error(err ?? 'Не удалось сделать ветку'));
      });
    });
  }

  /**
   * Continue `chatId` in another agent or move it to another project: a new chat whose first message carries the history as a file.
   * An imported chat: `go.message` — the user's next message, `go.cwd` — the project (code chats).
   */
  handoff(
    chatId: string,
    agent: AgentKind,
    settings: ChatSettings,
    note?: string,
    go?: { cwd?: string; message?: SendPayload; reqId?: string },
  ): Promise<string> {
    const reqId = go?.reqId || Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      if (!this.send({ t: 'handoff', reqId, chatId, agent, settings, note, cwd: go?.cwd, message: go?.message }))
        return reject(new Error('Нет соединения с сервером'));
      const timer = setTimeout(() => {
        this.waitingCreate.delete(reqId);
        reject(new Error('Сервер не ответил'));
      }, 120_000);
      this.waitingCreate.set(reqId, (id, err) => {
        clearTimeout(timer);
        if (id) {
          this.subs.add(id);
          resolve(id);
        } else reject(new Error(err ?? 'Не удалось выполнить перенос'));
      });
    });
  }

  /** Delete for good (CLI history, conversation folder, uploads). Resolves when the server has done it. */
  remove(chatId: string, confirm: string): Promise<void> {
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      if (!this.send({ t: 'delete', reqId, chatId, confirm })) return reject(new Error('Нет соединения с сервером'));
      const timer = setTimeout(() => {
        this.waitingCreate.delete(reqId);
        reject(new Error('Сервер не ответил'));
      }, 120_000);
      this.waitingCreate.set(reqId, (id, err) => {
        clearTimeout(timer);
        if (id !== null) resolve();
        else reject(new Error(err ?? 'Не удалось удалить чат'));
      });
    });
  }

  unrewind(chatId: string) {
    return this.send({ t: 'unrewind', chatId });
  }

  sendMessage(chatId: string, message: SendPayload) {
    return this.send({ t: 'send', chatId, message });
  }

  interrupt(chatId: string) {
    this.send({ t: 'interrupt', chatId });
  }

  decide(chatId: string, decision: ApprovalDecision) {
    // optimistic: hide the card right away
    const st = this.state.states[chatId];
    if (st) this.setChatState(chatId, { ...st, approvals: st.approvals.filter((a) => a.id !== decision.approvalId) });
    this.send({ t: 'decide', chatId, decision });
  }

  /** New-chat screens: a model / effort pick is this agent's last choice at once (survives switching agents, other devices). */
  pick(agent: AgentKind, settings: ChatSettings) {
    const p: ChatSettings = {};
    if ('model' in settings) p.model = settings.model ?? '';
    if ('effort' in settings) p.effort = settings.effort ?? '';
    if (!('model' in p) && !('effort' in p)) return;
    this.send({ t: 'pick', agent, settings: p });
  }

  setSettings(chatId: string, settings: ChatSettings) {
    // Wait for the server patch: CLI permission changes can be rejected.
    this.send({ t: 'settings', chatId, settings });
  }

  stopTask(chatId: string, taskId: string) {
    this.send({ t: 'stopTask', chatId, taskId });
  }

  setPrefs(p: Partial<Prefs>) {
    if (this.state.prefs) this.set({ prefs: { ...this.state.prefs, ...p } });
    this.send({ t: 'prefs', prefs: p });
  }

  meta(chatId: string, m: { pinned?: boolean; title?: string; archived?: boolean; taskStage?: 'in-progress' | 'done' | null; notifyDone?: boolean }) {
    this.send({ t: 'meta', chatId, ...m });
  }

  get visible() {
    return this.visibleChat;
  }
}

export const store = new Store();

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => sel(store.state),
    () => sel(store.state),
  );
}
