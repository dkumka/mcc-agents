import { randomUUID } from 'node:crypto';
import type {
  AgentCapabilities,
  AgentKind,
  AgentLimits,
  Approval,
  ApprovalDecision,
  ChatItem,
  ChatSettings,
  ChatSummary,
  FileDiff,
  LimitWindow,
  ModelInfo,
  PermissionModeInfo,
  Question,
  SendPayload,
  SlashCommand,
  ToolCategory,
  ToolItem,
  ToolStatus,
} from '@mcc-agents/protocol';
import type { Adapter, Hub } from '../hub.ts';
import type { Chat } from '../chat.ts';
import { config } from '../config.ts';
import { logger } from '../log.ts';
import { store } from '../store.ts';
import { splitFiles } from '../uploads.ts';
import type { AcpServer } from './server.ts';
import { formatAskQuestionAnswers, isAskQuestionTool, parseAskQuestions, questionToolTitle } from '../antigravity/questions.ts';

export type Json = Record<string, any>;

export function textOf(c: Json | undefined): string {
  if (!c) return '';
  if (c.type === 'text') return String(c.text ?? '');
  if (c.type === 'resource_link') return `@${c.name ?? c.uri ?? ''}`;
  if (c.type === 'resource') return c.resource?.uri ? `@${c.resource.uri}` : '';
  return '';
}

