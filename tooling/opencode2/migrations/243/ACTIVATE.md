# Runbook: активация opencode2 2.4.1+moonug.effect-stack.3 (release mode)

## Контекст

- Сейчас ~/.local/share/opencode2/current -> релиз 2.4.1+moonug.effect-stack.2.
- Кандидат 2.4.1+moonug.effect-stack.3 несёт пороги сжатия отдельно для модели
  (`compaction.models`), других изменений нет.
- Схема БД не меняется: databaseMigrations пуст.
- Шаг объявлен с activation: "release": активация переключает только symlink current.
  База данных не копируется и не заменяется, opencode2 останавливать не нужно.
- После активации в ~/.config/opencode2/opencode.json можно задать лимиты моделей,
  цены релея и пороги: Neon — 800 тыс., модели GPT — 270 тыс. Старые окна на .2 этот
  ключ игнорируют, поэтому правка конфига возможна только после активации.

## Порядок

    cd ~/projects/opencode/tooling/opencode2
    export OPENCODE2_SOURCE_243=$HOME/projects/opencode-home-memory
    bun main.ts --stage
    bun main.ts --verify
    bun main.ts --activate

Ожидаемый вывод активации:

    {"activated":true,"mode":"release","version":"2.4.1+moonug.effect-stack.3"}

## Проверка

    opencode2 --version
    # ожидается: opencode v2.4.1+moonug.effect-stack.3
    readlink ~/.local/share/opencode2/current

## Откат

    cd ~/projects/opencode/tooling/opencode2
    bun main.ts --rollback

## Запреты

- Не удалять релизы и бэкапы в ~/.local/share/opencode2/.
- Не переключать symlink current вручную.
