// app.js — Dorry Editor: UI + IndexedDB + ffmpeg.wasm.
// Semua teks pengguna dirender jadi PNG (canvas), jadi tidak ada teks mentah
// yang masuk ke filter graph ffmpeg. Lihat graph.js untuk filter graph-nya.
(function () {
  "use strict";

  var G = window.DorryGraph;
  var LS_KEY = "dorry-editor-project-v1";
  var DB_NAME = "dorry-editor-db";

  var $ = function (id) { return document.getElementById(id); };

  /* ================= Util ================= */
  function uid() { return "m" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
  function fmtSize(bytes) {
    if (bytes == null) return "—";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
  }
  function fmtDur(sec) {
    if (!isFinite(sec) || sec == null) return "—";
    sec = Math.max(0, sec);
    if (sec < 60) return sec.toFixed(1).replace(".", ",") + " dtk";
    return Math.floor(sec / 60) + " mnt " + Math.round(sec % 60) + " dtk";
  }
  function fmtClock(d) {
    d = d || new Date();
    return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
  }
  function extOf(file) {
    var mime = (file.type || "").toLowerCase();
    var map = {
      "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
      "video/x-matroska": "mkv", "video/3gpp": "3gp", "video/x-msvideo": "avi",
      "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
      "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/x-wav": "wav",
      "audio/ogg": "ogg", "audio/webm": "webm", "audio/aac": "aac", "audio/flac": "flac"
    };
    if (map[mime]) return map[mime];
    var m = /\.([a-z0-9]+)$/i.exec(file.name || "");
    return m ? m[1].toLowerCase() : "mp4";
  }
  function base64Of(u8) {
    // btoa per potongan 32KB agar tidak meledak di string besar.
    var s = "";
    for (var i = 0; i < u8.length; i += 32768) {
      var chunk = u8.subarray(i, Math.min(u8.length, i + 32768));
      s += String.fromCharCode.apply(null, chunk);
    }
    return btoa(s);
  }

  /* ================= State ================= */
  function defaultProject() {
    return {
      version: 1, ratio: "9:16", res: "1080p", fadeEnabled: true,
      clips: [], texts: [], overlays: [], music: [], voiceovers: []
    };
  }
  var project = defaultProject();
  var mediaBlobs = {}; // mediaId -> Blob
  var mediaUrls = {};  // mediaId -> objectURL
  var selectedClipId = null, selectedTextId = null, selectedOvId = null, selectedMusicId = null, selectedMusicKind = null;

  // ffmpeg
  var ffmpeg = null, ffmpegLoaded = false, exporting = false, resultUrl = null;

  // pratinjau timeline
  var previewIndex = -1, playing = false, timelineTime = 0, rafId = 0, lastTick = 0;

  /* ================= IndexedDB (media) ================= */
  var dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (res, rej) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore("media", { keyPath: "id" }); };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error); };
    });
    return dbPromise;
  }
  function idbPut(id, blob) {
    return openDb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction("media", "readwrite");
        tx.objectStore("media").put({ id: id, blob: blob });
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function idbGet(id) {
    return openDb().then(function (db) {
      return new Promise(function (res, rej) {
        var req = db.transaction("media", "readonly").objectStore("media").get(id);
        req.onsuccess = function () { res(req.result ? req.result.blob : null); };
        req.onerror = function () { rej(req.error); };
      });
    });
  }
  function idbDelete(id) {
    return openDb().then(function (db) {
      return new Promise(function (res) {
        var tx = db.transaction("media", "readwrite");
        tx.objectStore("media").delete(id);
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { res(); };
      });
    });
  }
  function idbClear() {
    return openDb().then(function (db) {
      return new Promise(function (res) {
        var tx = db.transaction("media", "readwrite");
        tx.objectStore("media").clear();
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { res(); };
      });
    });
  }

  /* ================= Simpan / pulih proyek ================= */
  var saveTimer = null;
  function saveSoon() {
    $("saveStatus").textContent = "Menyimpan…";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 600);
  }
  function stripRuntime(p) {
    // Salin proyek tanpa field runtime (url, thumbnail) agar bisa di-JSON.
    return JSON.parse(JSON.stringify(p, function (k, v) {
      if (k === "url" || k === "thumbUrl" || k === "probeFailed") return undefined;
      return v;
    }));
  }
  function saveNow() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(stripRuntime(project)));
      $("saveStatus").textContent = "Tersimpan otomatis ✓ " + fmtClock();
    } catch (e) {
      $("saveStatus").textContent = "Gagal menyimpan (penyimpanan penuh?)";
    }
  }
  function allMediaIds(p) {
    var ids = [];
    p.clips.forEach(function (c) { ids.push(c.mediaId); });
    p.overlays.forEach(function (o) { ids.push(o.mediaId); });
    p.music.forEach(function (m) { ids.push(m.mediaId); });
    p.voiceovers.forEach(function (m) { ids.push(m.mediaId); });
    return ids;
  }
  function allItems(p) {
    return p.clips.concat(p.overlays, p.music, p.voiceovers);
  }
  async function loadProject() {
    var raw = null;
    try { raw = localStorage.getItem(LS_KEY); } catch (e) {}
    if (!raw) { $("saveStatus").textContent = "Proyek baru — tersimpan otomatis saat ada perubahan"; return; }
    var saved;
    try { saved = JSON.parse(raw); } catch (e) { return; }
    if (!saved || !Array.isArray(saved.clips)) return;
    project = saved;
    // Pulihkan blob media dari IndexedDB.
    var missing = 0;
    for (var i = 0; i < allItems(project).length; i++) {
      var item = allItems(project)[i];
      if (!item.mediaId) continue;
      var blob = await idbGet(item.mediaId);
      if (blob) {
        mediaBlobs[item.mediaId] = blob;
        mediaUrls[item.mediaId] = URL.createObjectURL(blob);
        item.url = mediaUrls[item.mediaId];
        item.size = blob.size;
      } else { missing++; item._missing = true; }
    }
    // Buang item yang medianya hilang (mis. IndexedDB dibersihkan browser).
    if (missing) {
      ["clips", "overlays", "music", "voiceovers"].forEach(function (key) {
        project[key] = project[key].filter(function (it) { return !it._missing; });
      });
    }
    // Thumbnail ulang untuk klip video yang dipulihkan.
    project.clips.forEach(function (c) { if (c.type === "video" && c.url) probeClip(c); });
    project.overlays.forEach(function (o) { if (o.type === "video" && o.url) probeClip(o); });
    if (missing) {
      showNote(missing + " media tidak ditemukan di penyimpanan perangkat dan sudah dihapus dari proyek.", "warn");
    }
    $("saveStatus").textContent = "Proyek terakhir dipulihkan ✓ " + fmtClock();
  }

  function showNote(text, kind) {
    var note = $("importNote");
    note.textContent = text;
    note.className = "note" + (kind ? " " + kind : "");
    note.hidden = false;
  }

  /* ================= Import & probe ================= */
  function looksMedia(file) {
    return /^(video|image|audio)\//i.test(file.type || "") || /\.(mp4|mov|webm|mkv|m4v|avi|3gp|jpg|jpeg|png|webp|gif|mp3|m4a|wav|ogg|aac|flac)$/i.test(file.name || "");
  }
  function kindOf(file) {
    if (/^video\//i.test(file.type || "") || /\.(mp4|mov|webm|mkv|m4v|avi|3gp)$/i.test(file.name || "")) return "video";
    if (/^audio\//i.test(file.type || "") || /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(file.name || "")) return "audio";
    return "image";
  }

  async function addFiles(fileList, target) {
    // target: 'clips' (dropzone utama) atau 'overlay' atau 'music'
    var added = [], skipped = [];
    for (var i = 0; i < fileList.length; i++) {
      var file = fileList[i];
      if (!looksMedia(file)) { skipped.push(file.name || "file tanpa nama"); continue; }
      var kind = kindOf(file);
      var mediaId = uid();
      await idbPut(mediaId, file);
      mediaBlobs[mediaId] = file;
      mediaUrls[mediaId] = URL.createObjectURL(file);
      var item = {
        id: uid(), mediaId: mediaId, name: file.name, type: kind,
        url: mediaUrls[mediaId], size: file.size, duration: null, width: 0, height: 0
      };
      if (target === "overlay") {
        item.start = 0; item.end = 3; item.x = 60; item.y = 5; item.w = 30; item.opacity = 1;
        item.chroma = { enabled: false, color: "#00ff00", similarity: 0.3, blend: 0.1 };
        item.keyframes = { enabled: false, x0: 0, y0: 0, o0: 1, x1: 50, y1: 50, o1: 1, scale0: 1, scale1: 1, rot0: 0, rot1: 0 };
        project.overlays.push(item);
        probeClip(item);
      } else if (target === "music") {
        item.volume = 80; item.fadeIn = 0; item.fadeOut = 0;
        project.music.push(item);
        probeClip(item);
      } else {
        if (kind === "audio") {
          // File audio di dropzone utama masuk ke daftar musik.
          item.volume = 80; item.fadeIn = 0; item.fadeOut = 0;
          project.music.push(item);
          probeClip(item);
          added.push(file.name + " (musik)");
          continue;
        }
        if (kind === "image") {
          item.duration = 3; item.start = 0; item.end = 3;
        } else {
          item.start = 0; item.end = 0; // diisi setelah probe
        }
        item.speed = 1; item.volume = 100; item.transition = "cut";
        item.kenburns = "none"; item.reverse = false; item.freeze = false; item.freezeDur = 2;
        item.blurBg = false; item.brightness = 0; item.contrast = 1; item.saturation = 1; item.temperature = 0;
        project.clips.push(item);
        probeClip(item);
      }
      added.push(file.name);
    }
    if (added.length) {
      showNote("✓ " + added.length + " masuk: " + added.join(", ") +
        (skipped.length ? " — " + skipped.length + " dilewati (bukan media): " + skipped.join(", ") : ""), skipped.length ? "warn" : "ok");
    } else if (skipped.length) {
      showNote("File tidak masuk — sepertinya bukan video/foto/audio: " + skipped.join(", "), "warn");
    }
    renderAll();
    saveSoon();
  }

  function probeClip(item) {
    // Baca durasi + ukuran + thumbnail dari elemen media (tanpa ffmpeg).
    if (item.type === "image") {
      var img = new Image();
      img.onload = function () {
        item.width = img.naturalWidth; item.height = img.naturalHeight;
        if (item.type === "image" && project.overlays.indexOf(item) >= 0) {
          item.end = Math.min(item.end || 3, item.duration || 3);
        }
        renderAll();
      };
      img.src = item.url;
      return;
    }
    var el = document.createElement(item.type === "audio" ? "audio" : "video");
    el.preload = "auto"; el.muted = true; el.playsInline = true; el.src = item.url;
    var captured = false;
    function captureFrame() {
      if (captured || item.thumbUrl || item.type !== "video") return;
      var w = el.videoWidth, h = el.videoHeight;
      if (!w || !h || el.readyState < 2) return;
      captured = true;
      try {
        var scale = Math.min(1, 160 / w);
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(2, Math.round(w * scale));
        canvas.height = Math.max(2, Math.round(h * scale));
        canvas.getContext("2d").drawImage(el, 0, 0, canvas.width, canvas.height);
        if (canvas.toBlob) {
          canvas.toBlob(function (blob) {
            if (blob) { item.thumbUrl = URL.createObjectURL(blob); renderAll(); }
          }, "image/jpeg", 0.8);
        }
      } catch (e) { captured = false; }
    }
    el.addEventListener("loadedmetadata", function () {
      item.duration = el.duration;
      item.width = el.videoWidth || 0;
      item.height = el.videoHeight || 0;
      if (item.type === "video") {
        // Klip timeline: akhir default = durasi penuh. Overlay: akhir = durasi.
        if (project.clips.indexOf(item) >= 0 && !item.end) item.end = item.duration;
        if (project.overlays.indexOf(item) >= 0) item.end = Math.min(item.end || item.duration, item.duration);
      }
      renderAll();
      var t = isFinite(el.duration) && el.duration > 0 ? Math.min(1, Math.max(0.05, el.duration * 0.15)) : 0.1;
      try { el.currentTime = t; } catch (e) {}
    });
    el.addEventListener("seeked", captureFrame);
    el.addEventListener("loadeddata", function () { setTimeout(captureFrame, 350); });
    el.addEventListener("error", function () { item.probeFailed = true; renderAll(); });
  }

  /* ================= Render daftar ================= */
  function totalDur() { return G.totalDuration(project); }
  function clipStarts() { return G.clipStartTimes(project); }

  function iconBtn(label, aria, disabled, onClick, danger) {
    var b = document.createElement("button");
    b.type = "button"; b.className = "icon-btn" + (danger ? " danger" : "");
    b.textContent = label; b.setAttribute("aria-label", aria);
    b.disabled = !!disabled;
    b.addEventListener("click", function (e) { e.stopPropagation(); onClick(); });
    return b;
  }

  function renderClipList() {
    var list = $("clipList");
    list.innerHTML = "";
    project.clips.forEach(function (clip, idx) {
      var li = document.createElement("li");
      li.className = "clip" + (clip.id === selectedClipId ? " selected" : "");
      li.addEventListener("click", function () { selectClip(clip.id); });

      var thumb = document.createElement("div");
      thumb.className = "thumb";
      thumb.title = "Tap untuk pratinjau klip ini";
      if (clip.thumbUrl) {
        var img = document.createElement("img"); img.src = clip.thumbUrl; img.alt = "";
        thumb.appendChild(img);
      } else if (clip.type === "image" && clip.url) {
        var im2 = document.createElement("img"); im2.src = clip.url; im2.alt = "";
        thumb.appendChild(im2);
      } else {
        var ph = document.createElement("span"); ph.className = "ph";
        ph.textContent = clip.type === "image" ? "🖼" : "🎬";
        thumb.appendChild(ph);
      }
      thumb.addEventListener("click", function (e) {
        e.stopPropagation();
        var starts = clipStarts();
        seekTimeline(starts[idx] || 0);
      });
      li.appendChild(thumb);

      var meta = document.createElement("div"); meta.className = "meta";
      var order = document.createElement("span"); order.className = "order"; order.textContent = "KLIP " + (idx + 1);
      var name = document.createElement("div"); name.className = "name"; name.textContent = clip.name; name.title = clip.name;
      var sub = document.createElement("div"); sub.className = "sub";
      var parts = [];
      parts.push(clip.type === "image" ? "foto" : "video");
      if (clip.width) parts.push(clip.width + "×" + clip.height);
      parts.push("durasi " + fmtDur(G.clipEffDur(clip)));
      if (clip.speed !== 1) parts.push(clip.speed + "x");
      if (idx < project.clips.length - 1) parts.push("→ " + ({ cut: "cut", fade: "fade", dissolve: "dissolve" }[clip.transition] || "cut"));
      if (clip.freeze) parts.push("beku " + clip.freezeDur + " dtk");
      if (clip.reverse) parts.push("reverse");
      parts.push(fmtSize(clip.size));
      sub.textContent = parts.join(" · ");
      meta.appendChild(order); meta.appendChild(name); meta.appendChild(sub);
      li.appendChild(meta);

      var actions = document.createElement("div"); actions.className = "actions";
      var row1 = document.createElement("div"); row1.className = "actions-row";
      row1.appendChild(iconBtn("↑", "Naik", idx === 0, function () { moveClip(idx, -1); }));
      row1.appendChild(iconBtn("↓", "Turun", idx === project.clips.length - 1, function () { moveClip(idx, 1); }));
      var row2 = document.createElement("div"); row2.className = "actions-row";
      row2.appendChild(iconBtn("✂", "Bagi di playhead", false, function () { splitClipAtPlayhead(idx); }));
      row2.appendChild(iconBtn("✕", "Hapus", false, function () { removeClip(clip.id); }, true));
      actions.appendChild(row1); actions.appendChild(row2);
      li.appendChild(actions);
      list.appendChild(li);
    });
    var has = project.clips.length > 0;
    $("clipEmpty").style.display = has ? "none" : "";
    $("totalBar").hidden = !has;
    if (has) {
      $("totalDur").textContent = fmtDur(totalDur());
      $("totalClips").textContent = String(project.clips.length);
    }
    $("exportBtn").disabled = !has || exporting;
    $("exportHelp").textContent = has
      ? "Total durasi " + fmtDur(totalDur()) + " · " + project.clips.length + " klip · rasio " + project.ratio + " · " + project.res
      : "Import minimal 1 klip dulu.";
    $("playBtn").disabled = !has;
    $("splitBtn").disabled = !has;
    $("seekBar").max = totalDur();
  }

  function renderTextList() {
    var list = $("textList"); list.innerHTML = "";
    project.texts.forEach(function (tx) {
      var li = document.createElement("li");
      li.className = "item" + (tx.id === selectedTextId ? " selected" : "");
      li.addEventListener("click", function () { selectText(tx.id); });
      var meta = document.createElement("div"); meta.className = "meta";
      var name = document.createElement("div"); name.className = "name"; name.textContent = "“" + tx.text + "”";
      var sub = document.createElement("div"); sub.className = "sub";
      sub.textContent = fmtDur(tx.start) + " → " + fmtDur(tx.end) + " · " +
        ({ bottom: "bawah tengah", top: "atas tengah", center: "tengah" }[tx.pos] || "bawah") +
        " · ukuran " + tx.size + (tx.keyframes && tx.keyframes.enabled ? " · animasi" : "");
      meta.appendChild(name); meta.appendChild(sub);
      li.appendChild(meta);
      var acts = document.createElement("div"); acts.className = "actions";
      acts.appendChild(iconBtn("✕", "Hapus teks", false, function () { removeText(tx.id); }, true));
      li.appendChild(acts);
      list.appendChild(li);
    });
    $("textEmpty").style.display = project.texts.length ? "none" : "";
  }

  function renderOvList() {
    var list = $("ovList"); list.innerHTML = "";
    project.overlays.forEach(function (ov) {
      var li = document.createElement("li");
      li.className = "item" + (ov.id === selectedOvId ? " selected" : "");
      li.addEventListener("click", function () { selectOverlay(ov.id); });
      var meta = document.createElement("div"); meta.className = "meta";
      var name = document.createElement("div"); name.className = "name"; name.textContent = "🖼 " + ov.name;
      var sub = document.createElement("div"); sub.className = "sub";
      sub.textContent = fmtDur(ov.start) + " → " + fmtDur(ov.end) + " · x " + ov.x + "% y " + ov.y + "% · lebar " + ov.w + "%" +
        (ov.chroma && ov.chroma.enabled ? " · chroma key" : "") + (ov.keyframes && ov.keyframes.enabled ? " · animasi" : "");
      meta.appendChild(name); meta.appendChild(sub);
      li.appendChild(meta);
      var acts = document.createElement("div"); acts.className = "actions";
      acts.appendChild(iconBtn("✕", "Hapus overlay", false, function () { removeOverlay(ov.id); }, true));
      li.appendChild(acts);
      list.appendChild(li);
    });
    $("ovEmpty").style.display = project.overlays.length ? "none" : "";
  }

  function renderMusicList() {
    function fill(listEl, emptyEl, arr, kind) {
      listEl.innerHTML = "";
      arr.forEach(function (m) {
        var li = document.createElement("li");
        li.className = "item" + (m.id === selectedMusicId && selectedMusicKind === kind ? " selected" : "");
        li.addEventListener("click", function () { selectMusic(m.id, kind); });
        var meta = document.createElement("div"); meta.className = "meta";
        var name = document.createElement("div"); name.className = "name";
        name.textContent = (kind === "voiceover" ? "🎙 " : "🎵 ") + m.name;
        var sub = document.createElement("div"); sub.className = "sub";
        sub.textContent = "durasi " + fmtDur(m.duration) + " · volume " + m.volume + "%" +
          (m.fadeIn ? " · fade in " + m.fadeIn + " dtk" : "") + (m.fadeOut ? " · fade out " + m.fadeOut + " dtk" : "");
        meta.appendChild(name); meta.appendChild(sub);
        li.appendChild(meta);
        var acts = document.createElement("div"); acts.className = "actions";
        acts.appendChild(iconBtn("✕", "Hapus", false, function () { removeMusic(m.id, kind); }, true));
        li.appendChild(acts);
        listEl.appendChild(li);
      });
      if (emptyEl) emptyEl.style.display = arr.length ? "none" : "";
    }
    fill($("musicList"), $("musicEmpty"), project.music, "music");
    fill($("voList"), null, project.voiceovers, "voiceover");
  }

  function renderAll() {
    renderClipList(); renderTextList(); renderOvList(); renderMusicList();
    updatePreviewStage();
  }

  /* ================= Operasi klip ================= */
  function moveClip(idx, dir) {
    var j = idx + dir;
    if (j < 0 || j >= project.clips.length) return;
    var t = project.clips[idx]; project.clips[idx] = project.clips[j]; project.clips[j] = t;
    renderAll(); saveSoon();
  }
  function removeClip(id) {
    var clip = project.clips.find(function (c) { return c.id === id; });
    project.clips = project.clips.filter(function (c) { return c.id !== id; });
    if (clip) idbDelete(clip.mediaId);
    if (selectedClipId === id) { selectedClipId = null; $("clipEditor").hidden = true; }
    stopPreview();
    renderAll(); saveSoon();
  }
  function splitClipAtPlayhead(idx) {
    // Bagi klip ke-idx di posisi playhead timeline saat ini.
    var clip = project.clips[idx];
    if (!clip || clip.freeze) return;
    var starts = clipStarts();
    var t = timelineTime - starts[idx];
    if (t <= 0.2) return;
    var eff = G.clipEffDur(clip);
    if (t >= eff - 0.2) return;
    var local = t * (clip.speed || 1); // posisi dalam media asli
    var b = Object.assign({}, clip);
    b.id = uid();
    b.keyframes = undefined;
    if (clip.type === "video") {
      clip.end = clip.start + local;
      b.start = clip.start + local;
      // b.end tetap akhir lama
    } else {
      // Foto: bagi durasinya.
      var d = clip.duration;
      clip.duration = local; clip.end = local;
      b.duration = d - local; b.end = d - local; b.start = 0;
    }
    project.clips.splice(idx + 1, 0, b);
    renderAll(); saveSoon();
    showNote("✓ Klip " + (idx + 1) + " dibagi dua di " + fmtDur(timelineTime) + ".", "ok");
  }

  /* ================= Editor klip ================= */
  function selectClip(id) {
    selectedClipId = id;
    var clip = project.clips.find(function (c) { return c.id === id; });
    if (!clip) { $("clipEditor").hidden = true; return; }
    $("clipEditor").hidden = false;
    $("clipEditorTitle").textContent = "Atur Klip — " + clip.name;
    var isImg = clip.type === "image";
    $("ceDurWrap").style.display = isImg ? "" : "none";
    $("ceFreezeDurWrap").style.display = clip.freeze ? "" : "none";
    $("ceStart").value = clip.start || 0;
    $("ceEnd").value = clip.end || 0;
    $("ceDuration").value = clip.duration || 3;
    $("ceSpeed").value = String(clip.speed || 1);
    $("ceVolume").value = clip.volume || 0;
    $("ceVolVal").textContent = (clip.volume || 0) + "%";
    $("ceTransition").value = clip.transition || "cut";
    $("ceKenburns").value = clip.kenburns || "none";
    $("ceReverse").checked = !!clip.reverse;
    $("ceBlurBg").checked = !!clip.blurBg;
    $("ceFreeze").checked = !!clip.freeze;
    $("ceFreezeDur").value = clip.freezeDur || 2;
    $("ceBrightness").value = clip.brightness || 0;
    $("ceBrightVal").textContent = (clip.brightness || 0).toFixed(2).replace(".", ",");
    $("ceContrast").value = clip.contrast || 1;
    $("ceContrastVal").textContent = (clip.contrast || 1).toFixed(2).replace(".", ",");
    $("ceSaturation").value = clip.saturation || 1;
    $("ceSatVal").textContent = (clip.saturation || 1).toFixed(2).replace(".", ",");
    $("ceTemperature").value = clip.temperature || 0;
    $("ceTempVal").textContent = clip.temperature || 0;
    renderClipList();
  }
  function curClip() { return project.clips.find(function (c) { return c.id === selectedClipId; }); }
  function bindClipEditor() {
    function upd(fn) {
      var c = curClip(); if (!c) return;
      fn(c);
      // Jaga batas trim tetap waras.
      if (c.type === "video" && c.duration) {
        c.start = Math.max(0, Math.min(c.start, c.duration - 0.1));
        c.end = Math.max(c.start + 0.1, Math.min(c.end, c.duration));
      }
      if (c.type === "image") { c.end = c.duration; }
      $("ceFreezeDurWrap").style.display = c.freeze ? "" : "none";
      renderClipList(); saveSoon();
    }
    $("ceStart").addEventListener("change", function () { upd(function (c) { c.start = parseFloat($("ceStart").value) || 0; }); });
    $("ceEnd").addEventListener("change", function () { upd(function (c) { c.end = parseFloat($("ceEnd").value) || 0; }); });
    $("ceDuration").addEventListener("change", function () { upd(function (c) { c.duration = Math.max(0.5, parseFloat($("ceDuration").value) || 3); }); });
    $("ceSpeed").addEventListener("change", function () { upd(function (c) { c.speed = parseFloat($("ceSpeed").value) || 1; }); });
    $("ceVolume").addEventListener("input", function () { upd(function (c) { c.volume = parseInt($("ceVolume").value, 10); $("ceVolVal").textContent = c.volume + "%"; }); });
    $("ceTransition").addEventListener("change", function () { upd(function (c) { c.transition = $("ceTransition").value; }); });
    $("ceKenburns").addEventListener("change", function () { upd(function (c) { c.kenburns = $("ceKenburns").value; }); });
    $("ceReverse").addEventListener("change", function () { upd(function (c) { c.reverse = $("ceReverse").checked; }); });
    $("ceBlurBg").addEventListener("change", function () { upd(function (c) { c.blurBg = $("ceBlurBg").checked; }); });
    $("ceFreeze").addEventListener("change", function () { upd(function (c) { c.freeze = $("ceFreeze").checked; }); });
    $("ceFreezeDur").addEventListener("change", function () { upd(function (c) { c.freezeDur = Math.max(0.5, parseFloat($("ceFreezeDur").value) || 2); }); });
    $("ceBrightness").addEventListener("input", function () { upd(function (c) { c.brightness = parseFloat($("ceBrightness").value); $("ceBrightVal").textContent = c.brightness.toFixed(2).replace(".", ","); }); });
    $("ceContrast").addEventListener("input", function () { upd(function (c) { c.contrast = parseFloat($("ceContrast").value); $("ceContrastVal").textContent = c.contrast.toFixed(2).replace(".", ","); }); });
    $("ceSaturation").addEventListener("input", function () { upd(function (c) { c.saturation = parseFloat($("ceSaturation").value); $("ceSatVal").textContent = c.saturation.toFixed(2).replace(".", ","); }); });
    $("ceTemperature").addEventListener("input", function () { upd(function (c) { c.temperature = parseInt($("ceTemperature").value, 10); $("ceTempVal").textContent = c.temperature; }); });
    $("ceDelete").addEventListener("click", function () { if (selectedClipId) removeClip(selectedClipId); });
    $("ceClose").addEventListener("click", function () { selectedClipId = null; $("clipEditor").hidden = true; renderClipList(); });
  }

  /* ================= Teks ================= */
  function selectText(id) {
    selectedTextId = id;
    var tx = project.texts.find(function (t) { return t.id === id; });
    if (!tx) { $("textEditor").hidden = true; return; }
    $("txText").value = tx.text;
    $("txStart").value = tx.start; $("txEnd").value = tx.end;
    $("txPos").value = tx.pos; $("txSize").value = tx.size;
    $("txSizeVal").textContent = tx.size;
    $("txColor").value = tx.color || "#ffffff";
    $("txAddBtn").textContent = "💾 Simpan Perubahan Teks";
    var kf = tx.keyframes || { enabled: false };
    $("teKfOn").checked = !!kf.enabled;
    $("teX0").value = kf.x0 != null ? kf.x0 : 50;
    $("teY0").value = kf.y0 != null ? kf.y0 : 80;
    $("teO0").value = kf.o0 != null ? kf.o0 : 0;
    $("teX1").value = kf.x1 != null ? kf.x1 : 50;
    $("teY1").value = kf.y1 != null ? kf.y1 : 60;
    $("teO1").value = kf.o1 != null ? kf.o1 : 1;
    $("textEditor").hidden = false;
    renderTextList();
  }
  function removeText(id) {
    project.texts = project.texts.filter(function (t) { return t.id !== id; });
    if (selectedTextId === id) {
      selectedTextId = null; $("textEditor").hidden = true;
      $("txAddBtn").textContent = "＋ Tambah Teks";
      $("txText").value = "";
    }
    renderTextList(); saveSoon();
  }
  function bindTextEditor() {
    $("txSize").addEventListener("input", function () { $("txSizeVal").textContent = $("txSize").value; });
    $("txAddBtn").addEventListener("click", function () {
      var text = $("txText").value.trim();
      if (!text) { alert("Tulis dulu isi teksnya."); return; }
      var start = Math.max(0, parseFloat($("txStart").value) || 0);
      var end = Math.max(start + 0.5, parseFloat($("txEnd").value) || start + 3);
      if (selectedTextId) {
        var tx = project.texts.find(function (t) { return t.id === selectedTextId; });
        if (tx) {
          tx.text = text; tx.start = start; tx.end = end;
          tx.pos = $("txPos").value; tx.size = parseInt($("txSize").value, 10);
          tx.color = $("txColor").value; tx.w = 0; tx.h = 0; // ukur ulang saat export
        }
        selectedTextId = null;
        $("txAddBtn").textContent = "＋ Tambah Teks";
        $("txText").value = "";
        $("textEditor").hidden = true;
      } else {
        project.texts.push({
          id: uid(), text: text, start: start, end: end,
          pos: $("txPos").value, size: parseInt($("txSize").value, 10),
          color: $("txColor").value, w: 0, h: 0,
          keyframes: { enabled: false, x0: 50, y0: 80, o0: 0, x1: 50, y1: 60, o1: 1 }
        });
        $("txText").value = "";
      }
      renderTextList(); saveSoon();
    });
    function kfUpd() {
      var tx = project.texts.find(function (t) { return t.id === selectedTextId; });
      if (!tx) return;
      tx.keyframes = {
        enabled: $("teKfOn").checked,
        x0: parseFloat($("teX0").value) || 0, y0: parseFloat($("teY0").value) || 0,
        o0: parseFloat($("teO0").value) || 0,
        x1: parseFloat($("teX1").value) || 0, y1: parseFloat($("teY1").value) || 0,
        o1: parseFloat($("teO1").value) || 0
      };
      renderTextList(); saveSoon();
    }
    ["teKfOn", "teX0", "teY0", "teO0", "teX1", "teY1", "teO1"].forEach(function (id) {
      $(id).addEventListener("change", kfUpd);
    });
    $("teDelete").addEventListener("click", function () { if (selectedTextId) removeText(selectedTextId); });
    $("teClose").addEventListener("click", function () {
      selectedTextId = null; $("textEditor").hidden = true;
      $("txAddBtn").textContent = "＋ Tambah Teks";
    });
  }

  /* ================= Overlay ================= */
  function selectOverlay(id) {
    selectedOvId = id;
    var ov = project.overlays.find(function (o) { return o.id === id; });
    if (!ov) { $("ovEditor").hidden = true; return; }
    $("ovEditor").hidden = false;
    $("ovEditorTitle").textContent = "Atur Overlay — " + ov.name;
    $("oeStart").value = ov.start; $("oeEnd").value = ov.end;
    $("oeX").value = ov.x; $("oeY").value = ov.y; $("oeW").value = ov.w;
    $("oeOpacity").value = Math.round((ov.opacity || 1) * 100);
    $("oeOpVal").textContent = Math.round((ov.opacity || 1) * 100) + "%";
    var ch = ov.chroma || {};
    $("oeChromaOn").checked = !!ch.enabled;
    $("oeChromaColor").value = ch.color || "#00ff00";
    $("oeSimilarity").value = ch.similarity != null ? ch.similarity : 0.3;
    $("oeSimVal").textContent = (ch.similarity != null ? ch.similarity : 0.3).toFixed(2).replace(".", ",");
    $("oeBlend").value = ch.blend != null ? ch.blend : 0.1;
    $("oeBlendVal").textContent = (ch.blend != null ? ch.blend : 0.1).toFixed(2).replace(".", ",");
    var kf = ov.keyframes || { enabled: false };
    $("oeKfOn").checked = !!kf.enabled;
    $("oeX0").value = kf.x0 != null ? kf.x0 : 0;
    $("oeY0").value = kf.y0 != null ? kf.y0 : 0;
    $("oeO0").value = kf.o0 != null ? kf.o0 : 1;
    $("oeS0").value = kf.scale0 != null ? kf.scale0 : 1;
    $("oeR0").value = kf.rot0 != null ? kf.rot0 : 0;
    $("oeX1").value = kf.x1 != null ? kf.x1 : 50;
    $("oeY1").value = kf.y1 != null ? kf.y1 : 50;
    $("oeO1").value = kf.o1 != null ? kf.o1 : 1;
    $("oeS1").value = kf.scale1 != null ? kf.scale1 : 1;
    $("oeR1").value = kf.rot1 != null ? kf.rot1 : 0;
    renderOvList();
  }
  function removeOverlay(id) {
    var ov = project.overlays.find(function (o) { return o.id === id; });
    project.overlays = project.overlays.filter(function (o) { return o.id !== id; });
    if (ov) idbDelete(ov.mediaId);
    if (selectedOvId === id) { selectedOvId = null; $("ovEditor").hidden = true; }
    renderOvList(); saveSoon();
  }
  function bindOverlayEditor() {
    function upd(fn) {
      var ov = project.overlays.find(function (o) { return o.id === selectedOvId; });
      if (!ov) return;
      fn(ov);
      renderOvList(); saveSoon();
    }
    $("oeStart").addEventListener("change", function () { upd(function (o) { o.start = Math.max(0, parseFloat($("oeStart").value) || 0); }); });
    $("oeEnd").addEventListener("change", function () { upd(function (o) { o.end = Math.max(o.start + 0.2, parseFloat($("oeEnd").value) || 1); }); });
    $("oeX").addEventListener("change", function () { upd(function (o) { o.x = parseFloat($("oeX").value) || 0; }); });
    $("oeY").addEventListener("change", function () { upd(function (o) { o.y = parseFloat($("oeY").value) || 0; }); });
    $("oeW").addEventListener("change", function () { upd(function (o) { o.w = Math.max(5, Math.min(100, parseFloat($("oeW").value) || 25)); }); });
    $("oeOpacity").addEventListener("input", function () { upd(function (o) { o.opacity = parseInt($("oeOpacity").value, 10) / 100; $("oeOpVal").textContent = $("oeOpacity").value + "%"; }); });
    $("oeChromaOn").addEventListener("change", function () { upd(function (o) { o.chroma.enabled = $("oeChromaOn").checked; }); });
    $("oeChromaColor").addEventListener("change", function () { upd(function (o) { o.chroma.color = $("oeChromaColor").value; }); });
    $("oeSimilarity").addEventListener("input", function () { upd(function (o) { o.chroma.similarity = parseFloat($("oeSimilarity").value); $("oeSimVal").textContent = o.chroma.similarity.toFixed(2).replace(".", ","); }); });
    $("oeBlend").addEventListener("input", function () { upd(function (o) { o.chroma.blend = parseFloat($("oeBlend").value); $("oeBlendVal").textContent = o.chroma.blend.toFixed(2).replace(".", ","); }); });
    function kfUpd() {
      upd(function (o) {
        o.keyframes = {
          enabled: $("oeKfOn").checked,
          x0: parseFloat($("oeX0").value) || 0, y0: parseFloat($("oeY0").value) || 0,
          o0: parseFloat($("oeO0").value) || 0, scale0: parseFloat($("oeS0").value) || 1,
          rot0: parseFloat($("oeR0").value) || 0,
          x1: parseFloat($("oeX1").value) || 0, y1: parseFloat($("oeY1").value) || 0,
          o1: parseFloat($("oeO1").value) || 0, scale1: parseFloat($("oeS1").value) || 1,
          rot1: parseFloat($("oeR1").value) || 0
        };
      });
    }
    ["oeKfOn", "oeX0", "oeY0", "oeO0", "oeS0", "oeR0", "oeX1", "oeY1", "oeO1", "oeS1", "oeR1"].forEach(function (id) {
      $(id).addEventListener("change", kfUpd);
    });
    $("oeDelete").addEventListener("click", function () { if (selectedOvId) removeOverlay(selectedOvId); });
    $("oeClose").addEventListener("click", function () { selectedOvId = null; $("ovEditor").hidden = true; renderOvList(); });
  }

  /* ================= Audio ================= */
  function selectMusic(id, kind) {
    selectedMusicId = id; selectedMusicKind = kind;
    var arr = kind === "voiceover" ? project.voiceovers : project.music;
    var m = arr.find(function (x) { return x.id === id; });
    if (!m) { $("musicEditor").hidden = true; return; }
    $("musicEditor").hidden = false;
    $("meVolume").value = m.volume;
    $("meVolVal").textContent = m.volume + "%";
    $("meFadeIn").value = m.fadeIn || 0;
    $("meFadeOut").value = m.fadeOut || 0;
    renderMusicList();
  }
  function removeMusic(id, kind) {
    var arr = kind === "voiceover" ? project.voiceovers : project.music;
    var m = arr.find(function (x) { return x.id === id; });
    if (kind === "voiceover") project.voiceovers = project.voiceovers.filter(function (x) { return x.id !== id; });
    else project.music = project.music.filter(function (x) { return x.id !== id; });
    if (m) idbDelete(m.mediaId);
    if (selectedMusicId === id) { selectedMusicId = null; $("musicEditor").hidden = true; }
    renderMusicList(); saveSoon();
  }
  function bindMusicEditor() {
    function upd(fn) {
      var arr = selectedMusicKind === "voiceover" ? project.voiceovers : project.music;
      var m = arr.find(function (x) { return x.id === selectedMusicId; });
      if (!m) return;
      fn(m);
      renderMusicList(); saveSoon();
    }
    $("meVolume").addEventListener("input", function () { upd(function (m) { m.volume = parseInt($("meVolume").value, 10); $("meVolVal").textContent = m.volume + "%"; }); });
    $("meFadeIn").addEventListener("change", function () { upd(function (m) { m.fadeIn = Math.max(0, parseFloat($("meFadeIn").value) || 0); }); });
    $("meFadeOut").addEventListener("change", function () { upd(function (m) { m.fadeOut = Math.max(0, parseFloat($("meFadeOut").value) || 0); }); });
    $("meDelete").addEventListener("click", function () { if (selectedMusicId) removeMusic(selectedMusicId, selectedMusicKind); });
    $("meClose").addEventListener("click", function () { selectedMusicId = null; $("musicEditor").hidden = true; renderMusicList(); });
  }

  /* ---- Rekam voiceover ---- */
  var rec = null, recChunks = [], recStream = null, recStart = 0, recTimer = null;
  function bindRecorder() {
    $("recBtn").addEventListener("click", async function () {
      if (rec && rec.state === "recording") { stopRecording(); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        $("recStatus").textContent = "Browser ini tidak mendukung rekam suara.";
        return;
      }
      try {
        recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recChunks = [];
        rec = new MediaRecorder(recStream);
        rec.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
        rec.onstop = async function () {
          if (recStream) { recStream.getTracks().forEach(function (t) { t.stop(); }); recStream = null; }
          clearInterval(recTimer);
          var blob = new Blob(recChunks, { type: rec.mimeType || "audio/webm" });
          if (blob.size < 1000) { $("recStatus").textContent = "Rekaman terlalu pendek, coba lagi."; return; }
          var mediaId = uid();
          await idbPut(mediaId, blob);
          mediaBlobs[mediaId] = blob;
          mediaUrls[mediaId] = URL.createObjectURL(blob);
          var item = {
            id: uid(), mediaId: mediaId, name: "Voiceover " + fmtClock() + " (" + fmtDur((Date.now() - recStart) / 1000) + ")",
            type: "audio", url: mediaUrls[mediaId], size: blob.size,
            duration: (Date.now() - recStart) / 1000, volume: 100, fadeIn: 0, fadeOut: 0
          };
          project.voiceovers.push(item);
          $("recStatus").textContent = "✓ Voiceover tersimpan (" + fmtDur(item.duration) + ").";
          $("recBtn").textContent = "🎙 Mulai Rekam";
          renderMusicList(); saveSoon();
        };
        rec.start(250);
        recStart = Date.now();
        $("recBtn").textContent = "⏹ Berhenti Rekam";
        recTimer = setInterval(function () {
          $("recStatus").textContent = "● Merekam… " + fmtDur((Date.now() - recStart) / 1000);
        }, 500);
        $("recStatus").textContent = "● Merekam… 0,0 dtk";
      } catch (e) {
        $("recStatus").textContent = "Tidak bisa memakai mikrofon — izinkan akses mikrofon dulu.";
      }
    });
  }
  function stopRecording() {
    if (rec && rec.state === "recording") rec.stop();
  }

  /* ================= Pratinjau timeline ================= */
  var previewVideo = $("previewVideo");
  var previewImg = null; // elemen <img> untuk klip foto, dibuat sekali
  function updatePreviewStage() {
    var stage = $("previewStage");
    var cls = "preview-stage";
    if (project.ratio === "16:9") cls += " ratio-16-9";
    else if (project.ratio === "1:1") cls += " ratio-1-1";
    else if (project.ratio === "4:5") cls += " ratio-4-5";
    else if (project.ratio === "3:4") cls += " ratio-3-4";
    stage.className = cls;
  }
  function clipAtTime(t) {
    var starts = clipStarts();
    for (var i = project.clips.length - 1; i >= 0; i--) {
      if (t >= starts[i]) return i;
    }
    return 0;
  }
  function loadClipIntoPreview(idx, t) {
    var clip = project.clips[idx];
    if (!clip) return;
    var starts = clipStarts();
    var local = Math.max(0, (t - starts[idx]) * (clip.speed || 1));
    $("previewEmpty").style.display = "none";
    if (clip.type === "image") {
      try { previewVideo.pause(); } catch (e) {}
      previewVideo.style.display = "none";
      if (!previewImg) {
        previewImg = document.createElement("img");
        previewImg.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;background:#000";
        previewImg.alt = "";
        $("previewStage").appendChild(previewImg);
      }
      previewImg.style.display = "block";
      previewImg.src = clip.url;
    } else {
      if (previewImg) previewImg.style.display = "none";
      previewVideo.style.display = "block";
      var want = (clip.start || 0) + local;
      if (previewVideo.getAttribute("data-clip") !== clip.id) {
        previewVideo.setAttribute("data-clip", clip.id);
        previewVideo.src = clip.url;
        previewVideo.onloadedmetadata = function () {
          try { previewVideo.currentTime = Math.min(want, Math.max(0, (previewVideo.duration || 1) - 0.05)); } catch (e) {}
          if (playing) { var p = previewVideo.play(); if (p && p.catch) p.catch(function () {}); }
        };
      } else {
        // Klip sama: jaga sinkron kalau melenceng > 0,4 dtk.
        if (Math.abs(previewVideo.currentTime - want) > 0.4) {
          try { previewVideo.currentTime = want; } catch (e) {}
        }
        if (playing && previewVideo.paused) { var p2 = previewVideo.play(); if (p2 && p2.catch) p2.catch(function () {}); }
      }
    }
    var effEnd = starts[idx] + G.clipEffDur(clip);
    $("previewClipLabel").textContent = "Klip " + (idx + 1) + " dari " + project.clips.length +
      " · " + fmtDur(starts[idx]) + " – " + fmtDur(effEnd);
  }
  function tickPreview(ts) {
    if (!playing) return;
    if (!lastTick) lastTick = ts;
    var dt = (ts - lastTick) / 1000;
    lastTick = ts;
    timelineTime += dt;
    if (timelineTime >= totalDur()) {
      timelineTime = totalDur();
      pausePreview();
      return;
    }
    var idx = clipAtTime(timelineTime);
    if (idx !== previewIndex) { previewIndex = idx; loadClipIntoPreview(idx, timelineTime); }
    else {
      // Klip video: biarkan <video> jalan sendiri; klip foto: cukup tampil.
      var clip = project.clips[idx];
      if (clip && clip.type === "video" && previewVideo.paused) {
        var p = previewVideo.play(); if (p && p.catch) p.catch(function () {});
      }
    }
    updateTimeUI();
    rafId = requestAnimationFrame(tickPreview);
  }
  function updateTimeUI() {
    $("seekBar").value = timelineTime;
    $("timeLabel").textContent = fmtDur(timelineTime) + " / " + fmtDur(totalDur());
  }
  function playPreview() {
    if (!project.clips.length) return;
    if (timelineTime >= totalDur() - 0.05) timelineTime = 0;
    playing = true; lastTick = 0;
    previewIndex = clipAtTime(timelineTime);
    loadClipIntoPreview(previewIndex, timelineTime);
    $("playBtn").textContent = "⏸ Jeda";
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tickPreview);
  }
  function pausePreview() {
    playing = false;
    cancelAnimationFrame(rafId);
    try { previewVideo.pause(); } catch (e) {}
    $("playBtn").textContent = "▶ Putar";
    updateTimeUI();
  }
  function stopPreview() {
    pausePreview();
    timelineTime = 0; previewIndex = -1;
    try { previewVideo.pause(); } catch (e) {}
    previewVideo.removeAttribute("src");
    previewVideo.removeAttribute("data-clip");
    try { previewVideo.load(); } catch (e) {}
    if (previewImg) previewImg.style.display = "none";
    previewVideo.style.display = "block";
    $("previewEmpty").style.display = "";
    $("previewClipLabel").textContent = "";
    updateTimeUI();
  }
  function seekTimeline(t) {
    t = Math.max(0, Math.min(t, totalDur()));
    timelineTime = t;
    if (!project.clips.length) { updateTimeUI(); return; }
    previewIndex = clipAtTime(t);
    loadClipIntoPreview(previewIndex, t);
    updateTimeUI();
  }
  function bindPreview() {
    $("playBtn").addEventListener("click", function () {
      if (playing) pausePreview(); else playPreview();
    });
    $("seekBar").addEventListener("input", function () {
      pausePreview();
      seekTimeline(parseFloat($("seekBar").value) || 0);
    });
    $("splitBtn").addEventListener("click", function () {
      var idx = clipAtTime(timelineTime);
      splitClipAtPlayhead(idx);
    });
  }

  /* ================= Tab ================= */
  function bindTabs() {
    document.querySelectorAll(".tab").forEach(function (btn) {
      btn.addEventListener("click", function () {
        document.querySelectorAll(".tab").forEach(function (b) { b.classList.remove("on"); });
        btn.classList.add("on");
        document.querySelectorAll(".tabpane").forEach(function (p) { p.hidden = true; p.classList.remove("on"); });
        var pane = $("pane-" + btn.getAttribute("data-tab"));
        pane.hidden = false; pane.classList.add("on");
      });
    });
  }

  /* ================= Teks -> PNG ================= */
  function renderTextPng(tx) {
    var dims = G.targetDims(project.ratio, project.res);
    var scale = dims.h / 1080;
    var px = Math.max(12, Math.round(tx.size * scale));
    var lines = String(tx.text).split("\n");
    var canvas = document.createElement("canvas");
    var ctx = canvas.getContext("2d");
    ctx.font = "800 " + px + "px system-ui, sans-serif";
    var maxW = 0;
    lines.forEach(function (l) { maxW = Math.max(maxW, ctx.measureText(l).width); });
    var lineH = Math.round(px * 1.25);
    var pad = Math.round(px * 0.4);
    canvas.width = Math.ceil(maxW + pad * 2);
    canvas.height = lineH * lines.length + pad * 2;
    ctx = canvas.getContext("2d");
    ctx.font = "800 " + px + "px system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineJoin = "round";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = Math.max(3, Math.round(px / 7));
    ctx.fillStyle = tx.color || "#ffffff";
    lines.forEach(function (l, i) {
      var y = pad + lineH * i + lineH / 2;
      ctx.strokeText(l, canvas.width / 2, y);
      ctx.fillText(l, canvas.width / 2, y);
    });
    tx.w = canvas.width; tx.h = canvas.height;
    return new Promise(function (res) {
      canvas.toBlob(function (b) { res(b); }, "image/png");
    });
  }

  /* ================= Export (ffmpeg.wasm) ================= */
  function setStatus(text, pct, indeterminate) {
    $("progressStatus").textContent = text;
    if (indeterminate) {
      $("progressBar").classList.add("indet");
      $("progressPct").textContent = "";
      $("progressFill").style.width = "";
    } else {
      $("progressBar").classList.remove("indet");
      var p = Math.max(0, Math.min(100, Math.round((pct || 0) * 100)));
      $("progressFill").style.width = p + "%";
      $("progressPct").textContent = p + "%";
    }
  }
  function showError(msg) {
    var box = $("errorBox");
    box.textContent = msg;
    box.classList.add("show");
  }
  function hideError() { $("errorBox").classList.remove("show"); $("errorBox").textContent = ""; }

  async function ensureFFmpeg() {
    if (ffmpegLoaded) return;
    if (!window.FFmpegWASM || !window.FFmpegUtil) {
      throw new Error("Pustaka render gagal dimuat dari dalam aplikasi. Coba muat ulang halaman ini.");
    }
    setStatus("Memuat mesin render FFmpeg…", 0, true);
    ffmpeg = new FFmpegWASM.FFmpeg();
    ffmpeg.on("log", function (e) {
      if (e && e.message) $("progressLog").textContent = e.message;
    });
    ffmpeg.on("progress", function (e) {
      if (exporting && e && typeof e.progress === "number") {
        setStatus("Merender video… jangan tutup aplikasi ini", e.progress, false);
      }
    });
    var base = "assets/ffmpeg";
    await ffmpeg.load({
      coreURL: await FFmpegUtil.toBlobURL(base + "/ffmpeg-core.js", "text/javascript"),
      wasmURL: await FFmpegUtil.toBlobURL(base + "/ffmpeg-core.wasm", "application/wasm")
    });
    ffmpegLoaded = true;
  }

  // Cek apakah klip video punya trek audio (baca header via `ffmpeg -i`).
  async function probeAudio(fileName) {
    var logs = [];
    var prevLog = ffmpeg._probeLog;
    ffmpeg._probeLog = logs;
    try { await ffmpeg.exec(["-i", fileName]); } catch (e) {}
    ffmpeg._probeLog = prevLog;
    return /Stream #\d+:\d+[^:]*: Audio/i.test(logs.join("\n"));
  }

  async function doExport() {
    if (exporting || !project.clips.length) return;
    hideError();
    $("resultSection").classList.remove("show");
    exporting = true;
    $("exportBtn").disabled = true;
    $("progressBox").classList.add("show");
    $("progressLog").textContent = "";
    setStatus("Menyiapkan…", 0, true);
    try {
      await ensureFFmpeg();
      // Tangkap log khusus untuk probe audio (terpisah dari log render).
      ffmpeg.on("log", function (e) {
        if (ffmpeg._probeLog && e && e.message) ffmpeg._probeLog.push(e.message);
      });

      var total = totalDur();
      var dims = G.targetDims(project.ratio, project.res);

      // --- Susun daftar input: klip, overlay, teks (PNG), musik+voiceover ---
      var inputs = []; // {file, kind, clip/overlay/text/music, blob}
      var ovFiles = [], txFiles = [];
      setStatus("Menyiapkan klip…", 0, true);
      for (var i = 0; i < project.clips.length; i++) {
        var c = project.clips[i];
        var fn = "c" + i + "." + extOf(mediaBlobs[c.mediaId] || { type: "", name: c.name });
        inputs.push({ file: fn, kind: "clip", clip: c, blob: mediaBlobs[c.mediaId] });
      }
      for (var k = 0; k < project.overlays.length; k++) {
        var o = project.overlays[k];
        var ofn = "o" + k + "." + extOf(mediaBlobs[o.mediaId] || { type: "", name: o.name });
        ovFiles.push(ofn);
        inputs.push({ file: ofn, kind: "overlay", overlay: o, blob: mediaBlobs[o.mediaId] });
      }
      for (var t = 0; t < project.texts.length; t++) {
        var tx = project.texts[t];
        var png = await renderTextPng(tx);
        var tfn = "t" + t + ".png";
        txFiles.push(tfn);
        inputs.push({ file: tfn, kind: "text", blob: png });
      }
      var musicAll = project.music.concat(project.voiceovers);
      for (var m = 0; m < musicAll.length; m++) {
        var mu = musicAll[m];
        var mfn = "m" + m + "." + extOf(mediaBlobs[mu.mediaId] || { type: "", name: mu.name });
        inputs.push({ file: mfn, kind: "music", music: mu, blob: mediaBlobs[mu.mediaId] });
      }

      // --- Tulis semua file ke FS ffmpeg ---
      for (var w = 0; w < inputs.length; w++) {
        if (!inputs[w].blob) throw new Error("Media hilang: " + (inputs[w].clip ? inputs[w].clip.name : inputs[w].file) + ". Coba import ulang file itu.");
        var data = await FFmpegUtil.fetchFile(inputs[w].blob);
        await ffmpeg.writeFile(inputs[w].file, data);
      }

      // --- Probe audio tiap klip video ---
      var hasAudio = {};
      for (var p = 0; p < project.clips.length; p++) {
        if (project.clips[p].type === "video") {
          hasAudio[p] = await probeAudio("c" + p + "." + extOf(mediaBlobs[project.clips[p].mediaId] || { type: "", name: project.clips[p].name }));
        }
      }

      // --- Bangun & jalankan filter graph ---
      setStatus("Merender video… jangan tutup aplikasi ini", 0, false);
      var g = G.buildGraph(project, { overlays: ovFiles, texts: txFiles }, hasAudio);
      var args = [];
      inputs.forEach(function (inp) { args.push.apply(args, G.inputArgs(inp)); });
      var outArgs = G.outputArgs(project, g.vOut, g.aOut);
      outArgs[outArgs.indexOf("__FILTER__")] = g.filter;
      args.push.apply(args, outArgs);
      var code = await ffmpeg.exec(args);
      if (code !== 0) {
        // Fallback pola Render Video: coba lagi tanpa jalur audio sama sekali.
        $("progressLog").textContent = "Mencoba lagi tanpa jalur audio…";
        var g2 = G.buildGraph(project, { overlays: ovFiles, texts: txFiles }, hasAudio, { noAudio: true });
        var args2 = [];
        inputs.forEach(function (inp) { args2.push.apply(args2, G.inputArgs(inp)); });
        var outArgs2 = G.outputArgs(project, g2.vOut, g2.aOut);
        outArgs2[outArgs2.indexOf("__FILTER__")] = g2.filter;
        args2.push.apply(args2, outArgs2);
        code = await ffmpeg.exec(args2);
      }
      if (code !== 0) throw new Error("FFmpeg berhenti dengan kode " + code);

      var outData = await ffmpeg.readFile("output.mp4");
      var blob = new Blob([outData.buffer || outData], { type: "video/mp4" });
      if (resultUrl) URL.revokeObjectURL(resultUrl);
      resultUrl = URL.createObjectURL(blob);

      var resName = project.res;
      var fileName = "dorry-editor-" + resName.toLowerCase() + "-" + dims.w + "x" + dims.h + ".mp4";
      $("resultVideo").style.aspectRatio = dims.w + " / " + dims.h;
      $("resultVideo").src = resultUrl;
      $("specRes").textContent = dims.w + " × " + dims.h + " px";
      $("specDur").textContent = fmtDur(total);
      $("specSize").textContent = fmtSize(blob.size);
      var dl = $("downloadBtn");
      dl.href = resultUrl;
      dl.setAttribute("download", fileName);
      $("resultSection").classList.add("show");
      setStatus("Render selesai ✓", 1, false);

      await deliverOutput(blob, fileName);
      $("resultSection").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      if (exporting) {
        showError("Export gagal: " + (err && err.message ? err.message : err) +
          " Coba lagi — untuk video panjang, pilih 720p dulu karena 1080p/4K jauh lebih berat untuk HP.");
        $("progressBox").classList.remove("show");
      }
    } finally {
      exporting = false;
      $("exportBtn").disabled = !project.clips.length;
    }
  }

  // Kirim hasil ke wrapper Android (chunk 1MB) atau download biasa di browser.
  async function deliverOutput(blob, fileName) {
    var bridge = window.DorryEditor;
    if (bridge && typeof bridge.saveFileChunk === "function" && typeof bridge.finishSave === "function") {
      $("saveResult").textContent = "Menyimpan ke galeri/HP…";
      setStatus("Menyimpan video ke HP…", 1, false);
      var buf = await blob.arrayBuffer();
      var CHUNK = 1024 * 1024;
      var totalChunks = Math.max(1, Math.ceil(buf.byteLength / CHUNK));
      for (var i = 0; i < totalChunks; i++) {
        var chunk = new Uint8Array(buf, i * CHUNK, Math.min(CHUNK, buf.byteLength - i * CHUNK));
        bridge.saveFileChunk(fileName, i, totalChunks, base64Of(chunk));
        setStatus("Menyimpan video ke HP… (" + (i + 1) + "/" + totalChunks + ")", (i + 1) / totalChunks, false);
      }
      bridge.finishSave(fileName, buf.byteLength);
      $("saveResult").textContent = "Video tersimpan ✓ (via aplikasi Android)";
      setStatus("Video tersimpan ✓", 1, false);
    } else {
      $("saveResult").textContent = "Siap diunduh — tap tombol Download di bawah (browser desktop).";
    }
  }

  function bindExport() {
    $("exRatio").addEventListener("change", function () {
      project.ratio = $("exRatio").value;
      updatePreviewStage(); renderClipList(); saveSoon();
    });
    $("exRes").addEventListener("change", function () {
      project.res = $("exRes").value;
      $("resWarn").hidden = project.res !== "4K";
      renderClipList(); saveSoon();
    });
    $("exFade").addEventListener("change", function () {
      project.fadeEnabled = $("exFade").checked;
      saveSoon();
    });
    $("exportBtn").addEventListener("click", doExport);
    $("cancelBtn").addEventListener("click", function () {
      if (!exporting || !ffmpeg) return;
      exporting = false;
      try { ffmpeg.terminate(); } catch (e) {}
      ffmpegLoaded = false;
      ffmpeg = null;
      $("progressBox").classList.remove("show");
      showError("Export dibatalkan. Kamu bisa tap Export lagi untuk mengulang.");
      $("exportBtn").disabled = !project.clips.length;
    });
  }

  /* ================= Proyek Baru ================= */
  function bindNewProject() {
    $("newProjectBtn").addEventListener("click", async function () {
      if (!confirm("Buat proyek baru? Semua klip, teks, overlay, dan audio di proyek ini akan dihapus dari perangkat.")) return;
      stopPreview();
      var ids = allMediaIds(project);
      project = defaultProject();
      selectedClipId = selectedTextId = selectedOvId = selectedMusicId = null;
      Object.keys(mediaUrls).forEach(function (id) { try { URL.revokeObjectURL(mediaUrls[id]); } catch (e) {} });
      mediaBlobs = {}; mediaUrls = {};
      await idbClear();
      try { localStorage.removeItem(LS_KEY); } catch (e) {}
      $("clipEditor").hidden = true; $("textEditor").hidden = true;
      $("ovEditor").hidden = true; $("musicEditor").hidden = true;
      $("resultSection").classList.remove("show");
      $("txText").value = ""; $("txAddBtn").textContent = "＋ Tambah Teks";
      $("exRatio").value = "9:16"; $("exRes").value = "1080p"; $("exFade").checked = true;
      $("resWarn").hidden = true;
      renderAll();
      $("saveStatus").textContent = "Proyek baru — tersimpan otomatis saat ada perubahan";
      showNote("✓ Proyek baru dibuat.", "ok");
    });
  }

  /* ================= Import binding ================= */
  function bindImport() {
    var dz = $("dropzone"), fi = $("fileInput");
    dz.addEventListener("click", function (e) { if (e.target !== fi) fi.click(); });
    dz.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fi.click(); }
    });
    ["dragenter", "dragover"].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add("dragging"); });
    });
    ["dragleave", "drop"].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove("dragging"); });
    });
    dz.addEventListener("drop", function (e) {
      if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files, "clips");
    });
    fi.addEventListener("change", function () {
      if (fi.files.length) addFiles(fi.files, "clips");
      fi.value = "";
    });
    $("ovImportBtn").addEventListener("click", function () { $("ovFileInput").click(); });
    $("ovFileInput").addEventListener("change", function () {
      if (this.files.length) addFiles(this.files, "overlay");
      this.value = "";
    });
    $("muImportBtn").addEventListener("click", function () { $("muFileInput").click(); });
    $("muFileInput").addEventListener("change", function () {
      if (this.files.length) addFiles(this.files, "music");
      this.value = "";
    });
  }

  /* ================= Init ================= */
  async function init() {
    bindTabs(); bindImport(); bindClipEditor(); bindTextEditor();
    bindOverlayEditor(); bindMusicEditor(); bindRecorder();
    bindPreview(); bindExport(); bindNewProject();
    // Pulihkan pengaturan export dari proyek tersimpan (sebelum renderAll).
    await loadProject();
    $("exRatio").value = project.ratio || "9:16";
    $("exRes").value = project.res || "1080p";
    $("exFade").checked = project.fadeEnabled !== false;
    $("resWarn").hidden = project.res !== "4K";
    renderAll();
    updateTimeUI();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
