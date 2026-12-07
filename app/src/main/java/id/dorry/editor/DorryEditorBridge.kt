package id.dorry.editor

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream

/**
 * Bridge yang dipanggil editor web (app.js -> window.DorryEditor).
 *
 * Editor mengirim hasil export per chunk 1 MB (Base64):
 *   saveFileChunk(namaFile, indexChunk, totalChunk, base64)
 * lalu menutup dengan:
 *   finishSave(namaFile, totalBytes)
 *
 * Hasil akhir ditulis ke folder Download lewat MediaStore (Android 10+),
 * dengan fallback ke folder Download publik di Android 8-9.
 * Semua error dilaporkan lewat Toast, tidak pernah crash.
 */
class DorryEditorBridge(private val context: Context) {

    private val lock = Any()
    private var activeName: String? = null
    private var expectedChunks: Int = 0
    private var receivedChunks: Int = 0
    private var tempFile: File? = null

    private fun toast(msg: String) {
        Handler(Looper.getMainLooper()).post {
            Toast.makeText(context.applicationContext, msg, Toast.LENGTH_LONG).show()
        }
    }

    /** Buang karakter path supaya nama file tidak bisa keluar dari folder tujuan. */
    private fun safeName(name: String): String {
        val base = name.substringAfterLast('/').substringAfterLast('\\').trim()
        return base.ifEmpty { "output.mp4" }
    }

    private fun tempDir(): File {
        return File(context.cacheDir, "dorry-editor-tmp").apply { mkdirs() }
    }

    private fun resetLocked() {
        tempFile?.delete()
        tempFile = null
        activeName = null
        expectedChunks = 0
        receivedChunks = 0
    }

    @JavascriptInterface
    fun saveFileChunk(namaFile: String, indexChunk: Int, totalChunk: Int, base64: String) {
        try {
            val name = safeName(namaFile)
            synchronized(lock) {
                if (activeName != name || indexChunk == 0) {
                    // File baru (atau export baru): mulai dari nol.
                    resetLocked()
                    activeName = name
                    expectedChunks = totalChunk
                    receivedChunks = 0
                    tempFile = File(tempDir(), "$name.part")
                    tempFile?.delete()
                }
                val file = tempFile
                if (file == null || activeName != name) {
                    toast("Gagal menyimpan: sesi penyimpanan tidak valid")
                    return
                }
                if (indexChunk != receivedChunks) {
                    resetLocked()
                    toast("Gagal menyimpan: urutan chunk tidak sesuai")
                    return
                }
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                FileOutputStream(file, true).use { it.write(bytes) }
                receivedChunks++
            }
        } catch (e: Exception) {
            synchronized(lock) { resetLocked() }
            toast("Gagal menyimpan chunk: ${e.message}")
        }
    }

    @JavascriptInterface
    fun finishSave(namaFile: String, totalBytes: Long) {
        try {
            val name = safeName(namaFile)
            val file: File
            synchronized(lock) {
                file = tempFile ?: run {
                    toast("Gagal menyimpan: tidak ada data video")
                    return
                }
                if (activeName != name) {
                    resetLocked()
                    toast("Gagal menyimpan: nama file tidak cocok")
                    return
                }
                if (file.length() != totalBytes) {
                    val got = file.length()
                    resetLocked()
                    toast("Gagal menyimpan: ukuran video tidak lengkap ($got/$totalBytes byte)")
                    return
                }
            }
            saveToDownloads(file, name)
            synchronized(lock) { resetLocked() }
            toast("Video tersimpan di Download/$name")
        } catch (e: Exception) {
            synchronized(lock) { resetLocked() }
            toast("Gagal menyimpan video: ${e.message}")
        }
    }

    private fun saveToDownloads(file: File, name: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, "video/mp4")
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            }
            val uri = context.contentResolver.insert(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                values,
            ) ?: throw IllegalStateException("MediaStore menolak membuat file")
            context.contentResolver.openOutputStream(uri)?.use { out ->
                file.inputStream().use { input -> input.copyTo(out) }
            } ?: throw IllegalStateException("Tidak bisa menulis ke Download")
        } else {
            @Suppress("DEPRECATION")
            val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (!dir.exists()) dir.mkdirs()
            val dest = File(dir, name)
            file.inputStream().use { input ->
                FileOutputStream(dest).use { out -> input.copyTo(out) }
            }
        }
    }
}
