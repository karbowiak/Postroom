package io.github.karbowiak.postroom

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.unifiedpush.android.connector.UnifiedPush
import java.util.UUID

@CapacitorPlugin(
    name = "PostroomNative",
    permissions = [Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])]
)
class PostroomNativePlugin : Plugin() {
    private val prefs get() = PushState.preferences(context)
    private val main = Handler(Looper.getMainLooper())
    private var checkedDistributor = false

    @PluginMethod
    fun getState(call: PluginCall) {
        val binding = PushState.binding(context)
        if (binding?.route == "unifiedpush" && !checkedDistributor) {
            checkedDistributor = true
            val instance = prefs.getString(PushState.INSTANCE, null)
            val key = prefs.getString(PushState.VAPID, null)
            if (instance != null && key != null && UnifiedPush.getSavedDistributor(context) != null) {
                UnifiedPush.register(context, instance, "Postroom", key)
            }
        }
        val result = JSObject().put("permission", notificationsPermission())
            .put("unifiedPush", UnifiedPush.getDistributors(context).isNotEmpty())
            .put("googleServices", googleServices())
        if (binding != null) {
            result.put("binding", JSObject().put("transport", binding.route)
                .put("accountId", binding.account).put("id", binding.id))
        }
        val subscription = prefs.getString(PushState.SUBSCRIPTION, null)
        if (subscription != null) result.put("subscription", JSObject(subscription))
        prefs.getString(PushState.VAPID, null)?.let { result.put("publicKey", it) }
        prefs.getString(PushState.ERROR, null)?.let { result.put("error", it) }
        call.resolve(result)
    }

    private fun googleServices(): Boolean = runCatching {
        bridge.getPlugin("PushNotifications") != null &&
            context.packageManager.getApplicationInfo("com.google.android.gms", 0).enabled
    }.getOrDefault(false)

    private fun notificationsPermission(): String {
        if (context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) return "granted"
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) return "denied"
        return if (getPermissionState("notifications") == PermissionState.DENIED) "denied" else "default"
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permissionResult")
        } else permissionResult(call)
    }

    @PermissionCallback
    fun permissionResult(call: PluginCall) {
        call.resolve(JSObject().put("permission", notificationsPermission()))
    }

    @PluginMethod
    fun registerUnifiedPush(call: PluginCall) {
        val key = call.getString("publicKey")
        if (key == null || !Regex("[A-Za-z0-9_-]{87}").matches(key)) {
            call.reject("This Postroom server did not provide a valid Web Push key.")
            return
        }
        bridge.executeOnMainThread {
            if (UnifiedPush.getDistributors(context).isEmpty()) {
                call.reject("Install and open a UnifiedPush distributor such as ntfy, then try again.")
            } else {
                UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { selected ->
                    if (selected) register(call, key)
                    else call.reject("Choose a UnifiedPush distributor to enable notifications.")
                }
            }
        }
    }

    private fun register(call: PluginCall, key: String) {
        val instance = prefs.getString(PushState.INSTANCE, null)
        val saved = prefs.getString(PushState.SUBSCRIPTION, null)
        if (instance != null && prefs.getString(PushState.VAPID, null) == key && saved != null) {
            UnifiedPush.register(context, instance, "Postroom", key)
            call.resolve(JSObject(saved))
            return
        }
        // Keep the selected distributor while replacing an expired registration or its key.
        val distributor = UnifiedPush.getSavedDistributor(context)
        PushState.clearUnifiedPush(context)
        if (distributor != null) UnifiedPush.saveDistributor(context, distributor)
        val fresh = UUID.randomUUID().toString()
        prefs.edit().putString(PushState.INSTANCE, fresh).putString(PushState.VAPID, key).apply()
        UnifiedPush.register(context, fresh, "Postroom", key)
        waitForEndpoint(call, fresh, System.currentTimeMillis() + 15000)
    }

    private fun waitForEndpoint(call: PluginCall, instance: String, deadline: Long) {
        if (activity.isDestroyed || prefs.getString(PushState.INSTANCE, null) != instance) {
            call.reject("UnifiedPush registration was interrupted.")
            return
        }
        val subscription = prefs.getString(PushState.SUBSCRIPTION, null)
        val error = prefs.getString(PushState.ERROR, null)
        when {
            subscription != null -> call.resolve(JSObject(subscription))
            error != null -> call.reject(error)
            System.currentTimeMillis() >= deadline -> call.reject("UnifiedPush did not respond. Open the distributor and try again.")
            else -> main.postDelayed({ waitForEndpoint(call, instance, deadline) }, 200)
        }
    }

    @PluginMethod
    fun configurePush(call: PluginCall) {
        val route = call.getString("transport")
        val account = call.getString("accountId")
        val id = call.getString("id")
        if (route == null || route !in listOf("unifiedpush", "fcm") || account.isNullOrBlank() ||
            id == null || !Regex("[a-f0-9]{64}").matches(id)) {
            call.reject("Invalid notification device.")
            return
        }
        PushState.configure(context, route, account, id, call.getBoolean("preview", false) == true)
        call.resolve()
    }

    @PluginMethod
    fun clearPush(call: PluginCall) {
        PushState.clear(context)
        call.resolve()
    }

    @PluginMethod
    fun setEdgeSwipe(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) == true
        bridge.executeOnMainThread {
            (activity as? MainActivity)?.setEdgeSwipe(enabled)
            call.resolve()
        }
    }

    @PluginMethod
    fun changeServer(call: PluginCall) {
        val mainActivity = activity as? MainActivity
        if (mainActivity == null) {
            call.reject("Could not open server settings.")
            return
        }
        bridge.executeOnMainThread {
            mainActivity.showServerSettings()
            call.resolve()
        }
    }

    @PluginMethod
    fun showLocal(call: PluginCall) {
        val path = call.getString("url") ?: "/mail/inbox"
        val id = call.getString("id") ?: UUID.randomUUID().toString()
        val title = call.getString("title") ?: "Postroom"
        val body = call.getString("body") ?: ""
        PushState.showLocal(context, path, id, title, body)
        call.resolve()
    }

    @PluginMethod
    fun openExternal(call: PluginCall) {
        val url = Uri.parse(call.getString("url") ?: "")
        val webLink = url.scheme == "https" || url.scheme == "http"
        if (url.scheme !in listOf("https", "http", "mailto", "tel") || url.userInfo != null ||
            (webLink && url.host.isNullOrBlank())) {
            call.reject("This link type cannot be opened in the browser.")
            return
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
            call.resolve()
        } catch (_: android.content.ActivityNotFoundException) {
            call.reject("No application can open this link.")
        }
    }
}
