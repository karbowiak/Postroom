package io.github.karbowiak.postroom

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection

class PostroomUpdateFileProvider : FileProvider()

@Suppress("DEPRECATION")
@CapacitorPlugin(name = "PostroomUpdates")
class PostroomUpdatesPlugin : Plugin() {
    private companion object {
        val checkLock = Any()
        val installing = AtomicBoolean()
        val latest = URI.create("https://api.github.com/repos/karbowiak/Postroom/releases/latest")
        val redirectCodes = setOf(301, 302, 303, 307, 308)
        const val maxReleaseBytes = 256L * 1024
        const val maxApkBytes = 200L * 1024 * 1024
    }

    private var pendingApk: File? = null
    private val cache get() = context.getSharedPreferences("postroom-updates", Context.MODE_PRIVATE)
    private val packageManager get() = context.packageManager
    private val signingFlags get() = if (Build.VERSION.SDK_INT >= 28) {
        PackageManager.GET_SIGNING_CERTIFICATES
    } else {
        PackageManager.GET_SIGNATURES
    }

    @PluginMethod
    fun checkForUpdate(call: PluginCall) {
        Thread {
            try {
                val release = synchronized(checkLock) { cachedRelease() }
                val installed = packageManager.getPackageInfo(context.packageName, 0)
                call.resolve(JSObject().put("version", installed.versionName).put("code", versionCode(installed))
                    .put("release", release).put("skippedVersion", cache.getString("skipped", null)))
            } catch (_: Exception) {
                call.reject("Could not check for Android updates.")
            }
        }.start()
    }

    private fun cachedRelease(): JSObject? {
        val now = System.currentTimeMillis()
        if (AndroidUpdatePolicy.checkIsDue(now, cache.getLong("nextCheckAt", 0))) {
            // Persist the attempt before making the request. Failed checks also use the cache window.
            check(cache.edit().putLong("nextCheckAt", AndroidUpdatePolicy.nextCheckAt(now, null, null))
                .putBoolean("unavailable", true).commit())
            runCatching { fetchRelease(now) }
        }
        val json = cache.getString("release", null)
        if (json == null && cache.getBoolean("unavailable", false)) error("Release feed unavailable.")
        return json?.let { JSObject(it) }
    }

    private fun fetchRelease(now: Long) {
        val request = connection(latest)
        try {
            request.setRequestProperty("Accept", "application/vnd.github+json")
            when (request.responseCode) {
                200 -> {
                    val body = ByteArrayOutputStream()
                    request.inputStream.use { copy(it, body, maxReleaseBytes, 20_000) }
                    val json = JSObject(body.toString(Charsets.UTF_8.name())).toString()
                    cache.edit().putString("release", json).putBoolean("unavailable", false).apply()
                }
                404 -> cache.edit().remove("release").putBoolean("unavailable", false).apply()
                403, 429 -> {
                    val reset = request.getHeaderField("X-RateLimit-Reset")
                        .takeIf { request.getHeaderField("X-RateLimit-Remaining") == "0" }
                    cache.edit().putLong("nextCheckAt",
                        AndroidUpdatePolicy.nextCheckAt(now, request.getHeaderField("Retry-After"), reset)).apply()
                }
            }
        } finally {
            request.disconnect()
        }
    }

    @PluginMethod
    fun skip(call: PluginCall) {
        val version = call.getString("version")
        try {
            AndroidUpdatePolicy.download("v" + version)
            cache.edit().putString("skipped", version).apply()
            call.resolve()
        } catch (_: IllegalArgumentException) {
            call.reject("Invalid Android release version.")
        }
    }

    @PluginMethod
    fun install(call: PluginCall) {
        val tag = call.getString("tag") ?: ""
        if (!installing.compareAndSet(false, true)) {
            call.reject("An Android update is already in progress.")
            return
        }
        Thread {
            var file: File? = null
            try {
                val url = AndroidUpdatePolicy.download(tag)
                val directory = File(context.cacheDir, "postroom-updates").apply { mkdirs() }
                directory.listFiles()?.forEach { it.delete() }
                val apk = File.createTempFile("postroom-", ".apk", directory)
                file = apk
                download(url, apk)
                notifyListeners("updateProgress", JSObject().put("stage", "verifying"))
                verify(apk, tag.removePrefix("v"), call.getInt("versionCode")?.toLong())
                bridge.executeOnMainThread { offerInstall(call, apk) }
            } catch (_: Exception) {
                file?.delete()
                installing.set(false)
                call.reject("Could not download or verify the Android update.")
            }
        }.start()
    }

