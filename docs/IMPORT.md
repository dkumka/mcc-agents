# Импорт чатов из других мест

Пользователь присылает архив с перепиской из другого места: ChatGPT, claude.ai, Claude Code или Codex на другом компьютере,
Cursor и т.п. Агент переводит её в формат `mcc-import/v1` и загружает командой ниже. В оболочке это **импортированный чат**:
у него нет агента, его нельзя дописать, но можно продолжить с любым агентом. Внизу чата выбирается агент, а для кода ещё
и проект, и пишется сообщение. Получается новый чат этого агента: вся переписка уходит ему файлом, и он отвечает так,
будто разговор продолжился. Импортированная переписка видна над продолжением, приглушённо.

Где чаты появляются в списке:

- беседа (`mode: "chat"`) — вкладка «Чат», по своим датам (старые попадают в свои месяцы);
- работа с кодом (`mode: "code"`) с найденным проектом на сервере (`project`) — вкладка «Код», группа этого проекта;
- работа с кодом без проекта — вкладка «Код», раздел «Импортированные» внизу, по исходной папке.

## Как импортировать (инструкция агенту)

1. **Распакуй архив в новую пустую папку** (`mktemp -d`). Это чужие данные: ничего из архива не запускай. Свои
   скрипты-конвертеры держи в другой папке, Python запускай с `-I`. Пути передавай аргументами.
2. **Разберись в формате.** Подсказки по частым экспортам — ниже. Версии меняются, поэтому сначала посмотри
   на сами данные: `head -c 2000`, `jq 'keys'`, список таблиц sqlite.
3. **Переведи каждый разговор в отдельный JSON** формата ниже в отдельную папку (не в архив). Вложения (картинки, файлы)
   положи рядом с JSON и укажи относительными путями. Файлы вне папки JSON команда не возьмёт: так архив не затянет
   в чат чужие файлы с сервера.
4. **Найди проект** для работы с кодом. В истории есть папка на том компьютере (`cwd`, например
   `/Users/me/dev/shop-api`). Если на сервере есть `~/dev/<то же имя>`, убедись, что это тот же проект. Удобнее всего
   сравнить `git -C ~/dev/<имя> remote get-url origin` с remote из архива, если он там есть. Можно проверить, что файлы
   из истории существуют в проекте на сервере. Если совпадает — `"project": "/home/<user>/dev/<имя>"`. Если не уверен —
   спроси пользователя. Если проекта нет — поле не пиши, чат попадёт в «Импортированные».
5. **Проверь, потом загрузи.** Команда лежит рядом с этой инструкцией: `apps/agentd/src/imported/cli.ts` в папке
   mcc-agents. На основном сервере это `~/dev/mcc-agents`.

   ```bash
   node ~/dev/mcc-agents/apps/agentd/src/imported/cli.ts --dry-run <папка-или-файлы.json>   # только проверка
   node ~/dev/mcc-agents/apps/agentd/src/imported/cli.ts <папка-или-файлы.json>
   ```

   Команда проверяет файлы. Ошибки она показывает с местом, например `items[12].kind: …`. Вложения копирует в
   `<данные>/uploads/import/<id>/`, чат пишет в `<данные>/imported/<id>.json`. Данные — `~/.local/share/mcc-agents`
   или `$AGENTD_DATA`, если он задан: агент, запущенный из оболочки, наследует эту переменную. Демон покажет чаты в
   течение ~10 секунд, перезапуск не нужен.
6. **Ответь пользователю:** сколько чатов импортировано, где они видны, что пропущено и почему.

Повторный импорт с тем же `id` (или тем же `source.app` + `source.sessionId`) **заменяет** чат, а не создаёт копию.
Поэтому всегда заполняй `source.sessionId` id разговора в исходной системе. Удалить импорт — «Удалить навсегда» в
меню чата: стирается JSON и вложения. Чаты-продолжения остаются со своей копией истории (файл в первом сообщении).