function categoryOf(tc: Json, diffs: FileDiff[]): ToolCategory {
  if (isAskQuestionTool(tc)) return 'question';
  switch (tc.kind) {
    case 'execute':
      return 'bash';
    case 'edit':
      return diffs.length && diffs.every((d) => d.kind === 'add') ? 'write' : 'edit';
    case 'delete':
    case 'move':
      return 'edit';
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    case 'fetch':
      return 'web';
    case 'switch_mode':
      return 'plan';
  }
  const name = String(tc.name ?? '');
  if (/browser|search_web|read_url|webfetch|websearch/i.test(name)) return 'web';
  if (/subagent|invoke_agent|teamwork|swarm|^task$/i.test(name)) return 'task';
  if (/todo/i.test(name)) return 'todo';
  if (/^mcp/i.test(name)) return 'mcp';
  return 'other';
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/**
 * Merged ACP tool call (tool_call + its tool_call_updates) → ToolItem. Covers both CLIs:
 * agy — `rawInput.CommandLine`, `rawOutput.exit_code`, output with a «Created At … Command output:» header, diffs in content;
 * OpenCode — `rawInput.command`, `rawOutput.metadata.exit`, plain output, edits described by rawInput (path + content /
 * oldString + newString) without a diff block.
 */
export function toolItem(tc: Json, extra: { denied?: boolean; ts?: number; durationMs?: number | null; pendingQuestion?: boolean }): ToolItem {
  const raw: Json = tc.rawInput ?? tc.args ?? {};
  const diffs: FileDiff[] = [];
  const texts: string[] = [];
  for (const c of (tc.content ?? []) as Json[]) {
    if (c.type === 'diff') {
      const path = String(c.path ?? '');
      if (c.oldText === null || c.oldText === undefined) diffs.push({ path, kind: 'add', newText: String(c.newText ?? '') });
      else diffs.push({ path, kind: 'update', oldText: String(c.oldText), newText: String(c.newText ?? '') });
    } else if (c.type === 'content') {
      const t = textOf(c.content);
      if (t) texts.push(t);
    }
  }
  const filePath = str(raw.path) ?? str(raw.filePath) ?? str(raw.file_path) ?? (tc.locations?.[0]?.path as string | undefined);
  if (!diffs.length && tc.kind === 'edit' && filePath) {
    const oldS = str(raw.oldString) ?? str(raw.old_string);
    const newS = str(raw.newString) ?? str(raw.new_string);
    if (oldS !== undefined && newS !== undefined) diffs.push({ path: filePath, kind: 'update', oldText: oldS, newText: newS });
    else if (str(raw.content) !== undefined) diffs.push({ path: filePath, kind: 'add', newText: String(raw.content) });
  }
  let output = texts.join('\n') || (typeof tc.rawOutput?.output === 'string' ? tc.rawOutput.output : '');
  output = output.replace(/\r\n/g, '\n');
  const exitRaw = tc.rawOutput?.exit_code ?? tc.rawOutput?.metadata?.exit;
  const exitCode = typeof exitRaw === 'number' ? exitRaw : undefined;
  if (tc.kind === 'execute') {
    // agy: «Created At … Completed At … Command exited with code N. Command output:» — keep just the output
    const i = output.indexOf('Command output:\n');
    if (i >= 0) output = output.slice(i + 'Command output:\n'.length);
  }
  const category = categoryOf(tc, diffs);
  const qs = category === 'question' ? parseAskQuestions(raw) : [];
  const title =
    category === 'question'
      ? qs.length
        ? questionToolTitle(qs)
        : 'Вопрос'
      : tc.kind === 'execute'
        ? String(raw.CommandLine ?? raw.command ?? tc.title ?? '')
        : (category === 'edit' || category === 'write' || category === 'read') && filePath
          ? filePath
          : String(tc.title ?? tc.name ?? 'Инструмент');
  let status: ToolStatus;
  switch (tc.status) {
    case 'pending':
      status = 'pending';
      break;
    case 'in_progress':
      status = extra.pendingQuestion ? 'pending' : 'running';
      break;
    case 'failed':
      status = extra.denied ? 'denied' : 'error';
      break;
    case 'completed':
      status = exitCode ? 'error' : 'done';
      break;
    default:
      status = extra.pendingQuestion ? 'pending' : 'running';
  }
  const summary = str(raw.toolSummary) ?? str(raw.description);
  return {
    kind: 'tool',
    id: String(tc.toolCallId),
    ts: extra.ts,
    tool: String(tc.name ?? tc.kind ?? 'tool'),
    category,
    title,
    subtitle: summary && summary !== title ? summary : undefined,
    input: raw,
    output: output || undefined,
    exitCode,
    diffs: diffs.length ? diffs : undefined,
    durationMs: extra.durationMs,
    status,
  };
}

export interface Sess {
  /** session/prompt requests in flight (agy: a prompt sent mid-turn steers it, the earlier one returns at once). */
  inflight: number;
  lastStop?: string;
  lastError?: string;
  lastEventAt: number;
  /** history replay of session/load: items go in silently. */
  replay: boolean;
  /** the text item being streamed into (consecutive chunks of one kind join). */
  cur?: { kind: 'assistant' | 'thinking' | 'user'; id: string; raw?: string };
  tools: Map<string, Json>;
  toolStart: Map<string, number>;
  denied: Set<string>;
  /** last time content arrived between turns (the agent woke up by itself). */
  wokeAt?: number;
  /** closes the streamed text of such a wake-up once the session is quiet (no prompt will end it). */
  quietTimer?: NodeJS.Timeout;
  /** what the session runs now (to skip redundant set_* requests) — the subclass decides what goes here. */
  modelId?: string;
  effort?: string;
  mode?: string;
}

interface PendingReq {
  rpcId: number | string;
  sid: string;
  toolCallId?: string;
  options: { optionId: string; name: string; kind: string }[];
  /** `elicitation/create` (a form: OpenCode's questions): answered with {action, content}, not a permission outcome. */
  form?: FormField[];
}

/** One field of an ACP form elicitation, shown as one question. */
interface FormField {
  key: string;
  question: string;
  type: string;
  multi: boolean;
  options: { label: string; value: unknown }[];
  /** `<key>_custom`: OpenCode's «own answer» companion field. */
  customKey?: string;
}

/** requestedSchema (flat JSON Schema object, MCP elicitation style) → fields; null if something can't be shown. */
function formFields(schema: Json): FormField[] | null {
  const props: Json = schema?.properties ?? {};
  const keys = Object.keys(props);
  const fields: FormField[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const pr: Json = props[key] ?? {};
    if (key.endsWith('_custom') && keys.includes(key.slice(0, -7))) continue;
    const multi = pr.type === 'array';
    const opts: Json[] = multi ? (pr.items?.anyOf ?? pr.items?.oneOf ?? (pr.items?.enum ?? []).map((v: unknown) => ({ const: v }))) : (pr.oneOf ?? pr.anyOf ?? (pr.enum ?? []).map((v: unknown) => ({ const: v })));
    let options = opts.map((o) => ({ label: String(o.title ?? o.const), value: o.const }));
    if (pr.type === 'boolean') options = [{ label: 'Да', value: true }, { label: 'Нет', value: false }];
    if (!['string', 'array', 'boolean', 'number', 'integer'].includes(pr.type)) return null;
    let question = String(pr.description ?? pr.title ?? key);
    if (seen.has(question)) question = `${question} (${key})`;
    seen.add(question);
    fields.push({ key, question, type: pr.type, multi, options, customKey: props[`${key}_custom`] ? `${key}_custom` : undefined });
  }
  return fields.length ? fields : null;
}

/** The web UI's answer (labels joined with «, », plus free text) → form content (unmatched answers are left out). */
function formContent(fields: FormField[], answers: Record<string, string> | undefined): Json {
  const out: Json = {};
  for (const f of fields) {
    let ans = (answers?.[f.question] ?? '').trim();
    if (!ans) continue;
    const exact = f.options.find((o) => o.label === ans);
    if (exact && !f.multi) {
      out[f.key] = exact.value;
      continue;
    }
    if (f.multi) {
      const picked: unknown[] = [];
      // labels may contain «, » themselves: match whole labels, longest first; what is left is free text
      let rest = `, ${ans}, `;
      for (const o of [...f.options].sort((a, b) => b.label.length - a.label.length)) {
        const needle = `, ${o.label}, `;
        const at = rest.indexOf(needle);
        if (at < 0) continue;
        picked.push(o.value);
        rest = rest.slice(0, at) + ', ' + rest.slice(at + needle.length);
      }
      ans = rest.replace(/^[\s,]+|[\s,]+$/g, '');
      if (picked.length) out[f.key] = picked;
      if (ans && f.customKey) out[f.customKey] = ans;
      continue;
    }
    if (f.type === 'number' || f.type === 'integer') {
      const v = Number(ans.replace(',', '.'));
      if (Number.isFinite(v)) out[f.key] = f.type === 'integer' ? Math.round(v) : v;
    } else if (f.type === 'string' && !f.options.length) out[f.key] = ans;
    else if (f.customKey) out[f.customKey] = ans;
    else {
      const loose = f.options.find((o) => o.label.toLowerCase() === ans.toLowerCase());
      if (loose) out[f.key] = loose.value;
    }
  }
  return out;
}

interface PendingQuestion {
  sid: string;
  toolCallId: string;
  questions: Question[];
}

/**
 * A CLI behind its official ACP server (agy, OpenCode): sessions, history (replay of session/load), streaming, tool cards,
 * permissions, stop, messages mid-turn, limits refresh. Subclasses give the agent's own parts: models / modes / settings,
 * steering, fork, limits, capabilities.
 */
export abstract class AcpAdapter implements Adapter {
  abstract readonly agent: AgentKind;
  /** «Antigravity», «OpenCode» — for errors. */
  protected abstract readonly label: string;
  protected readonly sessionMeta?: Json;
  abstract readonly acp: AcpServer;
  protected hub: Hub;
  protected log: ReturnType<typeof logger>;
  protected sessions = new Map<string, Sess>();
  protected loaded = new Set<string>();
  private pending = new Map<string, PendingReq>();
  private pendingQuestions = new Map<string, PendingQuestion>();
  protected models: ModelInfo[] = [];
  protected modes: PermissionModeInfo[] = [];
  protected commands: SlashCommand[] = [];
  /** Plan / tier shown with the limits («Google AI Pro», «OpenCode Go»). */
  protected tier?: string;
  /** session/cancel also kills the session's background commands (agy: yes, seen in its log; OpenCode: no). */
  protected cancelKillsBackground = false;
  /** Background tasks the agent was asked to stop: when they end, they are «остановлена», not «завершена». */
  protected stopAsked = new Set<string>();
  protected capsCache: { at: number; caps: AgentCapabilities } | null = null;

  constructor(hub: Hub, logName: string) {
    this.hub = hub;
    this.log = logger(logName);
  }

  /** Call from the subclass constructor once `acp` exists. */
  protected wire() {
    // limits at start, if none or older than an hour (no point earlier: the list refresh starts the CLI anyway)
    setTimeout(() => {
      if (this.usageStale()) this.refreshUsage();
    }, 20_000).unref();
    this.acp.on('notification', (m: string, p: Json) => {
      try {
        if (m === 'session/update') this.onUpdate(String(p.sessionId), p.update ?? {});
      } catch (e) {
        this.log.error(`notification ${m}`, e);
      }
    });
    this.acp.on('request', (id: number | string, m: string, p: Json) => {
      try {
        this.onRequest(id, m, p);
      } catch (e) {
        this.log.error(`request ${m}`, e);
        this.acp.respondError(id, (e as Error).message, -32603);
      }
    });
    this.acp.on('exit', () => {
      for (const sid of this.loaded) {
        const chat = this.hub.peek(`${this.agent}:${sid}`);
        if (!chat) continue;
        chat.settleRunningTools('interrupted');
        this.endBackground(chat, 'stopped');
        chat.patch({ live: false, approvals: [] });
        chat.loaded = false;
      }
      this.loaded.clear();
      this.pending.clear();
      this.pendingQuestions.clear();
    });
  }

  // ------------------------------------------------------------ agent specifics

  /** Models / modes / current settings from a session/new or session/load (or fork) result. */
  protected abstract absorbSession(sid: string, st: Sess, r: Json): void;
  /** The session's current settings as the UI's ChatSettings. */
  protected abstract settingsOf(st: Sess): ChatSettings;
  /** Send what differs between the session (st) and `s`. */
  protected abstract applyTo(sid: string, st: Sess, s: ChatSettings): Promise<void>;
  /** A config_option_update from the agent (model / effort / mode changed). */
  protected abstract onConfigUpdate(chat: Chat, st: Sess, opts: Json[]): void;
  /** Mode for a chat whose mode was never chosen here (the agent's «Авто»), or undefined to keep the session's. */
  protected abstract autoMode(): string | undefined;
  /** Limits windows now (null: nothing to show, e.g. no key). */
  protected abstract fetchUsage(): Promise<LimitWindow[] | null>;
  abstract capabilities(cwd: string): Promise<AgentCapabilities>;

  /**
   * A message while a turn runs. Default (agy): one more session/prompt joins the turn and the earlier prompt returns at
   * once. Return true when the message was delivered some other way (OpenCode: `_session/steering`).
   */
  protected async steer(_chat: Chat, _blocks: Json[]): Promise<boolean> {
    return false;
  }

  async fork(_chat: Chat, _title: string, _beforeItemId?: string): Promise<string> {
    throw new Error(`${this.label} пока не умеет форки и откаты из веба`);
  }

  // ------------------------------------------------------------ basics

  shutdown() {
    this.acp.stop();
  }

  isLive(chat: Chat) {
    return this.loaded.has(chat.nativeId);
  }

  protected sess(sid: string): Sess {
    let s = this.sessions.get(sid);
    if (!s) {
      s = { inflight: 0, lastEventAt: Date.now(), replay: false, tools: new Map(), toolStart: new Map(), denied: new Set() };
      this.sessions.set(sid, s);
    }
    return s;
  }

  async list(): Promise<ChatSummary[]> {
    const out: ChatSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r: Json = await this.acp.request('session/list', cursor ? { cursor } : {}, 30_000);
      for (const s of (r?.sessions ?? []) as Json[]) {
        const at = Date.parse(s.updatedAt ?? '') || 0;
        out.push({
          id: `${this.agent}:${s.sessionId}`,
          agent: this.agent,
          nativeId: String(s.sessionId),
          cwd: String(s.cwd ?? ''),
          title: String(s.title || 'Без названия').replace(/\s+/g, ' ').slice(0, 140),
          createdAt: at,
          updatedAt: at,
          status: 'idle',
          origin: 'terminal',
        });
      }
      cursor = r?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return out;
  }

  // ------------------------------------------------------------ open / history

  async load(chat: Chat) {
    const sid = chat.nativeId;
    const st = this.sess(sid);
    for (const [id, pq] of this.pendingQuestions) if (pq.sid === sid) this.pendingQuestions.delete(id);
    st.replay = true;
    st.cur = undefined;
    st.tools.clear();
    st.toolStart.clear();
    chat.resetItems([]);
    chat.state.approvals = [];
    let r: Json;
    try {
      r = await this.acp.request('session/load', { sessionId: sid, cwd: chat.cwd || config.home, mcpServers: [], _meta: this.sessionMeta }, 180_000);
      // the replay may go on after the answer (seen 2026-11-23: the last answer came ~0.3 s later, became a «live» item
      // stuck in «пишет…» and lifted the chat as unread) — stay in replay until the session has been quiet for a moment
      const until = Date.now() + 5000;
      while (Date.now() - st.lastEventAt < 600 && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
    } finally {
      this.closeText(chat, st);
      st.replay = false;
    }
    this.absorbSession(sid, st, r);
    this.capsCache = null;
    this.loaded.add(sid);
    // tools the history left open (the turn was cut off) are not running now; an unanswered trailing ask_question
    // restores its interactive form (without triggering Telegram or marking the server busy)
    if (!st.inflight) {
      let lastUserIdx = -1;
      for (let i = chat.state.items.length - 1; i >= 0; i--) {
        if (chat.state.items[i].kind === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      let trailingAsk: { item: ToolItem; questions: Question[] } | null = null;
      for (let i = lastUserIdx + 1; i < chat.state.items.length; i++) {
        const it = chat.state.items[i];
        if (this.agent === 'antigravity' && it.kind === 'tool' && it.category === 'question') {
          const qs = parseAskQuestions(it.input);
          if (qs.length) trailingAsk = { item: it, questions: qs };
        }
      }
      for (const it of chat.state.items) {
        if (it.kind !== 'tool') continue;
        if (it.category === 'question') {
          if (trailingAsk && it.id === trailingAsk.item.id) {
            if (it.status !== 'pending') chat.upsert({ ...it, status: 'pending' }, { silent: true });
            const aid = `q:${it.id}`;
            this.pendingQuestions.set(aid, { sid, toolCallId: it.id, questions: trailingAsk.questions });
            chat.state.approvals = [this.questionApproval(aid, it.id, trailingAsk.questions)];
          } else if (it.status === 'running' || it.status === 'pending') {
            chat.upsert({ ...it, status: 'done' }, { silent: true });
          }
        } else if (it.status === 'running' || it.status === 'pending') {
          chat.upsert({ ...it, status: 'interrupted' }, { silent: true });
        }
      }
    }
    const meta = store.meta(chat.id);
    const cur = this.settingsOf(st);
    // mode not chosen here: the agent's «Авто» (as Claude / Codex), else what the session has
    chat.state.settings = {
      model: meta.settings?.model ?? cur.model,
      effort: meta.settings?.effort ?? cur.effort,
      permissionMode: meta.settings?.permissionMode ?? this.autoMode() ?? cur.permissionMode,
    };
    if (meta.settings || chat.state.settings.permissionMode !== cur.permissionMode)
      await this.applyTo(sid, st, chat.state.settings).catch((e) => this.log.warn(`apply settings ${sid}`, e));
    chat.state.live = true;
    chat.state.summary.status = st.inflight ? 'running' : 'idle';
  }

  // ------------------------------------------------------------ actions

  async prepare(cwd: string, settings: ChatSettings): Promise<string> {
    const r: Json = await this.acp.request('session/new', { cwd, mcpServers: [], _meta: this.sessionMeta }, 120_000);
    const sid = r?.sessionId;
    if (!sid) throw new Error(`${this.label} не создал сессию`);
    const st = this.sess(String(sid));
    this.absorbSession(String(sid), st, r);
    this.capsCache = null;
    this.loaded.add(String(sid));
    await this.applyTo(String(sid), st, settings);
    return String(sid);
  }

  protected blocks(p: SendPayload): Json[] {
    const out: Json[] = [];
    if (p.text) out.push({ type: 'text', text: p.text });
    for (const img of p.images ?? []) out.push({ type: 'image', mimeType: img.mediaType, data: img.data });
    return out;
  }

  /** One session/prompt; the turn ends when the last prompt in flight returns. */
  protected prompt(chat: Chat, blocks: Json[]) {
    const sid = chat.nativeId;
    const st = this.sess(sid);
    st.inflight++;
    st.lastEventAt = Date.now();
    chat.setStatus('running');
    this.acp
      .request('session/prompt', { sessionId: sid, prompt: blocks }, 0)
      .then((r: Json) => {
        st.lastStop = String(r?.stopReason ?? 'end_turn');
        st.lastError = undefined;
      })
      .catch((e: Error) => {
        st.lastStop = 'error';
        st.lastError = e.message;
      })
      .finally(() => {
        st.inflight = Math.max(0, st.inflight - 1);
        if (!st.inflight) this.finishTurn(chat, st);
      });
  }

  private questionApproval(id: string, toolCallId: string, questions: Question[]): Approval {
    return {
      id,
      kind: 'question',
      tool: 'ask_question',
      title: questions.length > 1 ? 'Antigravity задаёт вопросы' : 'Antigravity задаёт вопрос',
      questions,
      toolItemId: toolCallId,
      createdAt: Date.now(),
    };
  }

  private hasPendingQuestion(sid: string): boolean {
    for (const pq of this.pendingQuestions.values()) if (pq.sid === sid) return true;
    return false;
  }

  private clearPendingQuestions(chat: Chat, sid: string, toolStatus?: 'done' | 'interrupted' | 'denied', idleIfQuiet = false) {
    for (const [id, pq] of this.pendingQuestions) {
      if (pq.sid !== sid) continue;
      this.pendingQuestions.delete(id);
      chat.removeApproval(id);
      if (toolStatus) {
        const cur = chat.tool(pq.toolCallId);
        if (cur && (cur.status === 'running' || cur.status === 'pending')) chat.update<ToolItem>(pq.toolCallId, { status: toolStatus });
      }
    }
    if (idleIfQuiet && !this.sess(sid).inflight) chat.setStatus('idle');
  }

  private finishTurn(chat: Chat, st: Sess) {
    st.inflight = 0;
    this.closeText(chat, st);
    let outcome: 'done' | 'error' | 'interrupted' = 'done';
    switch (st.lastStop) {
      case 'cancelled':
        outcome = 'interrupted';
        chat.notice('warn', 'Прервано');
        break;
      case 'error':
        outcome = 'error';
        chat.notice('error', st.lastError || 'Ход завершился с ошибкой');
        break;
      case 'refusal':
        chat.notice('warn', 'Модель отказалась отвечать');
        break;
      case 'max_tokens':
        chat.notice('warn', 'Ответ обрезан: лимит токенов');
        break;
      case 'max_turn_requests':
        chat.notice('warn', 'Достигнут лимит шагов за ход');
        break;
    }
    st.lastStop = undefined;
    for (const [id, req] of this.pending) if (req.sid === chat.nativeId) this.pending.delete(id);
    // agy moves long commands to the background and ends the turn while they run: they stay «running» until their
    if (outcome === 'interrupted' && this.cancelKillsBackground) this.endBackground(chat, 'stopped');
    if (outcome === 'done') this.markBackground(chat, st);
    if (outcome !== 'done') {
      this.clearPendingQuestions(chat, chat.nativeId, 'interrupted');
      chat.settleRunningTools('interrupted');
      chat.clearApprovals();
      chat.setStatus('idle');
      chat.finished(outcome);
    } else if (this.hasPendingQuestion(chat.nativeId)) {
      // agy acp ends the turn right after ask_question and waits for the user's next session/prompt:
      // keep the interactive question form open (and Telegram alert active) until the user answers or skips
      const keep = chat.state.approvals.filter((a) => this.pendingQuestions.has(a.id));
      if (keep.length !== chat.state.approvals.length) chat.patch({ approvals: keep });
      chat.setStatus('waiting');
    } else {
      chat.clearApprovals();
      chat.setStatus('idle');
      chat.finished(outcome);
    }
    // what this turn cost: 5-hour / weekly limits (also after an error — it may be the limit itself)
    this.refreshUsage();
  }

  async send(chat: Chat, message: SendPayload) {
    if (!this.loaded.has(chat.nativeId)) await this.hubLoad(chat);
    this.clearPendingQuestions(chat, chat.nativeId, 'done');
    const blocks = this.blocks(message);
    const st = this.sess(chat.nativeId);
    if (st.inflight && (await this.steer(chat, blocks).catch((e) => (this.log.warn('steer', e), false)))) {
      st.lastEventAt = Date.now();
      return;
    }
    this.prompt(chat, blocks);
  }

  /** Reload after the ACP process restarted (the chat object still says loaded). */
  private async hubLoad(chat: Chat) {
    chat.loaded = false;
    await this.hub.ensureLoaded(chat);
  }

  async interrupt(chat: Chat) {
    const sid = chat.nativeId;
    const st = this.sess(sid);
    if (!st.inflight) {
      if (this.hasPendingQuestion(sid)) this.clearPendingQuestions(chat, sid, 'interrupted', true);
      return;
    }
    this.clearPendingQuestions(chat, sid, 'interrupted');
    // pending permission requests must be answered «cancelled» (ACP)
    for (const [id, req] of this.pending) {
      if (req.sid !== sid) continue;
      this.acp.respond(req.rpcId, req.form ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } });
      this.pending.delete(id);
      chat.removeApproval(id);
    }
    const since = Date.now();
    this.acp.notify('session/cancel', { sessionId: sid });
    // the prompt should come back with stopReason «cancelled»; if the agent goes quiet instead, do not hang in «Работает»
    setTimeout(() => {
      if (st.inflight && st.lastEventAt <= since) {
        st.lastStop = 'cancelled';
        this.finishTurn(chat, st);
      }
    }, 8000);
  }

  async decide(chat: Chat, d: ApprovalDecision) {
    const pq = this.pendingQuestions.get(d.approvalId);
    if (pq) {
      this.pendingQuestions.delete(d.approvalId);
      chat.removeApproval(d.approvalId);
      const cur = chat.tool(pq.toolCallId);
      if (cur && (cur.status === 'running' || cur.status === 'pending')) {
        chat.update<ToolItem>(pq.toolCallId, { status: d.decision === 'allow' ? 'done' : 'denied' });
      }
      if (d.decision === 'allow') {
        const text = formatAskQuestionAnswers(pq.questions, d.answers, d.answerLists);
        if (text) {
          chat.upsert({ kind: 'user', id: randomUUID(), ts: Date.now(), text });
          if (!this.loaded.has(chat.nativeId)) await this.hubLoad(chat);
          this.prompt(chat, [{ type: 'text', text }]);
          return;
        }
      }
      if (!this.sess(pq.sid).inflight) chat.setStatus('idle');
      return;
    }
    const req = this.pending.get(d.approvalId);
    if (!req) throw new Error('запрос уже неактуален');
    this.pending.delete(d.approvalId);
    const allow = d.decision === 'allow';
    if (req.form) {
      this.acp.respond(req.rpcId, allow ? { action: 'accept', content: formContent(req.form, d.answers) } : { action: 'decline' });
      // «Пропустить» → decline: OpenCode tells the model the question was dismissed, the turn goes on
      chat.removeApproval(d.approvalId);
      return;
    }
    const pick = (pred: (k: string) => boolean) => req.options.find((o) => pred(o.kind))?.optionId;
    let optionId: string | undefined;
    if (allow) optionId = (d.optionId && req.options.some((o) => o.optionId === d.optionId) ? d.optionId : undefined) ?? pick((k) => k === 'allow_once') ?? pick((k) => k.startsWith('allow'));
    else optionId = pick((k) => k === 'reject_once') ?? pick((k) => k.startsWith('reject'));
    this.acp.respond(req.rpcId, optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
    if (!allow && req.toolCallId) this.sess(req.sid).denied.add(req.toolCallId);
    chat.removeApproval(d.approvalId);
    // a comment to the refusal goes to the agent as a message in the same turn
    const msg = d.message?.trim();
    if (!allow && msg) {
      chat.upsert({ kind: 'user', id: randomUUID(), ts: Date.now(), text: msg });
      await this.send(chat, { text: msg });
    }
  }

  async applySettings(chat: Chat, s: ChatSettings) {
    if (!this.loaded.has(chat.nativeId)) return; // applied on load (meta.settings)
    await this.applyTo(chat.nativeId, this.sess(chat.nativeId), { ...chat.state.settings, ...s });
  }

  /** ACP has no «stop this task»: the agent is asked to stop that command (it has its own task tools). */
  async stopTask(chat: Chat, taskId: string) {
    const t = chat.state.tasks.find((x) => x.id === taskId);
    if (!t || t.status !== 'running') throw new Error('задача уже не выполняется');
    const text = `Останови фоновую команду \`${t.description}\` — она ещё выполняется — и не перезапускай её. Другие фоновые задачи не трогай. Ответь коротко.`;
    this.stopAsked.add(taskId);
    chat.upsert({ kind: 'user', id: randomUUID(), ts: Date.now(), text });
    await this.send(chat, { text });
  }

  async release(chat: Chat) {
    // not called by the hub for ACP agents: session/close (agy) also kills the session's background tasks
    const sid = chat.nativeId;
    if (!this.loaded.has(sid) || this.sess(sid).inflight) return;
    this.loaded.delete(sid);
    chat.loaded = false;
    chat.patch({ live: false });
    await this.acp.request('session/close', { sessionId: sid }, 15_000).catch(() => {});
  }

  /** Close the session (its background tasks end too) and delete it with the agent's own means (deleteSession). */
  async remove(chat: Chat) {
    const sid = chat.nativeId;
    if (this.loaded.has(sid)) {
      this.loaded.delete(sid);
      chat.loaded = false;
      await this.acp.request('session/close', { sessionId: sid }, 15_000).catch(() => {});
    }
    this.sessions.delete(sid);
    await this.deleteSession(sid);
    this.log.info(`removed ${chat.id}`);
  }

  /** ACP `session/delete` (OpenCode: removes the session from its database, checked 2026-12-08). */
  protected async deleteSession(sid: string) {
    await this.acp.request('session/delete', { sessionId: sid }, 30_000);
  }

  // ------------------------------------------------------------ events

  protected closeText(chat: Chat, st: Sess) {
    const cur = st.cur;
    st.cur = undefined;
    if (!cur || cur.kind === 'user') return;
    const it = chat.get(cur.id);
    if (it && (it.kind === 'assistant' || it.kind === 'thinking') && it.streaming) chat.upsert({ ...it, streaming: false }, { silent: st.replay });
  }

  private appendText(chat: Chat, st: Sess, kind: 'assistant' | 'thinking', text: string) {
    if (!text) return;
    if (st.cur?.kind === kind) {
      const it = chat.get(st.cur.id);
      if (it && (it.kind === 'assistant' || it.kind === 'thinking')) {
        if (st.replay) it.text += text;
        else chat.delta(st.cur.id, text);
        return;
      }
    }
    this.closeText(chat, st);
    const id = `${kind}-${randomUUID()}`;
    st.cur = { kind, id };
    const ts = st.replay ? undefined : Date.now();
    const item: ChatItem = kind === 'assistant' ? { kind, id, ts, text, streaming: !st.replay } : { kind, id, ts, text, streaming: !st.replay };
    chat.upsert(item, { silent: st.replay });
  }

  /** History only: the user's messages (live ones are added by the hub when sent). */
  private appendUser(chat: Chat, st: Sess, c: Json) {
    if (st.cur?.kind !== 'user') {
      this.closeText(chat, st);
      st.cur = { kind: 'user', id: `user-${randomUUID()}`, raw: '' };
    }
    const cur = st.cur;
    const prev = chat.get(cur.id);
    const images = prev?.kind === 'user' ? [...(prev.images ?? [])] : [];
    if (c.type === 'image') images.push({ mediaType: String(c.mimeType ?? 'image/*'), name: 'image' });
    else cur.raw = (cur.raw ?? '') + textOf(c);
    const { text, files } = splitFiles(cur.raw ?? '');
    chat.upsert({ kind: 'user', id: cur.id, text, images: images.length ? images : undefined, files: files.length ? files : undefined }, { silent: true });
  }

  private upsertTool(chat: Chat, st: Sess, u: Json) {
    const id = String(u.toolCallId ?? '');
    if (!id) return;
    const { sessionUpdate: _drop, ...rest } = u;
    const merged = { ...(st.tools.get(id) ?? {}), ...rest };
    st.tools.set(id, merged);
    let durationMs: number | null | undefined;
    if (!st.replay) {
      if (!st.toolStart.has(id)) st.toolStart.set(id, Date.now());
      if (merged.status === 'completed' || merged.status === 'failed') durationMs = Date.now() - st.toolStart.get(id)!;
    }
    const ask = this.agent === 'antigravity' && isAskQuestionTool(merged);
    const activeAsk = ask && merged.status !== 'completed' && merged.status !== 'failed';
    const prev = chat.tool(id);
    const item = toolItem(merged, {
      denied: st.denied.has(id),
      ts: prev?.ts ?? (st.replay ? undefined : Date.now()),
      durationMs: durationMs ?? prev?.durationMs,
      pendingQuestion: activeAsk,
    });
    if (prev?.backgroundTaskId) item.backgroundTaskId = prev.backgroundTaskId;
    chat.upsert(item, { silent: st.replay });
    if (ask && !st.replay) {
      const aid = `q:${id}`;
      if (!activeAsk) {
        if (this.pendingQuestions.has(aid)) {
          this.pendingQuestions.delete(aid);
          chat.removeApproval(aid);
          if (!st.inflight) chat.setStatus('idle');
        }
      } else {
        const qs = parseAskQuestions(merged.rawInput ?? merged.args);
        if (qs.length) {
          this.pendingQuestions.set(aid, { sid: chat.nativeId, toolCallId: id, questions: qs });
          if (!chat.state.approvals.some((a) => a.id === aid)) chat.addApproval(this.questionApproval(aid, id, qs));
        }
      }
    }
    // a background command finished (often between turns)
    const task = chat.state.tasks.find((t) => t.toolItemId === id && t.status === 'running');
    if (task && (item.status === 'done' || item.status === 'error' || item.status === 'denied' || item.status === 'interrupted')) {
      // killed (agy reports -1; a signal is 128+): stopped, not failed
      const killed = item.exitCode === -1 || (typeof item.exitCode === 'number' && item.exitCode > 128);
      chat.upsertTask({
        id: task.id,
        status: item.status === 'done' ? 'completed' : item.status === 'interrupted' || killed ? 'stopped' : 'failed',
        endedAt: Date.now(),
        summary: item.exitCode !== undefined && item.exitCode !== null && !killed ? `код выхода ${item.exitCode}` : undefined,
      });
    }
    this.onToolSettled(chat, st, item);
  }

  /** A tool card was updated — the agent's own background markers (OpenCode: «Command moved to the background»). */
  protected onToolSettled(_chat: Chat, _st: Sess, _item: ToolItem) {}

  // ------------------------------------------------------------ background commands

  /**
   * The turn ended while commands still run: the CLI moved them to the background (agy does it after a few seconds of a
   * long command). They become background tasks — «в фоне: N», the «Задачи» tab — until their tool_call_update ends them.
   */
  private markBackground(chat: Chat, st: Sess) {
    for (const it of chat.state.items) {
      if (it.kind !== 'tool' || it.category !== 'bash' || (it.status !== 'running' && it.status !== 'pending') || it.backgroundTaskId) continue;
      chat.upsert({ ...it, status: 'running', backgroundTaskId: it.id });
      chat.upsertTask({ id: it.id, description: it.title, type: 'acp_command', status: 'running', toolItemId: it.id, startedAt: st.toolStart.get(it.id) ?? it.ts ?? Date.now() });
    }
  }

  /** The CLI stopped the session's background commands (stop / process gone). */
  private endBackground(chat: Chat, status: 'stopped' | 'failed') {
    for (const t of chat.state.tasks) {
      if (t.status !== 'running') continue;
      chat.upsertTask({ id: t.id, status, endedAt: Date.now() });
      const it = t.toolItemId ? chat.tool(t.toolItemId) : undefined;
      if (it && (it.status === 'running' || it.status === 'pending')) chat.upsert({ ...it, status: 'interrupted' });
    }
  }

  private onUpdate(sid: string, u: Json) {
    const chat = this.hub.peek(`${this.agent}:${sid}`);
    if (!chat) return;
    const st = this.sess(sid);
    st.lastEventAt = Date.now();
    // a finished background task / subagent wakes the agent between turns: new content → up the list, unread
    if (!st.replay && !st.inflight && /^(agent_message_chunk|tool_call)$/.test(String(u.sessionUpdate)) && Date.now() - (st.wokeAt ?? 0) > 5000) {
      st.wokeAt = Date.now();
      chat.setSummary({ updatedAt: Date.now() });
    }
    if (!st.replay && !st.inflight) {
      clearTimeout(st.quietTimer);
      st.quietTimer = setTimeout(() => {
        if (!st.inflight) this.closeText(chat, st);
      }, 3000);
    }
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
        if (st.replay) this.appendUser(chat, st, u.content ?? {});
        return;
      case 'agent_message_chunk':
        this.appendText(chat, st, 'assistant', textOf(u.content));
        return;
      case 'agent_thought_chunk':
        this.appendText(chat, st, 'thinking', textOf(u.content));
        return;
      case 'tool_call':
      case 'tool_call_update':
        this.closeText(chat, st);
        this.upsertTool(chat, st, u);
        return;
      case 'plan':
        chat.patch({
          todos: ((u.entries ?? []) as Json[]).map((e) => ({
            content: String(e.content ?? ''),
            status: e.status === 'in_progress' ? 'in_progress' : e.status === 'completed' ? 'completed' : 'pending',
          })),
        });
        return;
      case 'usage_update': {
        const used = Number(u.used ?? 0);
        const size = Number(u.size ?? 0);
        chat.setUsage({ contextTokens: used, contextWindow: size, percent: size ? Math.round((used / size) * 100) : 0 });
        return;
      }
      case 'session_info_update':
        if (u.title) chat.setSummary({ title: String(u.title).slice(0, 140) });
        return;
      case 'available_commands_update':
        this.commands = ((u.availableCommands ?? []) as Json[]).map((c) => ({
          name: String(c.name),
          description: c.description ? String(c.description) : undefined,
          argumentHint: c.input?.hint ? String(c.input.hint) : undefined,
        }));
        this.capsCache = null;
        return;
      case 'current_mode_update':
        if (u.currentModeId) {
          st.mode = String(u.currentModeId);
          if (chat.state.settings.permissionMode !== st.mode) chat.patch({ settings: { ...chat.state.settings, permissionMode: st.mode } });
        }
        return;
      case 'config_option_update':
        this.onConfigUpdate(chat, st, (u.configOptions ?? []) as Json[]);
        return;
      default:
        return;
    }
  }

  private onRequest(id: number | string, method: string, p: Json) {
    if (method === 'elicitation/create') return this.onElicitation(id, p);
    if (method !== 'session/request_permission') {
      this.log.warn(`unsupported agent request ${method}`);
      this.acp.respondError(id, `not supported by this client: ${method}`);
      return;
    }
    const sid = String(p.sessionId ?? '');
    const chat = this.hub.peek(`${this.agent}:${sid}`);
    if (!chat) {
      this.acp.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const st = this.sess(sid);
    const call: Json = p.toolCall ?? {};
    if (call.toolCallId) this.upsertTool(chat, st, { ...call, status: 'pending' });
    const tc = { ...(st.tools.get(String(call.toolCallId)) ?? {}), ...call };
    const item = toolItem(tc, {});
    const options = ((p.options ?? []) as Json[]).map((o) => ({ optionId: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? '') }));
    const aid = String(id);
    this.pending.set(aid, { rpcId: id, sid, toolCallId: call.toolCallId ? String(call.toolCallId) : undefined, options });
    const a: Approval = { id: aid, kind: 'tool', tool: item.tool, title: item.title, toolItemId: item.id, createdAt: Date.now(), input: item.input };
    if (tc.kind === 'execute') {
      a.kind = 'command';
      a.command = item.title;
      a.detail = item.subtitle ?? (chat.cwd ? `в ${chat.cwd}` : undefined);
    } else if (item.category === 'edit' || item.category === 'write') {
      a.kind = 'fileChange';
      a.diffs = item.diffs;
      a.detail = item.subtitle;
    } else a.detail = item.subtitle;
    const always = options.filter((o) => o.kind === 'allow_always');
    if (always.length) a.options = always.map((o) => ({ id: o.optionId, label: /^always( allow)?$/i.test(o.name) || o.name === 'Always Allow' ? 'Разрешать всегда' : o.name }));
    chat.addApproval(a);
  }

  /** ACP form elicitation (OpenCode: its question tool, «allow web search via …») → a question card in the chat. */
  private onElicitation(id: number | string, p: Json) {
    const sid = String(p.sessionId ?? '');
    const chat = sid ? this.hub.peek(`${this.agent}:${sid}`) : undefined;
    const fields = p.mode === 'url' ? null : formFields(p.requestedSchema);
    if (!chat || !fields) {
      if (!fields) this.log.warn('unsupported elicitation form');
      this.acp.respond(id, { action: 'cancel' });
      return;
    }
    const aid = String(id);
    this.pending.set(aid, { rpcId: id, sid, toolCallId: p.toolCallId ? String(p.toolCallId) : undefined, options: [], form: fields });
    const title = String(p.message ?? '').trim();
    chat.addApproval({
      id: aid,
      kind: 'question',
      tool: 'question',
      title: title === 'Web Search' ? `${this.label} спрашивает про веб-поиск` : !title || /^questions?$/i.test(title) ? `${this.label} задаёт вопрос` : title,
      questions: fields.map((f) => ({ question: f.question, multiSelect: f.multi, options: f.options.map((o) => ({ label: o.label })) })),
      createdAt: Date.now(),
    });
  }

  // ------------------------------------------------------------ limits

  /** Asked after every turn, at start and when the UI is opened if older than an hour; never on a timer; one run at a time. */
  private usageRun: Promise<void> | null = null;
  private usageAgain = false;

  protected limitsNow() {
    return store.limits().find((l) => l.agent === this.agent);
  }

  private usageStale() {
    const l = this.limitsNow();
    return !l?.windows.length || Date.now() - l.updatedAt > 60 * 60_000;
  }

  /** Store plan + windows or error (absent both: keep previous windows and error). */
  protected publishLimits(windows?: LimitWindow[], error?: string) {
    const prev = this.limitsNow();
    const next: AgentLimits = {
      agent: this.agent,
      plan: this.tier ?? prev?.plan,
      windows: windows ?? prev?.windows ?? [],
      updatedAt: windows ? Date.now() : (prev?.updatedAt ?? 0),
    };
    if (error && !windows) {
      next.error = error;
      next.errorAt = Date.now();
    } else if (!windows && prev?.error) {
      next.error = prev.error;
      next.errorAt = prev.errorAt;
    }
    this.hub.setLimits(next);
  }

  refreshUsage() {
    if (this.usageRun) {
      this.usageAgain = true;
      return;
    }
    this.usageRun = this.fetchUsage()
      .then((w) => {
        if (w?.length) {
          this.publishLimits(w);
          this.log.info(`usage: ${w.map((x) => `${x.group ? `${x.group} ` : ''}${x.label} ${x.usedPercent}%`).join(', ')}`);
        }
      })
      .catch((e) => {
        const msg = (e as Error).message || 'не удалось получить лимиты';
        this.log.warn('usage', msg);
        this.publishLimits(undefined, msg);
      })
      .finally(() => {
        this.usageRun = null;
        if (this.usageAgain) {
          this.usageAgain = false;
          setTimeout(() => this.refreshUsage(), 3000);
        }
      });
  }

  clientConnected() {
    if (!this.usageRun && this.usageStale()) this.refreshUsage();
  }
}
