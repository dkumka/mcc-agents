import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, type AgentKind, type ChatMode } from '@mcc-agents/protocol';

const home = os.homedir();

/** Public installation defaults. Only the selected CLI adapters will be started. */
export function installation(env: NodeJS.ProcessEnv): { agents: AgentKind[]; defaultMode: ChatMode } {
  const defaultMode = env.AGENTD_DEFAULT_MODE ?? 'code';
  if (defaultMode !== 'code' && defaultMode !== 'chat') throw new Error('AGENTD_DEFAULT_MODE must be chat or code');
  const agents: AgentKind[] = [];
  for (const value of env.AGENTD_AGENTS?.split(',') ?? AGENTS) {
    const name = value.trim().toLowerCase();
    const agent = AGENTS.find((a) => a === name);
    if (!agent) throw new Error(`AGENTD_AGENTS must be a comma-separated selection of ${AGENTS.join(', ')}`);
    if (!agents.includes(agent)) agents.push(agent);
  }
  return { agents, defaultMode };
}

export const config = {
  version: '0.1.0',
  ...installation(process.env),
  home,
  /** nginx → agentd (API + WebSocket). Group codeweb, 660. */
  socket: process.env.AGENTD_SOCKET ?? '/run/mcc-agents/agentd.sock',
  /** Owner-only socket for an `ssh -L` tunnel: serves API/WS and proxies the rest to Next. */
  localSocket: process.env.AGENTD_LOCAL_SOCKET ?? '/run/mcc-agents/local.sock',
  /** Optional TCP listener (host:port) — dev only. */
  tcp: process.env.AGENTD_TCP ?? '',
  nextUrl: process.env.AGENTD_NEXT_URL ?? 'http://127.0.0.1:3110',
  /** Local speech-to-text service (mcc-voice-local, GigaAM-v4 ONNX int8). Empty string disables it. */
  localVoiceUrl: process.env.AGENTD_LOCAL_VOICE_URL ?? 'http://127.0.0.1:3119',
  dataDir: process.env.AGENTD_DATA ?? path.join(home, '.local/share/mcc-agents'),
  claudeBin: process.env.CLAUDE_BIN ?? 'claude',
  codexBin: process.env.CODEX_BIN ?? 'codex',
  /** Antigravity CLI — the official installer puts it into ~/.local/bin (not always on the service's PATH). */
  agyBin: process.env.AGY_BIN ?? path.join(home, '.local/bin/agy'),
  /** OpenCode executable; set OPENCODE_BIN for a different installation path. */
  opencodeBin: process.env.OPENCODE_BIN ?? path.join(home, '.npm-global/bin/opencode'),
  claudeProjects: path.join(home, '.claude/projects'),
  /**
   * Agents' own files the viewer may show: Antigravity artifacts (brain/<conversation>/: plans, tasks, walkthroughs) and
   * Claude plans. Only these folders: ~/.gemini/antigravity-cli itself holds the CLI's login.
   */
  readRoots: [path.join(home, '.gemini/antigravity-cli/brain'), path.join(home, '.claude/plans')],
  /** Conversations outside projects ("Чат" mode): one folder per chat inside. */
  chatRoot: process.env.AGENTD_CHAT_ROOT ?? path.join(home, 'chat'),
  /** Folders whose sub-folders are offered as projects. */
  projectRoots: (process.env.AGENTD_PROJECT_ROOTS ?? path.join(home, 'dev')).split(':'),
  /** Close an idle Claude process after this long (no turn, no approvals, no background tasks). */
  claudeIdleMs: Number(process.env.AGENTD_CLAUDE_IDLE_MS ?? 20 * 60_000),
  /** Telegram via /usr/local/bin/notify when a chat finishes / needs approval and nobody is looking. */
  notify: process.env.AGENTD_NOTIFY !== '0',
  /** The agents' Telegram bot (one poller per token: a test instance runs with AGENTD_TELEGRAM=0). */
  telegram: process.env.AGENTD_TELEGRAM !== '0',
  notifyBin: process.env.AGENTD_NOTIFY_BIN ?? 'notify',
  publicUrl: process.env.AGENTD_PUBLIC_URL ?? 'https://agents.mcc.klemid.ru',
  /** Entrypoint tag written into Claude sessions (makes them visible in `claude --resume`). */
  claudeEntrypoint: 'mcc-agents',
  codexClientName: 'mcc_agents',
  /** Max chars of a tool output sent over the wire inline (full output via /api/output). */
  inlineOutputMax: 24_000,
};

/** Paths the file API may read. */
export function allowedPath(p: string): boolean {
  const abs = path.resolve(p);
  let resolved: string;
  try {
    resolved = fs.realpathSync(abs);
  } catch {
    return false;
  }
  const roots = [...config.projectRoots, config.chatRoot, path.join(config.dataDir, 'uploads'), ...config.readRoots];
  const inRoot = roots.some((root) => {
    const allowed = path.resolve(root);
    return resolved === allowed || resolved.startsWith(allowed + '/');
  });
  return inRoot && !resolved.split(path.sep).some((part) =>
    part === '.git' || part === '.ssh' || part === '.npmrc' || part === '.env' || part.startsWith('.env.')
  );
}
