#!/usr/bin/env bash
# Проверяем и восстанавливаем из одного и того же временного каталога. Его удаляет вызывающий сценарий.
# shellcheck shell=bash

unpack_verified() { # unpack_verified ФАЙЛ КАТАЛОГ → BUNDLE_VERSION, BUNDLE_MIGRATIONS
  local f="$1" dir="$2" want got
  [ -s "$f" ] || { fail "Файл копии пуст или отсутствует: $f"; return 1; }
  if [ -f "$f.json" ]; then
    want="$(sed -n 's/.*"sha256": *"\([0-9a-f]*\)".*/\1/p' "$f.json")"
    got="$(sha256sum < "$f" | cut -d' ' -f1)" || return 1
    [ "$want" = "$got" ] || { fail "Контрольная сумма не совпадает (файл повреждён)"; return 1; }
  fi
  gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_KEY_FILE" -d "$f" 2>/dev/null | tar -x -C "$dir" 2>/dev/null \
    || { fail "Не удалось расшифровать копию (неверный ключ или файл повреждён)"; return 1; }
  [ -s "$dir/db.dump" ] && [ -s "$dir/manifest.json" ] && [ -s "$dir/arklock.env" ] \
    || { fail "В копии нет обязательных частей"; return 1; }

  # pg_restore -l читает оглавление. Сверяем также всё тело дампа с манифестом внутри шифрованной копии.
  want="$(sed -n 's/.*"dumpSha256": *"\([0-9a-f]*\)".*/\1/p' "$dir/manifest.json")"
  BUNDLE_VERSION="$(sed -n 's/.*"appVersion": *"\([^"]*\)".*/\1/p' "$dir/manifest.json")"
  BUNDLE_MIGRATIONS="$(sed -nE 's/.*"migrations": *([0-9]+) *[,}].*/\1/p' "$dir/manifest.json")"
  [[ "$want" =~ ^[0-9a-f]{64}$ && "$BUNDLE_MIGRATIONS" =~ ^[0-9]{1,9}$ ]] \
    || { fail "В манифесте копии нет корректной контрольной суммы дампа или числа миграций"; return 1; }
  got="$(sha256sum < "$dir/db.dump" | cut -d' ' -f1)" || return 1
  [ "$want" = "$got" ] || { fail "Контрольная сумма дампа БД не совпадает с манифестом копии"; return 1; }
  dc exec -T db pg_restore -l < "$dir/db.dump" >/dev/null 2>&1 || { fail "Дамп БД нечитаем (pg_restore -l)"; return 1; }
  ok "Копия корректна: версия приложения $BUNDLE_VERSION, миграций $BUNDLE_MIGRATIONS"
}
