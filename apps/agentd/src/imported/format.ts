import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AttachedFile, ChatItem, ChatMode, FileDiff, ImageRef, ImportFile, ToolCategory, ToolStatus } from '@mcc-agents/protocol';
import { IMPORT_FORMAT } from '@mcc-agents/protocol';
import { config } from '../config.ts';
import { UPLOADS_DIR } from '../uploads.ts';

/**
 * Imported chats (docs/IMPORT.md): a dialogue from elsewhere, converted by an agent into `mcc-import/v1`.
 * `imported/<id>.json` — the chat; its attachments — `uploads/import/<id>/` (with the other uploads: agents may read them,
 * `/api/raw` serves them).
 */
export const IMPORT_DIR = path.join(config.dataDir, 'imported');
export const IMPORT_FILES = path.join(UPLOADS_DIR, 'import');

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const IMPORTED_READ_ONLY = 'Импортированный чат только для чтения — продолжите его с любым агентом (поле внизу).';

export function importFile(id: string): string {
  return path.join(IMPORT_DIR, `${id}.json`);
}

export function importFilesDir(id: string): string {
  return path.join(IMPORT_FILES, id);
}

/** The id an import gets: its own, or a stable one from the source session (a re-import replaces), or random. */
export function importId(f: { id?: unknown; source?: { app?: unknown; sessionId?: unknown } }): string {
  if (f.id !== undefined) {
    if (typeof f.id !== 'string' || !ID_RE.test(f.id)) throw new Error(`id: только a-z, 0-9, «-», «_», до 64 символов (${JSON.stringify(f.id)})`);
    return f.id;
  }
  const sid = f.source?.sessionId;
  if (typeof sid === 'string' && sid.trim()) {
    return createHash('sha1').update(`${String(f.source?.app ?? '')}\n${sid.trim()}`).digest('hex').slice(0, 16);
  }
  return randomUUID();
}

