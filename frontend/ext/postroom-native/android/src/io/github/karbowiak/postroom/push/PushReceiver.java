package io.github.karbowiak.postroom.push;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

/**
 * Hears the UnifiedPush distributor (ntfy): the endpoint it made, a failed registration, and each
 * message, which UnifiedPush decrypts and shows. Android starts it also while the app is not
 * running. A broadcast counts only with the subscription's token, which only the distributor knows.
 */
public final class PushReceiver extends BroadcastReceiver {
    private static final String PREFIX = "org.unifiedpush.android.connector.";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (action == null || !action.startsWith(PREFIX)) return;
        SharedPreferences prefs = UnifiedPush.prefs(context);
        String token = intent.getStringExtra("token");
        if (token == null || !token.equals(prefs.getString("token", null))) return;
        switch (action.substring(PREFIX.length())) {
            case "NEW_ENDPOINT":
                String endpoint = intent.getStringExtra("endpoint");
                if (endpoint != null) prefs.edit().putString("endpoint", endpoint).remove("error").apply();
                break;
            case "REGISTRATION_FAILED":
                String reason = intent.getStringExtra("reason");
                prefs.edit().remove("endpoint")
                    .putString("error", reason == null ? "The push app refused the registration." : reason).apply();
                break;
            case "UNREGISTERED":
                prefs.edit().remove("endpoint").apply();
                break;
            case "MESSAGE":
                byte[] body = intent.getByteArrayExtra("bytesMessage");
                if (body != null) {
                    try {
                        UnifiedPush.show(context, body);
                    } catch (Exception error) {
                        Log.w("Postroom", "push: a message could not be shown: " + error.getClass().getSimpleName());
                    }
                }
                acknowledge(context, prefs, token, intent.getStringExtra("id"));
                break;
            default:
                break;
        }
    }

    /** Tells the distributor the message arrived, so it does not send it again. */
    private static void acknowledge(Context context, SharedPreferences prefs, String token, String id) {
        String distributor = prefs.getString("distributor", null);
        if (id == null || distributor == null) return;
        context.sendBroadcast(new Intent(UnifiedPush.MESSAGE_ACK).setPackage(distributor)
            .putExtra("token", token).putExtra("id", id));
    }
}
