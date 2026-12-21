# Runbook: активация opencode2 2.5.1+moonug.7 (release mode)

## Контекст

- Сейчас ~/.local/share/opencode2/current -> релиз 2.5.1+moonug.6.
- Кандидат 2.5.1+moonug.7 ждёт блокировку SQLite до 60 секунд вместо 5 секунд,
  чтобы запись не падала с LockTimeoutError на сетевом DB под нагрузкой.
  Схема БД не меняется: databaseMigrations пуст.
- Шаг объявлен с activation: "release": активация переключает только symlink current.
  База данных не копируется и не заменяется, opencode2 останавливать не нужно.

## Порядок

    cd ~/projects/opencode/tooling/opencode2
    export OPENCODE2_SOURCE_257=$HOME/projects/opencode-home-memory
    bun main.ts --stage
    bun main.ts --verify
    bun main.ts --activate

Ожидаемый вывод активации:

    {"activated":true,"mode":"release","version":"2.5.1+moonug.7"}

## Проверка

    opencode2 --version
    # ожидается: opencode v2.5.1+moonug.7
    readlink ~/.local/share/opencode2/current

## Откат

    cd ~/projects/opencode/tooling/opencode2
    bun main.ts --rollback

## Запреты

- Не удалять релизы и бэкапы в ~/.local/share/opencode2/.
- Не переключать symlink current вручную.
