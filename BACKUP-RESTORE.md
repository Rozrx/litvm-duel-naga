# LiteForge Duel Arena — Backup & Restore database pemain

Database produksi: Cloudflare D1 `liteforge-duel-arena-db`, terikat sebagai
binding `DB` di project Pages `liteforge-duel-arena`.
Deploy frontend = push ke GitHub `Rozrx/liteforge-duel-arena` branch `main`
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
- 2026-12-17 20:05 WIB: `backups/liteforge-d1-backup-2026-12-17-2005.sql`,
  126.738 byte, 22 tabel aplikasi, sha256
  `d5a8a58266aaff0bcb25d17c4cc914ce806c8b4badbd030f23d5d7ceec7e7385`.
  Salinan kedua identik (checksum sama, chmod 600) di luar repo:
  `~/workspace/backups-private/liteforge/liteforge-d1-backup-2026-12-17-2005.sql`
  (folder chmod 700). Uji restore backup ini BERHASIL — lihat bagian
  "Uji restore terbukti" di bawah.
- 2026-12-17 22:08 WIB (uji pertama skrip harian):
  `backups/liteforge-d1-backup-2026-12-17-2208.sql`, 299.572 byte, 29 tabel,
  users 39, transactions 297, sha256
  `f6811c0860a03c076447a1277e987c3bb952a789bcd415481d25554a5bb14edd`
  (file `.sha256` di sampingnya, `sha256sum -c` OK), salinan kedua identik
  di `~/workspace/backups-private/liteforge/`.

## Jadwal ekspor berkala — TERPASANG (17 Des 2026)
- Cron Muse `liteforge-d1-backup-harian`: harian dini hari WIB
  (jendela 03:00–04:00, terpasang 03:54 WIB; jam sepi karena ekspor besar
  bisa membuat D1 sesaat tidak melayani query). Run berikutnya saat
  dipasang: 18 Des 2026 03:54 WIB.
- Yang dijalankan cron: `bash ~/workspace/litvm-duel-naga/scripts/d1-daily-backup.sh`
  — verify, ekspor bertanggal-jam (`liteforge-d1-backup-YYYY-MM-DD-HHMM.sql`,
  chmod 600) ke `backups/`, checksum `.sha256` di sampingnya, salinan kedua
  identik (checksum dicocokkan) ke `~/workspace/backups-private/liteforge/`
  (folder chmod 700), lalu retensi.
- Retensi: 14 file backup terbaru per lokasi; yang lebih tua dihapus hanya
  sesudah backup baru terverifikasi. Gagal ekspor = tidak ada yang dihapus,
  dan kegagalan dilaporkan ke chat; sukses tidak dilaporkan (anti-spam).
- Catatan unduhan (17 Des 2026): unduhan signed URL via urllib terpotong
  berulang di 64–140 KB dari ±300 KB (IncompleteRead lewat egress proxy);
  helper sekarang mengunduh via curl resume+retry (signed URL lewat stdin,
  tidak masuk argv/log) dan terbukti utuh.
- Tambahan manual: tepat sebelum migrasi skema / perubahan ekonomi besar,
  dan sesudah kejadian penting (mint/burn massal) — jalankan skrip yang sama.
- Jangan unggah file backup ke pihak ketiga — isinya data pemain +
  password hash + secrets.
- Uji restore ke database BARU terpisah minimal sebulan sekali (prosedur di
  bawah); backup yang belum pernah di-restore belum terbukti bisa dipakai.
  Database uji hasil restore WAJIB dihapus sesudah verifikasi (lihat bawah).

Alternatif CLI (butuh wrangler + login/API token Cloudflare pemilik):
```
npx wrangler d1 export liteforge-duel-arena-db --remote --output=d1-backup-YYYY-MM-DD.sql
```

Perlindungan bawaan tambahan: D1 Time Travel aktif, database bisa
dikembalikan ke titik mana pun dalam 7 hari terakhir lewat dashboard.

## Restore aman (hanya bila database rusak/hilang)
PERINGATAN: JANGAN PERNAH mengimpor/menimpa database produksi
`liteforge-duel-arena-db` secara langsung. Restore selalu ke database BARU,
verifikasi dulu, baru pindah binding. Database lama jangan dihapus sampai
restore terbukti jalan di production.

