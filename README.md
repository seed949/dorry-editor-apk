# Dorry Editor — Aplikasi Android

Wrapper Android untuk **Dorry Editor**: editor video offline berbasis
ffmpeg.wasm (UI Bahasa Indonesia) yang dibuat Dorry. Buka aplikasi →
langsung editor video, seperti CapCut. Tanpa login, tanpa internet,
tanpa server.

Fitur editor (dari `app/src/main/assets/editor/NOTES.md`): import
video/foto/audio, timeline (trim, split, susun ulang), rasio 9:16/16:9/
1:1/4:5/3:4, teks/subtitle, overlay/PiP, chroma key, filter & adjust,
efek Ken Burns/blur background/reverse/freeze frame, transisi cut/fade/
dissolve, kecepatan 0,5x–2x, rekam voiceover, export 720p/1080p/4K,
dan proyek tersimpan otomatis (IndexedDB + localStorage).

## Cara kerja wrapper

- `MainActivity` (Kotlin) membuka WebView ke
  `file:///android_asset/editor/index.html`.
- JavaScript aktif, DOM storage + database aktif (autosave proyek),
  akses file lokal aktif (ffmpeg.wasm butuh ini untuk memuat `.wasm`).
- Pilih file (import media) lewat `onShowFileChooser`, bisa banyak file.
- Izin mikrofon diminta saat editor butuh rekam voiceover.
- Bridge `DorryEditor` (`DorryEditorBridge.kt`): editor mengirim hasil
  export per chunk 1 MB Base64 (`saveFileChunk`), lalu `finishSave`.
  Hasil akhir ditulis ke folder **Download** lewat MediaStore
  (Android 10+, fallback folder Download publik di Android 8–9).
- Satu-satunya izin aplikasi: `RECORD_AUDIO` (voiceover). Tanpa
  `INTERNET`, tanpa `WRITE_EXTERNAL_STORAGE`.

## Build APK (GitHub Actions)

APK debug — bisa langsung dipasang di HP, tanpa keystore/signing.

**Repo ini text-only (tanpa file biner):** `ffmpeg-core.wasm`
(32 MB) tidak disimpan di repo — workflow mengunduhnya saat build
dari CDN resmi jsDelivr (`@ffmpeg/core` 0.12.6, file yang sama persis
dengan yang dipakai Dorry: ukuran 32.129.114 byte, SHA-256
terverifikasi di workflow, build gagal kalau tidak cocok). Gradle juga
tidak memakai wrapper (`gradlew` + `gradle-wrapper.jar` tidak ada di
repo) — workflow memasang Gradle 8.14.3 lewat
`gradle/actions/setup-gradle`. **APK hasil build tetap sepenuhnya
offline seperti sebelumnya**: wasm ikut dibundel ke dalam APK sebagai
aset, jadi di HP tidak butuh internet sama sekali.

1. Buat repo GitHub baru (misalnya `dorry-editor-apk`), lalu push
   seluruh isi folder ini ke branch `main`:
   ```bash
   git init
   git add .
   git commit -m "Dorry Editor v1.0.0 — wrapper Android"
   git branch -M main
   git remote add origin https://github.com/<akun>/<repo>.git
   git push -u origin main
   ```
2. Buka tab **Actions** di repo → workflow **Build APK (Dorry Editor)**
   jalan otomatis tiap push ke `main` (atau jalankan manual lewat
   **Run workflow**).
3. Setelah selesai, unduh artifact **`dorry-editor-debug`**
   (tersimpan 30 hari) → di dalamnya ada `app-debug.apk`.

## Pasang APK di HP

1. Salin `app-debug.apk` ke HP (atau unduh langsung dari GitHub).
2. Buka APK-nya → izinkan **"Install aplikasi tidak dikenal"**
   untuk sumber itu kalau diminta.
3. Buka **Dorry Editor** → langsung masuk editor.

## Tes pertama (yang paling penting)

1. Import 1 video pendek (tab Klip).
2. Tab Export → rasio 9:16, resolusi **720p** → Export.
3. Tunggu sampai 100% → cek Toast **"Video tersimpan di
   Download/output.mp4"** dan putar hasilnya dari folder Download.

Mulai dari 720p: render 1080p/4K di HP jauh lebih berat dan belum
diukur di Motorola G67.

## Batasan (jujur)

- **Export penuh di WebView belum pernah dites Dorry.** Filter graph-nya
  sudah tervalidasi dengan ffmpeg sistem (render 720x1280 berhasil),
  tapi `ffmpeg.wasm` di WebView Android belum pernah menjalankan export
  sampai selesai. Yang paling penting dites pertama kali: load wasm
  32 MB di WebView, render 720p 1 klip, lalu cek bridge `saveFileChunk`
  terpanggil (Toast "Video tersimpan").
- **Rekam voiceover di HP** belum dites dengan mikrofon asli (izin +
  format MediaRecorder di WebView).
- **IndexedDB di `file://`**: umumnya jalan, tapi kalau WebView
  menonaktifkan database, proyek tidak akan tersimpan — cek status
  "Tersimpan otomatis ✓" setelah import pertama.
- **Kinerja HP**: render 1080p/4K belum diukur; mulai dari 720p.
- **Freeze + reverse bersamaan** pada satu klip belum dites
  (masing-masing sudah dites terpisah).
- Pratinjau timeline panjang bisa sedikit melenceng dari waktu
  timeline kalau video ngelag (tidak berpengaruh ke hasil export).

## Struktur proyek

```
dorry-editor-apk/
├── app/
│   ├── build.gradle.kts            # id.dorry.editor, v1.0.0, SDK 36
│   └── src/main/
│       ├── AndroidManifest.xml     # izin RECORD_AUDIO saja
│       ├── java/id/dorry/editor/
│       │   ├── MainActivity.kt     # WebView + file chooser + izin mic
│       │   └── DorryEditorBridge.kt # saveFileChunk / finishSave
│       ├── res/                    # strings, tema, ikon vektor
│       └── assets/editor/          # editor web Dorry (lengkap, kecuali
│                                    # ffmpeg-core.wasm — diunduh saat build)
├── .github/workflows/build-apk.yml # build APK debug di Actions
├── build.gradle.kts                # AGP 8.13.2, Kotlin 2.1.20
├── settings.gradle.kts
└── gradle.properties               # Gradle 8.14.3 (dipasang workflow)
```

## Versi

- v1.0.0 (versionCode 1): rilis pertama wrapper. Editor web apa adanya
  dari Dorry (tidak diubah), hanya dibungkus jadi aplikasi Android.
