// graph.js — Pembangun filter graph ffmpeg untuk Dorry Editor.
// File ini MURNI (tidak menyentuh DOM), jadi bisa dites di Node dengan ffmpeg sistem.
// Semua teks/overlay dirender jadi PNG di app.js, jadi tidak ada teks pengguna
// yang masuk ke string filter — hanya angka dan token aman.

(function (root) {
  "use strict";

  // Rasio -> dimensi untuk tiap tingkat resolusi (lebar x tinggi).
  var DIMS = {
    "9:16": { "720p": [720, 1280], "1080p": [1080, 1920], "4K": [2160, 3840] },
    "16:9": { "720p": [1280, 720], "1080p": [1920, 1080], "4K": [3840, 2160] },
    "1:1":  { "720p": [720, 720],  "1080p": [1080, 1080], "4K": [2160, 2160] },
    "4:5":  { "720p": [864, 1080], "1080p": [1080, 1350], "4K": [2160, 2700] },
    "3:4":  { "720p": [810, 1080], "1080p": [1080, 1440], "4K": [2160, 2880] }
  };

  function targetDims(ratio, res) {
    var r = DIMS[ratio] || DIMS["9:16"];
    var d = r[res] || r["1080p"];
    return { w: d[0], h: d[1] };
  }

  function num(v, def) {
    v = parseFloat(v);
    return isFinite(v) ? v : def;
  }

  // Durasi efektif klip setelah trim + kecepatan.
  function clipEffDur(clip) {
    if (clip.freeze) return num(clip.freezeDur, 2);
    var raw;
    if (clip.type === "image") raw = num(clip.duration, 3);
    else raw = num(clip.end, 0) - num(clip.start, 0);
    if (raw <= 0) raw = 0.1;
    var sp = num(clip.speed, 1) || 1;
    return raw / sp;
  }

  // Waktu mulai tiap klip di timeline (dissolve "memakan" 0.5 dtk overlap).
  function clipStartTimes(project) {
    var starts = [], t = 0;
    project.clips.forEach(function (c, i) {
      starts.push(t);
      if (i < project.clips.length - 1) {
        var tr = c.transition || "cut";
        t += clipEffDur(c) - (tr === "dissolve" ? 0.5 : 0);
      }
    });
    return starts;
  }

  function totalDuration(project) {
    if (!project.clips.length) return 0;
    var starts = clipStartTimes(project);
    return starts[starts.length - 1] + clipEffDur(project.clips[project.clips.length - 1]);
  }

  // Interpolasi linear antar dua titik waktu, sebagai ekspresi ffmpeg.
  // Dipakai untuk keyframe posisi / opacity.
  // tv = nama variabel waktu: 't' (overlay/scale/rotate) atau 'T' (geq).
  function lerpExpr(t0, t1, v0, v1, tv) {
    tv = tv || "t";
    t0 = +t0.toFixed(3); t1 = +t1.toFixed(3);
    v0 = +v0.toFixed(2); v1 = +v1.toFixed(2);
    if (t1 <= t0) return String(v1);
    return "if(lt(" + tv + "," + t0 + ")," + v0 +
      ",if(gt(" + tv + "," + t1 + ")," + v1 +
      "," + v0 + "+(" + v1 + "-" + v0 + ")*(" + tv + "-" + t0 + ")/" + (t1 - t0).toFixed(3) + "))";
  }

  function clampNum(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  // --- Rantai video per klip ---
  // inputs: daftar nama file input ffmpeg, urutan = [klip 0..N-1, overlay, teks, audio]
  // hasAudio: map indexInput -> true/false (hanya untuk klip video)
  // opts.noAudio: true -> bangun graph tanpa jalur audio sama sekali (fallback).
  // Mengembalikan { filter, vOut, aOut|null, totalDur, dims, inputFiles }
  function buildGraph(project, inputFiles, hasAudio, opts) {
    opts = opts || {};
    var dims = targetDims(project.ratio, project.res);
    var W = dims.w, H = dims.h;
    var parts = [];
    var n = project.clips.length;
    var totalDur = totalDuration(project);
    var starts = clipStartTimes(project);

    // ---- 1. Rantai video tiap klip -> [v0..vN-1] ----
    project.clips.forEach(function (clip, i) {
      var eff = clipEffDur(clip);
      var chain = [];
      var label = "v" + i;

      if (clip.freeze) {
        // Input sudah dipotong 0.04 dtk di -t; ulangi 1 frame itu selama durasi freeze.
        chain.push("trim=start=0:end=0.04,setpts=N/30/TB,loop=loop=-1:size=1:start=0,trim=end=" + eff.toFixed(2) + ",setpts=N/30/TB");
      } else if (clip.type === "image" && clip.kenburns && clip.kenburns !== "none") {
        // Zoom/pan Ken Burns pada foto (zoompan butuh jumlah frame).
        var frames = Math.max(15, Math.round(eff * num(clip.speed, 1) * 30));
        var z = clip.kenburns === "zoom-out"
          ? "if(eq(on\\,0)\\,1.5\\,max(zoom-0.0015\\,1.0))"
          : "min(zoom+0.0015\\,1.5)";
        chain.push("zoompan=z='" + z + "':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=" + frames + ":s=" + W + "x" + H + ":fps=30");
        chain.push("setpts=(PTS-STARTPTS)/" + num(clip.speed, 1));
      } else {
        // Kecepatan video/foto: setpts. (Reverse dikerjakan setelah ini.)
        chain.push("setpts=(PTS-STARTPTS)/" + num(clip.speed, 1));
      }

      if (clip.reverse && clip.type === "video") chain.push("reverse");

      // Filter warna / adjust per klip.
      var b = num(clip.brightness, 0), c = num(clip.contrast, 1), s = num(clip.saturation, 1);
      if (b !== 0 || c !== 1 || s !== 1) {
        chain.push("eq=brightness=" + b.toFixed(2) + ":contrast=" + c.toFixed(2) + ":saturation=" + s.toFixed(2));
      }
      var temp = num(clip.temperature, 0);
      if (temp !== 0) {
        // Temperatur: positif = hangat (merah naik, biru turun).
        var rs = (temp / 100 * 0.35).toFixed(3), bs = (-temp / 100 * 0.35).toFixed(3);
        chain.push("colorbalance=rs=" + rs + ":bs=" + bs);
      }

      // Geometri: isi canvas, atau blur background untuk klip vertikal di canvas lebar.
      if (clip.blurBg) {
        parts.push("[" + i + ":v]" + chain.join(",") + ",split[bg" + i + "][fg" + i + "]");
        parts.push("[bg" + i + "]scale=" + W + ":" + H + ":force_original_aspect_ratio=increase:flags=lanczos,crop=" + W + ":" + H + ",boxblur=20:5,setsar=1[bgf" + i + "]");
        parts.push("[fg" + i + "]scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[fgf" + i + "]");
        chain = ["[bgf" + i + "][fgf" + i + "]overlay=(W-w)/2:(H-h)/2"];
        // Lanjutkan rantai dari hasil overlay di bawah (label sementara).
        parts.push(chain.join(",") + "[tmp" + i + "]");
        chain = [];
        // Bungkus: mulai lagi dari [tmpN] untuk fade/fps/format.
        parts.push("[tmp" + i + "]" + fadeAndFormat(i, clip, eff, project) + "[" + label + "]");
        return;
      }
      chain.push("scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease:flags=lanczos,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2:color=black,setsar=1");

      // Fade hitam (transisi "fade") + fps/format.
      chain.push(fadeAndFormat(i, clip, eff, project));
      parts.push("[" + i + ":v]" + chain.join(",") + "[" + label + "]");
    });

    function fadeAndFormat(i, clip, eff, project) {
      var f = [];
      // Transisi masuk dari klip sebelumnya (fade) -> fade in di awal klip ini.
      if (i > 0 && (project.clips[i - 1].transition || "cut") === "fade") {
        f.push("fade=t=in:st=0:d=0.5");
      }
      // Transisi keluar ke klip berikut (fade) -> fade out di akhir klip ini.
      if (i < project.clips.length - 1 && (clip.transition || "cut") === "fade" && eff > 0.6) {
        f.push("fade=t=out:st=" + (eff - 0.5).toFixed(2) + ":d=0.5");
      }
      f.push("fps=30,format=yuv420p");
      return f.join(",");
    }

    // ---- 2. Gabung video: concat untuk cut/fade, xfade untuk dissolve ----
    var cur = "v0", acc = clipEffDur(project.clips[0]);
    for (var j = 1; j < n; j++) {
      var tr = project.clips[j - 1].transition || "cut";
      var effJ = clipEffDur(project.clips[j]);
      if (tr === "dissolve") {
        var off = Math.max(0, acc - 0.5);
        parts.push("[" + cur + "][v" + j + "]xfade=transition=fade:duration=0.5:offset=" + off.toFixed(2) + "[vx" + j + "]");
        cur = "vx" + j;
        acc = acc + effJ - 0.5;
      } else {
        parts.push("[" + cur + "][v" + j + "]concat=n=2:v=1:a=0[vc" + j + "]");
        cur = "vc" + j;
        acc = acc + effJ;
      }
    }

    // ---- 3. Teks (PNG) di atas video ----
    var textInputs = inputFiles.texts || [];
    (project.texts || []).forEach(function (tx, k) {
      var idx = n + (inputFiles.overlays || []).length + k;
      var stream = "t" + k;
      var base = "[" + idx + ":v]";
      var kf = tx.keyframes;
      // Posisi default: bawah tengah.
      var px = posToPx(tx.pos, W, H, tx.w || 0, tx.h || 0);
      var xExpr, yExpr, opExpr = null;
      if (kf && kf.enabled) {
        // Keyframe disimpan dalam % canvas (0–100) -> ubah ke px di sini.
        xExpr = lerpExpr(tx.start, tx.end, num(kf.x0, 50) / 100 * W, num(kf.x1, 50) / 100 * W);
        yExpr = lerpExpr(tx.start, tx.end, num(kf.y0, 80) / 100 * H, num(kf.y1, 80) / 100 * H);
        opExpr = lerpExpr(tx.start, tx.end, kf.o0, kf.o1, "T");
      } else {
        xExpr = String(Math.round(px.x));
        yExpr = String(Math.round(px.y));
      }
      if (opExpr) {
        // Opacity animasi: colorchannelmixer TIDAK menerima ekspresi ber-t,
        // jadi pakai geq (alpha 0-255, dievaluasi per frame).
        parts.push(base + "format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='(" + opExpr + ")*255'[" + stream + "]");
      } else {
        parts.push(base + "format=rgba[" + stream + "]");
      }
      var out = "txt" + k;
      parts.push("[" + cur + "][" + stream + "]overlay=x='" + xExpr + "':y='" + yExpr + "':enable='between(t," + num(tx.start, 0).toFixed(2) + "," + num(tx.end, 1).toFixed(2) + ")':eof_action=pass[" + out + "]");
      cur = out;
    });

    // ---- 4. Overlay / PiP (gambar/video) ----
    var ovInputs = inputFiles.overlays || [];
    (project.overlays || []).forEach(function (ov, k) {
      var idx = n + k;
      var stream = "o" + k;
      var chain = [];
      var kf = ov.keyframes;
      if (ov.chroma && ov.chroma.enabled) {
        chain.push("chromakey=" + (ov.chroma.color || "0x00FF00") + ":" + num(ov.chroma.similarity, 0.3).toFixed(2) + ":" + num(ov.chroma.blend, 0.1).toFixed(2));
      }
      // Skala / rotasi keyframe (opsional, default mati).
      if (kf && kf.enabled && (kf.scale0 !== 1 || kf.scale1 !== 1)) {
        chain.push("scale=w='" + lerpExpr(ov.start, ov.end, Math.round(W * num(ov.w, 25) / 100 * num(kf.scale0, 1)), Math.round(W * num(ov.w, 25) / 100 * num(kf.scale1, 1))) + "':h=-1:flags=lanczos:eval=frame");
      } else {
        chain.push("scale=" + Math.round(W * num(ov.w, 25) / 100) + ":-1:flags=lanczos");
      }
      if (kf && kf.enabled && (kf.rot0 || kf.rot1)) {
        chain.push("rotate=a='" + lerpExpr(ov.start, ov.end, num(kf.rot0, 0) * Math.PI / 180, num(kf.rot1, 0) * Math.PI / 180) + "':fillcolor=none");
      }
      var op = num(ov.opacity, 1);
      if (kf && kf.enabled) {
        var opExpr2 = lerpExpr(ov.start, ov.end, num(kf.o0, 1), num(kf.o1, 1), "T");
        chain.push("format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='(" + opExpr2 + ")*255'");
      } else if (op !== 1) {
        chain.push("format=rgba,colorchannelmixer=aa='" + op.toFixed(2) + "'");
      } else {
        chain.push("format=rgba");
      }
      parts.push("[" + idx + ":v]" + chain.join(",") + "[" + stream + "]");
      var xExpr, yExpr;
      if (kf && kf.enabled) {
        xExpr = lerpExpr(ov.start, ov.end, num(kf.x0, 0) / 100 * W, num(kf.x1, 0) / 100 * W);
        yExpr = lerpExpr(ov.start, ov.end, num(kf.y0, 0) / 100 * H, num(kf.y1, 0) / 100 * H);
      } else {
        xExpr = String(Math.round(W * num(ov.x, 0) / 100));
        yExpr = String(Math.round(H * num(ov.y, 0) / 100));
      }
      var out = "ovx" + k;
      parts.push("[" + cur + "][" + stream + "]overlay=x='" + xExpr + "':y='" + yExpr + "':enable='between(t," + num(ov.start, 0).toFixed(2) + "," + num(ov.end, 1).toFixed(2) + ")':eof_action=pass[" + out + "]");
      cur = out;
    });

    // ---- 5. Fade global video ----
    if (project.fadeEnabled && totalDur > 1.2) {
      var fo = Math.max(0, totalDur - 0.5).toFixed(2);
      parts.push("[" + cur + "]fade=t=in:st=0:d=0.5,fade=t=out:st=" + fo + ":d=0.5[fv]");
      cur = "fv";
    }

    // ---- 6. Audio klip -> [ca] (dilewati kalau opts.noAudio) ----
    var aOut = null;
    var audioParts = [];
    if (!opts.noAudio) {
    var hasAnyClipAudio = false;
    project.clips.forEach(function (clip, i) {
      var eff = clipEffDur(clip);
      if (clip.type === "video" && hasAudio && hasAudio[i]) {
        hasAnyClipAudio = true;
        var vol = clampNum(num(clip.volume, 100) / 100, 0, 1.5);
        var ach = ["atempo=" + num(clip.speed, 1).toFixed(2), "volume=" + vol.toFixed(2), "aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo"];
        if (clip.freeze) ach = ["volume=" + vol.toFixed(2), "aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo"];
        audioParts.push("[" + i + ":a]" + ach.join(",") + "[a" + i + "]");
      } else {
        // Klip tanpa audio (foto / video bisu) -> isi dengan sunyi sepanjang durasinya.
        audioParts.push("anullsrc=r=48000:cl=stereo,atrim=0:" + eff.toFixed(2) + ",asetpts=PTS-STARTPTS[a" + i + "]");
      }
    });
    var audioLabels = project.clips.map(function (_, i) { return "[a" + i + "]"; }).join("");
    if (n > 1) audioParts.push(audioLabels + "concat=n=" + n + ":v=0:a=1[ca]");
    else audioParts.push("[a0]anull[ca]");
    aOut = "ca";

    // ---- 7. Musik + voiceover dicampur dengan audio klip ----
    var music = (project.music || []).concat(project.voiceovers || []);
    var audioBase = n + (inputFiles.overlays || []).length + (inputFiles.texts || []).length;
    var mixInputs = [];
    if (music.length) {
      music.forEach(function (m, k) {
        var idx = audioBase + k;
        var fi = num(m.fadeIn, 0), fo2 = num(m.fadeOut, 0);
        var mch = ["atrim=0:" + totalDur.toFixed(2), "asetpts=PTS-STARTPTS", "volume=" + clampNum(num(m.volume, 80) / 100, 0, 1.5).toFixed(2)];
        if (fi > 0) mch.push("afade=t=in:st=0:d=" + fi.toFixed(2));
        if (fo2 > 0) mch.push("afade=t=out:st=" + Math.max(0, totalDur - fo2).toFixed(2) + ":d=" + fo2.toFixed(2));
        mch.push("aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo");
        audioParts.push("[" + idx + ":a]" + mch.join(",") + "[m" + k + "]");
        mixInputs.push("[m" + k + "]");
      });
      if (mixInputs.length) {
        var all = "[ca]" + mixInputs.join("");
        var durMode = "duration=first";
        audioParts.push(all + "amix=inputs=" + (1 + mixInputs.length) + ":" + durMode + ":dropout_transition=0:normalize=0[amix]");
        aOut = "amix";
      }
    }
    // Potong audio akhir tepat sepanjang video (dissolve membuat concat audio
    // 0,5 dtk lebih panjang dari video), lalu fade audio global.
    if (aOut) {
      audioParts.push("[" + aOut + "]atrim=0:" + totalDur.toFixed(2) + ",asetpts=PTS-STARTPTS[fa0]");
      aOut = "fa0";
    }
    if (aOut && project.fadeEnabled && totalDur > 1.2) {
      var afo = Math.max(0, totalDur - 0.5).toFixed(2);
      audioParts.push("[" + aOut + "]afade=t=in:st=0:d=0.5,afade=t=out:st=" + afo + ":d=0.5[fa]");
      aOut = "fa";
    }
    } // akhir blok audio (opts.noAudio)

    var filter = parts.concat(audioParts).join(";");
    return { filter: filter, vOut: cur, aOut: aOut, totalDur: totalDur, dims: dims, starts: starts };
  }

  // Posisi teks: "bottom" | "top" | "center" (bawah tengah default).
  // w/h = ukuran PNG teks (px) — kalau 0, pakai tengah horizontal & perkiraan vertikal.
  function posToPx(pos, W, H, w, h) {
    var margin = Math.round(H * 0.06);
    if (pos === "top") return { x: (W - w) / 2, y: margin };
    if (pos === "center") return { x: (W - w) / 2, y: (H - h) / 2 };
    return { x: (W - w) / 2, y: H - h - margin }; // bottom
  }

  // Argumen input ffmpeg (-ss/-t sebelum -i) untuk tiap jenis media.
  // input: { file, kind, clip?, overlay?, text?, music? }
  function inputArgs(inp) {
    var a = [];
    if (inp.kind === "clip") {
      var c = inp.clip;
      if (c.type === "image") {
        if (c.kenburns && c.kenburns !== "none") {
          // Ken Burns: zoompan butuh SATU frame input (d = jumlah frame output
          // per frame input). Jangan -loop, kalau tidak durasi meledak.
          a.push("-i", inp.file);
          return a;
        }
        a.push("-loop", "1", "-framerate", "30", "-t", clipEffDur(c).toFixed(2));
      } else if (c.freeze) {
        a.push("-ss", num(c.start, 0).toFixed(2), "-t", "0.04");
      } else {
        a.push("-ss", num(c.start, 0).toFixed(2), "-t", Math.max(0.1, num(c.end, 0) - num(c.start, 0)).toFixed(2));
      }
    } else if (inp.kind === "overlay") {
      var o = inp.overlay;
      if (o.type === "image") {
        a.push("-loop", "1", "-framerate", "30", "-t", Math.max(0.1, num(o.end, 1) - num(o.start, 0)).toFixed(2));
      } else {
        a.push("-ss", num(o.start, 0).toFixed(2), "-t", Math.max(0.1, num(o.end, 1) - num(o.start, 0)).toFixed(2));
      }
    } else if (inp.kind === "text") {
      a.push("-loop", "1", "-framerate", "30", "-t", "30");
    }
    a.push("-i", inp.file);
    return a;
  }

  function outputArgs(project, vOut, aOut) {
    var args = ["-filter_complex", "__FILTER__", "-map", "[" + vOut + "]"];
    if (aOut) args.push("-map", "[" + aOut + "]");
    args.push("-c:v", "libx264",
      "-preset", project.res === "4K" ? "ultrafast" : "veryfast",
      "-crf", project.res === "4K" ? "22" : "18",
      "-pix_fmt", "yuv420p");
    if (aOut) args.push("-c:a", "aac", "-b:a", "160k");
    args.push("-movflags", "+faststart", "-y", "output.mp4");
    return args;
  }

  var api = {
    targetDims: targetDims, clipEffDur: clipEffDur, clipStartTimes: clipStartTimes,
    totalDuration: totalDuration, buildGraph: buildGraph, inputArgs: inputArgs,
    outputArgs: outputArgs, lerpExpr: lerpExpr, posToPx: posToPx
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DorryGraph = api;
})(typeof self !== "undefined" ? self : this);
