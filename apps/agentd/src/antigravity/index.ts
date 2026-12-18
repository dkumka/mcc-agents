import { AGENT_INSTRUCTIONS } from '../task-prompt.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentCapabilities, ChatSettings, LimitWindow, ModelInfo, PermissionModeInfo } from '@mcc-agents/protocol';
import type { Hub } from '../hub.ts';
import type { Chat } from '../chat.ts';
import { config } from '../config.ts';
import { AcpAdapter, type Json, type Sess } from '../acp/adapter.ts';
import { AcpServer } from '../acp/server.ts';
import { store } from '../store.ts';
import { AGY_ROOT, purgeAgy } from './purge.ts';

/** Extract a clean human-readable message from a failed `agy -p "/usage" --output-format json` run. */
export function parseUsageError(err: Error | null, stdout = '', stderr = ''): string {
  const trimmed = stdout.trim();
  if (trimmed) {
    try {
      const j: Json = JSON.parse(trimmed);
      const msg =
        typeof j?.error === 'string' && j.error.trim()
          ? j.error.trim()
          : j?.status !== 'SUCCESS' && typeof j?.response === 'string' && j.response.trim()
            ? j.response.trim()
            : '';
      if (msg) return msg.replace(/\s+/g, ' ').slice(0, 300);
    } catch {
      /* fall back to stderr / err.message */
    }
  }
  const raw = stderr.trim() || err?.message?.trim() || 'нет данных';
  const cleaned = raw
    .replace(/^Command failed:[^\n]*\n?/i, '')
    .replace(/^error:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'нет данных').slice(0, 300);
}

const AGENT = 'antigravity' as const;
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Session modes of `agy acp`. `auto` is offered only where the CLI has its terminal sandbox (see docs/ARCHITECTURE.md). */
const MODE_TEXT: Record<string, { label: string; description: string }> = {
  auto: { label: 'Авто', description: 'Правки в папке и команды в песочнице — сразу, рискованное — с вопросом' },
  'accept-edits': { label: 'Правки без вопросов', description: 'Правки в папке проекта — сразу, команды — с подтверждением' },
  default: { label: 'Спрашивать', description: 'Подтверждать правки и команды' },
  plan: { label: 'План', description: 'Сначала план, потом работа' },
};
const STATIC_MODES = ['accept-edits', 'default', 'plan'];

/**
 * Before any session is opened the modes are unknown. agy offers Auto when its terminal sandbox works, i.e. when it may
 * create user namespaces: the Ubuntu restriction is off, or agy runs under its own AppArmor profile (/etc/apparmor.d/agy,
 * label «agy (unconfined)» instead of «unconfined»; see docs/ARCHITECTURE.md).
 */
function sandboxLikely(pid?: number): boolean {
  try {
    if (fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '0') return true;
  } catch {
    return true; // no such restriction on this system
  }
  try {
    return !!pid && fs.readFileSync(`/proc/${pid}/attr/current`, 'utf8').trim() !== 'unconfined';
  } catch {
    return false;
  }
}

function modeInfo(id: string, fallback?: Json): PermissionModeInfo {
  const t = MODE_TEXT[id];
  return { id, label: t?.label ?? String(fallback?.name ?? id), description: t?.description ?? String(fallback?.description ?? '') };
}

/** `gemini-4-neon-high` → base `gemini-4-neon` + effort `high`; names lose their « (High)». */
function splitModelId(id: string): { base: string; effort?: string } {
  const m = id.match(/^(.*)-(minimal|low|medium|high|xhigh|max)$/);
  return m ? { base: m[1], effort: m[2] } : { base: id };
}

function parseModels(list: { modelId: string; name: string }[], current?: string): ModelInfo[] {
  const out = new Map<string, ModelInfo>();
  for (const m of list) {
    const { base, effort } = splitModelId(String(m.modelId));
    let info = out.get(base);
    if (!info) {
      info = { id: base, label: effort ? String(m.name).replace(/\s*\([^)]*\)\s*$/, '') : String(m.name), efforts: [] };
      out.set(base, info);
    }
    if (effort && !info.efforts.includes(effort)) info.efforts.push(effort);
  }
  const cur = current ? splitModelId(current) : undefined;
  for (const info of out.values()) {
    info.efforts.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b));
    info.defaultEffort = cur?.base === info.id && cur.effort ? cur.effort : info.efforts.includes('high') ? 'high' : info.efforts.at(-1);
    if (cur?.base === info.id) info.isDefault = true;
  }
  return [...out.values()];
}

