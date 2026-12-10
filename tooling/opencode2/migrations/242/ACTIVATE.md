# Runbook: активация opencode2 2.4.1+moonug.effect-stack.2 (release mode)

## Контекст

- Сейчас ~/.local/share/opencode2/current -> релиз 2.4.1+moonug.effect-stack.1.
- Кандидат 2.4.1+moonug.effect-stack.2 запечатан, верифицирован и отрепетирован
  (marker ~/.local/share/opencode2/checks/upgrade-242-verified.json).
- Схема БД не меняется: databaseMigrations пуст.
- На 11 декабря 2026 шаг уже активирован: current указывает на .2. Повторный
  --activate откажется, потому что switchRelease ждёт current на .1.
- Шаг объявлен с activation: "release": активация переключает только symlink current.
  База данных не копируется и не заменяется, opencode2 останавливать не нужно.

## Как это работает

- Перед переключением tooling сравнивает fingerprint схемы живой БД (readonly, WAL)
  со схемой, которую кандидат создаёт на чистой БД.
- При несовпадении активация отказывает и требует pair-режим с остановкой.
- Запущенные окна продолжают работать на 2.4.1+moonug.effect-stack.1.
  Новые запуски opencode2 используют 2.4.1+moonug.effect-stack.2.

## Шаг 0. Репетиция (необязательно)

    cd ~/projects/opencode/tooling/opencode2
    export OPENCODE2_SOURCE_242=$HOME/projects/opencode-home-memory
    bun main.ts --rehearse

Проверяет swap и откат symlink на временном layout и совпадение fingerprint
живой БД со схемой кандидата. installation.json, README.md и счётчики сессий
репетиция не пишет — это делает активация.

## Шаг 1. Активация

    cd ~/projects/opencode/tooling/opencode2
    export OPENCODE2_SOURCE_242=$HOME/projects/opencode-home-memory
    bun main.ts --activate

Ожидаемый вывод (занимает секунды):

    {"activated":true,"mode":"release","version":"2.4.1+moonug.effect-stack.2"}

Останавливать сессии не нужно. Если tooling сообщает "Live schema differs from the candidate",
значит БД и релиз разошлись: остановить opencode2 и использовать pair-активацию.

## Шаг 2. Проверка

    opencode2 --version
    # ожидается: opencode v2.4.1+moonug.effect-stack.2
    readlink ~/.local/share/opencode2/current
    # ожидается: releases/2.4.1+moonug.effect-stack.2

Текущие открытые окна остаются на .1 — это нормально. Релиз .1 остаётся на диске.

## Шаг 3. Откат (только по явной команде пользователя)

    cd ~/projects/opencode/tooling/opencode2
    bun main.ts --rollback

Возвращает symlink current на 2.4.1+moonug.effect-stack.1 и восстанавливает
installation.json и README. База данных не менялась, поэтому откат безопасен
и не требует остановки. Если после активации current переключали вручную,
rollback откажется — это норма.

## Шаг 4. Модель обслуживания (после активации)

В ~/.config/opencode2/opencode.json добавить на верхний уровень:

    "home_memory": "zai-coding-plan/glm-5.3-flash"

Старые окна на .1 этот ключ игнорируют; новые окна на .2 используют его для
daily memory maintenance. Перезапуск окон — по желанию, без даунтайма.

## Запреты

- Не удалять релизы и бэкапы в ~/.local/share/opencode2/.
- Не переключать symlink current вручную.
- Hot-режим не применять к шагам с databaseMigrations: для них только pair.
