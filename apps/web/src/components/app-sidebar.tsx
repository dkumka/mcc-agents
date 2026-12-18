'use client';

import { Fragment, useMemo, useState } from 'react';
import { ArchiveIcon, ArrowRightLeftIcon, CheckIcon, ChevronRightIcon, CodeXmlIcon, FolderPlusIcon, GitBranchIcon, MessageCircleIcon, MoonIcon, PinIcon, PlusIcon, RefreshCwIcon, SearchIcon, SettingsIcon, SunIcon, TerminalIcon, WifiOffIcon, XIcon } from 'lucide-react';
import { AGENTS, type ChatMode, type ChatSummary } from '@mcc-agents/protocol';
import { ChatActions, ProjectActions } from '@/components/chat-actions';
import { AGENT_NAME, AgentMark, StatusDot, chatSource } from '@/components/agent-badge';
import { LimitsInline, TERMINAL_URL } from '@/components/chat/status-bar';
import { NewProjectDialog } from '@/components/new-project-dialog';
import { ResizeHandle } from '@/components/resize-handle';
import { SettingsDialog } from '@/components/settings-dialog';
import { Button } from '@/components/ui/button';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar';
import { useLongPress } from '@/hooks/use-long-press';
import { baseName, projectLabel, shortPath, timeAgo } from '@/lib/format';
import { haptic } from '@/lib/native';
import { modeOf, store, useStore } from '@/lib/store';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

const STATUS_LABEL: Partial<Record<ChatSummary['status'], string>> = { running: 'работает', starting: 'работает', waiting: 'ждёт ответа', error: 'ошибка' };

/** Phone: the line under the title — project, agent, time, then status and marks (new marks go here, not next to the title). */
function ChatMeta({ c, project, pin, moved }: { c: ChatSummary; project?: string; pin?: boolean; moved?: boolean }) {
  const parts: React.ReactNode[] = [];
  if (project) parts.push(<span key="project" className="min-w-0 truncate">{project}</span>);
  parts.push(<span key="agent">{chatSource(c)}</span>);
  parts.push(<span key="time" className="tabular">{timeAgo(c.updatedAt)}</span>);
  const status = STATUS_LABEL[c.status] ?? (c.unread ? 'новое' : null);
  if (status)
    parts.push(
      <span key="status" className="inline-flex items-center gap-1">
        <StatusDot status={c.status} unread={c.unread} />
        {status}
      </span>,
    );
  if (c.taskStage)
    parts.push(
      <span key="stage" className="inline-flex items-center gap-1 text-emerald-600">
        {c.taskStage === 'done' ? <CheckIcon className="size-3!" /> : <span className="size-1.5 rounded-full bg-current" />}
        {c.taskStage === 'done' ? 'готово' : 'в работе'}
      </span>,
    );
  if (c.forkOf)
    parts.push(
      <span key="fork" className="inline-flex items-center gap-1">
        <GitBranchIcon className="size-3!" />
        ветка
      </span>,
    );
  if (c.handoffFrom)
    parts.push(
      <span key="handoff" className="inline-flex items-center gap-1">
        <ArrowRightLeftIcon className="size-3!" />
        {moved ? 'перенесён' : 'из другого агента'}
      </span>,
    );
  return (
    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-normal text-muted-foreground">
      {parts.flatMap((p, i) => (i ? [<span key={`dot${i}`} aria-hidden>·</span>, p] : [p]))}
      {pin && (
        <span title="Закреплён" aria-label="Закреплён" className="ml-auto inline-flex items-center text-amber-600 dark:text-amber-400">
          <PinIcon className="size-3! fill-amber-500/20 dark:fill-amber-400/20" />
        </span>
      )}
    </div>
  );
}

