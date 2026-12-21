# Runbook: активация opencode2 2.5.1+moonug.3 (release mode)

## Контекст

- Сейчас ~/.local/share/opencode2/current -> релиз 2.5.1+moonug.2.
- Кандидат 2.5.1+moonug.3 читает промпт «сна» и состояние из профиля
  (OPENCODE_PROFILE, OPENCODE_HOME_MEMORY_POLICY_DIR); старый путь Аркадии остаётся фоллбеком без профиля. Схема БД не меняется: databaseMigrations пуст.
- Шаг объявлен с activation: "release": активация переключает только symlink current.
  База данных не копируется и не заменяется, opencode2 останавливать не нужно.

## Порядок

    cd ~/projects/opencode/tooling/opencode2
    export OPENCODE2_SOURCE_253=$HOME/projects/opencode-home-memory
    bun main.ts --stage
    bun main.ts --verify
    bun main.ts --activate

Ожидаемый вывод активации:

    {"activated":true,"mode":"release","version":"2.5.1+moonug.3"}

## Проверка

    opencode2 --version
    # ожидается: opencode v2.5.1+moonug.3
    readlink ~/.local/share/opencode2/current

## Откат

    cd ~/projects/opencode/tooling/opencode2
    bun main.ts --rollback

## Запреты

- Не удалять релизы и бэкапы в ~/.local/share/opencode2/.
- Не переключать symlink current вручную.
