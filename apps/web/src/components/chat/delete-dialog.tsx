'use client';

import { useEffect, useMemo, useState } from 'react';
import { Loader2Icon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentKind } from '@mcc-agents/protocol';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { shortPath } from '@/lib/format';
import { store, useStore } from '@/lib/store';
import { ui, useUi } from '@/lib/ui';

const AGENT: Record<AgentKind, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };

/** «Удалить навсегда»: what goes (history, conversation folder, uploads) and what stays, then the server deletes. */
export function DeleteDialog() {
  const req = useUi((s) => s.remove);
  const chats = useStore((s) => s.chats);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const c = req ? chats[req.chatId] : undefined;

  useEffect(() => {
    setConfirm('');
    if (req) setBusy(false);
  }, [req]);

  const info = useMemo(() => {
    if (!c) return null;
    const others = Object.values(chats).filter((x) => x.id !== c.id && x.cwd === c.cwd && !(x.hidden && (x.rewoundFrom === c.id || c.rewoundFrom === x.id)));
    const working = c.status === 'running' || c.status === 'starting' || c.status === 'waiting';
    return { others: others.length, working };
  }, [c, chats]);

  const close = () => !busy && ui.set({ remove: null });
  const submit = async () => {
    if (!c || busy || confirm !== c.title) return;
    setBusy(true);
    try {
      await store.remove(c.id, confirm);
      ui.set({ remove: null });
      toast.success('Чат удалён', { description: c.title });
    } catch (e) {
      toast.error((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!req} onOpenChange={(v) => !v && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Trash2Icon className="size-5 text-destructive" /> Удалить навсегда?
          </DialogTitle>
          <DialogDescription className="line-clamp-2 break-words">«{c?.title ?? 'Чат'}»</DialogDescription>
        </DialogHeader>
        {c && info && c.agent === 'imported' && (
          <div className="space-y-2 text-sm">
            <p>С диска сервера сотрётся импортированная переписка и файлы, приложенные к ней.</p>
            <p className="text-muted-foreground">
              Чаты, в которых она продолжена, останутся — у них есть своя копия истории (файл в первом сообщении), но
              импортированные сообщения над ними больше не будут показаны.
            </p>
            <p className="font-medium">Отменить нельзя — разве что импортировать снова. Чтобы просто убрать чат из списка — «В архив».</p>
          </div>
        )}
        {c && info && c.agent !== 'imported' && (
          <div className="space-y-2 text-sm">
            <p>С диска сервера сотрётся:</p>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>
                история разговора у {AGENT[c.agent]} — в терминале её тоже больше не будет
                {c.rewoundFrom ? ' (и скрытая версия до отката)' : ''};
              </li>
              {c.mode === 'chat' && (
                <li>
                  {info.others
                    ? `папка беседы ${shortPath(c.cwd)} останется — в ней ещё ${info.others} чат(а)`
                    : `папка беседы ${shortPath(c.cwd)} со всеми файлами, если ей не пользуется другой чат`}
                  ;
                </li>
              )}
              <li>файлы, которые вы прикладывали в этом чате.</li>
            </ul>
            {c.mode === 'code' && <p className="text-muted-foreground">Файлы проекта {shortPath(c.cwd)} не трогаются.</p>}
            <p className="font-medium">Отменить нельзя. Чтобы просто убрать чат из списка — «В архив».</p>
            {info.working && <p className="text-destructive">Агент сейчас работает — остановите его или дождитесь конца ответа.</p>}
          </div>
        )}
        {c && <label className="flex flex-col gap-1">Для подтверждения введите название чата<Input value={confirm} onChange={(e) => setConfirm(e.target.value)} className="h-11 text-base" autoComplete="off" /></label>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            Отмена
          </Button>
          <Button type="button" variant="destructive" onClick={submit} disabled={busy || !c || confirm !== c.title || info?.working}>
            {busy ? <Loader2Icon className="animate-spin" /> : <Trash2Icon />} Удалить навсегда
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