function ChatRow({
  c,
  active,
  onPick,
  showPin = true,
  title,
  project,
}: {
  c: ChatSummary;
  active: boolean;
  onPick: () => void;
  showPin?: boolean;
  title?: string;
  /** shown on the phone under the title (pinned list in «Код», where rows are not grouped by project) */
  project?: string;
}) {
  const { isMobile } = useSidebar();
  const fromCwd = useStore((s) => (c.handoffFrom ? s.chats[c.handoffFrom]?.cwd : undefined));
  const moved = !!fromCwd && !!c.cwd && fromCwd !== c.cwd;
  const [menu, setMenu] = useState(false);
  const press = useLongPress(() => {
    haptic('tap');
    setMenu(true);
  });
  const pinnedMark = showPin && c.pinned && !c.archived && !c.projectArchived;
  if (isMobile) {
    // full title in up to two lines, everything else below it; long press → actions with the whole title
    const pinMark = c.pinned && !c.archived && !c.projectArchived;
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          onClick={() => !press.consumed() && onPick()}
          {...press.handlers}
          className="h-auto min-h-12 items-start gap-2.5 py-2.5 select-none [-webkit-touch-callout:none]"
        >
          <AgentMark agent={c.agent} className="mt-0.5 opacity-90" />
          <div className="min-w-0 flex-1">
            <div className={cn('line-clamp-2 leading-snug [overflow-wrap:anywhere]', c.unread && 'font-semibold')}>{c.title}</div>
            <ChatMeta c={c} project={project} pin={pinnedMark} moved={moved} />
          </div>
        </SidebarMenuButton>
        <ChatActions
          chat={c}
          sheet={{
            open: menu,
            onOpenChange: setMenu,
            details: <ChatMeta c={c} project={(c.mode ?? 'code') === 'code' ? projectLabel(c.cwd) || c.cwd : undefined} pin={pinMark} moved={moved} />,
          }}
        />
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuItem className="flex items-center gap-1">
      <SidebarMenuButton isActive={active} onClick={onPick} className="h-auto min-h-10 min-w-0 flex-1 gap-2 py-2" title={title ?? c.title}>
        <AgentMark agent={c.agent} className="opacity-90" />
        <span className={cn('min-w-0 flex-1 truncate text-[13px]', c.unread && 'font-semibold')}>{c.title}</span>
        <span className="inline-flex shrink-0 items-center gap-1.5 empty:hidden">
          {pinnedMark && (
            <span title="Закреплён" aria-label="Закреплён" className="inline-flex shrink-0 items-center text-amber-600 dark:text-amber-400">
              <PinIcon className="size-3! fill-amber-500/20 dark:fill-amber-400/20" />
            </span>
          )}
          {c.forkOf && <GitBranchIcon className="size-3! shrink-0 text-muted-foreground" aria-label="ветка" />}
          {c.taskStage && (
            <span
              title={c.taskStage === 'done' ? 'Готово' : 'В работе'}
              aria-label={c.taskStage === 'done' ? 'Готово' : 'В работе'}
              className="inline-flex shrink-0 items-center text-emerald-600"
            >
              {c.taskStage === 'done' ? <CheckIcon className="size-3.5!" /> : <span className="size-1.5 rounded-full bg-current" />}
            </span>
          )}
          {c.handoffFrom && <ArrowRightLeftIcon className="size-3! shrink-0 text-muted-foreground" aria-label={moved ? 'перенесён из другого проекта' : 'продолжение из другого агента'} />}
          <StatusDot status={c.status} unread={c.unread} />
        </span>
        <span className="shrink-0 text-[11px] text-muted-foreground tabular">{timeAgo(c.updatedAt)}</span>
      </SidebarMenuButton>
      <ChatActions chat={c} />
    </SidebarMenuItem>
  );
}

const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