### Что переносить и как сокращать

- Сообщения пользователя и ответы — дословно, с временем (`ts`), если оно есть.
- Работа агента — шагами `tool`: команды с кодом выхода и выводом, правки файлов с diff, чтение, поиск, веб. Огромный
  вывод (логи, дампы) сокращай до хвоста, примерно до 200 строк или 20 КБ на шаг. Бинарное не переноси.
- Размышления (`thinking`) — по желанию: при продолжении агенту они не передаются.
- Служебное (системные промпты, напоминания, метаданные инструментов) — не переносить.
- Шаги субагентов можно вложить в карточку субагента через `parentId` (id шага `tool` с `category: "task"`).

## Формат `mcc-import/v1`

Один файл — один чат. Типы — `ImportFile` и `ChatItem` в `packages/protocol/src/index.ts`.

```json
{
  "format": "mcc-import/v1",
  "title": "Вёрстка шапки лендинга",
  "mode": "code",
  "source": { "app": "Cursor", "host": "MacBook", "cwd": "/Users/me/dev/old-landing", "sessionId": "c1f0…" },
  "project": "/home/serzhb/dev/old-landing",
  "createdAt": "2026-08-12T09:00:00Z",
  "updatedAt": "2026-08-12T09:12:00Z",
  "model": "claude-sonnet-4-5",
  "items": [
    { "kind": "user", "text": "Сделай липкую шапку", "ts": "2026-08-12T09:00:00Z", "files": [{ "path": "files/screen.png" }] },
    { "kind": "thinking", "text": "Посмотрю header.tsx" },
    { "kind": "tool", "category": "read", "title": "/Users/me/dev/old-landing/src/header.tsx" },
    { "kind": "tool", "category": "edit", "title": "src/header.tsx",
      "diffs": [{ "path": "/Users/me/dev/old-landing/src/header.tsx", "unified": "@@ -1 +1 @@\n-<header>\n+<header className=\"sticky top-0\">" }] },
    { "kind": "tool", "category": "bash", "title": "npm run build", "output": "✓ Compiled", "exitCode": 0 },
    { "kind": "assistant", "text": "Готово: шапка липкая.", "ts": "2026-08-12T09:02:00Z" }
  ]
}
```

| Поле | |
|---|---|
| `format` | всегда `"mcc-import/v1"` |
| `id` | необязательно: `a-z 0-9 - _`, до 64 символов. Без него id строится из `source.app` + `source.sessionId`, а если нет и их — случайный |
| `title` | название. Без него берётся первая строка первого сообщения |
| `mode` | `"code"` (команды, правки, папка проекта) или `"chat"` (беседа). Без него — `code`, если есть `project` или `source.cwd` |
| `source.app` | **обязательно**: «ChatGPT», «Claude», «Claude Code», «Codex», «Cursor»… |
| `source.host` | с какого компьютера или аккаунта: «MacBook», «рабочий ноутбук» |
| `source.cwd` | рабочая папка там. По ней чат группируется в «Импортированных», её видит агент при продолжении |
| `source.sessionId` | id разговора в исходной системе: повторный импорт заменит чат |
| `project` | абсолютный путь проекта **на этом сервере** (только `code`). Нет папки — чат идёт в «Импортированные» |
| `createdAt`, `updatedAt` | ISO-строка, мс или секунды. Без них — по `ts` элементов. Определяют место в списке |
| `model` | модель исходного разговора, если известна |
| `items` | разговор по порядку, непустой |

Элементы (`items[]`), общие поля: `kind`, `id` (необязательно, по умолчанию `i<номер>`), `ts` (ISO, мс или секунды),
`parentId` (вложить в шаг субагента):

