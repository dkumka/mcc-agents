'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRightIcon, ArrowRightLeftIcon, FolderInputIcon, Loader2Icon } from 'lucide-react';
import { toast } from 'sonner';
import { type AgentKind, type ChatSettings, type ProjectInfo } from '@mcc-agents/protocol';
import { AGENT_NAME, chatSource } from '@/components/agent-badge';
import { NewProjectDialog } from '@/components/new-project-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useSidebar } from '@/components/ui/sidebar';
import { api } from '@/lib/api';
import { shortPath } from '@/lib/format';
import { store, useStore } from '@/lib/store';
import { ui, useUi } from '@/lib/ui';
import { useCaps } from './chat-view';
import { SettingsChips } from './composer';
import { AgentCards, ProjectPicker, newChatSettings } from './new-chat';

/** Open «Продолжить в другом агенте» for a chat (menu, limit errors). */
export function openHandoff(chatId: string) {
  ui.set({ handoff: { chatId } });
}

/** Open «Перенести в проект…» for any chat (header menu, sidebar menu, mobile long-press sheet). */
export function openMoveProject(chatId: string) {
  ui.set({ handoff: { chatId, project: true } });
}

function normPath(p: string | undefined): string {
  return (p ?? '').trim().replace(/\/+$/, '');
}

/**
 * «Продолжить в другом агенте»: pick the agent (model, mode), optionally add a word, and a new chat in the same folder
 * starts with the whole history as a file — the new agent sums it up and waits for a command.
 * «Перенести в проект»: pick an existing project or create a new one, pick any agent (same agent by default), and start
 * a fresh session in the target folder with the full history file. For a project chat moved to another folder, metadata
 * (title, pin, task stage) carries over and the original chat is archived with a two-way link.
 */
