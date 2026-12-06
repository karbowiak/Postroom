package io.github.karbowiak.postroom

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import java.util.UUID

internal object PushState {
    const val PATH_EXTRA = "postroom.mailPath"
    const val NONCE_EXTRA = "postroom.notificationNonce"
    const val INSTANCE = "unifiedPushInstance"
    const val VAPID = "unifiedPushVapid"
    const val SUBSCRIPTION = "unifiedPushSubscription"
    const val ERROR = "unifiedPushError"
    val mailPath = Regex("/mail/(?:[1-9][0-9]*|inbox)")
    private val calendarPath = Regex("/calendar(?:/[-a-zA-Z0-9_%]+)*(?:\\?[^#]*)?")
    private const val channel = "postroom-inbox"

    data class Binding(
        val route: String,
        val account: String,
        val id: String,
        val preview: Boolean,
        val nonce: String,
    )

    fun preferences(context: Context): SharedPreferences =
        context.getSharedPreferences("postroom", Context.MODE_PRIVATE)

    fun binding(context: Context): Binding? {
        val prefs = preferences(context)
        return Binding(
            prefs.getString("route", null) ?: return null,
            prefs.getString("account", null) ?: return null,
            prefs.getString("device", null) ?: return null,
            prefs.getBoolean("preview", false),
            prefs.getString("nonce", null) ?: return null,
        )
    }

    fun configure(context: Context, route: String, account: String, id: String, preview: Boolean) {
        val previous = binding(context)
        if (route != "unifiedpush") clearUnifiedPush(context)
        val sameDevice = previous != null && previous.id == id && previous.account == account
        if (!sameDevice || (previous?.preview == true && !preview)) {
            context.getSystemService(NotificationManager::class.java).cancelAll()
        }
        preferences(context).edit().putString("route", route).putString("account", account)
            .putString("device", id).putBoolean("preview", preview)
            .putString("nonce", if (sameDevice) previous?.nonce else UUID.randomUUID().toString()).apply()
    }

    fun clearUnifiedPush(context: Context) {
        val prefs = preferences(context)
        val instance = prefs.getString(INSTANCE, null)
        prefs.edit().remove(INSTANCE).remove(VAPID).remove(SUBSCRIPTION).remove(ERROR).apply()
        if (instance != null) UnifiedPush.unregister(context, instance)
    }

    fun clear(context: Context) {
        preferences(context).edit().remove("route").remove("account").remove("device")
            .remove("preview").remove("nonce").apply()
        clearUnifiedPush(context)
        context.getSystemService(NotificationManager::class.java).cancelAll()
    }

    fun show(context: Context, route: String, alert: JSONObject) {
        val binding = binding(context) ?: return
        val path = alert.optString("url")
        val id = alert.optString("id")
        val ttl = alert.optLong("expiresAt") - System.currentTimeMillis()
        if (route != binding.route || alert.optString("accountId") != binding.account ||
            alert.optString("deviceId") != binding.id ||
            !mailPath.matches(path) || id.isBlank() || id.length > 100 || ttl <= 0) return
        val preview = binding.preview || id.startsWith("test-")
        val body = if (preview) alert.optString("body").take(320) else "New mail in your Inbox."
        val title = if (preview) alert.optString("title").take(120) else "Postroom"
        display(context, binding, path, id, title, body, ttl.coerceAtMost(3600000))
    }

    fun notificationPath(path: String): Boolean = mailPath.matches(path) || calendarPath.matches(path)

    fun showLocal(context: Context, path: String, id: String, title: String, body: String) {
        val binding = binding(context) ?: return
        if (notificationPath(path)) display(context, binding, path, id.take(100), title.take(120), body.take(320), 300000)
    }

    private fun display(context: Context, binding: Binding, path: String, id: String, title: String, body: String, ttl: Long) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        val tag = "postroom-" + binding.nonce + "-" + id
        val target = Intent(context, MainActivity::class.java)
            .setAction(tag)
            .putExtra(PATH_EXTRA, path)
            .putExtra(NONCE_EXTRA, binding.nonce)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val click = PendingIntent.getActivity(context, 0, target, PendingIntent.FLAG_IMMUTABLE)
        manager.createNotificationChannel(
            NotificationChannel(channel, context.getString(R.string.mail_channel), NotificationManager.IMPORTANCE_DEFAULT)
        )
        val notification = Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_mail_notification)
            .setContentTitle(title)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentText(body)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setCategory(Notification.CATEGORY_EMAIL)
            .setTimeoutAfter(ttl)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setContentIntent(click)
            .build()
        manager.notify(tag, 0, notification)
    }
}
