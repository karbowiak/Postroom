package io.github.karbowiak.postroom

import com.capacitorjs.plugins.pushnotifications.MessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

class PostroomFcmService : MessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        PushState.show(this, "fcm", JSONObject(message.data))
    }
}
