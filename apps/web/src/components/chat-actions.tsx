'use client';

import { useEffect, useState } from 'react';
import { EllipsisIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { ChatSummary } from '@mcc-agents/protocol';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { setArchived } from '@/lib/archive';
import { canForkWhole } from '@/lib/format';
import { store, useStore } from '@/lib/store';
import { ui } from '@/lib/ui';
import { cn } from '@/lib/utils';

export function RenameDialog({ open, onOpenChange, chatId, title }: { open: boolean; onOpenChange: (v: boolean) => void; chatId: string; title: string }) {
  const [v, setV] = useState(title);
  useEffect(() => setV(title), [title, open]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Переименовать чат</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            store.meta(chatId, { title: v });
            onOpenChange(false);
          }}
          className="space-y-4"
        >
          <Input value={v} onChange={(e) => setV(e.target.value)} autoFocus className="h-11" />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => (store.meta(chatId, { title: '' }), onOpenChange(false))}>
              Сбросить
            </Button>
            <Button type="submit">Сохранить</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}


function ConfirmAction({ title, name, description, onConfirm, onClose }: {
  title: string; name: string; description: string; onConfirm: () => boolean; onClose: () => void;
}) {
  const [value, setValue] = useState('');
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (value === name && onConfirm()) onClose();
      }}>
        <label className="flex flex-col gap-3 text-sm">
          <span>Для подтверждения введите <strong className="break-words">{name}</strong></span>
          <Input value={value} onChange={(event) => setValue(event.target.value)} autoFocus autoComplete="off" className="h-11 text-base" />
        </label>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>Отмена</Button>
          <Button type="submit" disabled={value !== name}>{title}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

function sendAction(message: Parameters<typeof store.send>[0]) {
  if (store.send(message)) return true;
  toast.error('Нет связи с сервером');
  return false;
}

type ChatAction = { label: string; run: () => void; disabled?: boolean; destructive?: boolean } | 'separator';

/** One list for both the «⋯» menu and the phone's long-press sheet. */
function chatActionList(chat: ChatSummary, hasRunningTasks: boolean, rename: () => void, remove: () => void): ChatAction[] {
  const busy = chat.status === 'running' || chat.status === 'starting' || chat.status === 'waiting' || hasRunningTasks;
  const imported = chat.agent === 'imported';
  return [
    { label: 'Переименовать', run: rename },
    { label: chat.pinned ? 'Открепить' : 'Закрепить', run: () => store.meta(chat.id, { pinned: !chat.pinned }) },
    { label: 'Перенести в проект…', disabled: busy, run: () => ui.set({ handoff: { chatId: chat.id, project: true } }) },
    ...(canForkWhole(chat.id) ? [{ label: 'Форк чата…', disabled: busy, run: () => ui.set({ fork: { chatId: chat.id } }) }] : []),
    ...(!imported ? [{ label: 'Продолжить в другом агенте…', disabled: busy, run: () => ui.set({ handoff: { chatId: chat.id } }) }] : []),
    'separator',
    { label: `В работе ${chat.taskStage === 'in-progress' ? '✓' : ''}`, run: () => store.meta(chat.id, { taskStage: 'in-progress' }) },
    { label: `Готово ${chat.taskStage === 'done' ? '✓' : ''}`, run: () => store.meta(chat.id, { taskStage: 'done' }) },
    { label: 'Убрать статус', disabled: !chat.taskStage, run: () => store.meta(chat.id, { taskStage: null }) },
    'separator',
    { label: chat.archived ? 'Вернуть из архива' : 'Архивировать', run: () => setArchived(chat.id, !chat.archived) },
    { label: 'Убрать из панели…', destructive: true, run: remove },
    { label: 'Удалить навсегда…', destructive: true, disabled: busy, run: () => ui.set({ remove: { chatId: chat.id } }) },
  ];
}

/**
 * Chat menu. Desktop: the «⋯» dropdown. Phone (`sheet` given): no button — the row opens a bottom sheet on long press,
 * with the full title (and `details`: project, agent, time) on top.
 */
