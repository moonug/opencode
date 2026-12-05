# Runbook: активация opencode2 2.4.1+moonug.effect-stack.1

Исполнитель: агент (kimi-code / claude code) или человек в **обычном терминале**.
НЕ запускать из сессии opencode/opencode2 — активация требует полной остановки opencode2.

## Контекст

- Сейчас `~/.local/share/opencode2/current` → релиз `2.2.1+moonug.effect-stack.1`.
- Кандидат `2.4.1+moonug.effect-stack.1` запечатан и верифицирован
  (marker `~/.local/share/opencode2/checks/upgrade-241-verified.json`).
- Активация: свежая репетиция на живой БД (backup → прогон кандидата → проверка
  истории → drill отката), затем переключение `current` и установка candidate-БД.
- Даунтайм ~40 минут. Живая БД: `~/.local/share/opencode2/data/opencode/opencode.db`.
- Релиз 2.2.1 остаётся на диске для отката.

## Стоп-условия (не продолжать, сообщить пользователю)

- `pgrep -fl 'opencode2/current/host/bin/opencode'` выводит хоть один процесс после шага 1.
- Команда активации упала с ошибкой, не описанной в шагах 3–4.
- Любое несовпадение ожидаемого вывода, явно не оговорённое ниже.

## Шаг 1. Остановить все opencode2

Попросить пользователя закрыть все окна/сессии opencode2 (включая agterm-панели).
Штатное закрытие предпочтительнее kill: сессии отпускают claims.

Проверка (ожидается пустой вывод):

```sh
pgrep -fl 'opencode2/current/host/bin/opencode' || echo "все остановлены"
```

Если процессы остались — НЕ убивать самовольно, сообщить пользователю.

## Шаг 2. Запустить активацию

```sh
cd ~/projects/opencode/tooling/opencode2
export PATH="$HOME/projects/opencode-v214-output/.cache/interactive-plugins-1/runtime:$PATH"
bun main.ts --activate
```

Ожидаемый успех (последняя строка):

```json
{"activated":true,"version":"2.4.1+moonug.effect-stack.1","backup":"~/.local/share/opencode2/backups/upgrade-241-..."}
```

Идёт ~40 минут (backup + fingerprint 11.5+ ГБ + прогон кандидата + drill).
Промежуточный вывод `{"staged"...}`/`{"rehearsed"...}` — норма.

## Шаг 3. Если ошибка "Sessions are executing"

Сессии были убиты mid-turn и не отпустили claims. Выполнить (данные не трогает,
только снимает отметки выполнения — состояние штатного выключения):

```sh
sqlite3 ~/.local/share/opencode2/data/opencode/opencode.db \
  "UPDATE session_v2 SET time_suspended = NULL, time_compacting = NULL, resume_attempts = 0;"
```

Затем повторить шаг 2. Повторный запуск безопасен: helper откатывает неудачную
попытку автоматически.

## Шаг 4. Если ошибка "Pending work must not be discarded"

В `session_inbox` недоставленные queue-сообщения. Сначала посмотреть:

```sh
sqlite3 ~/.local/share/opencode2/data/opencode/opencode.db \
  "SELECT type, delivery, count(*) FROM session_inbox GROUP BY 1,2;
   SELECT substr(payload,1,80) FROM session_inbox ORDER BY time_created DESC LIMIT 5;"
```

На 2026-12-04 там 142 протухших `[Team message from lead]` за 10–27 ноября
(team-эксперименты) — удалять безопасно. Если видны свежие (< 1 дня) сообщения
с осмысленным пользовательским вводом — СТОП, сообщить пользователю.

Если всё старое:

```sh
sqlite3 ~/.local/share/opencode2/data/opencode/opencode.db "DELETE FROM session_inbox;"
```

Затем повторить шаг 2.

## Шаг 5. Проверка после успеха

```sh
opencode2 --version
# ожидается: opencode v2.4.1+moonug.effect-stack.1
readlink ~/.local/share/opencode2/current
# ожидается: releases/2.4.1+moonug.effect-stack.1
ls ~/.local/share/opencode2/migration.lock 2>/dev/null || echo "lock снят"
pgrep -fl 'opencode serve --service' || echo "service-процессов нет"
# ожидается: пусто, либо процессы только из целевого релиза
```

Активация и откат сами останавливают остаточные `serve --service` другого
релиза (`stopForeignServices` в `migrations/241/index.ts`): такой процесс держит
managed-порт (local-канал, 49375) и ломает старт новых сервисов. Проверка
выше — контроль, что чужих процессов не осталось.

Сообщить пользователю: версию, путь бэкапа из вывода активации, что можно
запускать opencode2.

## Откат (только по явной команде пользователя)

```sh
cd ~/projects/opencode/tooling/opencode2
export PATH="$HOME/projects/opencode-v214-output/.cache/interactive-plugins-1/runtime:$PATH"
bun main.ts --rollback
```

Требует той же остановленной opencode2. Восстанавливает пару «БД + релиз» из
бэкапа активации. Данные, записанные после переключения, блокируют авто-откат
(helper откажется — это норма, не обходить).

## Запреты

- Не редактировать `~/.config/opencode2/opencode.json` во время активации
  (helper сверяет fingerprint конфига до/после репетиции).
- Не удалять ничего в `~/.local/share/opencode2/` (бэкапы, старые релизы).
- Не запускать `opencode2` до завершения активации.