/** "Сегодня / Вчера / 7 дней / 30 дней / <месяц>" — like the chat list in the Claude app. */
function dateBucket(ts: number, now = new Date()): string {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= day) return 'Сегодня';
  if (ts >= day - 86_400_000) return 'Вчера';
  if (ts >= day - 7 * 86_400_000) return 'Последние 7 дней';
  if (ts >= day - 30 * 86_400_000) return 'Последние 30 дней';
  const d = new Date(ts);
  return d.getFullYear() === now.getFullYear() ? MONTHS[d.getMonth()] : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function ModeSwitch({ mode }: { mode: ChatMode }) {
  const { isMobile } = useSidebar();
  const items: { m: ChatMode; label: string; icon: typeof CodeXmlIcon }[] = [
    { m: 'chat', label: 'Чат', icon: MessageCircleIcon },
    { m: 'code', label: 'Код', icon: CodeXmlIcon },
  ];
  return (
    <div role="tablist" aria-label="Режим" className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-[3px]">
      {items.map(({ m, label, icon: Icon }) => (
        <button
          key={m}
          type="button"
          role="tab"
          aria-selected={mode === m}
          onClick={() => mode !== m && store.switchMode(m)}
          className={cn(
            'flex items-center justify-center gap-1.5 rounded-md text-sm font-medium transition-colors',
            isMobile ? 'h-10' : 'h-8',
            mode === m
              ? 'bg-background text-foreground shadow-sm dark:border dark:border-input dark:bg-input/30'
              : 'text-foreground/60 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground',
          )}
        >
          <Icon className="size-4" /> {label}
        </button>
      ))}
    </div>
  );
}

