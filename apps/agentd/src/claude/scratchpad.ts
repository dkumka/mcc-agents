import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

function hasImageHeader(file: string): boolean {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(12);
    if (fs.readSync(fd, header) < header.length) return false;
    switch (path.extname(file).toLowerCase()) {
      case '.png': return header.toString('hex', 0, 8) === '89504e470d0a1a0a';
      case '.jpg':
      case '.jpeg': return header.toString('hex', 0, 3) === 'ffd8ff';
      case '.gif': return /^GIF8[79]a$/.test(header.toString('latin1', 0, 6));
      case '.webp': return header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8) === 'WEBP';
      default: return false;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Claude Code puts screenshots next to scripts and logs. Only expose individual
// raster images of an existing session to /api/raw and the viewer's /api/locate.
export function scratchpadImage(file: string): boolean {
  const uid = process.getuid?.();
  const root = `/tmp/claude-${uid}`;
  if (uid === undefined || !file.startsWith(root + '/')) return false;
  const parts = file.slice(root.length + 1).split('/');
  const [project, session, dir, name] = parts;
  if (parts.length !== 4 || dir !== 'scratchpad' || !/^-[a-zA-Z0-9-]+$/.test(project)
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session)
    || !/^[^.].*\.(?:png|jpe?g|webp|gif)$/i.test(name)) return false;
  try {
    if (fs.realpathSync(file) !== file || fs.statSync(root).uid !== uid) return false;
    const st = fs.statSync(file);
    return st.isFile() && st.uid === uid && st.nlink === 1
      && fs.statSync(path.join(config.claudeProjects, project, session + '.jsonl')).isFile()
      && hasImageHeader(file);
  } catch {
    return false;
  }
}
