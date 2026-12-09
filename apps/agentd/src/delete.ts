import fs from 'node:fs';
import path from 'node:path';
import type { Chat } from './chat.ts';
import { CHAT_ROOT } from './chat-dirs.ts';
import { logger } from './log.ts';
import { dropThumb } from './raw.ts';
import { UPLOADS_DIR } from './uploads.ts';

const log = logger('delete');

/** Uploads (~/.local/share/mcc-agents/uploads/…) attached to the chat's messages, the history file of a handoff included. */
export function uploadsOf(chat: Chat): Set<string> {
  const out = new Set<string>();
  for (const it of chat.state.items) {
    if (it.kind !== 'user') continue;
    for (const f of it.files ?? []) {
      const abs = path.resolve(f.path);
      if (abs.startsWith(UPLOADS_DIR + '/')) out.add(abs);
    }
  }
  return out;
}

export function removeUploads(files: Iterable<string>): number {
  let n = 0;
  for (const abs of files) {
    if (!path.resolve(abs).startsWith(UPLOADS_DIR + '/')) continue;
    try {
      if (!fs.existsSync(abs) || fs.realpathSync(abs) !== path.resolve(abs)) continue;
      dropThumb(abs);
      fs.rmSync(abs, { force: true });
      n++;
    } catch (e) {
      log.warn(`cannot remove ${abs}`, e);
    }
  }
  return n;
}

/** A conversation's own folder (~/chat/<день>-<id>, a direct child of ~/chat) — never anything above it. */
export function isOwnChatFolder(cwd: string | undefined): cwd is string {
  if (!cwd) return false;
  const abs = path.resolve(cwd);
  return path.dirname(abs) === CHAT_ROOT && /^\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/.test(path.basename(abs));
}

/** rm -r of a conversation folder; previews of its pictures go first. */
export function removeChatFolder(dir: string) {
  if (!isOwnChatFolder(dir)) throw new Error(`не папка беседы: ${dir}`);
  let seen = 0;
  const walk = (d: string, depth: number) => {
    if (depth > 6 || seen > 5000) return;
    let list: fs.Dirent[] = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      seen++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) dropThumb(p);
    }
  };
  walk(dir, 0);
  fs.rmSync(dir, { recursive: true, force: true });
}