const CATEGORIES: ToolCategory[] = ['bash', 'edit', 'write', 'read', 'search', 'web', 'task', 'todo', 'plan', 'question', 'mcp', 'skill', 'other'];
const STATUSES: ToolStatus[] = ['pending', 'running', 'done', 'error', 'denied', 'interrupted'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** ms since epoch from ms, seconds or an ISO string. */
export function toMs(v: unknown): number | undefined {
  if (typeof v === 'string' && v.trim()) {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : undefined;
  }
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function text(v: unknown, where: string, required = true): string {
  if (v === undefined || v === null) {
    if (required) throw new Error(`${where}: нужен текст`);
    return '';
  }
  if (typeof v !== 'string') throw new Error(`${where}: должна быть строка`);
  return v;
}

function diffs(v: unknown, where: string): FileDiff[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new Error(`${where}: должен быть массив`);
  return v.map((d, i) => {
    if (!isObj(d) || typeof d.path !== 'string') throw new Error(`${where}[${i}].path: нужен путь файла`);
    const kind = d.kind === 'add' || d.kind === 'delete' ? d.kind : 'update';
    const out: FileDiff = { path: d.path, kind };
    if (str(d.unified)) out.unified = d.unified as string;
    if (str(d.oldText) !== undefined) out.oldText = d.oldText as string;
    if (str(d.newText) !== undefined) out.newText = d.newText as string;
    return out;
  });
}

function files(v: unknown, where: string): AttachedFile[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new Error(`${where}: должен быть массив`);
  const out = v.map((f, i) => {
    if (!isObj(f) || typeof f.path !== 'string' || !f.path) throw new Error(`${where}[${i}].path: нужен путь файла`);
    const a: AttachedFile = { path: f.path, name: str(f.name) || path.basename(f.path), size: num(f.size) ?? 0 };
    if (str(f.mediaType)) a.mediaType = f.mediaType as string;
    return a;
  });
  return out.length ? out : undefined;
}

function images(v: unknown, where: string): ImageRef[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new Error(`${where}: должен быть массив`);
  const out = v.flatMap((m) => {
    if (!isObj(m) || typeof m.mediaType !== 'string') return [];
    const r: ImageRef = { mediaType: m.mediaType };
    // a small inline preview only — real pictures go into `files`
    if (typeof m.dataUrl === 'string' && m.dataUrl.startsWith('data:image/') && m.dataUrl.length < 800_000) r.dataUrl = m.dataUrl;
    if (str(m.name)) r.name = m.name as string;
    return [r];
  });
  return out.length ? out : undefined;
}

/** One item: known fields only, with sane types (an imported file is data, never trusted as is). */
function item(raw: unknown, i: number): ChatItem {
  const where = `items[${i}]`;
  if (!isObj(raw)) throw new Error(`${where}: должен быть объект`);
  const base: { id: string; ts?: number; parentId?: string | null } = { id: str(raw.id)?.trim() || `i${i}` };
  const ts = toMs(raw.ts);
  if (ts) base.ts = ts;
  if (typeof raw.parentId === 'string' && raw.parentId) base.parentId = raw.parentId;
  switch (raw.kind) {
    case 'user': {
      const it: ChatItem = { ...base, kind: 'user', text: text(raw.text, `${where}.text`, false) };
      const f = files(raw.files, `${where}.files`);
      if (f) it.files = f;
      const im = images(raw.images, `${where}.images`);
      if (im) it.images = im;
      if (!it.text && !f && !im) throw new Error(`${where}: пустое сообщение пользователя`);
      return it;
    }
    case 'assistant': {
      const it: ChatItem = { ...base, kind: 'assistant', text: text(raw.text, `${where}.text`) };
      if (str(raw.model)) it.model = raw.model as string;
      return it;
    }
    case 'thinking':
      return { ...base, kind: 'thinking', text: text(raw.text, `${where}.text`, false), ...(num(raw.tokens) ? { tokens: num(raw.tokens) } : {}) };
    case 'notice': {
      const level = raw.level === 'warn' || raw.level === 'error' ? raw.level : 'info';
      return { ...base, kind: 'notice', level, text: text(raw.text, `${where}.text`) };
    }
    case 'tool': {
      const category = CATEGORIES.includes(raw.category as ToolCategory) ? (raw.category as ToolCategory) : 'other';
      const tool = str(raw.tool) || category;
      const title = str(raw.title)?.trim() || tool;
      // still «running» in an archive means it never finished there
      let status = STATUSES.includes(raw.status as ToolStatus) ? (raw.status as ToolStatus) : 'done';
      if (status === 'running' || status === 'pending') status = 'interrupted';
      const it: ChatItem = { ...base, kind: 'tool', tool, category, title, input: raw.input ?? null, status };
      if (str(raw.subtitle)) it.subtitle = raw.subtitle as string;
      if (typeof raw.output === 'string') it.output = raw.output;
      if (raw.exitCode === null || num(raw.exitCode) !== undefined) it.exitCode = raw.exitCode as number | null;
      const d = diffs(raw.diffs, `${where}.diffs`);
      if (d) it.diffs = d;
      if (num(raw.durationMs) !== undefined) it.durationMs = num(raw.durationMs);
      return it;
    }
    default:
      throw new Error(`${where}.kind: одно из user, assistant, thinking, tool, notice (было ${JSON.stringify(raw.kind)})`);
  }
}

/**
 * Check an import and bring it to a clean `ImportFile` (throws with the place of the problem: `items[12].text: …`).
 * Attachments' paths are left as given — the CLI resolves and copies them; `project` is not checked against the disk here.
 */
export function normalizeImport(raw: unknown): ImportFile & { id: string } {
  if (!isObj(raw)) throw new Error('файл импорта должен быть JSON-объектом');
  if (raw.format !== IMPORT_FORMAT) throw new Error(`format: должно быть "${IMPORT_FORMAT}" (было ${JSON.stringify(raw.format)})`);
  if (!isObj(raw.source) || typeof raw.source.app !== 'string' || !raw.source.app.trim()) throw new Error('source.app: откуда переписка («Claude Code», «Cursor», «ChatGPT»…)');
  if (!Array.isArray(raw.items) || !raw.items.length) throw new Error('items: нужен непустой массив');
  const id = importId(raw as { id?: unknown; source?: { app?: unknown; sessionId?: unknown } });

  const items = raw.items.map(item);
  // ids: unique; subagent links only to items that exist
  const seen = new Set<string>();
  for (const it of items) {
    let k = it.id;
    for (let n = 2; seen.has(k); n++) k = `${it.id}-${n}`;
    it.id = k;
    seen.add(k);
  }
  for (const it of items) if (it.parentId && !seen.has(it.parentId)) delete it.parentId;

  const src = raw.source;
  const source: ImportFile['source'] = { app: (src.app as string).trim().slice(0, 80), importedAt: toMs(src.importedAt) ?? Date.now() };
  if (str(src.host)?.trim()) source.host = (src.host as string).trim().slice(0, 80);
  if (str(src.cwd)?.trim()) source.cwd = (src.cwd as string).trim();
  if (str(src.sessionId)?.trim()) source.sessionId = (src.sessionId as string).trim();

  let project: string | undefined;
  if (raw.project !== undefined && raw.project !== null && raw.project !== '') {
    if (typeof raw.project !== 'string' || !path.isAbsolute(raw.project)) throw new Error('project: абсолютный путь папки проекта на этом сервере');
    project = path.resolve(raw.project);
  }
  const mode: ChatMode = raw.mode === 'chat' || raw.mode === 'code' ? raw.mode : project || source.cwd ? 'code' : 'chat';
  if (mode === 'chat') project = undefined;

  const times = items.map((it) => it.ts).filter((t): t is number => !!t);
  const createdAt = toMs(raw.createdAt) ?? (times.length ? Math.min(...times) : Date.now());
  const updatedAt = toMs(raw.updatedAt) ?? (times.length ? Math.max(...times) : createdAt);
  const firstUser = items.find((it) => it.kind === 'user');
  const title = (str(raw.title)?.trim() || (firstUser?.kind === 'user' ? firstUser.text.trim().split('\n')[0] : '') || 'Импортированный чат').slice(0, 140);

  const out: ImportFile & { id: string } = { format: IMPORT_FORMAT, id, title, mode, source, createdAt, updatedAt: Math.max(updatedAt, createdAt), items };
  if (project) out.project = project;
  if (str(raw.model)) out.model = raw.model as string;
  return out;
}

/** «Cursor · MacBook» */
export function sourceLabel(s: { app: string; host?: string }): string {
  return [s.app, s.host].filter(Boolean).join(' · ');
}
