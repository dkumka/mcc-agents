import fs from 'node:fs';
import path from 'node:path';
import type { AgentLimits, ChatSettings, Prefs } from '@mcc-agents/protocol';
import { config } from './config.ts';
import { logger } from './log.ts';

const log = logger('store');

/** UI-only metadata. The CLIs' own session files stay the source of truth for history. */
export interface ChatMeta {
  pinned?: boolean;
  /** «Архив»: not in the main list; history and files untouched. */
  archived?: boolean;
  deleted?: boolean;
  taskStage?: 'in-progress' | 'done' | null;
  title?: string;
  lastSeen?: number;
  settings?: ChatSettings;
  /** Created from this UI (Codex threads don't carry our entrypoint reliably). */
  web?: boolean;
  forkOf?: string;
  rewoundFrom?: string;
  hidden?: boolean;
  /** One-shot «tell me in Telegram when it's done». */
  notifyDone?: boolean;
  /** «Продолжить в другом агенте»: continues that chat / was last continued in that chat. */
  handoffFrom?: string;
  handoffTo?: string;
  /** Shared conversation folder, retained even when this agent is disabled. */
  chatDir?: string;
}

interface StoreData {
  version: 1;
  meta: Record<string, ChatMeta>;
  projects: Record<string, { archived?: boolean; deleted?: boolean }>;
  limits: Record<string, AgentLimits>;
  /** model id → context window (learned from the CLI). */
  windows: Record<string, number>;
  /** Last settings used for a new chat, per agent. */
  lastSettings: Record<string, ChatSettings>;
  prefs: Prefs;
  tgOffset: number;
  /** Approval messages sent to Telegram: short key → where it points and what was sent. */
  tgMessages: Record<string, TgMessage>;
  autoModeMigrated?: boolean;
  localVoiceMigrated?: boolean;
  /** Deleted Antigravity conversations whose summary row agy acp may write back while it lives (see antigravity). */
  agyPurge?: string[];
}

export interface TgMessage {
  chatId: string;
  approvalId: string;
  messageId: number;
  html: string;
  sentAt: number;
}

const file = path.join(config.dataDir, 'state.json');
const DEFAULT_PREFS: Prefs = {
  telegramDelaySec: 60,
  voiceModel: 'local/gigaam-v4',
  voiceAutoSend: false,
  voiceCleanup: true,
  voiceCleanupModel: 'google/gemini-3.1-flash-lite',
  voiceTranslate: false,
  newChatPinned: true,
  newChatInProgress: true,
};
let data: StoreData = { version: 1, meta: {}, projects: {}, limits: {}, windows: {}, lastSettings: {}, prefs: { ...DEFAULT_PREFS }, tgOffset: 0, tgMessages: {} };
let timer: NodeJS.Timeout | null = null;

export function loadStore() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = { ...data, ...raw, prefs: { ...DEFAULT_PREFS, ...(raw.prefs ?? {}) } };
    migrateAutoMode();
    migrateLocalVoice();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('cannot read state', e);
  }
}

/**
 * 2026-11-27: local GigaAM-v4 became the default when OpenRouter is not configured.
 * Existing installs still pointing at MAI-Transcribe 2 without ~/secrets/openrouter.env switch once.
 */
function migrateLocalVoice() {
  if (data.localVoiceMigrated) return;
  const hasOr = fs.existsSync(path.join(config.home, 'secrets/openrouter.env'));
  if (!hasOr && data.prefs.voiceModel === 'microsoft/mai-transcribe-2') {
    data.prefs.voiceModel = 'local/gigaam-v4';
    log.info('local voice by default: switched voiceModel to local/gigaam-v4 (no openrouter.env)');
  }
  data.localVoiceMigrated = true;
  save();
}

/**
 * 2026-11-16: «Авто» became the default. Chats that got «Спрашивать» only because it used to be the default
 * (Claude `default`, Codex `untrusted`) switch to «Авто» / «Модель решает» once.
 */
