# Runbook: активация opencode2 2.5.1+moonug.1 (rolling mode)

Исполнитель: агент (Claude Code) или человек в **обычном терминале**.
Можно запускать при работающих окнах opencode2 — rolling-режим мигрирует БД
in-place и атомарно переключает `current`; старые процессы `.2/.3` остаются
работать на своём релизе. Запускать всё равно из обычного терминала/Claude Code
вне opencode2, чтобы не зависеть от перезапуска текущей сессии.

Pair-режим (`--activate`) остаётся fallback: он требует остановки всех opencode2
и занимает ~40–60 минут; см. раздел «Pair fallback» ниже.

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
  `add_env_secret`.
- Rolling-режим: онлайн-бэкап (`backups/upgrade-251-<id>/before.db`) и dry-run
  миграций на копии БД без остановки процессов, затем короткий `migration.lock`,
  in-place миграции живой БД и атомарная подмена symlink `current`.
- Релиз `2.4.1+moonug.effect-stack.3`, старые бэкапы и новый бэкап остаются на
  диске; полный откат БД из `before.db` возможен только после остановки всех
  opencode2 и по явной команде пользователя.

## Стоп-условия (не продолжать, сообщить пользователю)

- Любая ошибка, явно не описанная в шагах ниже (включая отказ preflight:
  непустой `blobs`, `artifact:item:*` в `kv`, включённые `artifacts`/`media_blob`/
  `all_flags`, неизвестный процесс-держатель БД).
- `opencode2 --version` после успеха не равен `opencode v2.5.1+moonug.1`.
- Любое несовпадение ожидаемого вывода, явно не оговорённое ниже.

## Шаг 0. Убрать старые rehearsal-бэкапы (перед активацией)

Проверить, что нет активной операции/лока, и посмотреть размеры:

```sh
ls -ld ~/.local/share/opencode2/migration.lock ~/.local/share/opencode2/upgrade-251.json 2>/dev/null || true
find ~/.local/share/opencode2/backups -maxdepth 1 -name 'upgrade-251-*' -type d -prune -exec du -sh {} +
df -h ~/.local/share/opencode2
```

Удалить только старые rehearsal-каталоги `backups/upgrade-251-*` (в них нет
ссылок из действующего журнала операции; при наличии `upgrade-251.json`
проверить `directory` и не удалять его каталог). Релизы `.2/.3` и остальные
бэкапы (`upgrade-242`, `upgrade-243`, конфиг/состояние) не трогать. После
уборки повторить `df -h`.

## Шаг 1. Запустить rolling-активацию

```sh
cd ~/projects/opencode/tooling/opencode2
export OPENCODE2_SOURCE_251=$HOME/projects/opencode-home-memory
bun main.ts status
bun main.ts --activate-rolling
```

В `status` ожидается шаг `251` (`2.5.1+moonug.1`) со `staged: true` и `verified: true`.
Если staged/verified не true — остановиться и сообщить пользователю (не пересобирать
релиз самовольно).

Ожидаемый успех (последняя строка):

```json
{"activated":true,"mode":"rolling","version":"2.5.1+moonug.1","backup":"/Users/moonug/.local/share/opencode2/backups/upgrade-251-..."}
```

Промежуточный вывод может идти несколько минут (онлайн-бэкап и dry-run на копии);
это норма. Окна opencode2 можно не закрывать.

## Шаг 2. Если ошибка до первой закоммиченной миграции

Helper сам помечает операцию `restored`, снимает `migration.lock`; живая БД не
изменена, старый релиз работает. Прочитать ошибку, не обходить guard вручную.
Можно сообщить пользователю и повторить `bun main.ts --activate-rolling` после
устранения причины.

## Шаг 3. Если сбой после части миграций / во время cutover

Helper оставляет `migration.lock` и операцию в фазе `migrating` (бэкап и
`report.json` сохранены). Уже открытые окна `.2/.3` продолжают работать; новые
запуски блокируются guard'ом. **Не удалять lock и не переключать `current`
вручную**, а повторить ту же команду:

```sh
bun main.ts --activate-rolling
```

