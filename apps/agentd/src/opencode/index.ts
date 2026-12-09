import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentCapabilities, ChatSettings, LimitWindow, ModelInfo, PermissionModeInfo, ToolItem } from '@mcc-agents/protocol';
import type { Hub } from '../hub.ts';
import type { Chat } from '../chat.ts';
import { config } from '../config.ts';
import { AcpAdapter, type Json, type Sess } from '../acp/adapter.ts';
import { AcpServer } from '../acp/server.ts';

const AGENT = 'opencode' as const;
/** OpenCode Go usage — https://opencode.ai/docs/go/ (needs a Go API key, NOT the CLI's own login token). */
const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const KEY_FILE = path.join(config.home, 'secrets/opencode-go.env');
/** First choice for a new chat until the user picks another (the CLI's own default can be a free promo model). */
const PREFERRED = ['opencode-go/deepseek-v4.1-flash', 'opencode-go/kimi-k3', 'opencode-go/glm-5.4'];

const MODE_TEXT: Record<string, { label: string; description: string }> = {
  build: { label: 'Работа', description: 'Агент build: делает всё, что разрешают правила OpenCode (по умолчанию — без вопросов)' },
  plan: { label: 'План', description: 'Агент plan: только читает и планирует, ничего не меняет' },
};
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/**
 * What sessions told about models — `opencode models` prints ids only: names, and effort levels per model (the `effort`
 * option lists the levels of the CURRENT model). Kept on disk, so both are known before the first session.
 */
const MODELS_FILE = path.join(config.dataDir, 'opencode-models.json');
/** Levels of a model not seen yet (what OpenCode Go models offered on 2026-12-07; «default» = the model's own). */
const FALLBACK_EFFORTS = ['low', 'high', 'max'];

interface ModelsCache {
  names: Record<string, string>;
  efforts: Record<string, string[]>;
}

function readCache(): ModelsCache {
  try {
    const j = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
    // the first version kept just {id: name}
    return j.names ? { names: j.names, efforts: j.efforts ?? {} } : { names: j, efforts: {} };
  } catch {
    return { names: {}, efforts: {} };
  }
}

