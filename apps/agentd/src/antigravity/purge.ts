import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';
import { logger } from '../log.ts';

const log = logger('antigravity');
export const AGY_ROOT = path.join(config.home, '.gemini/antigravity-cli');

/**
 * What `agy conversations clean` leaves of a deleted conversation's summary (title, first message):
 * - its row in conversation_summaries.db;
 * - its entry in jetbox_summaries_proto.pb — a protobuf map conversation id → summary (top level: repeated field 1, each
 *   entry {1: id, 2: summary}). Every new agy process reads this file at start and puts the rows back into the database,
 *   and a running one writes its memory back on exit — so purge while no agy acp of ours is running.
 * agy itself already reports such a conversation «not found». Only ids without a conversations/<id>.db are touched.
 */
export function purgeAgy(ids: string[]): number {
  const gone = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id) && !fs.existsSync(path.join(AGY_ROOT, 'conversations', `${id}.db`)));
  if (!gone.length) return 0;
  return purgeRows(gone) + purgeJetbox(gone);
}

function purgeRows(ids: string[]): number {
  const file = path.join(AGY_ROOT, 'conversation_summaries.db');
  if (!fs.existsSync(file)) return 0;
  let db: DatabaseSync | undefined;
  let n = 0;
  try {
    db = new DatabaseSync(file, { timeout: 5000 });
    const del = db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?');
    for (const id of ids) n += Number(del.run(id).changes);
  } catch (e) {
    log.warn('conversation_summaries.db', e);
  } finally {
    db?.close();
  }
  return n;
}

function varint(b: Buffer, i: number): [number, number] {
  let r = 0;
  let mul = 1;
  for (;;) {
    if (i >= b.length) throw new Error('truncated varint');
    const x = b[i++];
    r += (x & 0x7f) * mul;
    mul *= 128;
    if (x < 0x80) return [r, i];
  }
}

/** Top-level map entries whose key is one of `ids` are cut out; every other byte stays as it was. */
function purgeJetbox(ids: string[]): number {
  const file = path.join(AGY_ROOT, 'jetbox_summaries_proto.pb');
  let b: Buffer;
  try {
    b = fs.readFileSync(file);
  } catch {
    return 0;
  }
  const drop = new Set(ids);
  const keep: Buffer[] = [];
  let n = 0;
  try {
    let i = 0;
    while (i < b.length) {
      const start = i;
      const [key, a] = varint(b, i);
      if (key !== ((1 << 3) | 2)) throw new Error(`unexpected field ${key >> 3}/${key & 7}`);
      const [len, c] = varint(b, a);
      if (c + len > b.length) throw new Error('truncated entry');
      const entry = b.subarray(c, c + len);
      i = c + len;
      // entry: field 1 (string) = conversation id
      let id = '';
      const [k1, d] = varint(entry, 0);
      if (k1 === ((1 << 3) | 2)) {
        const [l1, e] = varint(entry, d);
        id = entry.subarray(e, e + l1).toString('utf8');
      }
      if (drop.has(id)) n++;
      else keep.push(b.subarray(start, i));
    }
  } catch (e) {
    log.warn(`jetbox_summaries_proto.pb: unknown format, left as is (${(e as Error).message})`);
    return 0;
  }
  if (!n) return 0;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat(keep), { mode: fs.statSync(file).mode & 0o777 });
  fs.renameSync(tmp, file);
  return n;
}

// one-off cleanup: node apps/agentd/src/antigravity/purge.ts <id>… (no agy acp running)
if (import.meta.main) console.log(`purged: ${purgeAgy(process.argv.slice(2))}`);