Повторный запуск продолжит миграции с недостающих ID (журнал `migration`),
проверит схему по `report.json` и завершит переключение. Если повторить нельзя,
откатить симлинк (схема БД не откатывается) командой `bun main.ts --rollback`:
даже при `current` → `.3` она увидит активную rolling-операцию 251 и снимет
её lock, не трогая операцию 243.

## Шаг 4. Проверка после успеха

```sh
opencode2 --version
# ожидается: opencode v2.5.1+moonug.1
readlink ~/.local/share/opencode2/current
# ожидается: releases/2.5.1+moonug.1
ls ~/.local/share/opencode2/migration.lock 2>/dev/null || echo "lock снят"
sqlite3 'file:'"$HOME"'/.local/share/opencode2/data/opencode/opencode.db?mode=ro' \
  "SELECT count(*) FROM migration WHERE id >= '20261123115523_space' AND id GLOB '2026*';"
# ожидается: 11
```

Проверить, что старые процессы `.2/.3`, которые работали до переключения,
не убиты (если были): `pgrep -fl 'opencode2/releases/2.4.1+moonug.effect-stack' || true`.
Rolling-режим их не останавливает. Проверить, что новый запуск открывает
`opencode2 --version` и не падает. Сообщить пользователю: версию, путь бэкапа
из вывода активации, результат проверок.

## Откат (только по явной команде пользователя)

Быстрый откат rolling: вернуть symlink `current` на `.3` и восстановить
`installation.json`/`README.md`; схема БД **не** откатывается (она совместима со
старым релизом), бэкап сохраняется:

```sh
cd ~/projects/opencode/tooling/opencode2
bun main.ts --rollback
```

Данные, записанные после переключения, при быстром откате остаются в БД.

Полный возврат БД к состоянию `backup/before.db` (потеряет данные, записанные
после переключения) — только по явной команде пользователя, после остановки
**всех** opencode2 (включая старые `.2/.3`) и проверки, что `lsof -t .../opencode.db`
пуст:

1. Сначала выполнить `bun main.ts --rollback` (он сам выберет активную
   rolling-операцию 251 или установленный 251), чтобы снять lock/операцию.
2. Закрыть все окна opencode2; проверить:
   `lsof -t ~/.local/share/opencode2/data/opencode/opencode.db || echo "закрыто"`.
3. Проверить целостность бэкапа:
   `sqlite3 "$backup/before.db" "PRAGMA integrity_check;"` (ожидается `ok`).
4. Заменить живую БД копией бэкапа, удалив `-wal`/`-shm`, например:
   ```sh
   live=~/.local/share/opencode2/data/opencode/opencode.db
   backup=~/.local/share/opencode2/backups/upgrade-251-...
   cp "$live" "$live.pre-rollback-$(date +%s)" 2>/dev/null || true
   rm -f "$live-wal" "$live-shm"
   cp "$backup/before.db" "$live"
   ```
5. Запустить `opencode2 --version` (ожидается `.3`), сообщить пользователю.
   Не удалять старый релиз и бэкап без явной команды.

## Pair fallback (если rolling невозможен)

Rolling отказывает при небезопасных для смешивания версий условиях (blobs,
artifact items, `artifacts`/`media_blob`/`all_flags`, неизвестный процесс).
В этом случае можно использовать pair-режим только с явного согласия
пользователя: закрыть все окна/сессии opencode2 (включая agterm-панели),
проверить `pgrep -fl 'opencode2/current/host/bin/opencode' || echo "все остановлены"`
(процессы не убивать самовольно), затем:

```sh
bun main.ts --activate
```

Pair-режим занимает ~40–60 минут и создаёт свежий бэкап/репетицию. При ошибке
`Sessions are executing`/`Pending work must not be discarded` действовать по
соответствующему шагу старого pair-runbook (снять отметки выполнения/старый
`session_inbox` только после проверки свежести и с сообщением пользователю).
После успеха проверить шаг 4.

## Запреты

- Не удалять релизы и бэкапы (кроме старых rehearsal-каталогов из шага 0).
- Не переключать symlink `current` вручную.
- Не запускать активацию/откат из сессии opencode2.
- Не убивать оставшиеся процессы opencode2 без явного согласия пользователя.
- Не обходить guard'ы helper'а и не делать откат БД без явной команды пользователя.