export function ChatActions({
  chat,
  sheet,
}: {
  chat: ChatSummary;
  sheet?: { open: boolean; onOpenChange: (v: boolean) => void; details?: React.ReactNode };
}) {
  const [rename, setRename] = useState(false);
  const [remove, setRemove] = useState(false);
  const hasRunningTasks = useStore((s) => !!s.states[chat.id]?.tasks.some((t) => t.status === 'running'));
  const actions = chatActionList(chat, hasRunningTasks, () => setRename(true), () => setRemove(true));
  return <>
    {sheet ? (
      <Sheet open={sheet.open} onOpenChange={sheet.onOpenChange}>
        <SheetContent side="bottom" className="max-h-[85dvh] gap-0 rounded-t-2xl pb-safe">
          <SheetHeader className="border-b pr-14">
            <SheetTitle className="text-base leading-snug break-words">{chat.title}</SheetTitle>
            <SheetDescription asChild><div>{sheet.details}</div></SheetDescription>
          </SheetHeader>
          <div className="overflow-y-auto overscroll-contain p-2">
            {actions.map((a, i) =>
              a === 'separator' ? (
                <div key={i} className="mx-2 my-1 h-px bg-border" />
              ) : (
                <button
                  key={a.label}
                  type="button"
                  disabled={a.disabled}
                  onClick={() => {
                    sheet.onOpenChange(false);
                    a.run();
                  }}
                  className={cn(
                    'flex min-h-12 w-full items-center rounded-md px-3 text-left text-base active:bg-accent disabled:opacity-50',
                    a.destructive && 'text-destructive',
                  )}
                >
                  {a.label}
                </button>
              ),
            )}
          </div>
        </SheetContent>
      </Sheet>
    ) : (
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" className="flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-sidebar-accent" aria-label={`Действия чата ${chat.title}`}><EllipsisIcon className="size-4" /></button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48 [&_[role=menuitem]]:min-h-10">
          {actions.map((a, i) =>
            a === 'separator' ? (
              <DropdownMenuSeparator key={i} />
            ) : (
              <DropdownMenuItem key={a.label} disabled={a.disabled} variant={a.destructive ? 'destructive' : undefined} onClick={a.run}>
                {a.label}
              </DropdownMenuItem>
            ),
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    )}
    <RenameDialog open={rename} onOpenChange={setRename} chatId={chat.id} title={chat.title} />
    {remove && <ConfirmAction title="Удалить чат" name={chat.title} description="Чат будет убран из панели. История CLI и файлы на сервере сохранятся." onClose={() => setRemove(false)} onConfirm={() => sendAction({ t: 'removeChat', chatId: chat.id, confirm: chat.title })} />}
  </>;
}

export function ProjectActions({ cwd, archived, onNew }: { cwd: string; archived: boolean; onNew: () => void }) {
  const [action, setAction] = useState<'archive' | 'restore' | 'delete' | null>(null);
  const name = cwd.split('/').filter(Boolean).pop() || cwd;
  const title = action === 'delete' ? 'Удалить проект' : action === 'restore' ? 'Вернуть проект' : 'Архивировать проект';
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><button type="button" className="flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-sidebar-accent" aria-label={`Действия проекта ${name}`}><EllipsisIcon className="size-4" /></button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48 [&_[role=menuitem]]:min-h-10">
        <DropdownMenuItem onClick={onNew}>Новый чат</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setAction(archived ? 'restore' : 'archive')}>{archived ? 'Вернуть из архива' : 'Архивировать проект'}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={() => setAction('delete')}>Удалить проект</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {action && <ConfirmAction title={title} name={name} description={action === 'delete' ? 'Проект и его чаты будут убраны из панели. Репозитории, worktree и история CLI сохранятся на сервере.' : 'Архив доступен через общий раздел и внутри проекта.'} onClose={() => setAction(null)} onConfirm={() => sendAction({ t: 'projectMeta', cwd, action, confirm: name })} />}
  </>;
}
