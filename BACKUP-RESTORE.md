# LiteForge Duel Arena — Backup & Restore database pemain

Database produksi: Cloudflare D1 `liteforge-duel-arena-db`, terikat sebagai
binding `DB` di project Pages `liteforge-duel-arena`.
Deploy frontend = push ke GitHub `Rozrx/litvm-duel-naga` branch `main`
(git integration Cloudflare Pages). Deploy frontend TIDAK menyentuh D1.

## Aturan permanen (spesifikasi pemilik)
- Migrasi hanya additive dan berversi (tabel `schema_migrations`).
- DILARANG `DROP TABLE`, recreate, atau reset database produksi.
- Setiap perubahan saldo/koleksi tercatat di ledger append-only `transactions`.

## Ekspor backup (terbukti jalan 17 Des 2026)
Dashboard Cloudflare TIDAK menyediakan ekspor file D1 (sudah diperiksa semua
menu 17 Des 2026). Jalur resmi yang terbukti: D1 export API dengan API token
pemilik (permission Account → D1 → Edit, akun pemilik saja; token tersimpan di
Secure Vault Muse sebagai koneksi `custom.cloudflare`, jangan pernah tempel
token ke chat/file).

Perintah ekspor ulang berkala (helper terverifikasi):
```
python3 ~/workspace/custom-connectors/custom.cloudflare/bin/d1_backup.py verify
python3 ~/workspace/custom-connectors/custom.cloudflare/bin/d1_backup.py export --out ~/workspace/litvm-duel-naga/backups/liteforge-d1-backup-YYYY-MM-DD.sql
```
Helper memulai ekspor (`output_format: polling`), polling sampai selesai,
mengunduh file SQL dari signed URL, menyimpan chmod 600, dan melaporkan
ukuran + sha256 + tabel/baris. Folder `backups/` di-gitignore: file backup
berisi data pemain + password hash, DILARANG masuk repo publik.

Catatan backup:
- 2026-12-17: `backups/liteforge-d1-backup-2026-12-17.sql`, 31.868 byte,
  sha256 awalan `f67bdc3a26b855a7`, tabel auth_attempts/schema_migrations/
  sessions/transactions/users, baris users 4, sessions 7, transactions 3,
  schema_migrations 2, auth_attempts 1.

Alternatif CLI (butuh wrangler + login/API token Cloudflare pemilik):
```
npx wrangler d1 export liteforge-duel-arena-db --remote --output=d1-backup-YYYY-MM-DD.sql
```

Perlindungan bawaan tambahan: D1 Time Travel aktif, database bisa
dikembalikan ke titik mana pun dalam 7 hari terakhir lewat dashboard.

## Restore (hanya bila database rusak/hilang)
1. Buat database D1 BARU (jangan menimpa yang lama), mis. `liteforge-duel-arena-db-restore`.
2. Impor file backup ke database baru:
   `npx wrangler d1 execute liteforge-duel-arena-db-restore --remote --file=d1-backup-YYYY-MM-DD.sql`
   (atau tempel SQL lewat Console dashboard).
3. Uji login akun uji di database restore (arahkan binding Preview dulu).
4. Bila utuh, ganti binding `DB` Production ke database restore di
   Pages → liteforge-duel-arena → Settings → Bindings, lalu redeploy.
5. Database lama jangan dihapus sampai restore terbukti jalan.

## Verifikasi backup
- Ukuran file > 0 dan checksum cocok dengan catatan saat ekspor.
- File memuat `CREATE TABLE users`, `sessions`, `transactions`,
  `schema_migrations` dan baris `INSERT INTO users`.