1. Buat database D1 BARU terpisah, mis. `liteforge-duel-arena-restore-test`
   (uji) atau `liteforge-duel-arena-db-restore` (pemulihan sungguhan):
   `POST /accounts/{account_id}/d1/database` body `{"name": "..."}`
   dengan token D1 Edit yang sama (via konektor `custom.cloudflare`),
   atau `npx wrangler d1 create <nama>`.
2. Impor file backup ke database BARU itu saja. Jalur API terbukti
   (17 Des 2026): `POST /accounts/{account_id}/d1/database/{db_baru_id}/import`
   berurutan `{"action":"init","etag":"<md5 file>"}` → PUT isi file SQL ke
   `upload_url` balasan (cek ETag balasan = md5 file) →
   `{"action":"ingest","etag":"<md5>","filename":"<dari init>"}` →
   `{"action":"poll","current_bookmark":"<at_bookmark>"}` sampai
   `status: complete`. Alternatif CLI:
   `npx wrangler d1 execute <db_baru> --remote --file=d1-backup-YYYY-MM-DD.sql`.
   Pastikan ID database tujuan BUKAN ID produksi sebelum ingest.
3. Verifikasi di database restore (query read-only): jumlah baris per tabel
   sama dengan hitungan INSERT file ekspor, `schema_migrations` lengkap,
   `PRAGMA foreign_key_check` kosong, cek orphan economy/cards_owned/
   transactions/sessions terhadap users = 0, jumlah ekonomi
   (SUM gems/coin/token_tenths) cocok, dan satu akun uji terbaca
   (username + saldo). Catatan: `PRAGMA integrity_check` ditolak D1
   (`not authorized: SQLITE_AUTH`) — untuk cek itu impor file yang sama ke
   sqlite3 lokal sementara.
4. Uji login akun uji dengan binding Preview diarahkan ke database restore.
5. Bila utuh, baru ganti binding `DB` Production ke database restore di
   Pages → liteforge-duel-arena → Settings → Bindings, lalu redeploy.
6. Database restore hasil uji berisi salinan data produksi (termasuk
   password hash + secrets): hapus database uji setelah verifikasi diterima,
   jangan biarkan menggantung tanpa binding/pengawasan.

## Uji restore terbukti (17 Des 2026 20:05 WIB)
Backup `liteforge-d1-backup-2026-12-17-2005.sql` (126.738 byte, sha256 di
atas) di-restore ke database D1 BARU `liteforge-duel-arena-restore-test`
(uuid `48ad8e2c-5810-4416-b630-7a8b50bd0a4e`); impor selesai
`status: complete`, "Processed 459 queries". Produksi tidak diubah
(tetap 22 tabel, file_size 262.144 byte — sama dengan hasil restore).
Baris ekspor (INSERT) = baris restore untuk semua tabel:
users 22, sessions 39, transactions 134, economy 18, cards_owned 80,
schema_migrations 8 (versi 1–8), auth_attempts 38, wallets 6,
wallet_nonces 1, mint_vouchers 5, secrets 2, mission_progress 11,
claims 17, pred_bets 3, pred_markets 23, pred_positions 4,
market_listings 1, aegis_pools 5, price_cache 5, nft_gacha_orders 5,
nft_burn_claims 0, nft_burn_claims_v2 2.
Bukti query di restore: SUM economy gems 17.140 / coin 823 /
token_tenths 210.950, SUM cards_owned.qty 225, akun uji `ujiryuecon`
(id 6) terbaca gems 2.445 / coin 128 / token_tenths 90,
`foreign_key_check` kosong, orphan economy/cards/transactions/sessions/
pred_positions semua 0. Impor lokal sqlite3 file yang sama juga bersih:
`integrity_check` ok, hitungan baris identik.
Database uji `liteforge-duel-arena-restore-test` (uuid di atas) DIHAPUS
17 Des 2026 ±22:07 WIB sesudah verifikasi diterima: identitas nama+uuid
dicek persis sebelum hapus, DELETE API 200 success, daftar database
sesudahnya hanya menyisakan produksi `liteforge-duel-arena-db`
(uuid `1ee9da84-d545-4af0-bbf1-795eb37f85a2`, verify 200, 29 tabel).
Salinan data produksi tidak lagi menggantung tanpa binding.

## Verifikasi backup
- Ukuran file > 0 dan checksum cocok dengan catatan saat ekspor.
- File memuat `CREATE TABLE users`, `sessions`, `transactions`,
  `schema_migrations` dan baris `INSERT INTO users`.
- Hitungan baris hasil restore = hitungan INSERT file ekspor (semua tabel).
