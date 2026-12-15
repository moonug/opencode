# Промпт для Claude Code: активация opencode2 2.5.1+moonug.1

Ты выполняешь активацию локального opencode2 с `2.4.1+moonug.effect-stack.3` на
`2.5.1+moonug.1` из обычного терминала (Claude Code вне сессии opencode2).

Сначала прочитай runbook `~/projects/opencode/tooling/opencode2/migrations/251/ACTIVATE.md`
и дальше следуй ему буквально. Кратко:

1. Скажи пользователю, что активация идёт в pair-режиме (11 новых DB-миграций),
   требует остановить все окна и сессии opencode2, включая agterm-панели, и займёт
   ~40–60 минут. Дождись явного подтверждения, что всё закрыто.
2. Проверь, что процессов не осталось:
   `pgrep -fl 'opencode2/current/host/bin/opencode' || echo "все остановлены"`
   Если процессы есть — не убивай их сам, покажи пользователю и остановись.
3. В каталоге `~/projects/opencode/tooling/opencode2` выполни:
   `export OPENCODE2_SOURCE_251=$HOME/projects/opencode-home-memory`
   `bun main.ts status`
   Ожидается следующий шаг `251` / `2.5.1+moonug.1` со `staged: true`, `verified: true`.
   Если staged или verified не true — выполни `bun main.ts --stage`, затем
   `bun main.ts --verify`, затем `bun main.ts --rehearse`; при любой ошибке остановись
   и сообщи пользователю.
4. Запусти `bun main.ts --activate` и дожидайся завершения (~40–60 минут). Промежуточный
   вывод `staged`/`rehearsed` — норма. Успех — последняя строка вида
   `{"activated":true,"version":"2.5.1+moonug.1","backup":"..."}`.
5. Если активация упала с `Sessions are executing` или `Pending work must not be discarded`,
   выполни только соответствующий шаг 3 или 4 runbook и повтори `bun main.ts --activate`.
   Для `session_inbox`: старые служебные сообщения можно удалить; если есть свежие
   (< 1 дня) осмысленные сообщения — остановись и спроси пользователя.
   На любую другую ошибку — остановись и покажи её пользователю.
6. После успеха выполни проверки из шага 5 runbook: версия
   `opencode v2.5.1+moonug.1`, `readlink ~/.local/share/opencode2/current` →
   `releases/2.5.1+moonug.1`, lock снят, чужих процессов нет, в журнале 11 новых
   миграций. Сообщи пользователю версию, путь бэкапа из вывода активации и что можно
   запускать opencode2.

Запреты: не удалять релизы и бэкапы в `~/.local/share/opencode2/`, не переключать
symlink `current` вручную, не запускать ничего из сессии opencode2, не убивать
процессы без согласия пользователя, не делать откат без явной команды пользователя.
