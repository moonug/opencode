# Промпт для Claude Code: активация opencode2 2.5.1+moonug.1 (rolling)

Ты выполняешь активацию локального opencode2 с `2.4.1+moonug.effect-stack.3` на
`2.5.1+moonug.1` из обычного терминала (Claude Code вне сессии opencode2).

Сначала прочитай runbook `~/projects/opencode/tooling/opencode2/migrations/251/ACTIVATE.md`
и дальше следуй ему буквально. Кратко:

1. Скажи пользователю, что активация идёт в rolling-режиме: окна opencode2
   (включая старые `.2/.3`) останавливать не нужно; helper сделает онлайн-бэкап,
   dry-run миграций на копии и короткое переключение `current`. Запуск должен быть
   из обычного терминала/Claude Code вне opencode2. Дождись подтверждения.
2. Выполни шаг 0 runbook: проверь отсутствие активного lock/операции, удали старые
   rehearsal-каталоги `~/.local/share/opencode2/backups/upgrade-251-*` (не релизы
   и не действующий бэкап) и проверь `df -h`.
3. В каталоге `~/projects/opencode/tooling/opencode2` выполни:
   `export OPENCODE2_SOURCE_251=$HOME/projects/opencode-home-memory`
   `bun main.ts status`
   Ожидается следующий шаг `251` / `2.5.1+moonug.1` со `staged: true`, `verified: true`.
   Если staged или verified не true — остановись и сообщи пользователю.
4. Запусти `bun main.ts --activate-rolling` и дожидайся завершения. Успех — последняя
   строка вида
   `{"activated":true,"mode":"rolling","version":"2.5.1+moonug.1","backup":"..."}`.
5. Если ошибка до первой закоммиченной миграции — helper сам откатил операцию и
   снял lock; сообщи ошибку пользователю и остановись. Если сбой после части
   миграций/во время cutover — helper оставил `migration.lock` и операцию
   `migrating`; НЕ удаляй lock и не трогай `current` вручную, повтори
   `bun main.ts --activate-rolling` (он продолжит с недостающих миграций). При
   других ошибках или отказе preflight (blobs, artifact items,
   `artifacts`/`media_blob`/`all_flags`, неизвестный процесс) — остановись и
   покажи ошибку пользователю; pair-режим только с явного согласия пользователя.
6. После успеха выполни проверки шага 4 runbook: версия
   `opencode v2.5.1+moonug.1`, `readlink ~/.local/share/opencode2/current` →
   `releases/2.5.1+moonug.1`, lock снят, 11 новых миграций в журнале, старые
   процессы `.2/.3` не убиты, новый запуск открывает версию. Сообщи пользователю
   версию, путь бэкапа из вывода активации и результат проверок.

Запреты: не удалять релизы и бэкапы (кроме старых rehearsal-каталогов из шага 0),
не переключать symlink `current` вручную, не запускать ничего из сессии opencode2,
не убивать процессы без согласия пользователя, не делать полный откат БД без
явной команды пользователя.