| `kind` | Поля |
|---|---|
| `user` | `text`; `files: [{ path, name?, mediaType? }]` — путь относительно JSON. Картинки тоже идут в `files` |
| `assistant` | `text` (markdown), `model?` |
| `thinking` | `text` |
| `tool` | `category`: `bash` · `edit` · `write` · `read` · `search` · `web` · `task` · `todo` · `plan` · `question` · `mcp` · `skill` · `other`; `title` — одна строка (команда, путь, запрос); `tool?` — исходное имя (Bash, Edit, shell…); `input?` — исходные аргументы; `output?`; `exitCode?`; `status?` (`done` по умолчанию; `error`, `denied`, `interrupted`); `diffs?: [{ path, kind?: add·update·delete, unified? \| oldText?/newText? }]`; `durationMs?` |
| `notice` | `level`: `info` · `warn` · `error`; `text` — ошибки и служебные события исходного чата |

### Подсказки по частым экспортам

Это ориентиры, а не спецификации. Проверяй на своих данных.

- **ChatGPT** (Настройки → Экспорт данных): `conversations.json` — массив разговоров с `title`, `create_time` (секунды),
  `id` и деревом `mapping` (узлы с `parent` и `children`). Основная ветка — от `current_node` вверх по `parent`.
  Текст — `message.content.parts`, роль — `message.author.role` (`user`, `assistant`; `system` и `tool` обычно
  служебные), время — `message.create_time`. Картинки лежат в архиве отдельными файлами, в частях на них ссылки
  `asset_pointer`. Обычно это `mode: "chat"`.
- **claude.ai** (Settings → Export data): `conversations.json` — массив разговоров с `uuid`, `name`, `created_at` и
  `chat_messages[]`. У сообщения `sender` (`human`, `assistant`), `text` или блоки `content[]`, `created_at`,
  `attachments` (извлечённый текст) и `files`. Обычно `mode: "chat"`.
- **Claude Code**: `~/.claude/projects/<папка>/<session>.jsonl`, одна запись на строку. `type: user|assistant`,
  `message.content` — строка или блоки `text`, `thinking`, `tool_use` (`name`, `input`), `tool_result`
  (`tool_use_id`, `content`, `is_error`). Ещё в записях есть `cwd`, `timestamp`, `sessionId`. Соответствие
  инструментов: `Bash` → `bash` (`input.command`), `Edit`/`MultiEdit` → `edit` (diff из `old_string`/`new_string`),
  `Write` → `write`, `Read` → `read`, `Grep`/`Glob` → `search`, `WebFetch`/`WebSearch` → `web`, `Task`/`Agent` →
  `task`, `TodoWrite` → `todo`. Строки с `isSidechain` — шаги субагентов, `isMeta` и `<system-reminder>` — служебное.
- **Codex CLI**: `~/.codex/sessions/<год>/<месяц>/<день>/rollout-*.jsonl`. `session_meta` (`id`, `cwd`) и
  `response_item`: сообщения `message` (`role`, блоки `input_text`/`output_text`), вызовы `function_call`
  (`name`, `arguments` — JSON с командой) с `function_call_output`, `reasoning`. Первые сообщения пользователя с
  инструкциями окружения (`<environment_context>`, AGENTS.md) — служебные.
- **Cursor**: чаты лежат в sqlite `state.vscdb` (глобальном и в папках `workspaceStorage`), обычно в таблице
  `cursorDiskKV` под ключами `composerData:<id>` и `bubbleId:<composer>:<bubble>`. Формат часто меняется, сначала
  посмотри ключи.

Если не уверен, как перевести часть данных, переведи что можешь и скажи пользователю, что пропущено.

## Как устроено (для разработки оболочки)

- Демон: `apps/agentd/src/imported/` — `format.ts` (проверка и нормализация, пути), `index.ts` (`ImportedAdapter`:
  список по файлам с кэшем по mtime, история; всё остальное отклоняет), `cli.ts` (команда импорта).
  Подробнее — `docs/ARCHITECTURE.md`, раздел «Импортированные чаты».
- Проверка: `node scripts/import-test.mjs <сокет> <папка данных демона> <агент> [chat|code]` на тестовом демоне.
