import { toLogin } from '@/lib/auth';
import type { AgentCapabilities, AgentKind, AttachedFile, DirEntry, GitStatus, ProjectInfo, VoiceRecord } from '@mcc-agents/protocol';

/** /api/locate: does a path exist, and which files have the same name if not. */
export interface Located {
  path: string;
  status: 'ok' | 'choose' | 'not_found' | 'forbidden' | 'eacces' | 'not_file';
  size?: number;
  matches: string[];
  /** For 'not_found': where the server looked (see locate.ts). */
  searched?: { cwd?: string; roots: string[]; repos: number };
}

/** What the viewer knows about a path an agent wrote (see ViewerFile). */
export interface LocateQuery {
  cwd?: string;
  bare?: boolean;
  hints?: string[];
  touched?: string[];
  rel?: string;
}

async function get<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  const r = await fetch(`/api/${path}${q.size ? `?${q}` : ''}`, { cache: 'no-store' });
  if (r.status === 401) toLogin();
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body as T;
}

export const api = {
  projects: () => get<ProjectInfo[]>('projects'),
  caps: (agent: AgentKind, cwd?: string) => get<AgentCapabilities>('caps', { agent, cwd }),
  files: (cwd: string, q: string) => get<string[]>('files', { cwd, q }),
  ls: (path: string) => get<DirEntry[]>('ls', { path }),
  file: (path: string) => get<{ path: string; content: string; size: number; truncated: boolean; binary: boolean }>('file', { path }),
  locate: (path: string, o: LocateQuery = {}) =>
    get<Located>('locate', {
      path,
      cwd: o.cwd,
      bare: o.bare ? '1' : undefined,
      hints: o.hints?.length ? o.hints.join('\n') : undefined,
      touched: o.touched?.length ? o.touched.join('\n') : undefined,
      rel: o.rel,
    }),
  git: (cwd: string) => get<GitStatus>('git', { cwd }),
  /** Signed link for the isolated HTML preview (the page's folder, 24 h). */
  previewLink: (path: string) => get<{ url: string; expires: number }>('preview-link', { path }),
  uploads: () => get<{ dir: string; files: number; bytes: number }>('uploads'),
  voice: () => get<{ records: VoiceRecord[]; bytes: number; dir: string }>('voice'),
  output: (chatId: string, itemId: string) => get<{ output: string }>('output', { chatId, itemId }),
  taskOutput: (chatId: string, taskId: string) => get<{ output: string; file: string }>('task-output', { chatId, taskId }),
};

/** Upload any file for the agent (stored on the server, outside the project). XHR — for the progress bar. */
export function uploadFile(file: File, onProgress?: (p: number) => void): { promise: Promise<AttachedFile>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<AttachedFile>((resolve, reject) => {
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'file'));
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status === 401) toLogin();
      let body: { error?: string } & Partial<AttachedFile> = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && body.path) resolve(body as AttachedFile);
      else reject(new Error(body.error ?? (xhr.status === 413 ? 'Файл слишком большой' : `Ошибка загрузки (${xhr.status})`)));
    };
    xhr.onerror = () => reject(new Error('Нет связи с сервером'));
    xhr.onabort = () => reject(new Error('Отменено'));
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

const capsCache = new Map<string, { at: number; p: Promise<AgentCapabilities> }>();
export function capsCached(agent: AgentKind, cwd?: string) {
  const key = `${agent}|${cwd ?? ''}`;
  const hit = capsCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.p;
  const p = api.caps(agent, cwd);
  p.catch(() => capsCache.delete(key));
  capsCache.set(key, { at: Date.now(), p });
  return p;
}

/** Delete one stored dictation (or all of them). */
export async function deleteVoice(id: string | 'all'): Promise<number> {
  const r = await fetch(`/api/voice/delete?${id === 'all' ? 'all=1' : `id=${encodeURIComponent(id)}`}`, { method: 'POST' });
  if (r.status === 401) toLogin();
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body.deleted ?? 0;
}

/** New project folder in ~/dev (optionally `git init`). */
export async function createProject(name: string, git: boolean): Promise<{ path: string; gitError?: string }> {
  const r = await fetch('/api/projects/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, git }) });
  if (r.status === 401) toLogin();
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body;
}
