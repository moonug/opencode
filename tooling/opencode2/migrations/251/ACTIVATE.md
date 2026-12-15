# Runbook: активация opencode2 2.5.1+moonug.1 (pair mode)

Исполнитель: агент (Claude Code) или человек в **обычном терминале**.
НЕ запускать из сессии opencode/opencode2 — активация требует полной остановки opencode2.

## Контекст

- Сейчас `~/.local/share/opencode2/current` → релиз `2.4.1+moonug.effect-stack.3`.
- Кандидат `2.5.1+moonug.1` запечатан и верифицирован
  (marker `~/.local/share/opencode2/checks/upgrade-251-verified.json`).
- База: апстрим v2.5.1 (`d98c6c183c72d0f9aa66108721b2a27c04936df2`), локальный
  стек патчей `home-memory-251` (`711913a7e5b04a64128102b56c240310067df402`:
  home_memory, per-agent модели, compaction thresholds и др.).
- 11 новых DB-миграций: `space`, `artifact`, `artifact-provider`, `blob_catalog`,
  `inbox_wake_on_restart`, `blob_hash`, `blob_hash_cleanup`,
  `session_parent_time_updated`, `codemode_repl`, `codemode_repl_metadata`,
  `add_env_secret`. Схема БД меняется.
- Активация в pair-режиме: свежая репетиция на живой БД (backup → прогон кандидата
  с миграциями → проверка истории → drill отката), затем переключение `current`
  и установка candidate-БД.
- Даунтайм ~40–60 минут. Живая БД: `~/.local/share/opencode2/data/opencode/opencode.db` (~13 ГБ).
- Релиз `2.4.1+moonug.effect-stack.3` и бэкапы остаются на диске для отката.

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
export OPENCODE2_SOURCE_251=$HOME/projects/opencode-home-memory
bun main.ts status
bun main.ts --activate
```

В `status` ожидается шаг `251` (`2.5.1+moonug.1`) со `staged: true` и `verified: true`.
Если staged/verified не true — выполнить `bun main.ts --stage`, `bun main.ts --verify`,
`bun main.ts --rehearse` и только после успеха повторить `--activate`.

Ожидаемый успех (последняя строка):

```json
{"activated":true,"version":"2.5.1+moonug.1","backup":"~/.local/share/opencode2/backups/upgrade-251-..."}
```

Идёт ~40–60 минут (backup + fingerprint 13 ГБ + прогон кандидата с 11 миграциями + drill).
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

В `session_inbox` недоставленные сообщения. Сначала посмотреть:

```sh
sqlite3 ~/.local/share/opencode2/data/opencode/opencode.db \
  "SELECT type, delivery, count(*) FROM session_inbox GROUP BY 1,2;
   SELECT substr(payload,1,80) FROM session_inbox ORDER BY time_created DESC LIMIT 5;"
```

Старые служебные/team-сообщения удалять можно. Если видны свежие (< 1 дня)
сообщения с осмысленным пользовательским вводом — СТОП, сообщить пользователю.

Если всё старое:

```sh
sqlite3 ~/.local/share/opencode2/data/opencode/opencode.db "DELETE FROM session_inbox;"
```

Затем повторить шаг 2.

## Шаг 5. Проверка после успеха

```sh
opencode2 --version
# ожидается: opencode v2.5.1+moonug.1
readlink ~/.local/share/opencode2/current
# ожидается: releases/2.5.1+moonug.1
ls ~/.local/share/opencode2/migration.lock 2>/dev/null || echo "lock снят"
pgrep -fl 'opencode2/current/host/bin/opencode' || echo "процессов нет"
sqlite3 'file:'"$HOME"'/.local/share/opencode2/data/opencode/opencode.db?mode=ro' \
  "SELECT count(*) FROM migration WHERE id >= '20261123115523_space';"
# ожидается: 11
```

`afterSwitch` останавливает остаточные `serve --service` другого релиза, держащие
managed-порт. Проверка выше — контроль, что чужих процессов не осталось.

Сообщить пользователю: версию, путь бэкапа из вывода активации, что можно
запускать opencode2.

## Откат (только по явной команде пользователя)

```sh
cd ~/projects/opencode/tooling/opencode2
export OPENCODE2_SOURCE_251=$HOME/projects/opencode-home-memory
bun main.ts --rollback
```

Требует той же остановленной opencode2. Восстанавливает пару «БД + релиз» из
бэкапа активации. Данные, записанные после переключения, блокируют авто-откат
(helper откажется — это норма, не обходить).

## Запреты

- Не удалять релизы и бэкапы в `~/.local/share/opencode2/`.
- Не переключать symlink `current` вручную.
- Не запускать активацию/откат из сессии opencode2.
- Не убивать оставшиеся процессы opencode2 без явного согласия пользователя.
- Не обходить guard'ы helper'а и не делать откат без явной команды пользователя.