/** The process exists (signal 0); EPERM — exists but not ours. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function goKey(): string | null {
  try {
    const m = fs.readFileSync(KEY_FILE, 'utf8').match(/^\s*(?:export\s+)?OPENCODE_GO_API_KEY\s*=\s*["']?([^"'\s#]+)/m);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

/** «OpenCode Go / Kimi K3» → «Kimi K3» (group in the description). */
/** «kimi-k3» → «Kimi K3», «qwen4-max» → «Qwen4 Max» — only until a session gives the real names. */
function prettyId(value: string): string {
  return (value.split('/').pop() ?? value)
    .split('-')
    .map((w) => (/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

function modelInfo(value: string, name?: string): ModelInfo {
  const n = name ?? prettyId(value);
  const go = value.startsWith('opencode-go/') || /^OpenCode Go \//.test(n);
  return {
    id: value,
    label: n.replace(/^OpenCode (Go|API) \/\s*/, ''),
    description: go ? 'OpenCode Go' : value.startsWith('opencode/') ? 'OpenCode — бесплатная' : value.split('/')[0],
    efforts: [],
  };
}

/**
 * OpenCode CLI (`opencode`, V2) through its official ACP server (`opencode acp`). Sessions live in its own database
 * (`opencode -s <id>` in a terminal opens the same one). Settings are ACP config options: `model`, `effort`, `mode`
 * (agents build / plan). A message mid-turn goes by its `_session/steering` request. Shared ACP logic — acp/adapter.ts.
 */
export class OpenCodeAdapter extends AcpAdapter {
  readonly agent = AGENT;
  protected readonly label = 'OpenCode';
  // elicitation.form: without it OpenCode cancels its own questions at once — the question tool and the one-time
  // «allow web search via …» prompt (websearch then fails with «Web search cancelled»)
  readonly acp = new AcpServer({ name: 'opencode acp', bin: () => config.opencodeBin, clientCapabilities: { elicitation: { form: {} } } });
  private cache = readCache();
  /** Background shells: task id (OpenCode shell id) → chat + PID; polled until the process is gone. */
  private bg = new Map<string, { chatId: string; pid: number }>();
  private bgTimer: NodeJS.Timeout | null = null;

  constructor(hub: Hub) {
    super(hub, 'opencode');
    this.modes = ['build', 'plan'].map((m) => this.modeInfo(m));
    this.wire();
  }

  private modeInfo(id: string, o?: Json): PermissionModeInfo {
    const t = MODE_TEXT[id];
    return { id, label: t?.label ?? String(o?.name ?? id), description: t?.description ?? String(o?.description ?? '') };
  }

  // ------------------------------------------------------------ settings: config options model / effort / mode

  private absorbOptions(st: Sess, opts: Json[]) {
    let changed = false;
    const model = opts.find((o) => o.id === 'model');
    if (model?.currentValue) st.modelId = String(model.currentValue);
    for (const o of opts) {
      if (o.id === 'model') {
        const list = ((o.options ?? []) as Json[]).map((x) => modelInfo(String(x.value), String(x.name ?? x.value)));
        if (list.length) {
          // Go first, then the free ones
          list.sort((a, b) => Number(b.description === 'OpenCode Go') - Number(a.description === 'OpenCode Go'));
          this.models = list;
          for (const m of list) {
            if (this.cache.names[m.id] !== m.label) changed = true;
            this.cache.names[m.id] = m.label;
          }
        }
      } else if (o.id === 'effort' || o.category === 'thought_level') {
        // the levels of the session's current model
        const values = ((o.options ?? []) as Json[])
          .map((x) => String(x.value))
          .filter((v) => v !== 'default')
          .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
        if (st.modelId && JSON.stringify(this.cache.efforts[st.modelId]) !== JSON.stringify(values)) {
          this.cache.efforts[st.modelId] = values;
          changed = true;
        }
        if (o.currentValue) st.effort = String(o.currentValue);
      } else if (o.id === 'mode' || o.category === 'mode') {
        const list = ((o.options ?? []) as Json[]).map((x) => this.modeInfo(String(x.value), x));
        if (list.length) this.modes = list;
        if (o.currentValue) st.mode = String(o.currentValue);
      }
    }
    // a full option list (model + mode) without an effort option: this model has no levels
    const full = !!model && opts.some((o) => o.id === 'mode' || o.category === 'mode');
    if (full && !opts.some((o) => o.id === 'effort' || o.category === 'thought_level')) st.effort = undefined;
    if (full && model.currentValue && !opts.some((o) => o.id === 'effort' || o.category === 'thought_level') && this.cache.efforts[st.modelId!]?.length !== 0) {
      this.cache.efforts[st.modelId!] = [];
      changed = true;
    }
    this.setEfforts();
    if (changed) {
      try {
        fs.writeFileSync(MODELS_FILE, JSON.stringify(this.cache), { mode: 0o600 });
      } catch (e) {
        this.log.warn('models cache', e);
      }
    }
    this.capsCache = null;
  }

  private setEfforts() {
    for (const m of this.models) m.efforts = this.cache.efforts[m.id] ?? FALLBACK_EFFORTS;
  }

  protected absorbSession(_sid: string, st: Sess, r: Json) {
    this.absorbOptions(st, (r?.configOptions ?? []) as Json[]);
  }

  protected onConfigUpdate(_chat: Chat, st: Sess, opts: Json[]) {
    this.absorbOptions(st, opts);
  }

  protected settingsOf(st: Sess): ChatSettings {
    return { model: st.modelId, effort: st.effort && st.effort !== 'default' ? st.effort : undefined, permissionMode: st.mode };
  }

  private async setOption(sid: string, st: Sess, configId: string, value: string) {
    const r: Json = await this.acp.request('session/set_config_option', { sessionId: sid, configId, value });
    this.absorbOptions(st, (r?.configOptions ?? []) as Json[]);
  }

  protected async applyTo(sid: string, st: Sess, s: ChatSettings) {
    if (s.model && s.model !== st.modelId) await this.setOption(sid, st, 'model', s.model);
    const levels = this.cache.efforts[st.modelId ?? ''] ?? FALLBACK_EFFORTS;
    const effort = s.effort && levels.includes(s.effort) ? s.effort : 'default';
    // only when the model has levels (st.effort is set from its options); a refused level must not break the chat
    if (st.effort !== undefined && effort !== st.effort) await this.setOption(sid, st, 'effort', effort).catch((e) => this.log.warn('set effort', e));
    if (s.permissionMode && s.permissionMode !== st.mode && this.modes.some((m) => m.id === s.permissionMode)) await this.setOption(sid, st, 'mode', s.permissionMode);
  }

  protected autoMode() {
    return 'build';
  }

  // ------------------------------------------------------------ background shells

  /**
   * OpenCode tells it plainly: the shell call has `background: true` and its output reads «Command moved to the background
   * (shell ID: sh_…). PID: N. Output is streaming to: <file>». The card says «done» at once — the command runs on: a
   * background task with that file as live output; it ends when the PID is gone (polled every 5 s).
   */
  protected onToolSettled(chat: Chat, _st: Sess, item: ToolItem) {
    if (item.category !== 'bash' || item.status !== 'done' || !item.output) return;
    const m = item.output.match(/moved to the background \(shell ID: ([\w-]+)\)[\s\S]*?PID: (\d+)(?:[\s\S]*?streaming to: (\S+))?/);
    if (!m) return;
    const [, id, pidRaw, file] = m;
    const pid = Number(pidRaw);
    if (chat.state.tasks.some((t) => t.id === id) || !alive(pid)) return;
    chat.upsert({ ...item, status: 'running', backgroundTaskId: id });
    chat.upsertTask({ id, description: item.title, type: 'opencode_shell', status: 'running', toolItemId: item.id, outputFile: file, startedAt: item.ts ?? Date.now() });
    this.bg.set(id, { chatId: chat.id, pid });
    this.bgTimer ??= setInterval(() => this.pollBackground(), 5000);
  }

  private pollBackground() {
    for (const [id, b] of this.bg) {
      const chat = this.hub.peek(b.chatId);
      const task = chat?.state.tasks.find((t) => t.id === id);
      if (!chat || !task || task.status !== 'running') {
        this.bg.delete(id);
        continue;
      }
      if (alive(b.pid)) continue;
      this.bg.delete(id);
      const asked = this.stopAsked.delete(id);
      chat.upsertTask({ id, status: asked ? 'stopped' : 'completed', endedAt: Date.now(), summary: asked ? undefined : 'процесс завершился' });
      const it = task.toolItemId ? chat.tool(task.toolItemId) : undefined;
      if (it?.status === 'running') chat.upsert({ ...it, status: 'done' });
    }
    if (!this.bg.size && this.bgTimer) {
      clearInterval(this.bgTimer);
      this.bgTimer = null;
    }
  }

  // stopTask — the base one: the agent is asked to stop the command. Killing the PID ourselves was tried (2026-12-07):
  // OpenCode got «the command finished», took it for a crash and started the server again (nohup setsid, out of sight).

  // ------------------------------------------------------------ messages mid-turn, fork

  /** `_session/steering`: the message joins the running turn; the agent reads it after its current step. */
  protected async steer(chat: Chat, blocks: Json[]): Promise<boolean> {
    const r: Json = await this.acp.request('_session/steering', { sessionId: chat.nativeId, prompt: blocks }, 30_000);
    return r?.outcome === 'injected';
  }

  /** `session/fork` copies the whole conversation (a fork before a message is not in ACP). */
  async fork(chat: Chat, _title: string, beforeItemId?: string): Promise<string> {
    if (beforeItemId) throw new Error('OpenCode делает форк только целиком — «Форк чата…» в меню чата');
    const r: Json = await this.acp.request('session/fork', { sessionId: chat.nativeId, cwd: chat.cwd || config.home, mcpServers: [] }, 60_000);
    const sid = r?.sessionId;
    if (!sid) throw new Error('OpenCode не создал ветку');
    this.absorbSession(String(sid), this.sess(String(sid)), r);
    return String(sid);
  }

  // ------------------------------------------------------------ limits: OpenCode Go usage API

  /**
   * `GET https://opencode.ai/inference/go/v1/usage` with the user's Go API key (~/secrets/opencode-go.env, put there with
   * `secret-set opencode-go OPENCODE_GO_API_KEY`). Windows: rolling 5 hours, week (Monday 00:00 UTC), month.
   * No key — no usage request; the CLI's own login token is never read.
   */
  protected async fetchUsage(): Promise<LimitWindow[] | null> {
    const key = goKey();
    if (!key) {
      this.publishLimits();
      return null;
    }
    const res = await fetch(USAGE_URL, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`OpenCode Go usage: HTTP ${res.status}`);
    const j: Json = await res.json();
    const u: Json = j?.usage ?? j;
    this.tier = 'OpenCode Go';
    const windows: LimitWindow[] = [];
    for (const [k, label] of [
      ['rolling', '5 часов'],
      ['weekly', 'Неделя'],
      ['monthly', 'Месяц'],
    ] as const) {
      const w: Json | undefined = u?.[k];
      if (!w) continue;
      let used = Number(w.percent);
      if (!Number.isFinite(used)) used = w.status === 'rate-limited' ? 100 : 0;
      const reset = Date.parse(w.resetsAt ?? w.resets_at ?? '');
      windows.push({
        id: k,
        label,
        usedPercent: Math.max(0, Math.min(100, Math.round(used))),
        resetsAt: Number.isFinite(reset) ? Math.round(reset / 1000) : undefined,
        status: w.status ? String(w.status) : undefined,
      });
    }
    if (!windows.length) throw new Error(`OpenCode Go usage: нет окон в ответе`);
    return windows;
  }

  // ------------------------------------------------------------ capabilities

  /** `opencode models` — ids only, before any session gave the names. */
  private listModels(): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(config.opencodeBin, ['models'], { timeout: 60_000, cwd: config.home }, (err, stdout) => {
        if (err) return reject(err);
        const ids = stdout
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^[\w.-]+\/[\w.:-]+$/.test(l));
        if (!ids.length) return reject(new Error('opencode models: пустой список'));
        this.models = ids.map((id) => modelInfo(id, this.cache.names[id])).sort((a, b) => Number(b.description === 'OpenCode Go') - Number(a.description === 'OpenCode Go'));
        this.setEfforts();
        resolve();
      });
    });
  }

  async capabilities(): Promise<AgentCapabilities> {
    if (this.capsCache && Date.now() - this.capsCache.at < 10 * 60_000) return this.capsCache.caps;
    try {
      await this.acp.start();
      if (!this.models.length) await this.listModels();
      const def = PREFERRED.map((id) => this.models.find((m) => m.id === id)).find(Boolean) ?? this.models.find((m) => m.description === 'OpenCode Go') ?? this.models[0];
      const caps: AgentCapabilities = {
        agent: AGENT,
        available: true,
        plan: this.tier,
        models: this.models.map((m) => ({ ...m, isDefault: m.id === def?.id })),
        permissionModes: this.modes,
        // «high» by default (the user's choice, 2026-12-07) where the model has levels
        defaults: { model: def?.id, effort: def && (this.cache.efforts[def.id] ?? FALLBACK_EFFORTS).includes('high') ? 'high' : undefined, permissionMode: 'build' },
        commands: this.commands,
      };
      this.capsCache = { at: Date.now(), caps };
      return caps;
    } catch (e) {
      const error = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'CLI OpenCode не установлен на сервере' : (e as Error).message;
      return { agent: AGENT, available: false, error, models: [], permissionModes: this.modes, defaults: {}, commands: [] };
    }
  }
}
