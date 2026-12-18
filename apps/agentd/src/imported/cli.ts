/**
 * Import chats converted to `mcc-import/v1` (docs/IMPORT.md):
 *
 *   node apps/agentd/src/imported/cli.ts [--dry-run] <file.json | folder>…
 *
 * Checks each file, copies its attachments (paths relative to the file) into uploads/import/<id>/ and writes
 * imported/<id>.json — the daemon lists it within ~10 s, no restart. The same id again replaces the chat.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachedFile, ImportFile } from '@mcc-agents/protocol';
import { config } from '../config.ts';
import { mimeOf } from '../mime.ts';
import { MAX_UPLOAD, safeName } from '../uploads.ts';
import { IMPORT_DIR, IMPORT_FILES, importFile, importFilesDir, normalizeImport } from './format.ts';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const inputs = args.filter((a) => !a.startsWith('--'));
const guide = path.resolve(import.meta.dirname, '../../../../docs/IMPORT.md');
if (!inputs.length || args.includes('--help')) {
  console.log(`node ${path.relative(process.cwd(), import.meta.filename) || import.meta.filename} [--dry-run] <file.json | folder>…`);
  console.log(`Формат mcc-import/v1 и как переводить архивы — ${fs.existsSync(guide) ? guide : 'docs/IMPORT.md репозитория mcc-agents'}.`);
  process.exit(args.includes('--help') ? 0 : 2);
}

const short = (p: string) => (p.startsWith(config.home + '/') ? `~${p.slice(config.home.length)}` : p);
const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function filesOf(input: string): string[] {
  const abs = path.resolve(input);
  if (isDir(abs)) return fs.readdirSync(abs).filter((n) => n.endsWith('.json')).sort().map((n) => path.join(abs, n));
  if (!fs.existsSync(abs)) throw new Error(`нет такого файла: ${input}`);
  return [abs];
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Copy the attachments into `stage`; paths in the items point to their final place (`final`). Only files inside the
 * folder of the import file (the unpacked archive) — or of this chat's earlier import — are taken: an archive is data
 * from elsewhere, it must not pull arbitrary server files (keys, other projects) into the chat.
 */
function attachments(f: ImportFile & { id: string }, base: string, stage: string, final: string, warn: (s: string) => void) {
  const own = importFilesDir(f.id) + '/';
  const roots = [real(base) + '/', real(importFilesDir(f.id)) + '/'];
  let n = 0;
  for (const it of f.items) {
    if (it.kind !== 'user' || !it.files) continue;
    const kept: AttachedFile[] = [];
    for (const a of it.files) {
      const src = path.isAbsolute(a.path) ? a.path : path.resolve(base, a.path);
      let st: fs.Stats | null = null;
      try {
        st = fs.statSync(src);
      } catch {}
      if (st?.isFile() && !roots.some((r) => real(src).startsWith(r))) {
        warn(`${it.id}: вложение вне папки импорта пропущено — ${a.path} (положите файлы рядом с JSON)`);
        it.text = `${it.text}${it.text ? '\n\n' : ''}(вложение «${a.name}» не импортировано)`;
        continue;
      }
      if (!st?.isFile()) {
        warn(`${it.id}: вложение не найдено — ${a.path}`);
        it.text = `${it.text}${it.text ? '\n\n' : ''}(вложение «${a.name}» не найдено при импорте)`;
        continue;
      }
      if (st.size > MAX_UPLOAD) {
        warn(`${it.id}: вложение больше ${MAX_UPLOAD / 1024 / 1024} МБ пропущено — ${a.path}`);
        it.text = `${it.text}${it.text ? '\n\n' : ''}(вложение «${a.name}» не импортировано: слишком большое)`;
        continue;
      }
      // an already imported file (a re-import of this chat) keeps its name
      const name = src.startsWith(own) ? path.basename(src) : `${randomUUID().slice(0, 8)}-${safeName(a.name || path.basename(src))}`;
      if (!dry) fs.copyFileSync(src, path.join(stage, name));
      kept.push({ path: path.join(final, name), name: a.name || path.basename(src), size: st.size, mediaType: a.mediaType || mimeOf(src) });
      n++;
    }
    it.files = kept.length ? kept : undefined;
  }
  return n;
}

let failed = 0;
const done: string[] = [];
for (const input of inputs) {
  let list: string[];
  try {
    list = filesOf(input);
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`);
    failed++;
    continue;
  }
  for (const file of list) {
    const warns: string[] = [];
    const warn = (s: string) => warns.push(s);
    let stage = '';
    try {
      const f = normalizeImport(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (f.project && !isDir(f.project)) warn(`проекта ${f.project} на сервере нет — чат будет в разделе «Импортированные»`);
      const final = importFilesDir(f.id);
      if (!dry) {
        fs.mkdirSync(IMPORT_DIR, { recursive: true, mode: 0o700 });
        fs.mkdirSync(IMPORT_FILES, { recursive: true, mode: 0o700 });
        stage = `${final}.tmp-${randomUUID().slice(0, 6)}`;
        fs.mkdirSync(stage, { mode: 0o700 });
      }
      const nFiles = attachments(f, path.dirname(file), stage, final, warn);
      const target = importFile(f.id);
      const existed = fs.existsSync(target);
      if (!dry) {
        const tmp = `${target}.tmp-${randomUUID().slice(0, 6)}`;
        fs.writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
        fs.rmSync(final, { recursive: true, force: true });
        if (nFiles) fs.renameSync(stage, final);
        else fs.rmSync(stage, { recursive: true, force: true });
        stage = '';
        fs.renameSync(tmp, target);
      }
      const where =
        f.mode === 'chat' ? 'беседа (вкладка «Чат», по дате)' : f.project && isDir(f.project) ? `проект ${short(f.project)}` : 'раздел «Импортированные» во вкладке «Код»';
      const steps = f.items.length;
      console.log(
        `${dry ? '·' : '✓'} «${f.title}» → imported:${f.id}${existed ? ' (заменён)' : ''} · элементов: ${steps}` +
          `${nFiles ? ` · вложений ${nFiles}` : ''} · ${where}${dry ? ' — проверка, ничего не записано' : ''}`,
      );
      for (const w of warns) console.log(`  ⚠ ${w}`);
      done.push(f.id);
    } catch (e) {
      console.error(`✗ ${short(file)}: ${(e as Error).message}`);
      for (const w of warns) console.error(`  ⚠ ${w}`);
      if (stage) fs.rmSync(stage, { recursive: true, force: true });
      failed++;
    }
  }
}
if (done.length && !dry) console.log(`Готово: ${done.length}. Оболочка покажет их в течение ~10 секунд (${short(IMPORT_DIR)}).`);
process.exit(failed ? 1 : 0);
