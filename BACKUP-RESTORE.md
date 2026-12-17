# LiteForge Duel Arena — Backup & Restore database pemain

Database produksi: Cloudflare D1 `liteforge-duel-arena-db`, terikat sebagai
binding `DB` di project Pages `liteforge-duel-arena`.
Deploy frontend = push ke GitHub `Rozrx/litvm-duel-naga` branch `main`
(git integration Cloudflare Pages). Deploy frontend TIDAK menyentuh D1.

## Aturan permanen (spesifikasi pemilik)
- Migrasi hanya additive dan berversi (tabel `schema_migrations`).
- DILARANG `DROP TABLE`, recreate, atau reset database produksi.
- Setiap perubahan saldo/koleksi tercatat di ledger append-only `transactions`.

## Ekspor backup (manual, berkala)
Lewat dashboard Cloudflare (akun pemilik):
1. Workers & Pages → D1 → `liteforge-duel-arena-db`.
2. Tab **Console** / **Export** (bila tersedia): ekspor SQL seluruh database,
   simpan file `.sql` dengan nama bertanggal, mis. `d1-backup-2026-12-17.sql`.
3. Simpan salinan di dua tempat (mis. laptop + Drive). Catat ukuran file dan
   checksum SHA-256-nya untuk verifikasi integritas.

Alternatif CLI (butuh wrangler + login/API token Cloudflare pemilik):
```
npx wrangler d1 export liteforge-duel-arena-db --remote --output=d1-backup-YYYY-MM-DD.sql
```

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
