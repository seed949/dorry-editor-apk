# Dorry Editor — Catatan

Editor video berbasis ffmpeg.wasm yang jalan sepenuhnya offline di perangkat
(browser desktop via http, atau WebView Android dari
`file:///android_asset/editor/index.html`). Semua UI Bahasa Indonesia.
Tidak ada CDN, tidak ada fetch ke internet, semua path relatif, system font.

## File

| File | Isi |
|---|---|
| `index.html` | Struktur UI (pratinjau, 5 tab: Klip / Teks / Overlay / Audio / Export) |
| `app.js` | UI + IndexedDB + localStorage + wiring ffmpeg.wasm + bridge Android |
| `graph.js` | Pembangun filter graph ffmpeg (murni, tanpa DOM — bisa dites di Node) |
| `style.css` | Gaya, system font, light/dark |
| `assets/ffmpeg/*` | ffmpeg.wasm 0.12 (disalin dari Render Video, pola API yang sama) |

## Daftar fitur + status

### Basic
| # | Fitur | Status |
|---|---|---|
| 1 | Import video/foto/audio (multiple, drag-drop desktop). Foto jadi klip still-image, durasi bisa diatur (default 3 dtk) | ✅ Jalan |
| 2 | Timeline: susun ulang (↑/↓), trim start/end per klip, split di playhead, hapus. Pratinjau `<video>` + seek | ✅ Jalan (pratinjau jalan berurutan per klip; klip foto ditampilkan sebagai gambar) |
| 3 | Rasio 9:16, 16:9, 1:1, 4:5, 3:4 — dipakai saat export, pratinjau ikut berubah | ✅ Jalan |
| 4 | Teks/subtitle: waktu mulai–selesai, posisi, ukuran, warna. Default putih tebal outline hitam bawah tengah. Teks dirender jadi PNG via canvas lalu di-overlay (bukan drawtext, jadi aman dari karakter `%`/`'`) | ✅ Jalan |
| 5 | Audio: trek musik/narasi (file audio), volume per klip 0–150%, fade in/out audio (afade) | ✅ Jalan |
| 6 | Transisi per sambungan: cut, fade hitam, dissolve (xfade) | ✅ Jalan — ketiganya tervalidasi render sungguhan |
| 7 | Kecepatan per klip 0.5x–2x (setpts + atempo) | ✅ Jalan |
| 8 | Export 720p / 1080p / 4K (4K = ultrafast + peringatan berat), progress bar, tombol batal (ffmpeg.terminate), hasil `output.mp4` | ✅ Jalan (logika + graph tervalidasi; export penuh di browser belum dites — lihat bawah) |
| 9 | **Proyek tersimpan otomatis**: blob media di IndexedDB + struktur proyek di localStorage. Buka lagi → proyek terakhir pulih termasuk medianya. Tombol "Proyek Baru" dengan konfirmasi | ✅ Jalan (diuji di jsdom: pulih setelah reload, Proyek Baru membersihkan) |

### Advanced
| # | Fitur | Status |
|---|---|---|
| 10 | Keyframe overlay/teks: posisi (x,y) + opacity antar dua titik waktu (ekspresi `if/lt/gt` ffmpeg); skala + rotasi untuk overlay | ✅ Jalan — tervalidasi render (overlay video dengan keyframe skala/rotasi/opacity lolos). Opacity animasi memakai `geq` (bukan `colorchannelmixer`, yang menolak ekspresi ber-waktu) |
| 11 | Overlay / PiP: gambar/video di atas video utama, posisi + ukuran % bisa diatur, termasuk watermark/logo | ✅ Jalan |
| 12 | Chroma key (green screen): warna kunci + similarity/blend (filter chromakey) per overlay | ✅ Jalan — tervalidasi render |
| 13 | Filter & adjust per klip: brightness, contrast, saturasi, temperatur (eq + colorbalance) | ✅ Jalan — tervalidasi render |
| 14 | Efek: zoom/pan Ken Burns pada foto (zoompan), blur background (split + boxblur + overlay), reverse video, freeze frame (1 frame diulang N detik) | ✅ Jalan — semuanya tervalidasi render, kecuali catatan di bawah |
| 15 | Rekam voiceover (MediaRecorder → trek narasi) | ✅ Jalan (kode lengkap; butuh izin mikrofon — belum dites di HP) |

### Export & bridge Android
- Setelah `readFile("output.mp4")`: kalau `window.DorryEditor` ada → kirim per chunk
  1 MB via `DorryEditor.saveFileChunk(namaFile, indexChunk, totalChunk, base64)`,
  lalu `DorryEditor.finishSave(namaFile, totalBytes)`. Status "Menyimpan…" sampai
  selesai, lalu "Video tersimpan". Kalau bridge tidak ada → fallback link download
  `<a download>` biasa.
