#!/bin/sh
set -eu
umask 077
directory=${BACKUP_DIR:-/backups}/daily
partial=
trap 'if [ -n "$partial" ]; then rm -f -- "$partial"; fi' EXIT
trap 'exit 0' INT TERM

# 每个 UTC 05:00 开始一个维护日；重启后补最近一次到期备份。
maintenance_day() { date -u -d '5 hours ago' +%Y%m%d; }
valid_archive() { [ -s "$1" ] && pg_restore --list "$1" >/dev/null; }

if [ "${1:-}" = "--check" ]; then
    day=$(maintenance_day)
    valid_archive "$directory/xj-$day.dump" || { echo "PostgreSQL daily backup unavailable: $day" >&2; exit 1; }
    exit 0
fi

mkdir -p "$directory"
backup() {
    day=$(maintenance_day) || return 1
    archive="$directory/xj-$day.dump"
    if valid_archive "$archive"; then return 0; fi
    partial=$(mktemp "$directory/.xj-$day.XXXXXX") || return 1
    if ! pg_dump --format=custom --file="$partial" || ! pg_restore --list "$partial" >/dev/null; then
        rm -f -- "$partial"
        partial=
        return 1
    fi
    mv -- "$partial" "$archive" || return 1
    partial=
    # YYYYMMDD 的字典序等于日期顺序；只轮转本脚本管理的成功快照。
    set -- "$directory"/xj-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9].dump
    while [ "$#" -gt 7 ]; do rm -f -- "$1" || return 1; shift; done
    echo "PostgreSQL backup ready: $archive"
}

if [ "${1:-}" = "--once" ]; then backup; exit $?; fi
manual_backup() {
    job=$(psql -XqAt -v ON_ERROR_STOP=1 -c "select id from audit_gm where action='backup' and result->>'status'='queued' order by id limit 1") || return 1
    case "$job" in '') return 0 ;; *[!0-9]*) return 1 ;; esac
    target=${BACKUP_DIR:-/backups}/manual
    mkdir -p "$target" || return 1
    name="xj-$job.dump"
    partial=$(mktemp "$target/.$name.XXXXXX") || return 1
    if pg_dump --format=custom --file="$partial" && pg_restore --list "$partial" >/dev/null && mv -- "$partial" "$target/$name"; then
        partial=
        psql -Xq -v ON_ERROR_STOP=1 -c "update audit_gm set result=jsonb_build_object('status','ready','file','$name') where id=$job"
    else
        rm -f -- "$partial"
        partial=
        psql -Xq -v ON_ERROR_STOP=1 -c "update audit_gm set result=jsonb_build_object('status','failed') where id=$job"
        return 1
    fi
}
if [ "${1:-}" = "--manual-once" ]; then manual_backup; exit $?; fi
completed_day=
while :; do
    today=$(maintenance_day)
    if [ "$completed_day" != "$today" ]; then
        if backup; then completed_day=$today; else echo 'PostgreSQL daily backup failed' >&2; fi
    fi
    manual_backup || echo 'PostgreSQL manual backup check failed' >&2
    sleep 30 & wait $!
done