/**
 * Antigravity CLI (`agy`) through its official ACP server. History, titles and sessions are the CLI's own
 * (`agy --conversation <id>` in a terminal opens the same conversation). Shared ACP logic — acp/adapter.ts.
 */
export class AntigravityAdapter extends AcpAdapter {
  readonly agent = AGENT;
  protected readonly label = 'Antigravity';
  protected readonly sessionMeta = { antigravity: { systemPrompt: { append: AGENT_INSTRUCTIONS } } };
  readonly acp = new AcpServer({ name: 'agy acp', bin: () => config.agyBin });
  /** `modes` came from a real session (else: a guess, see sandboxLikely). */
  private modesKnown = false;
  private defaultModelId?: string;

  constructor(hub: Hub) {
    super(hub, 'antigravity');
    // agy: cancelling (or closing) a session stops its background tasks (its own log: kill_background_tasks=true)
    this.cancelKillsBackground = true;
    this.modes = STATIC_MODES.map((m) => modeInfo(m));
    if (this.unavailableReason()) store.clearLimits(AGENT);
    this.wire();
    // deleted conversations' summaries (see purge.ts) go for good while no agy acp of ours runs: at start (before the first
    // spawn) and each time the process has exited (before it comes back)
    this.purgePending();
    this.acp.on('exit', () => this.purgePending());
    // the running process keeps writing them back: restart it once Antigravity is quiet (nothing running, no background
    // tasks, no questions, a minute without events). Chats reload their session by themselves (hubLoad).
    setInterval(() => {
      if (!store.agyPurge().length || !this.acp.ready || !this.quiet()) return;
      this.log.info(`restarting agy acp: summary rows of ${store.agyPurge().length} deleted conversation(s) to purge`);
      this.acp.recycle();
    }, 60_000).unref();
  }

