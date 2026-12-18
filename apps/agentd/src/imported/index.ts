import fs from 'node:fs';
import path from 'node:path';
import type { AgentCapabilities, ChatSummary, ImportFile, ImportSource } from '@mcc-agents/protocol';
import type { Chat } from '../chat.ts';
import type { Adapter, Hub } from '../hub.ts';
import { logger } from '../log.ts';
import { dropThumb } from '../raw.ts';
import { ID_RE, IMPORT_DIR, IMPORTED_READ_ONLY as READ_ONLY, importFile, importFilesDir, normalizeImport } from './format.ts';

const log = logger('imported');

interface Entry {
  mtimeMs: number;
  size: number;
  /** null — the file is broken (logged once per change). */
  head: Omit<ImportFile, 'items'> & { id: string; imported: ImportSource } | null;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Imported chats (`agent: 'imported'`): dialogues from elsewhere, one `imported/<id>.json` each (docs/IMPORT.md).
 * No CLI behind them: the list and the history come from the files, everything else is refused — such a chat goes on
 * as a handoff to a real agent (hub `handoff`).
 */
export class ImportedAdapter implements Adapter {
  readonly agent = 'imported' as const;
  private hub: Hub;
  private files = new Map<string, Entry>();

  constructor(hub: Hub) {
    this.hub = hub;
  }

  private read(id: string): (ImportFile & { id: string }) {
    const f = normalizeImport(JSON.parse(fs.readFileSync(importFile(id), 'utf8')));
    // the name of the file wins: it is what the CLI wrote and what deletion removes
    f.id = id;
    return f;
  }

  async list(): Promise<ChatSummary[]> {
    let names: string[];
    try {
      names = fs.readdirSync(IMPORT_DIR).filter((n) => n.endsWith('.json'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: ChatSummary[] = [];
    const present = new Set<string>();
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!ID_RE.test(id)) continue;
      present.add(id);
      let st: fs.Stats;
      try {
        st = fs.statSync(path.join(IMPORT_DIR, name));
      } catch {
        continue;
      }
      let e = this.files.get(id);
      if (!e || e.mtimeMs !== st.mtimeMs || e.size !== st.size) {
        const changed = !!e;
        try {
          const { items, ...head } = this.read(id);
          void items;
          e = { mtimeMs: st.mtimeMs, size: st.size, head: { ...head, imported: { app: head.source.app, host: head.source.host, cwd: head.source.cwd, importedAt: head.source.importedAt ?? st.mtimeMs } } };
        } catch (err) {
          log.warn(`${name}: ${(err as Error).message}`);
          e = { mtimeMs: st.mtimeMs, size: st.size, head: null };
        }
        this.files.set(id, e);
        // imported again while open: show the new history
        const chat = changed ? this.hub.peek(`imported:${id}`) : undefined;
        if (chat?.loaded) this.load(chat).then(() => this.hub.reloaded(chat)).catch(() => {});
      }
      const h = e.head;
      if (!h) continue;
      // a project that is gone (renamed, deleted): the chat goes to «Импортированные»
      const cwd = h.mode === 'code' && h.project && isDir(h.project) ? h.project : '';
      out.push({
        id: `imported:${id}`,
        agent: 'imported',
        nativeId: id,
        cwd,
        title: h.title,
        createdAt: h.createdAt ?? st.mtimeMs,
        updatedAt: h.updatedAt ?? st.mtimeMs,
        status: 'idle',
        origin: 'other',
        model: h.model,
        mode: h.mode,
        imported: h.imported,
      });
    }
    for (const id of this.files.keys()) if (!present.has(id)) this.files.delete(id);
    return out;
  }

  async load(chat: Chat): Promise<void> {
    const f = this.read(chat.nativeId);
    chat.resetItems(f.items);
    chat.state.settings = {};
  }

  async remove(chat: Chat): Promise<void> {
    const id = chat.nativeId;
    if (!ID_RE.test(id)) throw new Error('неверный id импорта');
    fs.rmSync(importFile(id), { force: true });
    const dir = importFilesDir(id);
    try {
      for (const n of fs.readdirSync(dir)) dropThumb(path.join(dir, n));
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    this.files.delete(id);
    log.info(`removed ${id}`);
  }

  async prepare(): Promise<string> {
    throw new Error(READ_ONLY);
  }

  async fork(): Promise<string> {
    throw new Error(READ_ONLY);
  }

  async send(): Promise<void> {
    throw new Error(READ_ONLY);
  }

  async interrupt(): Promise<void> {}

  async decide(): Promise<void> {
    throw new Error(READ_ONLY);
  }

  async applySettings(): Promise<void> {
    throw new Error(READ_ONLY);
  }

  async stopTask(): Promise<void> {}

  async release(): Promise<void> {}

  async capabilities(): Promise<AgentCapabilities> {
    throw new Error(READ_ONLY);
  }

  isLive(): boolean {
    return false;
  }

  shutdown() {}
}