    private fun connection(url: URI): HttpsURLConnection {
        return (url.toURL().openConnection() as HttpsURLConnection).apply {
            instanceFollowRedirects = false
            useCaches = false
            connectTimeout = 15_000
            readTimeout = 20_000
            setRequestProperty("User-Agent", "Postroom-Android")
            setRequestProperty("Accept-Encoding", "identity")
        }
    }

    private fun download(url: URI, apk: File) {
        val first = connection(url)
        val asset = try {
            if (first.responseCode in redirectCodes) {
                AndroidUpdatePolicy.redirect(url, first.getHeaderField("Location"))
            } else {
                copyApk(first, apk)
                return
            }
        } finally {
            first.disconnect()
        }
        val redirected = connection(asset)
        try {
            copyApk(redirected, apk)
        } finally {
            redirected.disconnect()
        }
    }

    private fun copyApk(request: HttpsURLConnection, apk: File) {
        check(request.responseCode == 200)
        val length = request.contentLengthLong
        check(length <= maxApkBytes)
        var previous = -1
        request.inputStream.use { input ->
            apk.outputStream().use { output ->
                val size = copy(input, output, maxApkBytes, 300_000) { count ->
                    val percent = if (length > 0) (count * 100 / length).coerceIn(0, 100).toInt() else -1
                    if (percent != previous) {
                        previous = percent
                        notifyListeners("updateProgress", JSObject().put("stage", "downloading").put("percent", percent))
                    }
                }
                check(size > 0 && (length < 0 || size == length))
            }
        }
    }

    private fun copy(
        input: InputStream,
        output: OutputStream,
        limit: Long,
        duration: Long,
        progress: (Long) -> Unit = {},
    ): Long {
        val buffer = ByteArray(64 * 1024)
        val deadline = SystemClock.elapsedRealtime() + duration
        var total = 0L
        while (true) {
            val count = input.read(buffer)
            if (count < 0) return total
            total += count
            check(total <= limit && SystemClock.elapsedRealtime() < deadline)
            output.write(buffer, 0, count)
            progress(total)
        }
    }

    private fun versionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()

    private fun signers(info: PackageInfo) =
        (if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures)
            ?.toSet().orEmpty()

    private fun verify(apk: File, version: String, expectedCode: Long?) {
        val installed = packageManager.getPackageInfo(context.packageName, signingFlags)
        // The archive parser verifies signatures when collecting the signing certificates.
        val candidate = packageManager.getPackageArchiveInfo(apk.absolutePath, signingFlags)
            ?: error("Invalid APK.")
        val code = versionCode(candidate)
        check(candidate.packageName == installed.packageName && candidate.versionName == version)
        check(code > versionCode(installed) && (expectedCode == null || code == expectedCode))
        val installedSigners = signers(installed)
        check(installedSigners.isNotEmpty() && signers(candidate) == installedSigners)
    }

    private fun offerInstall(call: PluginCall, apk: File) {
        pendingApk = apk
        try {
            check(!activity.isFinishing && !activity.isDestroyed)
            if (packageManager.canRequestPackageInstalls()) {
                openInstaller(call, apk)
            } else {
                notifyListeners("updateProgress", JSObject().put("stage", "permission"))
                val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", context.packageName, null))
                startActivityForResult(call, settings, "permissionResult")
            }
        } catch (_: Exception) {
            finish(call, "Could not open Android installation settings.")
        }
    }

    @ActivityCallback
    fun permissionResult(call: PluginCall?, result: ActivityResult) {
        val apk = pendingApk
        if (call == null || apk == null || !packageManager.canRequestPackageInstalls()) {
            finish(call, "Postroom needs permission to install updates.")
            return
        }
        try {
            openInstaller(call, apk)
        } catch (_: Exception) {
            finish(call, "Could not open the Android installer.")
        }
    }

    private fun openInstaller(call: PluginCall, apk: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
        val installer = Intent(Intent.ACTION_INSTALL_PACKAGE, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_RETURN_RESULT, true)
        notifyListeners("updateProgress", JSObject().put("stage", "installer"))
        startActivityForResult(call, installer, "installResult")
    }

    @ActivityCallback
    fun installResult(call: PluginCall?, result: ActivityResult) {
        when (result.resultCode) {
            Activity.RESULT_OK -> finish(call)
            Activity.RESULT_CANCELED -> finish(call, cancelled = true)
            else -> finish(call, "Android could not install this update.")
        }
    }

    private fun finish(call: PluginCall?, error: String? = null, cancelled: Boolean = false) {
        pendingApk?.delete()
        pendingApk = null
        installing.set(false)
        if (error == null) call?.resolve(JSObject().put("cancelled", cancelled))
        else call?.reject(error)
    }

    override fun handleOnDestroy() {
        if (pendingApk != null) finish(null)
        super.handleOnDestroy()
    }
}
