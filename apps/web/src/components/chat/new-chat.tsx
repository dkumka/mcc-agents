'use client';

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { CheckIcon, ChevronsUpDownIcon, FolderIcon, FolderOpenIcon, FolderPlusIcon, GitBranchIcon, PinIcon } from 'lucide-react';
import { NewProjectDialog } from '@/components/new-project-dialog';
import { type AgentCapabilities, type AgentKind, type ChatMode, type ChatSettings, type ProjectInfo, type SendPayload, type TaskStage } from '@mcc-agents/protocol';
import { AGENT_NAME, AgentMark } from '@/components/agent-badge';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { useIsMobile } from '@/hooks/use-mobile';
import { api } from '@/lib/api';
import { projectLabel, resumeCommand, shortPath } from '@/lib/format';
import { store, useStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import { useCaps } from './chat-view';
import { Composer } from './composer';
import { LimitsInline } from './status-bar';

import { HOME } from '@/lib/installation';

function expand(p: string) {
  const t = p.trim();
  if (t === '~') return HOME;
  if (t.startsWith('~/')) return HOME + t.slice(1);
  return t.replace(/\/+$/, '');
}

export function ProjectPicker({
  value,
  onChange,
  projects,
  onNew,
  triggerClassName,
}: {
  value: string;
  onChange: (p: string) => void;
  projects: ProjectInfo[];
  onNew: () => void;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const custom = q.startsWith('/') || q.startsWith('~') ? expand(q) : '';
  // own filter, not cmdk's: its fuzzy match compares with the item values (full /home/… paths), so «~/dev/vpns» matched
  // nothing at all — not even the «this path» item (2026-12-07)
  const needle = q.trim().toLowerCase();
  const shown = !needle
    ? projects
    : projects.filter((p) => {
        if (custom && p.path.toLowerCase().startsWith(custom.toLowerCase())) return true;
        return `${projectLabel(p.path, p.name)} ${p.name} ${p.path} ${shortPath(p.path)}`.toLowerCase().includes(needle);
      });
  const exact = !!custom && projects.some((p) => p.path === custom);
  const newItem = (
    <CommandGroup>
      <CommandItem
        value="new-project"
        onSelect={() => {
          setOpen(false);
          onNew();
        }}
        className="py-2.5"
      >
        <FolderPlusIcon /> Новый проект…
      </CommandItem>
    </CommandGroup>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className={cn('h-11 w-full justify-between gap-2 px-3 text-left font-normal', triggerClassName)}>
          <span className="flex min-w-0 items-center gap-2">
            <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{value ? shortPath(value) : 'Выберите проект'}</span>
          </span>
          <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[min(32rem,calc(100vw-1.5rem))] p-0"
        align="start"
        // on phones the search field would pop the keyboard over the list
        onOpenAutoFocus={(e) => window.matchMedia('(pointer: coarse)').matches && e.preventDefault()}
      >
        <Command shouldFilter={false}>
          <CommandInput value={q} onValueChange={setQ} placeholder="Поиск или путь: ~/dev/…" className="h-11" />
          <CommandList className="max-h-[50vh]">
            <CommandEmpty>Ничего не найдено</CommandEmpty>
            {!needle && newItem}
            {custom && !exact && (
              <CommandGroup heading="Папка">
                <CommandItem
                  value={`custom:${custom}`}
                  onSelect={() => {
                    onChange(custom);
                    setOpen(false);
                  }}
                  className="py-2.5"
                >
                  <FolderIcon /> {shortPath(custom)}
                </CommandItem>
              </CommandGroup>
            )}
            {shown.length > 0 && (
            <CommandGroup heading="Проекты">
              {shown.map((p) => (
                <CommandItem
                  key={p.path}
                  value={`${projectLabel(p.path, p.name)} ${p.path}`}
                  onSelect={() => {
                    onChange(p.path);
                    setOpen(false);
                  }}
                  className="py-2.5"
                >
                  {p.isGit ? <GitBranchIcon /> : <FolderIcon />}
                  <span className="min-w-0 flex-1 truncate">
                    {projectLabel(p.path, p.name)}
                    <span className="ml-2 text-xs text-muted-foreground">{shortPath(p.path)}</span>
                  </span>
                  {p.chatCount > 0 && <span className="text-xs text-muted-foreground tabular">{p.chatCount}</span>}
                  {value === p.path && <CheckIcon />}
                </CommandItem>
              ))}
            </CommandGroup>
            )}
            {/* while searching, what was found comes first: Enter must open the folder, not «Новый проект…» */}
            {needle && newItem}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function autoMode(caps: AgentCapabilities): string | undefined {
  const has = (m: string) => caps.permissionModes.some((x) => x.id === m);
  return has('auto') ? 'auto' : has('on-request') ? 'on-request' : caps.defaults.permissionMode;
}

/**
 * Every new chat (Код, Чат, «Продолжить в другом агенте») starts with the model + effort chosen last time for this agent —
 * agentd keeps it (`lastSettings`, any device) and serves it as `caps.defaults`; where nothing was chosen yet — the agent's
 * defaults (Claude Opus 5.5 / Codex GPT-6.3 Astra / OpenCode DeepSeek V4.1 Flash at «high», Antigravity Gemini 4 Neon).
 * Permissions: always «Авто».
 */
export function newChatSettings(caps: AgentCapabilities): ChatSettings {
  return { model: caps.defaults.model, effort: caps.defaults.effort, permissionMode: autoMode(caps) };
}

export function NewChat({ initialCwd, initialAgent, draft, mode = 'code' }: { initialCwd?: string; initialAgent?: AgentKind; draft?: string; mode?: ChatMode }) {
  return mode === 'chat' ? <NewConversation draft={draft} key="chat" initialAgent={initialAgent} /> : <NewProjectChat draft={draft} key="code" initialCwd={initialCwd} initialAgent={initialAgent} />;
}

export function AgentCards({ agent, onChange, compact, agents }: { agent: AgentKind; onChange: (a: AgentKind) => void; compact?: boolean; agents: AgentKind[] }) {
  const limits = useStore((s) => s.limits);
  return (
    // four agents — always 2×2: in a row they were too narrow (names cut, limits in a column)
    <div className={cn('grid gap-2', agents.length === 1 ? 'grid-cols-1' : agents.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
      {agents.map((a) => (
        <button
          key={a}
          type="button"
          onClick={() => onChange(a)}
          className={cn(
            // name on top (never cut), short limits below — they wrap instead of being cut off
            'flex min-w-0 flex-col items-start justify-center gap-1 rounded-xl border px-2.5 text-left transition-colors',
            compact ? 'min-h-12 py-1.5' : 'min-h-14 py-2',
            agent === a ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/50',
          )}
        >
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <AgentMark agent={a} className="size-5 text-[11px]" />
            <span className="truncate text-[13px] font-medium">{AGENT_NAME[a]}</span>
          </span>
          <LimitsInline limits={limits} agent={a} plain className="text-[11px] text-muted-foreground" />
        </button>
      ))}
    </div>
  );
}

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'Доброй ночи' : h < 12 ? 'Доброе утро' : h < 18 ? 'Добрый день' : 'Добрый вечер';
}

function NewChatOptions({
  title,
  onTitle,
  pinned,
  onPinned,
  inProgress,
  onInProgress,
  stacked,
  placeholder = 'Название задачи (необязательно)',
}: {
  title: string;
  onTitle: (v: string) => void;
  pinned: boolean;
  onPinned: (v: boolean) => void;
  inProgress: boolean;
  onInProgress: (v: boolean) => void;
  stacked?: boolean;
  placeholder?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-2', !stacked && 'sm:flex-row sm:items-center')}>
      <Input
        value={title}
        onChange={(e) => onTitle(e.target.value)}
        placeholder={placeholder}
        aria-label="Название чата"
        maxLength={140}
        autoComplete="off"
        enterKeyHint="next"
        className={cn('h-11 px-3', !stacked && 'sm:flex-1')}
      />
      <div className={cn('grid grid-cols-2 gap-2', !stacked && 'sm:flex sm:shrink-0')}>
        <button
          type="button"
          aria-pressed={pinned}
          onClick={() => onPinned(!pinned)}
          className={cn(
            'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border px-3 text-xs font-medium whitespace-nowrap transition-colors sm:h-11',
            pinned
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300'
              : 'border-input bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground dark:bg-input/30',
          )}
        >
          <PinIcon className={cn('size-3.5 shrink-0', pinned && 'fill-current')} />
          <span>Закрепить</span>
          {pinned && <CheckIcon className="size-3.5 shrink-0" />}
        </button>
        <button
          type="button"
          aria-pressed={inProgress}
          onClick={() => onInProgress(!inProgress)}
          className={cn(
            'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border px-3 text-xs font-medium whitespace-nowrap transition-colors sm:h-11',
            inProgress
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300'
              : 'border-input bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground dark:bg-input/30',
          )}
        >
          <span className={cn('size-2 shrink-0 rounded-full', inProgress ? 'bg-emerald-600 dark:bg-emerald-400' : 'border border-current')} />
          <span>В работе</span>
          {inProgress && <CheckIcon className="size-3.5 shrink-0" />}
        </button>
      </div>
    </div>
  );
}

/** "Чат" mode: no project, a fresh folder per conversation is made by the server. */
function NewConversation({ initialAgent, draft }: { initialAgent?: AgentKind; draft?: string }) {
  const agents = useStore((s) => s.agents);
  const [agent, setAgent] = useState<AgentKind>(initialAgent ?? agents[0]);
  const [settings, setSettings] = useState<ChatSettings>({});
  const [title, setTitle] = useState('');
  const [pinned, setPinned] = useState(false);
  const [inProgress, setInProgress] = useState(false);
  const [sending, setSending] = useState(false);
  const isMobile = useIsMobile();
  const caps = useCaps(agent, HOME);
  const [hello] = useState(greeting);

  useEffect(() => {
    if (caps) setSettings(newChatSettings(caps));
  }, [caps, agent]);

  const onSend = async (p: SendPayload) => {
    setSending(true);
    try {
      const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v)) as ChatSettings;
      if (agent === 'claude' && clean.model === 'default') delete clean.model;
      const taskStage: TaskStage | undefined = inProgress ? 'in-progress' : undefined;
      const id = await store.create(agent, '', clean, p, 'chat', { title, pinned, taskStage });
      store.navigate({ kind: 'chat', chatId: id }, { replace: true });
    } catch (e) {
      toast.error((e as Error).message);
      throw e;
    } finally {
      setSending(false);
    }
  };

  const composer = (
    <Composer
      draftKey={draft ? `task:${draft}` : 'new-chat'}
      cwd={HOME}
      caps={caps}
      settings={settings}
      onSettings={(st) => {
        setSettings((cur) => ({ ...cur, ...st }));
        store.pick(agent, st);
      }}
      busy={false}
      onSend={onSend}
      sending={sending || !caps?.available}
      placeholder="Спросите что угодно…"
      autoFocus
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="pt-safe flex shrink-0 items-center gap-1 px-2 md:px-3">
        <div className="flex h-12 items-center gap-1">
          <SidebarTrigger className="size-9" />
          <span className="text-sm font-medium">Новая беседа</span>
        </div>
      </header>
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 py-8">
          <div className="space-y-1.5 px-4 text-center">
            <h2 className="font-serif text-2xl tracking-tight md:text-3xl">{hello}! Чем помочь?</h2>
            <p className="text-sm text-muted-foreground">Вопросы, советы, документы, расчёты — без проекта. Поиск в интернете включён.</p>
          </div>
          <div className="mx-auto w-full max-w-md space-y-2 px-4">
            <AgentCards agents={agents} agent={agent} onChange={setAgent} compact />
            <NewChatOptions
              title={title}
              onTitle={setTitle}
              pinned={pinned}
              onPinned={setPinned}
              inProgress={inProgress}
              onInProgress={setInProgress}
              stacked
              placeholder="Название беседы (необязательно)"
            />
            {caps && !caps.available && <div className="mt-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">{AGENT_NAME[agent]} недоступен: {caps.error}</div>}
          </div>
          {!isMobile && composer}
        </div>
      </div>
      {isMobile && (
        <div className="pb-safe shrink-0 pt-2">
          {composer}
          <div className="h-2" />
        </div>
      )}
    </div>
  );
}

function NewProjectChat({ initialCwd, initialAgent, draft }: { initialCwd?: string; initialAgent?: AgentKind; draft?: string }) {
  const prefs = useStore((s) => s.prefs);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [newProject, setNewProject] = useState(false);
  const [cwd, setCwd] = useState(initialCwd ?? '');
  const agents = useStore((s) => s.agents);
  const [agent, setAgent] = useState<AgentKind>(() => {
    const last = localStorage.getItem('lastAgent');
    return initialAgent ?? agents.find((a) => a === last) ?? agents[0];
  });
  const [settings, setSettings] = useState<ChatSettings>({});
  const [title, setTitle] = useState('');
  const [pinnedOverride, setPinnedOverride] = useState<boolean | null>(null);
  const [inProgressOverride, setInProgressOverride] = useState<boolean | null>(null);
  const [sending, setSending] = useState(false);
  const caps = useCaps(agent, cwd || HOME);
  const pinned = pinnedOverride ?? prefs?.newChatPinned ?? true;
  const inProgress = inProgressOverride ?? prefs?.newChatInProgress ?? true;

  useEffect(() => {
    api
      .projects()
      .then((p) => {
        setProjects(p);
        if (!cwd) setCwd(localStorage.getItem('lastCwd') || p.find((x) => x.chatCount > 0)?.path || p[0]?.path || HOME);
      })
      .catch(() => setCwd((c) => c || HOME));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (initialCwd) setCwd(initialCwd);
  }, [initialCwd]);
  useEffect(() => {
    if (initialAgent) setAgent(initialAgent);
  }, [initialAgent]);

  useEffect(() => {
    if (caps) setSettings(newChatSettings(caps));
  }, [caps, agent]);

  const projectName = useMemo(() => projectLabel(cwd, projects.find((p) => p.path === cwd)?.name ?? shortPath(cwd)), [projects, cwd]);

  const onSend = async (p: SendPayload) => {
    if (!cwd) {
      toast.error('Выберите проект');
      throw new Error('no cwd');
    }
    setSending(true);
    try {
      const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v)) as ChatSettings;
      if (agent === 'claude' && clean.model === 'default') delete clean.model;
      localStorage.setItem('lastAgent', agent);
      localStorage.setItem('lastCwd', cwd);
      const taskStage: TaskStage | undefined = inProgress ? 'in-progress' : undefined;
      const id = await store.create(agent, cwd, clean, p, 'code', { title, pinned, taskStage });
      store.navigate({ kind: 'chat', chatId: id }, { replace: true });
    } catch (e) {
      toast.error((e as Error).message);
      throw e;
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="pt-safe flex shrink-0 items-center gap-1 px-2 md:px-3">
        <div className="flex h-12 items-center gap-1">
          <SidebarTrigger className="size-9" />
          <span className="text-sm font-medium">Новый чат</span>
        </div>
      </header>
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-5 px-4 py-8">
          <div className="space-y-1 text-center">
            <h2 className="text-xl font-semibold tracking-tight">С чего начнём?</h2>
            <p className="text-sm text-muted-foreground">
              Продолжить чат в терминале можно командой {new Intl.ListFormat('ru', { type: 'disjunction' }).format(agents.map((a) => resumeCommand[a]))}.
            </p>
          </div>
          <div className="space-y-2">
            <AgentCards agents={agents} agent={agent} onChange={setAgent} />
            <ProjectPicker value={cwd} onChange={setCwd} projects={projects} onNew={() => setNewProject(true)} />
            <NewChatOptions
              title={title}
              onTitle={setTitle}
              pinned={pinned}
              onPinned={setPinnedOverride}
              inProgress={inProgress}
              onInProgress={setInProgressOverride}
            />
            <NewProjectDialog
              open={newProject}
              onOpenChange={setNewProject}
              onCreated={(p) => {
                setProjects((cur) => [{ path: p, name: p.split('/').pop() ?? p, lastActivity: Date.now(), chatCount: 0, isGit: true }, ...cur]);
                setCwd(p);
              }}
            />
            {caps && !caps.available && <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">{AGENT_NAME[agent]} недоступен: {caps.error}</div>}
          </div>
        </div>
      </div>
      <div className="pb-safe shrink-0 pt-2">
        <Composer
          draftKey={draft ? `task:${draft}` : 'new'}
          cwd={cwd || HOME}
          caps={caps}
          settings={settings}
          onSettings={(s) => {
            setSettings((cur) => ({ ...cur, ...s }));
            store.pick(agent, s);
          }}
          busy={false}
          onSend={onSend}
          sending={sending || !caps?.available}
          placeholder={`Задача для ${AGENT_NAME[agent]} в ${projectName || '…'}`}
          autoFocus
        />
        <div className="h-2" />
      </div>
    </div>
  );
}
