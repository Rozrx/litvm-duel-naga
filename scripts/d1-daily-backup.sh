#!/usr/bin/env bash
# LiteForge Duel Arena — backup D1 harian otomatis.
# Ekspor via konektor custom.cloudflare (token di Secure Vault, tidak pernah
# tampil di sini), checksum sha256, salinan kedua di luar repo, retensi
# 14 file terbaru per lokasi. Gagal ekspor = tidak ada yang dihapus.
set -euo pipefail
export TZ=Asia/Jakarta
HELPER="$HOME/workspace/custom-connectors/custom.cloudflare/bin/d1_backup.py"
DIR1="$HOME/workspace/litvm-duel-naga/backups"
DIR2="$HOME/workspace/backups-private/liteforge"
KEEP=14
mkdir -p "$DIR1" "$DIR2"
chmod 700 "$DIR2"
STAMP="$(date +%Y-%m-%d-%H%M)"
NAME="liteforge-d1-backup-${STAMP}.sql"
OUT="$DIR1/$NAME"

python3 "$HELPER" verify >/dev/null
python3 "$HELPER" export --out "$OUT"
test -s "$OUT"
grep -q "CREATE TABLE" "$OUT"
chmod 600 "$OUT"
SHA="$(sha256sum "$OUT" | awk '{print $1}')"
printf '%s  %s\n' "$SHA" "$NAME" > "$OUT.sha256"
chmod 600 "$OUT.sha256"
cp -p "$OUT" "$DIR2/$NAME"
cp -p "$OUT.sha256" "$DIR2/$NAME.sha256"
SHA2="$(sha256sum "$DIR2/$NAME" | awk '{print $1}')"
[ "$SHA" = "$SHA2" ] || { echo "CHECKSUM MISMATCH salinan kedua"; exit 1; }

# Retensi: hanya sesudah backup baru terverifikasi; simpan KEEP terbaru.
for d in "$DIR1" "$DIR2"; do
  ls -1t "$d"/liteforge-d1-backup-*.sql 2>/dev/null | tail -n +$((KEEP+1)) | while read -r old; do
    rm -f "$old" "$old.sha256"
    echo "retensi hapus: $old"
  done
done
SIZE="$(stat -c%s "$OUT")"
echo "BACKUP_OK file=$NAME size_bytes=$SIZE sha256=$SHA copies=2 keep=$KEEP"
