import { ArrowDownIcon } from 'lucide-react';
import type { AgentKind, ChatAgent, ChatStatus, ChatSummary } from '@mcc-agents/protocol';
import { cn } from '@/lib/utils';

export const AGENT_NAME: Record<AgentKind, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };

/** Who had the chat: the agent's name, or for an imported chat — where it came from («Cursor · MacBook»). */
export function chatSource(c: Pick<ChatSummary, 'agent' | 'imported'>): string {
  if (c.agent === 'imported') return [c.imported?.app || 'Импорт', c.imported?.host].filter(Boolean).join(' · ');
  return AGENT_NAME[c.agent];
}

const MARK: Record<AgentKind, { letter: string; cls: string }> = {
  claude: { letter: 'C', cls: 'bg-claude' },
  codex: { letter: 'X', cls: 'bg-codex text-background' },
  antigravity: { letter: 'A', cls: 'bg-antigravity' },
  opencode: { letter: 'O', cls: 'bg-opencode text-background' },
};

/**
 * Small square mark: orange "C" for Claude, slate "X" for Codex, blue "A" for Antigravity, near-black "O" for OpenCode;
 * an imported chat — a white down arrow on black.
 */
export function AgentMark({ agent, className }: { agent: ChatAgent; className?: string }) {
  if (agent === 'imported')
    return (
      <span
        role="img"
        aria-label="Импортированный чат"
        title="Импортированный чат"
        className={cn('inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-black text-white', className)}
      >
        <ArrowDownIcon className="size-2.5!" strokeWidth={3} aria-hidden="true" />
      </span>
    );
  return (
    <span
      aria-label={AGENT_NAME[agent]}
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] font-mono text-[10px] font-bold leading-none text-white',
        MARK[agent].cls,
        className,
      )}
    >
      {MARK[agent].letter}
    </span>
  );
}

export function StatusDot({ status, unread, className }: { status: ChatStatus; unread?: boolean; className?: string }) {
  if (status === 'running' || status === 'starting')
    return (
      <span className={cn('relative inline-flex size-2 shrink-0', className)} aria-label="работает">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-info opacity-60" />
        <span className="relative inline-flex size-2 rounded-full bg-info" />
      </span>
    );
  if (status === 'waiting') return <span className={cn('inline-flex size-2 shrink-0 rounded-full bg-warning', className)} aria-label="ждёт подтверждения" />;
  if (status === 'error') return <span className={cn('inline-flex size-2 shrink-0 rounded-full bg-destructive', className)} aria-label="ошибка" />;
  if (unread) return <span className={cn('inline-flex size-2 shrink-0 rounded-full bg-foreground/70', className)} aria-label="новое" />;
  return null;
}
