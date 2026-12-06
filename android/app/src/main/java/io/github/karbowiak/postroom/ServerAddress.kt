package io.github.karbowiak.postroom

import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal class ServerAddress(private val activity: MainActivity) {
    companion object {
        private const val localNetwork = "android.permission.ACCESS_LOCAL_NETWORK"

        fun origin(uri: Uri): String? {
            val host = uri.host ?: return null
            val port = uri.port
            if (uri.scheme != "https" || uri.userInfo != null || port !in -1..65535 || port == 0) return null
            val hostname = if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
            return "https://" + hostname.lowercase() + if (port == -1 || port == 443) "" else ":$port"
        }

        fun parse(input: String): String? {
            val parsed = runCatching { URI(input.trim()) }.getOrNull() ?: return null
            if (parsed.host == null || parsed.rawQuery != null || parsed.rawFragment != null ||
                parsed.rawPath !in listOf("", "/")) return null
            return origin(Uri.parse(parsed.toASCIIString()))
        }

        private fun verify(server: String): Int? {
            val connection = URL("$server/manifest.webmanifest").openConnection() as HttpsURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 8000
                connection.readTimeout = 8000
                connection.setRequestProperty("Accept", "application/manifest+json, application/json")
                if (connection.responseCode != 200) return R.string.server_unknown
                val bytes = connection.inputStream.use { stream ->
                    val buffer = ByteArray(32769)
                    var size = 0
                    while (size < buffer.size) {
                        val count = stream.read(buffer, size, buffer.size - size)
                        if (count < 0) break
                        size += count
                    }
                    buffer.copyOf(size)
                }
                if (bytes.size > 32768) return R.string.server_unknown
                val manifest = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull()
                return if (manifest != null && manifest.optString("name") == "Postroom" &&
                    manifest.optString("start_url") == "/mail/inbox" && manifest.optString("scope") == "/") {
                    null
                } else R.string.server_unknown
            } finally {
                connection.disconnect()
            }
        }
    }

    private fun form(current: String?, onConnect: (String) -> Unit): LinearLayout {
        val panel = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val pad = activity.dp(24)
            setPadding(pad, pad, pad, pad)
        }
        val label = TextView(activity).apply {
            setText(R.string.server_address)
            setTextAppearance(android.R.style.TextAppearance_Material_Title)
        }
        val intro = TextView(activity).apply {
            setText(R.string.server_intro)
            setPadding(0, activity.dp(8), 0, activity.dp(12))
        }
        val address = EditText(activity).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            setHint(R.string.server_hint)
            setText(current)
        }
        label.labelFor = address.id
        val status = TextView(activity).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            visibility = View.GONE
        }
        val local = Button(activity, null, android.R.attr.borderlessButtonStyle).apply {
            setText(R.string.server_allow_local_network)
            visibility = View.GONE
            setOnClickListener { activity.requestPermissions(arrayOf(localNetwork), 200) }
        }
        val connect = Button(activity).apply {
            setText(R.string.server_connect)
            setOnClickListener {
                val server = parse(address.text.toString())
                if (server == null) {
                    address.error = activity.getString(R.string.server_invalid)
                } else {
                    isEnabled = false
                    status.visibility = View.VISIBLE
                    status.setText(R.string.server_checking)
                    Thread {
                        val result = runCatching { verify(server) }.getOrElse { R.string.server_unavailable }
                        activity.runOnUiThread {
                            if (activity.isFinishing || activity.isDestroyed || !panel.isAttachedToWindow) return@runOnUiThread
                            isEnabled = true
                            if (result == null) onConnect(server) else {
                                val offerLocal = result == R.string.server_unavailable && Build.VERSION.SDK_INT >= 37 &&
                                    ContextCompat.checkSelfPermission(activity, localNetwork) != PackageManager.PERMISSION_GRANTED
                                status.setText(if (offerLocal) R.string.server_local_network else result)
                                local.visibility = if (offerLocal) View.VISIBLE else View.GONE
                            }
                        }
                    }.start()
                }
            }
        }
        panel.addView(label)
        panel.addView(intro)
        panel.addView(address)
        panel.addView(connect)
        panel.addView(status)
        panel.addView(local)
        return panel
    }

    fun showIn(parent: LinearLayout, current: String?, onConnect: (String) -> Unit) {
        parent.addView(form(current, onConnect))
    }

    fun showDialog(current: String, onConnect: (String) -> Unit) {
        val dialog = AlertDialog.Builder(activity).setNegativeButton(android.R.string.cancel, null).create()
        dialog.setView(form(current) { server ->
            dialog.dismiss()
            onConnect(server)
        })
        dialog.show()
    }
}
