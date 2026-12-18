'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import type { AgentKind, ChatSettings, ChatSummary, ProjectInfo, SendPayload } from '@mcc-agents/protocol';
import { AGENT_NAME, AgentMark } from '@/components/agent-badge';
import { NewProjectDialog } from '@/components/new-project-dialog';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api } from '@/lib/api';
import { HOME } from '@/lib/installation';
import { store, useStore } from '@/lib/store';
import { useCaps } from './chat-view';
import { Composer } from './composer';
import { ProjectPicker, newChatSettings } from './new-chat';
import { LimitsInline } from './status-bar';

/** The agent to go on with: a compact menu (the field below stays the main thing). */
function AgentSelect({ agents, agent, onChange }: { agents: AgentKind[]; agent: AgentKind; onChange: (a: AgentKind) => void }) {
  const limits = useStore((s) => s.limits);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="h-10 gap-1.5 px-2.5 text-[13px] font-medium md:h-8">
          <AgentMark agent={agent} />
          {AGENT_NAME[agent]}
          <ChevronDownIcon className="size-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        {agents.map((a) => (
          <DropdownMenuItem key={a} className="flex-col items-start gap-0.5 py-2" onClick={() => onChange(a)}>
            <span className="flex w-full items-center gap-2">
              <AgentMark agent={a} />
              <span className="flex-1 font-medium">{AGENT_NAME[a]}</span>
              {a === agent && <CheckIcon className="size-4" />}
            </span>
            <LimitsInline limits={limits} agent={a} plain className="pl-6 text-[11px] text-muted-foreground" />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The bottom of an imported chat: pick the agent (and, for a code chat, the project) and write the next message — it
 * starts that agent's chat with the whole imported history attached, and the agent answers as if the dialogue went on.
 */
export function ImportedContinue({ summary }: { summary: ChatSummary }) {
  const agents = useStore((s) => s.agents);
  const isChat = summary.mode === 'chat';
  const [agent, setAgent] = useState<AgentKind>(() => {
    const last = typeof window === 'undefined' ? null : localStorage.getItem('lastAgent');
    return agents.find((a) => a === last) ?? agents[0];
  });
  const [cwd, setCwd] = useState(summary.cwd);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [newProject, setNewProject] = useState(false);
  const [settings, setSettings] = useState<ChatSettings>({});
  const [sending, setSending] = useState(false);
  const caps = useCaps(agent, isChat ? HOME : cwd || HOME);

  useEffect(() => {
    if (!agents.includes(agent)) setAgent(agents[0]);
  }, [agents, agent]);
  useEffect(() => {
    if (isChat) return;
    api
      .projects()
      .then(setProjects)
      .catch(() => {});
  }, [isChat]);
  // the project the import was matched to (it may appear later: a re-import, a clone)
  useEffect(() => {
    if (summary.cwd) setCwd(summary.cwd);
  }, [summary.cwd]);
  useEffect(() => {
    if (caps) setSettings(newChatSettings(caps));
  }, [caps, agent]);

  const onSend = async (p: SendPayload) => {
    if (!isChat && !cwd) {
      toast.error('Выберите проект, в котором продолжить');
      throw new Error('no cwd');
    }
    setSending(true);
    try {
      const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v)) as ChatSettings;
      if (agent === 'claude' && clean.model === 'default') delete clean.model;
      localStorage.setItem('lastAgent', agent);
      const id = await store.handoff(summary.id, agent, clean, undefined, { cwd: isChat ? undefined : cwd, message: p });
      toast.success(`Продолжаем в ${AGENT_NAME[agent]}`, { description: 'Вся переписка передана файлом — агент ответит на ваше сообщение.' });
      store.navigate({ kind: 'chat', chatId: id });
    } catch (e) {
      toast.error((e as Error).message);
      throw e;
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-1.5 gap-y-1 px-3 pb-2 text-xs text-muted-foreground md:px-6">
        <span className="shrink-0">Продолжить с</span>
        <AgentSelect agents={agents} agent={agent} onChange={setAgent} />
        {!isChat && (
          <>
            <span className="shrink-0">в</span>
            {/* too narrow for one line (a phone) — the picker wraps to a line of its own */}
            <div className="min-w-40 max-w-full flex-1 sm:max-w-72 sm:flex-none">
              <ProjectPicker
                value={cwd}
                onChange={setCwd}
                projects={projects}
                onNew={() => setNewProject(true)}
                triggerClassName="h-10 text-[13px] md:h-8"
              />
            </div>
            <NewProjectDialog
              open={newProject}
              onOpenChange={setNewProject}
              onCreated={(p) => {
                setProjects((cur) => [{ path: p, name: p.split('/').pop() ?? p, lastActivity: Date.now(), chatCount: 0, isGit: true }, ...cur]);
                setCwd(p);
              }}
            />
          </>
        )}
      </div>
      {caps && !caps.available && (
        <div className="mx-auto mb-2 w-full max-w-3xl px-3 md:px-6">
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {AGENT_NAME[agent]} недоступен: {caps.error}
          </div>
        </div>
      )}
      <Composer
        draftKey={`continue:${summary.id}`}
        cwd={isChat ? HOME : cwd || HOME}
        caps={caps}
        settings={settings}
        onSettings={(st) => {
          setSettings((cur) => ({ ...cur, ...st }));
          store.pick(agent, st);
        }}
        busy={false}
        onSend={onSend}
        sending={sending}
        placeholder="Продолжите разговор…"
      />
      <div className="h-2" />
    </>
  );
}