  // Keep the agent selectable even on installations without the optional CLI.
  unavailableReason(): string | undefined {
    const bin = config.agyBin;
    const paths = bin.includes('/') ? [bin] : (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, bin));
    if (!paths.some((p) => fs.existsSync(p))) return 'Antigravity CLI не установлен';
  }

  override async list() {
    if (this.unavailableReason()) return [];
    return super.list();
  }

  override refreshUsage() {
    if (!this.unavailableReason()) super.refreshUsage();
  }

  // ------------------------------------------------------------ delete

  private purgePending() {
    const ids = store.agyPurge();
    if (!ids.length) return;
    const n = purgeAgy(ids);
    this.log.info(`summaries of ${ids.length} deleted conversation(s) purged (${n} record(s))`);
    store.setAgyPurge([]);
  }

  private quiet(): boolean {
    for (const st of this.sessions.values()) if (st.inflight || Date.now() - st.lastEventAt < 60_000) return false;
    for (const sid of this.loaded) {
      const c = this.hub.peek(`${AGENT}:${sid}`);
      if (!c) continue;
      if (c.state.approvals.length || c.state.tasks.some((t) => t.status === 'running')) return false;
      if (c.summary.status === 'running' || c.summary.status === 'starting' || c.summary.status === 'waiting') return false;
    }
    return true;
  }

  /**
   * agy's ACP has no session/delete; the CLI's own `agy conversations clean --yes <id>` removes the conversation database,
   * annotations and its row in conversation_summaries.db. Left by it (checked 2026-12-08, agy 1.5.26): `brain/<id>/` (with a
   * transcript.jsonl copy and the agent's scratch files) and the title/preview in cache/conversation_metadata.json —
   * removed here. agy's logs keep only the title.
   * Its summary (title, first message) also stays in conversation_summaries.db and jetbox_summaries_proto.pb, and the running
   * agy acp keeps it in memory (session/list still returns it — the hub hides deleted ids) and writes it back. So: purged now,
   * remembered in `agyPurge` (state.json) and purged again once agy acp has exited (see purge.ts and the constructor).
   */
  protected async deleteSession(sid: string) {
    if (!/^[0-9a-f-]{36}$/i.test(sid)) throw new Error(`странный id разговора: ${sid}`);
    await new Promise<void>((resolve, reject) =>
      execFile(config.agyBin, ['conversations', 'clean', '--yes', sid], { timeout: 60_000 }, (err, _out, errOut) =>
        err ? reject(new Error(`agy conversations clean: ${String(errOut || err.message).trim().slice(0, 300)}`)) : resolve(),
      ),
    );
    const root = AGY_ROOT;
    fs.rmSync(path.join(root, 'brain', sid), { recursive: true, force: true });
    const cache = path.join(root, 'cache/conversation_metadata.json');
    try {
      const j = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (j?.conversations && typeof j.conversations === 'object' && sid in j.conversations) {
        delete j.conversations[sid];
        const tmp = `${cache}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(j), { mode: 0o600 });
        fs.renameSync(tmp, cache);
      }
    } catch {}
    store.setAgyPurge([...new Set([...store.agyPurge(), sid])]);
    purgeAgy([sid]);
  }

  // ------------------------------------------------------------ settings: set_model (model-effort ids) + set_mode

  protected absorbSession(_sid: string, st: Sess, r: Json) {
    const models = r?.models;
    if (Array.isArray(models?.availableModels) && models.availableModels.length) {
      this.defaultModelId ??= models.currentModelId;
      this.models = parseModels(models.availableModels, this.defaultModelId);
    }
    if (models?.currentModelId) st.modelId = String(models.currentModelId);
    const modes = r?.modes;
    if (Array.isArray(modes?.availableModes) && modes.availableModes.length) {
      this.modes = (modes.availableModes as Json[]).map((m) => modeInfo(String(m.id), m));
      this.modesKnown = true;
    }
    if (modes?.currentModeId) st.mode = String(modes.currentModeId);
    const tier = r?._meta?.antigravity?.tier?.name;
    if (tier && tier !== this.tier) {
      this.tier = tier;
      this.publishLimits();
    }
  }

  protected settingsOf(st: Sess): ChatSettings {
    const { base, effort } = splitModelId(st.modelId ?? '');
    return { model: base || undefined, effort, permissionMode: st.mode };
  }

  private modelId(model?: string, effort?: string): string | undefined {
    if (!model) return undefined;
    const info = this.models.find((m) => m.id === model);
    if (!info) return model;
    if (!info.efforts.length) return model;
    const e = effort && info.efforts.includes(effort) ? effort : info.defaultEffort;
    return e ? `${model}-${e}` : model;
  }

  protected async applyTo(sid: string, st: Sess, s: ChatSettings) {
    const mid = this.modelId(s.model, s.effort);
    if (mid && mid !== st.modelId) {
      await this.acp.request('session/set_model', { sessionId: sid, modelId: mid });
      st.modelId = mid;
    }
    if (s.permissionMode && s.permissionMode !== st.mode) {
      await this.acp.request('session/set_mode', { sessionId: sid, modeId: s.permissionMode });
      st.mode = s.permissionMode;
    }
  }

  protected onConfigUpdate(_chat: Chat, st: Sess, opts: Json[]) {
    const model = opts.find((o) => o.id === 'model')?.currentValue;
    const effort = opts.find((o) => o.id === 'thought_level')?.currentValue;
    if (model) {
      const info = this.models.find((m) => m.id === model);
      st.modelId = info?.efforts.length && effort ? `${model}-${effort}` : String(model);
    }
  }

  protected autoMode() {
    return this.modes.some((m) => m.id === 'auto') ? 'auto' : undefined;
  }

  // ------------------------------------------------------------ limits: `agy -p "/usage" --output-format json`

  /**
   * The CLI's own non-interactive answer to /usage: no agent turn, no quota spent, ~3 s. Limits are per group of models
   * (Gemini / Claude и GPT / Argon), each with a 5-hour and a weekly window.
   */
  protected async fetchUsage(): Promise<LimitWindow[]> {
    if (!this.models.length) await this.listModels().catch(() => {});
    const out = await new Promise<string>((resolve, reject) =>
      execFile(config.agyBin, ['-p', '/usage', '--output-format', 'json'], { timeout: 60_000, cwd: config.home, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
        err ? reject(new Error(parseUsageError(err, String(stdout ?? ''), String(stderr ?? '')))) : resolve(String(stdout)),
      ),
    );
    const j: Json = JSON.parse(out);
    const groups = (j?.command?.data?.groups ?? []) as Json[];
    if (j?.status !== 'SUCCESS' || !groups.length) throw new Error(parseUsageError(null, out, ''));
    const windows: LimitWindow[] = [];
    for (const g of groups) {
      const name = String(g.name ?? '');
      const groupId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const group = name.replace(/ models$/i, '').replace(/^Claude and GPT$/i, 'Claude и GPT').replace(/^Gemini 4 /, '');
      const listed = String(g.description ?? '').match(/Models within this group:\s*(.+)$/);
      const labels = listed ? listed[1].replace(/\.$/, '').split(/,\s*/) : [name];
      const models = this.models.filter((m) => labels.includes(m.label)).map((m) => m.id);
      for (const b of (g.buckets ?? []) as Json[]) {
        const left = Number(b.remaining_fraction);
        if (!Number.isFinite(left)) continue;
        const reset = Date.parse(b.reset_time ?? '');
        windows.push({
          id: String(b.id ?? `${groupId}-${b.window}`),
          label: b.window === '5h' ? '5 часов' : b.window === 'weekly' ? 'Неделя' : String(b.name ?? b.window),
          usedPercent: Math.max(0, Math.min(100, Math.round((1 - left) * 100))),
          resetsAt: Number.isFinite(reset) ? Math.round(reset / 1000) : undefined,
          groupId,
          group,
          models,
        });
      }
    }
    if (!windows.length) throw new Error('agy /usage: нет окон');
    // as with Claude / Codex: «5 часов» before «Неделя» within a group (agy lists the week first); groups keep their order
    const order = [...new Set(windows.map((w) => w.groupId))];
    const rank = (w: LimitWindow) => order.indexOf(w.groupId) * 10 + (w.label === '5 часов' ? 0 : 1);
    return windows.sort((x, y) => rank(x) - rank(y));
  }

  // ------------------------------------------------------------ capabilities

  /** `agy models` — the model list before any session was opened in this process. */
  private listModels(): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(config.agyBin, ['models'], { timeout: 60_000, cwd: config.home }, (err, stdout) => {
        if (err) return reject(err);
        const list = stdout
          .split('\n')
          .map((l) => l.split('\t'))
          .filter((x) => x.length >= 2 && x[0].trim())
          .map(([modelId, name]) => ({ modelId: modelId.trim(), name: name.trim() }));
        if (!list.length) return reject(new Error('agy models: пустой список'));
        this.defaultModelId ??= list[0].modelId;
        this.models = parseModels(list, this.defaultModelId);
        resolve();
      });
    });
  }

  async capabilities(): Promise<AgentCapabilities> {
    const error = this.unavailableReason();
    if (error) return { agent: AGENT, available: false, error, models: [], permissionModes: [], defaults: {}, commands: [] };
    if (this.capsCache && Date.now() - this.capsCache.at < 10 * 60_000) return this.capsCache.caps;
    try {
      await this.acp.start();
      if (!this.models.length) await this.listModels();
      if (!this.modesKnown) this.modes = (sandboxLikely(this.acp.pid) ? ['auto', ...STATIC_MODES] : STATIC_MODES).map((m) => modeInfo(m));
      const def = this.models.find((m) => m.isDefault) ?? this.models[0];
      const modes = this.modes;
      const caps: AgentCapabilities = {
        agent: AGENT,
        available: true,
        plan: this.tier,
        models: this.models,
        permissionModes: modes,
        defaults: { model: def?.id, effort: def?.defaultEffort, permissionMode: modes.some((m) => m.id === 'auto') ? 'auto' : 'accept-edits' },
        commands: this.commands,
      };
      this.capsCache = { at: Date.now(), caps };
      return caps;
    } catch (e) {
      return { agent: AGENT, available: false, error: (e as Error).message, models: [], permissionModes: this.modes, defaults: {}, commands: [] };
    }
  }
}