export function HandoffDialog() {
  const req = useUi((s) => s.handoff);
  const src = useStore((s) => (req ? s.chats[req.chatId] : undefined));
  const srcState = useStore((s) => (req ? s.states[req.chatId] : undefined));
  const existingTarget = useStore((s) => (src?.handoffTo ? s.chats[src.handoffTo] : undefined));
  const agents = useStore((s) => s.agents);
  const connected = useStore((s) => s.connected);
  const { isMobile, setOpenMobile } = useSidebar();
  const toProject = !!req?.project;
  const isConversation = (src?.mode ?? 'code') === 'chat';
  const movingProject = toProject && !isConversation;
  const others = useMemo(() => (toProject ? [...agents] : agents.filter((a) => a !== src?.agent)), [agents, src?.agent, toProject]);
  const [agent, setAgent] = useState<AgentKind>('codex');
  const [settings, setSettings] = useState<ChatSettings>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [cwd, setCwd] = useState('');
  const [newProject, setNewProject] = useState(false);
  const attemptRef = useRef<{ key: string; reqId: string } | null>(null);
  const caps = useCaps(agent, toProject ? cwd || src?.cwd || undefined : src?.cwd);

  useEffect(() => {
    if (!req || !src) return;
    setAgent((a) => (toProject && src.agent !== 'imported' && others.includes(src.agent) ? src.agent : others.includes(a) ? a : others[0]));
    setNote('');
    setBusy(false);
    setCwd('');
    attemptRef.current = null;
  }, [req, src?.id, toProject]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!req || !toProject) return;
    let off = false;
    api
      .projects()
      .then((p) => {
        if (off) return;
        setProjects(p);
        // For conversations, default to last project as before; for project chats, require explicit choice of target folder.
        if (isConversation) {
          setCwd((c) => c || localStorage.getItem('lastCwd') || p.find((x) => x.chatCount > 0)?.path || p[0]?.path || '');
        }
      })
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [req, toProject, isConversation]);

  // the agent's defaults, as a new chat (or inherit current chat's settings when moving with the same agent)
  useEffect(() => {
    if (!caps) return;
    const base = newChatSettings(caps);
    if (toProject && src && src.agent === agent && srcState?.settings) {
      const s = srcState.settings;
      const model = s.model && caps.models.some((m) => m.id === s.model) ? s.model : base.model;
      const modelInfo = caps.models.find((m) => m.id === model);
      const effort = s.effort && modelInfo?.efforts.includes(s.effort) ? s.effort : base.effort;
      const permissionMode = s.permissionMode && caps.permissionModes.some((m) => m.id === s.permissionMode) ? s.permissionMode : base.permissionMode;
      setSettings({ model, effort, permissionMode });
    } else {
      setSettings(base);
    }
  }, [caps, agent, toProject, src?.agent, srcState?.settings]); // eslint-disable-line react-hooks/exhaustive-deps

  const srcCwd = src?.cwd;
  const projectsForPicker = useMemo(() => {
    if (!movingProject || !srcCwd) return projects;
    const cur = normPath(srcCwd);
    return projects.filter((p) => normPath(p.path) !== cur);
  }, [projects, movingProject, srcCwd]);

  const close = () => ui.set({ handoff: null });
  const openChat = (chatId: string) => {
    close();
    store.navigate({ kind: 'chat', chatId });
    if (isMobile) setOpenMobile(false);
  };

  const running = src?.status === 'running' || src?.status === 'starting' || src?.status === 'waiting';
  const runningTasks = srcState?.tasks.filter((t) => t.status === 'running').length ?? 0;
  const busyElsewhere = srcState?.busyElsewhere;
  const sameFolder = movingProject && !!cwd && !!src?.cwd && normPath(cwd) === normPath(src.cwd);
  const movedAlready = movingProject && !!existingTarget && (!src?.cwd || normPath(existingTarget.cwd) !== normPath(src.cwd));

  const submit = async () => {
    if (!req || busy || !connected || running || runningTasks > 0 || !!busyElsewhere || sameFolder) return;
    setBusy(true);
    const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v)) as ChatSettings;
    if (agent === 'claude' && clean.model === 'default') delete clean.model;
    const key = JSON.stringify([req.chatId, agent, toProject ? normPath(cwd) : '', note.trim(), clean]);
    const reqId = attemptRef.current?.key === key ? attemptRef.current.reqId : Math.random().toString(36).slice(2);
    attemptRef.current = { key, reqId };
    try {
      const id = await store.handoff(req.chatId, agent, clean, note, toProject ? { cwd, reqId } : { reqId });
      attemptRef.current = null;
      if (toProject) localStorage.setItem('lastCwd', cwd);
      openChat(id);
      toast.success(
        movingProject
          ? `Чат перенесён в ${shortPath(cwd)}`
          : toProject
            ? 'Беседа перенесена в проект'
            : `Продолжаем в ${AGENT_NAME[agent]}`,
        {
          description: movingProject
            ? 'Создана новая сессия с историей. Исходный чат перенесён в архив, к нему можно вернуться по ссылке в шапке.'
            : 'История передана файлом. Агент перескажет, где вы остановились, и будет ждать команды.',
        },
      );
    } catch (e) {
      const msg = (e as Error).message;
      // Keep reqId on disconnect so a retry after reconnect is idempotent on the server; clear on explicit rejections.
      if (!/соединен|не ответил/i.test(msg)) attemptRef.current = null;
      toast.error(msg);
      setBusy(false);
    }
  };

  const keptMarks = [
    'название',
    ...(src?.pinned ? ['закрепление'] : []),
    ...(src?.taskStage === 'in-progress' ? ['статус «В работе»'] : src?.taskStage === 'done' ? ['статус «Готово»'] : []),
  ];

  return (
    <Dialog open={!!req} onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-h-[calc(var(--app-h,100dvh)-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {toProject ? <FolderInputIcon className="size-5 shrink-0" /> : <ArrowRightLeftIcon className="size-5 shrink-0" />}
            {toProject ? 'Перенести в проект' : 'Продолжить в другом агенте'}
          </DialogTitle>
          <DialogDescription>
            {movingProject
              ? 'CLI не меняют рабочую папку существующей сессии напрямую — в целевом проекте создастся новая сессия с полной историей прежнего разговора.'
              : toProject
                ? 'Новый чат с кодом в выбранной папке. История беседы уйдёт файлом, файлы беседы останутся на месте — агент возьмёт их, если понадобятся. Беседа не меняется.'
                : 'Новый чат в той же папке. Вся история этого чата уйдёт файлом; новый агент коротко перескажет, где вы остановились, и будет ждать команды. Этот чат не меняется.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {movedAlready && existingTarget && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 break-words">
                Этот чат уже перенесён в <strong className="font-medium text-foreground">{shortPath(existingTarget.cwd)}</strong> ({chatSource(existingTarget)}).
              </span>
              <Button type="button" size="sm" variant="outline" className="min-h-10 shrink-0 sm:min-h-8" onClick={() => openChat(existingTarget.id)}>
                Открыть →
              </Button>
            </div>
          )}
          {toProject && (
            <div className="space-y-2.5">
              <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">
                <div className="text-muted-foreground">{isConversation ? 'Сейчас' : 'Текущая папка'}</div>
                <div className="mt-0.5 truncate font-mono text-foreground" title={src?.cwd || src?.imported?.cwd || ''}>
                  {isConversation
                    ? src?.agent === 'imported'
                      ? `Импортированная беседа · ${chatSource(src)}`
                      : `Беседа · ${shortPath(src?.cwd ?? '')}`
                    : src?.cwd
                      ? shortPath(src.cwd)
                      : src?.imported?.cwd
                        ? `Без проекта на сервере (там: ${src.imported.cwd})`
                        : 'Без проекта'}
                </div>
              </div>
              <div className="space-y-1.5">
                <div className="text-xs text-muted-foreground">Целевой проект</div>
                <ProjectPicker value={cwd} onChange={setCwd} projects={projectsForPicker} onNew={() => setNewProject(true)} />
              </div>
              {cwd && !sameFolder && (
                <div className="flex items-center gap-1.5 rounded-md bg-primary/5 px-2.5 py-1.5 text-xs text-foreground">
                  <span className="min-w-0 truncate font-mono text-muted-foreground" title={src?.cwd || ''}>
                    {isConversation ? 'Беседа' : src?.cwd ? shortPath(src.cwd) : 'Импорт'}
                  </span>
                  <ArrowRightIcon className="size-3.5 shrink-0 text-primary" />
                  <span className="min-w-0 truncate font-mono font-medium" title={cwd}>
                    {shortPath(cwd)}
                  </span>
                </div>
              )}
              <NewProjectDialog
                open={newProject}
                onOpenChange={setNewProject}
                description="Папка в ~/dev — сразу будет выбрана для переноса чата."
                onCreated={(p) => {
                  setProjects((cur) => [{ path: p, name: p.split('/').pop() ?? p, lastActivity: Date.now(), chatCount: 0, isGit: true }, ...cur]);
                  setCwd(p);
                }}
              />
            </div>
          )}
          {movingProject && (
            <ul className="space-y-1 rounded-lg border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
              <li>• Перенесутся {keptMarks.join(', ')} и ссылка на исходный чат.</li>
              <li>• Исходный чат уйдёт в архив, чтобы не было двух активных копий; к его истории можно вернуться в любой момент.</li>
              <li>• Файлы, коммиты и worktree прежней папки не перемещаются — их судьбу вы решите отдельно.</li>
            </ul>
          )}
          <AgentCards agent={agent} onChange={setAgent} agents={others} compact />
          <div className="flex min-h-9 flex-wrap items-center gap-1">
            <SettingsChips
              caps={caps}
              settings={settings}
              onChange={(p) => {
                setSettings((cur) => ({ ...cur, ...p }));
                store.pick(agent, p);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="handoff-note" className="text-xs text-muted-foreground">
              Что добавить к передаче — необязательно
            </label>
            <textarea
              id="handoff-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              placeholder={movingProject ? 'Например: код пишем с нуля в этой папке' : 'Например: дальше займёмся тестами'}
              className="w-full resize-none rounded-md border bg-background px-3 py-2 text-base outline-none focus:border-ring md:text-sm"
            />
          </div>
          {!connected && <p className="text-xs text-destructive">Нет соединения с сервером — дождитесь переподключения.</p>}
          {running && <p className="text-xs text-warning">Агент ещё работает — дождитесь конца ответа или остановите его.</p>}
          {runningTasks > 0 && <p className="text-xs text-warning">В чате ещё идут фоновые задачи ({runningTasks}) — дождитесь их завершения или остановите их.</p>}
          {busyElsewhere && <p className="text-xs text-warning">Сессия открыта в другом процессе ({busyElsewhere}) — закройте его перед переносом.</p>}
          {sameFolder && <p className="text-xs text-destructive">Чат уже находится в этой папке — выберите другой проект.</p>}
          <DialogFooter className="gap-2">
            <Button type="button" className="min-h-10" variant="outline" onClick={close}>
              Отмена
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={busy || !connected || running || runningTasks > 0 || !!busyElsewhere || sameFolder || !caps?.available || (toProject && !cwd)}
            >
              {busy ? <Loader2Icon className="animate-spin" /> : toProject ? <FolderInputIcon /> : <ArrowRightLeftIcon />}
              {toProject ? 'Перенести' : `Продолжить в ${AGENT_NAME[agent]}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
