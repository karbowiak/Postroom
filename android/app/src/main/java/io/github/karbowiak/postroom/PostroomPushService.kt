package io.github.karbowiak.postroom

import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class PostroomPushService : PushService() {
    private val prefs get() = PushState.preferences(this)
    private fun current(instance: String) = instance == prefs.getString(PushState.INSTANCE, null)

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        if (!current(instance)) return
        val keys = endpoint.pubKeySet
        if (keys == null || !endpoint.url.startsWith("https://")) {
            failure("Use a distributor that provides an encrypted HTTPS push endpoint.", instance)
            return
        }
        val subscription = JSONObject().put("endpoint", endpoint.url).put(
            "keys",
            JSONObject().put("p256dh", keys.pubKey.trimEnd('=')).put("auth", keys.auth.trimEnd('='))
        )
        prefs.edit().putString(PushState.SUBSCRIPTION, subscription.toString()).remove(PushState.ERROR).apply()
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!current(instance) || !message.decrypted || message.content.size > 4096) return
        val payload = runCatching { JSONObject(message.content.toString(Charsets.UTF_8)) }.getOrNull() ?: return
        PushState.show(this, "unifiedpush", payload)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        failure("The UnifiedPush distributor could not register Postroom. Check the distributor and try again.", instance)
    }

    override fun onUnregistered(instance: String) {
        failure("The UnifiedPush distributor removed this registration. Enable notifications again.", instance)
    }

    private fun failure(message: String, instance: String) {
        if (current(instance)) {
            prefs.edit().remove(PushState.SUBSCRIPTION).putString(PushState.ERROR, message).apply()
        }
    }
}