function ThemeSwitch() {
  const [theme, setTheme] = useTheme();
  const dark = theme === 'dark';
  return (
    <Button variant="ghost" size="icon" className="size-8" onClick={() => setTheme(dark ? 'light' : 'dark')} aria-label={dark ? 'Светлая тема' : 'Тёмная тема'} title={dark ? 'Светлая тема' : 'Тёмная тема'}>
      {dark ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
    </Button>
  );
}

export function AppSidebar() {
  const agents = useStore((s) => s.agents);
  const chats = useStore((s) => s.chats);
  const route = useStore((s) => s.route);
  const mode = useStore(modeOf);
  const [importedOpen, setImportedOpen] = useState(() => typeof window !== 'undefined' && localStorage.getItem('importedOpen') === '1');
  const limits = useStore((s) => s.limits);
  const connected = useStore((s) => s.connected);
  const everConnected = useStore((s) => s.everConnected);
  const { isMobile, setOpenMobile } = useSidebar();
  const [q, setQ] = useState('');
  const [archive, setArchive] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  const [settings, setSettings] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const activeId = route.kind === 'chat' ? route.chatId : null;
  const isPinnedCollapsed = pinnedCollapsed && !q;

  const { pinned, groups, dated, imported } = useMemo(() => {
    const list = Object.values(chats)
      .filter((c) => (c.mode ?? 'code') === mode && !c.deleted && !c.projectDeleted)
      // hidden: the original of a rolled-back chat (or an undone rollback) — kept, not listed; the open one stays visible
      .filter((c) => !c.hidden || c.id === activeId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const ql = q.trim().toLowerCase();
    const searched = ql ? list.filter((c) => c.title.toLowerCase().includes(ql) || (mode === 'code' && c.cwd.toLowerCase().includes(ql)) || (!!c.imported && `${chatSource(c)} ${c.imported.cwd ?? ''}`.toLowerCase().includes(ql))) : list;
    const filtered = searched.filter((c) => archive ? c.archived || c.projectArchived : mode === 'code' || !c.archived);
    const pinned = archive ? [] : filtered.filter((c) => c.pinned && !c.archived && !c.projectArchived);
    const by = new Map<string, ChatSummary[]>();
    const dated = new Map<string, ChatSummary[]>();
    // «Код»: imported chats with no project on this server — their own section, by the folder they had there
    const imported: ChatSummary[] = [];
    for (const c of filtered) {
      if (mode === 'chat' && pinned.includes(c)) continue;
      if (mode === 'code' && c.agent === 'imported' && !c.cwd) {
        imported.push(c);
        continue;
      }
      const key = mode === 'chat' ? dateBucket(c.updatedAt) : c.cwd;
      const into = mode === 'chat' ? dated : by;
      const arr = into.get(key) ?? [];
      arr.push(c);
      into.set(key, arr);
    }
    const groups = [...by.entries()].sort((a, b) => Number(!!a[1][0].projectArchived) - Number(!!b[1][0].projectArchived) || b[1][0].updatedAt - a[1][0].updatedAt);
    const folder = (c: ChatSummary) => baseName(c.imported?.cwd ?? '') || 'Без папки';
    imported.sort((a, b) => folder(a).localeCompare(folder(b), 'ru') || b.updatedAt - a.updatedAt);
    return { pinned, groups, dated: [...dated.entries()], imported };
  }, [chats, q, mode, archive, activeId]);

  const pick = (id: string) => {
    store.navigate({ kind: 'chat', chatId: id });
    if (isMobile) setOpenMobile(false);
  };
  const newChat = (cwd?: string) => {
    store.navigate({ kind: 'new', cwd, mode });
    if (isMobile) setOpenMobile(false);
  };

  return (
    <Sidebar>
      <SidebarHeader className="pt-safe gap-2">
        <div className="flex h-10 items-center gap-2 px-1">
          <div className="flex size-7 items-center justify-center rounded-md bg-foreground font-mono text-xs font-bold text-background">&gt;_</div>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="text-sm font-semibold">mcc agents</div>
            <div className="truncate text-[11px] text-muted-foreground">{agents.map((a) => a === 'claude' ? 'Claude Code' : AGENT_NAME[a]).join(' · ')}</div>
          </div>
          {!connected && everConnected && <WifiOffIcon className="size-4 text-destructive" aria-label="нет связи" />}
          {isMobile && (
            // the panel covers the whole phone screen: no backdrop to tap
            <Button variant="ghost" size="icon" className="-mr-1 size-10" onClick={() => setOpenMobile(false)} aria-label="Закрыть список">
              <XIcon className="size-5" />
            </Button>
          )}
        </div>
        <ModeSwitch mode={mode} />
        <div className="flex gap-1.5">
          <Button className="h-10 flex-1 justify-start gap-2 md:h-9" onClick={() => newChat()}>
            <PlusIcon className="size-4" /> {mode === 'chat' ? 'Новая беседа' : 'Новый чат'}
          </Button>
          {mode === 'code' && (
            <Button variant="outline" size="icon" className="size-10 shrink-0 md:size-9" onClick={() => setNewProject(true)} aria-label="Новый проект" title="Новый проект в ~/dev">
              <FolderPlusIcon className="size-4" />
            </Button>
          )}
        </div>
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={mode === 'chat' ? 'Поиск бесед' : 'Поиск чатов'}
            className="h-9 w-full rounded-md border bg-background pl-8 pr-2 text-sm outline-none focus:border-ring"
          />
        </div>
      </SidebarHeader>
      <SidebarContent className="scrollbar-thin">
        <Button variant={archive ? 'secondary' : 'ghost'} className="mx-2 min-h-10 justify-start" onClick={() => setArchive(!archive)}><ArchiveIcon className="size-4" />{archive ? 'Архив · показать текущие' : 'Архив'}</Button>
        {pinned.length > 0 && (
          <div className="px-2">
            <section
              aria-label="Закреплённые"
              className="rounded-xl border border-amber-500/25 bg-card p-1 shadow-[0_1px_2px_0_rgb(0_0_0/0.03)] dark:border-amber-400/20"
            >
              <button
                type="button"
                onClick={() => setPinnedCollapsed((v) => !v)}
                aria-expanded={!isPinnedCollapsed}
                className="flex min-h-10 w-full items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent/70 hover:text-sidebar-foreground md:min-h-8"
              >
                <PinIcon className="size-3.5 shrink-0 fill-amber-500/20 text-amber-600 dark:fill-amber-400/20 dark:text-amber-400" />
                <span className="truncate">Закреплённые</span>
                <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-700 tabular dark:bg-amber-400/15 dark:text-amber-300">
                  {pinned.length}
                </span>
                <ChevronRightIcon
                  className={cn(
                    'ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform',
                    !isPinnedCollapsed && 'rotate-90',
                  )}
                />
              </button>
              {!isPinnedCollapsed && (
                <SidebarMenu className="mt-1">
                  {pinned.map((c) => (
                    <ChatRow
                      key={c.id}
                      c={c}
                      active={c.id === activeId}
                      onPick={() => pick(c.id)}
                      showPin={false}
                      title={mode === 'code' ? `${c.title} · ${projectLabel(c.cwd) || c.cwd}` : c.title}
                      project={mode === 'code' ? projectLabel(c.cwd) || c.cwd : undefined}
                    />
                  ))}
                </SidebarMenu>
              )}
            </section>
          </div>
        )}
        {pinned.length > 0 && (groups.length > 0 || dated.length > 0) && (
          <div className="mx-3 flex items-center gap-2 pt-1" role="separator">
            <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75">
              {mode === 'chat' ? 'Беседы' : 'Проекты'}
            </span>
            <span className="h-px flex-1 bg-sidebar-border" />
          </div>
        )}
        {dated.map(([label, list]) => (
          <SidebarGroup key={label} className="py-1">
            <SidebarGroupLabel>{label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {list.map((c) => (
                  <ChatRow key={c.id} c={c} active={c.id === activeId} onPick={() => pick(c.id)} />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
        {groups.map(([cwd, list]) => {
          const projectArchived = !!list[0].projectArchived;
          const current = archive || projectArchived ? list : list.filter((chat) => !chat.archived);
          const archived = archive || projectArchived ? [] : list.filter((chat) => chat.archived);
          const limit = expanded[cwd] || q ? current.length : 6;
          const isCollapsed = (collapsed[cwd] ?? projectArchived) && !q;
          return (
            <SidebarGroup key={cwd} className="py-1">
              <div className="flex items-center"><SidebarGroupLabel className="min-w-0 flex-1 cursor-pointer select-none gap-1" title={cwd} onClick={() => setCollapsed((s) => ({ ...s, [cwd]: !s[cwd] }))}>
                <ChevronRightIcon className={cn('size-3 transition-transform', !isCollapsed && 'rotate-90')} />
                {projectArchived && <ArchiveIcon className="size-3 shrink-0" />}
                <span className="truncate">{projectLabel(cwd) || cwd}</span>
                <span className="ml-1 truncate font-normal opacity-60">{shortPath(cwd).replace(/\/[^/]+$/, '')}</span>
              </SidebarGroupLabel>
              <ProjectActions cwd={cwd} archived={projectArchived} onNew={() => newChat(cwd)} /></div>
              {!isCollapsed && (
                <SidebarGroupContent>
                  <SidebarMenu>
                    {current.slice(0, limit).map((c) => (
                      <ChatRow key={c.id} c={c} active={c.id === activeId} onPick={() => pick(c.id)} />
                    ))}
                    {current.length > limit && (
                      <SidebarMenuItem>
                        <SidebarMenuButton className="text-xs text-muted-foreground" onClick={() => setExpanded((s) => ({ ...s, [cwd]: true }))}>
                          Ещё {current.length - limit}
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )}
                  </SidebarMenu>
                  {archived.length > 0 && <details open={q ? true : undefined}>
                    <summary className="flex min-h-10 cursor-pointer items-start gap-2 px-2 pt-1 text-xs text-muted-foreground"><ArchiveIcon className="size-3" />Архивные чаты ({archived.length})</summary>
                    <SidebarMenu>{archived.map((chat) => <ChatRow key={chat.id} c={chat} active={chat.id === activeId} onPick={() => pick(chat.id)} />)}</SidebarMenu>
                  </details>}
                </SidebarGroupContent>
              )}
            </SidebarGroup>
          );
        })}
        {imported.length > 0 && (
          <SidebarGroup className="py-1">
            <SidebarGroupLabel
              className="cursor-pointer select-none gap-1"
              title="Импортированные чаты, для которых не нашлось проекта на сервере"
              onClick={() =>
                setImportedOpen((v) => {
                  localStorage.setItem('importedOpen', v ? '0' : '1');
                  return !v;
                })
              }
            >
              <ChevronRightIcon className={cn('size-3 transition-transform', (importedOpen || !!q.trim() || imported.some((c) => c.id === activeId)) && 'rotate-90')} />
              <AgentMark agent="imported" className="size-3.5" /> Импортированные
              <span className="ml-1 font-normal opacity-60 tabular">{imported.length}</span>
            </SidebarGroupLabel>
            {(importedOpen || !!q.trim() || imported.some((c) => c.id === activeId)) && (
              <SidebarGroupContent>
                <SidebarMenu>
                  {imported.map((c, i) => {
                    const folder = baseName(c.imported?.cwd ?? '') || 'Без папки';
                    const head = i === 0 || folder !== (baseName(imported[i - 1].imported?.cwd ?? '') || 'Без папки');
                    return (
                      <Fragment key={c.id}>
                        {head && (
                          <li className="truncate px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground" title={c.imported?.cwd}>
                            {folder}
                          </li>
                        )}
                        <ChatRow c={c} active={c.id === activeId} onPick={() => pick(c.id)} />
                      </Fragment>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            )}
          </SidebarGroup>
        )}
        {!groups.length && !dated.length && !pinned.length && !imported.length && (
          <div className="px-4 py-6 text-sm text-muted-foreground">
            {q ? 'Ничего не найдено' : !connected ? 'Подключаюсь…' : mode === 'chat' ? 'Бесед пока нет. Спросите о чём угодно — без проекта и папки.' : 'Чатов пока нет'}
          </div>
        )}
      </SidebarContent>
      <SidebarFooter className="pb-safe gap-1 border-t">
        <div className="space-y-1 px-1 text-[11px] text-muted-foreground">
          {agents.map((a) => {
            const l = limits.find((x) => x.agent === a);
            return (
              <div key={a} className="flex min-w-0 items-center gap-1.5">
                <AgentMark agent={a} className="size-3.5 shrink-0 text-[8px]" />
                <LimitsInline limits={limits} agent={a} className="min-w-0 truncate" />
                {!l?.windows.length && !l?.error && <span className="truncate">{a === 'opencode' ? 'OpenCode Go · нет данных о лимитах' : 'лимиты появятся после первого запроса'}</span>}
              </div>
            );
          })}
        </div>
        {/* links and buttons share a row when the sidebar is wide enough (phone, widened sidebar), otherwise links wrap above */}
        <div className="flex flex-wrap items-center gap-x-1">
          <div className="flex min-w-0 items-center gap-1">
            <a
              href="https://mcc.klemid.ru"
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-10 min-w-0 items-center rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground md:min-h-8"
            >
              <span className="truncate">mcc.klemid.ru</span>
            </a>
            <a
              href={TERMINAL_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-10 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground md:min-h-8"
              title="Терминал сервера (tmux) в новой вкладке"
            >
              <TerminalIcon className="size-3.5" />
              Терминал
            </a>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="icon" className="size-8" onClick={() => window.location.reload()} aria-label="Обновить" title="Обновить">
              <RefreshCwIcon className="size-4" />
            </Button>
            <ThemeSwitch />
            <Button variant="ghost" size="icon" className="size-8" onClick={() => setSettings(true)} aria-label="Настройки" title="Настройки">
              <SettingsIcon className="size-4" />
            </Button>
          </div>
        </div>
      </SidebarFooter>
      <ResizeHandle side="right" cssVar="--sidebar-w" cookie="mcc_sidebar_w" min={220} max={() => 480} />
      <SettingsDialog open={settings} onOpenChange={setSettings} />
      <NewProjectDialog
        open={newProject}
        onOpenChange={setNewProject}
        onCreated={(cwd) => {
          store.navigate({ kind: 'new', cwd, mode: 'code' });
          if (isMobile) setOpenMobile(false);
        }}
      />
    </Sidebar>
  );
}