function migrateAutoMode() {
  if (data.autoModeMigrated) return;
  let n = 0;
  for (const [id, m] of Object.entries(data.meta)) {
    const pm = m.settings?.permissionMode;
    const to = id.startsWith('claude:') && pm === 'default' ? 'auto' : id.startsWith('codex:') && pm === 'untrusted' ? 'on-request' : null;
    if (to && m.settings) {
      m.settings = { ...m.settings, permissionMode: to };
      n++;
    }
  }
  for (const [agent, s] of Object.entries(data.lastSettings ?? {})) {
    if (agent === 'claude' && s.permissionMode === 'default') s.permissionMode = 'auto';
    if (agent === 'codex' && s.permissionMode === 'untrusted') s.permissionMode = 'on-request';
  }
  data.autoModeMigrated = true;
  log.info(`auto mode by default: ${n} chat(s) switched from «Спрашивать»`);
  save();
}

function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log.error('cannot write state', e);
    }
  }, 500);
}

export function flushStore() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

export const store = {
  project(cwd: string) {
    return data.projects[cwd] ?? {};
  },
  setProject(cwd: string, patch: { archived?: boolean; deleted?: boolean }) {
    data.projects[cwd] = { ...data.projects[cwd], ...patch };
    save();
  },
  meta(id: string): ChatMeta {
    return data.meta[id] ?? {};
  },
  setMeta(id: string, patch: Partial<ChatMeta>) {
    data.meta[id] = { ...data.meta[id], ...patch };
    save();
  },
  /** A chat deleted for good: its metadata, links to it from other chats and its Telegram approval messages. */
  forget(id: string) {
    delete data.meta[id];
    for (const m of Object.values(data.meta)) {
      if (m.forkOf === id) delete m.forkOf;
      if (m.rewoundFrom === id) delete m.rewoundFrom;
      if (m.handoffFrom === id) delete m.handoffFrom;
      if (m.handoffTo === id) delete m.handoffTo;
    }
    for (const [k, t] of Object.entries(data.tgMessages ?? {})) if (t.chatId === id) delete data.tgMessages[k];
    save();
  },
  /** Every chat's metadata (for links between chats). */
  allMeta(): Record<string, ChatMeta> {
    return data.meta;
  },
  agyPurge(): string[] {
    return data.agyPurge ?? [];
  },
  setAgyPurge(ids: string[]) {
    data.agyPurge = ids.length ? ids : undefined;
    save();
  },
  limits(): AgentLimits[] {
    return Object.values(data.limits).filter((l) => config.agents.includes(l.agent));
  },
  setLimits(l: AgentLimits) {
    data.limits[l.agent] = l;
    save();
  },
  clearLimits(agent: string) {
    if (!data.limits[agent]) return;
    delete data.limits[agent];
    save();
  },
  window(model: string | undefined): number | undefined {
    return model ? data.windows[model] : undefined;
  },
  setWindow(model: string, n: number) {
    if (data.windows[model] === n) return;
    data.windows[model] = n;
    save();
  },
  lastSettings(agent: string): ChatSettings {
    return data.lastSettings[agent] ?? {};
  },
  setLastSettings(agent: string, s: ChatSettings) {
    data.lastSettings[agent] = s;
    save();
  },
  prefs(): Prefs {
    return data.prefs;
  },
  setPrefs(p: Partial<Prefs>) {
    data.prefs = { ...data.prefs, ...p };
    save();
  },
  tgOffset(): number {
    return data.tgOffset ?? 0;
  },
  setTgOffset(n: number) {
    data.tgOffset = n;
    save();
  },
  tgMessages(): Record<string, TgMessage> {
    return (data.tgMessages ??= {});
  },
  setTgMessage(key: string, m: TgMessage | null) {
    data.tgMessages ??= {};
    if (m) data.tgMessages[key] = m;
    else delete data.tgMessages[key];
    save();
  },
};
