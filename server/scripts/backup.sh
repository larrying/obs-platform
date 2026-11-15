#!/usr/bin/env bash
# Nightly backup: consistent SQLite snapshot + source tarball.
# Usage: scripts/backup.sh [dest_dir]   (default: /home/admin/backups)
set -euo pipefail
cd "$(dirname "$0")/.."
DEST="${1:-/home/admin/backups}"
mkdir -p "$DEST"
STAMP=$(date +%Y%m%d-%H%M)
# .backup is safe on a live DB (unlike cp of a WAL database)
sqlite3 "file:data/agentobs.db?mode=ro" ".backup '$DEST/agentobs-$STAMP.db'"
[ -f data/agentobs.db.control ] && sqlite3 "file:data/agentobs.db.control?mode=ro" ".backup '$DEST/control-$STAMP.db'"
tar czf "$DEST/src-$STAMP.tar.gz" --exclude=./data --exclude=./bin .
# compress the span DB (3.6GB raw -> ~1GB) and keep 3 days
gzip -f "$DEST/agentobs-$STAMP.db" 2>/dev/null || true
find "$DEST" -name 'agentobs-*.db.gz' -mtime +3 -delete
find "$DEST" -name 'control-*.db' -mtime +14 -delete
find "$DEST" -name 'src-*.tar.gz' -mtime +14 -delete
echo "backup done: $DEST ($(du -sh "$DEST" | cut -f1))"