- Fallback tanpa-audio: kalau render dengan audio gagal (mis. klip tanpa trek
  audio), otomatis ulangi tanpa jalur audio — pola yang sama seperti Render Video.
  Selain itu tiap klip video di-probe dulu (`ffmpeg -i`, cari baris `Audio`) dan
  klip bisu/foto diisi sunyi (`anullsrc`) supaya concat audio tidak putus.

## Cara smoke test

### A. Di browser desktop (http)
1. `cd ~/workspace/video-editor-apk/editor && python3 -m http.server 8000`
2. Buka `http://127.0.0.1:8000/index.html`
3. Import 1–2 video + 1 foto (tab Klip). Atur trim / kecepatan / transisi di editor klip.
4. Tab Teks → tulis subtitle, atur waktu, tambah. Tab Audio → tambah musik (opsional).
5. Tab Export → pilih rasio + resolusi (mulai 720p) → Export. Tunggu progress 100%,
   lalu putar hasil dan download.

### B. Di WebView Android (file://)
1. Salin folder `editor/` ke `assets/editor/` di wrapper Android.
2. Buka `file:///android_asset/editor/index.html`.
3. Ulangi langkah 3–5 di atas. Hasil export harus memanggil bridge
   `DorryEditor.saveFileChunk/finishSave` (bukan download browser).

### C. Tes otomatis yang sudah dijalankan (7 Des 2026)
- `graph.js` + ffmpeg sistem: 1 proyek penuh (3 klip + dissolve + Ken Burns +
  teks keyframe + overlay + musik + fade global) render jadi 720x1280, durasi
  tepat 6,83 dtk, audio AAC. 4 tes tepi lolos: minimal 1 klip; freeze+reverse+
  blurBg+klip tanpa audio; chroma key + keyframe skala/rotasi; 3 dissolve berurutan.
- Tes ini menemukan & memperbaiki 4 bug nyata: (1) `colorchannelmixer` menolak
  ekspresi waktu → ganti `geq` (variabel waktu `T`, bukan `t`); (2) `zoompan`
  butuh 1 frame input, bukan loop; (3) `overlay` default memperpanjang output
  ke input terpanjang → `eof_action=pass`; (4) `scale` keyframe butuh `eval=frame`.
- jsdom: 19/19 cek UI lolos, nol error JS (load, pulih proyek, tab, tambah teks,
  autosave, editor klip, split, error path export, Proyek Baru).

## Yang belum dites (jujur)

1. **Export penuh di browser sungguhan** (Chrome desktop / WebView Android).
   Filter graph-nya sudah tervalidasi dengan ffmpeg sistem yang sama, tapi
   `ffmpeg.wasm` di browser belum pernah menjalankan export sampai selesai di
   sini — Chromium di VM ini tidak bisa start (butuh "Hatch WebGL domain policy",
   hanya bisa lewat browser broker yang tidak terjangkau subagent). Yang paling
   penting dites pertama kali: load wasm 32 MB di WebView, render 720p 1 klip,
   lalu cek bridge `saveFileChunk` terpanggil.
2. **Rekam voiceover di HP** — kode lengkap, tapi belum dites dengan mikrofon
   asli (izin + format MediaRecorder di WebView).
3. **Pratinjau timeline panjang** — sinkronisasi `<video>` dengan jam timeline
   memakai koreksi tiap pergantian klip; kalau video ngelag, pratinjau bisa
   sedikit melenceng dari waktu timeline (tidak berpengaruh ke hasil export).
4. **Kinerja HP** — render 1080p/4K di Motorola G67 belum diukur; mulai dari
   720p untuk video pertama.
5. **Freeze + reverse bersamaan** pada satu klip belum dites (masing-masing
   sudah dites terpisah). Freeze mengabaikan kecepatan (durasi = freezeDur).
6. **File `file://` + IndexedDB di WebView** — umumnya jalan, tapi kalau
   WebView wrapper menonaktifkan database, proyek tidak akan tersimpan; cek
   status "Tersimpan otomatis ✓" setelah import pertama.

## Catatan implementasi

- Satu `filter_complex` untuk seluruh export; teks/overlay masuk sebagai input
  gambar (PNG hasil canvas / file media), bukan string filter.
- `drawtext` sengaja tidak dipakai: ffmpeg.wasm tidak membawa font, dan teks
  pengguna (karakter `%`, `'`, dsb.) rawan merusak filter.
- Dissolve "memakan" 0,5 dtk overlap; audio akhir dipotong (`atrim`) tepat
  sepanjang video supaya tidak ada ekor audio 0,5 dtk.
- Kecepatan di bawah 0,5x / di atas 2x tidak ditawarkan di UI karena `atempo`
  hanya mendukung 0,5–2,0 per filter.
