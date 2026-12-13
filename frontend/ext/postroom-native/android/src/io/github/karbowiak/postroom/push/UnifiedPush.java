package io.github.karbowiak.postroom.push;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ResolveInfo;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * UnifiedPush (https://unifiedpush.org) for Postroom on Android: registers with a distributor app
 * such as ntfy, keeps the subscription's Web Push keys, and shows each message as a notification.
 * Postroom's server encrypts every message as Web Push does (RFC 8291, one aes128gcm record), so
 * the distributor and its server cannot read it. The app's Rust (postroom-native) calls the public
 * methods through JNI; PushReceiver hears the distributor, also while the app is not running.
 */
public final class UnifiedPush {
    static final String PREFS = "postroom.push";
    static final String REGISTER = "org.unifiedpush.android.distributor.REGISTER";
    static final String UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER";
    static final String MESSAGE_ACK = "org.unifiedpush.android.distributor.MESSAGE_ACK";
    static final String BYTES_MESSAGE = "org.unifiedpush.android.distributor.feature.BYTES_MESSAGE";
    /** The extra of the app's launch intent that names the path a pressed notification opens. */
    public static final String URL_EXTRA = "postroom.url";
    private static final String CHANNEL = "postroom.notices";
    private static final Base64.Encoder ENCODE = Base64.getUrlEncoder().withoutPadding();
    private static final Base64.Decoder DECODE = Base64.getUrlDecoder();

    private UnifiedPush() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** The packages of the installed distributors, as a JSON array. */
    public static String distributors(Context context) {
        JSONArray names = new JSONArray();
        for (ResolveInfo info : context.getPackageManager().queryBroadcastReceivers(new Intent(REGISTER), 0)) {
            String name = info.activityInfo == null ? null : info.activityInfo.packageName;
            if (name != null && !name.equals(context.getPackageName())) names.put(name);
        }
        return names.toString();
    }

    /** Asks `distributor` for an endpoint. Its answer reaches PushReceiver; "" or why it failed. */
    public static String register(Context context, String distributor) {
        try {
            SharedPreferences prefs = prefs(context);
            SharedPreferences.Editor edit = prefs.edit();
            if (!distributor.equals(prefs.getString("distributor", null))) {
                edit.remove("endpoint");
            }
            String token = prefs.getString("token", null);
            if (token == null) {
                token = UUID.randomUUID().toString();
                edit.putString("token", token);
            }
            if (prefs.getString("private", null) == null) keys(edit);
            edit.putString("distributor", distributor).remove("error").commit();
            Intent intent = new Intent(REGISTER).setPackage(distributor)
                .putExtra("token", token)
                .putExtra("application", context.getPackageName())
                .putExtra("message", "Postroom")
                .putExtra("features", new String[] {BYTES_MESSAGE})
                .putExtra("pi", identity(context));
            context.sendBroadcast(intent);
            return "";
        } catch (Exception error) {
            return String.valueOf(error.getMessage());
        }
    }

    /** The subscription as JSON: distributor, endpoint (once the distributor gave one), keys, error. */
    public static String state(Context context) {
        SharedPreferences prefs = prefs(context);
        try {
            return new JSONObject()
                .put("distributor", prefs.getString("distributor", ""))
                .put("endpoint", prefs.getString("endpoint", ""))
                .put("p256dh", prefs.getString("public", ""))
                .put("auth", prefs.getString("auth", ""))
                .put("error", prefs.getString("error", ""))
                .toString();
        } catch (Exception error) {
            return "{}";
        }
    }

    /** Tells the distributor to drop the endpoint, and forgets the subscription and its keys. */
    public static String unregister(Context context) {
        SharedPreferences prefs = prefs(context);
        String distributor = prefs.getString("distributor", null);
        String token = prefs.getString("token", null);
        if (distributor != null && token != null) {
            context.sendBroadcast(new Intent(UNREGISTER).setPackage(distributor)
                .putExtra("token", token)
                .putExtra("application", context.getPackageName())
                .putExtra("pi", identity(context)));
        }
        prefs.edit().clear().commit();
        return "";
    }

    /** A PendingIntent of this app, by which a distributor knows who registers (UnifiedPush AND_3). */
    private static PendingIntent identity(Context context) {
        Intent intent = new Intent("io.github.karbowiak.postroom.push.IDENTITY").setPackage(context.getPackageName());
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE);
    }

    /** A new P-256 key pair and authentication secret for the subscription. */
    private static void keys(SharedPreferences.Editor edit) throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair pair = generator.generateKeyPair();
        byte[] auth = new byte[16];
        new SecureRandom().nextBytes(auth);
        edit.putString("private", ENCODE.encodeToString(pair.getPrivate().getEncoded()))
            .putString("public", ENCODE.encodeToString(raw((ECPublicKey) pair.getPublic())))
            .putString("auth", ENCODE.encodeToString(auth));
    }

    /** An uncompressed P-256 point: 0x04, then x and y in 32 bytes each. */
    private static byte[] raw(ECPublicKey key) {
        byte[] point = new byte[65];
        point[0] = 4;
        coordinate(key.getW().getAffineX(), point, 1);
        coordinate(key.getW().getAffineY(), point, 33);
        return point;
    }

    private static void coordinate(BigInteger value, byte[] into, int offset) {
        byte[] bytes = value.toByteArray();
        int length = Math.min(bytes.length, 32);
        System.arraycopy(bytes, bytes.length - length, into, offset + 32 - length, length);
    }

    /** Decrypts one aes128gcm Web Push message (RFC 8291) with the subscription's keys. */
    static byte[] decrypt(String privateKey, String publicKey, String authSecret, byte[] body) throws GeneralSecurityException {
        if (body.length < 21) throw new GeneralSecurityException("short message");
        ByteBuffer header = ByteBuffer.wrap(body);
        byte[] salt = new byte[16];
        header.get(salt);
        header.getInt();
        int idLength = header.get() & 0xff;
        if (idLength != 65 || body.length < 21 + idLength + 16) throw new GeneralSecurityException("bad header");
        byte[] sender = new byte[65];
        header.get(sender);
        byte[] ciphertext = Arrays.copyOfRange(body, 21 + idLength, body.length);

        KeyFactory factory = KeyFactory.getInstance("EC");
        ECPrivateKey own = (ECPrivateKey) factory.generatePrivate(new PKCS8EncodedKeySpec(DECODE.decode(privateKey)));
        ECPoint point = new ECPoint(new BigInteger(1, Arrays.copyOfRange(sender, 1, 33)), new BigInteger(1, Arrays.copyOfRange(sender, 33, 65)));
        KeyAgreement agreement = KeyAgreement.getInstance("ECDH");
        agreement.init(own);
        agreement.doPhase(factory.generatePublic(new ECPublicKeySpec(point, own.getParams())), true);
        byte[] shared = agreement.generateSecret();

        byte[] receiver = DECODE.decode(publicKey);
        byte[] info = concat("WebPush: info\0".getBytes(StandardCharsets.US_ASCII), receiver, sender);
        byte[] ikm = expand(hmac(DECODE.decode(authSecret), shared), info, 32);
        byte[] prk = hmac(salt, ikm);
        byte[] key = expand(prk, "Content-Encoding: aes128gcm\0".getBytes(StandardCharsets.US_ASCII), 16);
        byte[] nonce = expand(prk, "Content-Encoding: nonce\0".getBytes(StandardCharsets.US_ASCII), 12);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        byte[] record = cipher.doFinal(ciphertext);
        // The last record ends with the delimiter 2, then any padding zeros.
        int end = record.length - 1;
        while (end >= 0 && record[end] == 0) end--;
        if (end < 0 || record[end] != 2) throw new GeneralSecurityException("bad padding");
        return Arrays.copyOf(record, end);
    }

    private static byte[] hmac(byte[] key, byte[] data) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    /** HKDF-Expand for one block (up to 32 bytes): the first `length` bytes of HMAC(prk, info || 1). */
    private static byte[] expand(byte[] prk, byte[] info, int length) throws GeneralSecurityException {
        return Arrays.copyOf(hmac(prk, concat(info, new byte[] {1})), length);
    }

    private static byte[] concat(byte[]... parts) {
        int length = 0;
        for (byte[] part : parts) length += part.length;
        byte[] out = new byte[length];
        int offset = 0;
        for (byte[] part : parts) {
            System.arraycopy(part, 0, out, offset, part.length);
            offset += part.length;
        }
        return out;
    }

    /** Decrypts a message from the distributor and shows the notice it carries. */
    static void show(Context context, byte[] body) throws Exception {
        SharedPreferences prefs = prefs(context);
        String privateKey = prefs.getString("private", null);
        if (privateKey == null) return;
        byte[] plain = decrypt(privateKey, prefs.getString("public", ""), prefs.getString("auth", ""), body);
        JSONObject notice = new JSONObject(new String(plain, StandardCharsets.UTF_8));
        long expires = notice.optLong("expiresAt", 0);
        if (expires > 0 && expires < System.currentTimeMillis()) return;
        String id = notice.optString("id", UUID.randomUUID().toString());
        String url = notice.optString("url", "/");
        if (!url.startsWith("/") || url.startsWith("//")) url = "/";

        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Mail and calendar alerts", NotificationManager.IMPORTANCE_HIGH));
        Intent open = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (open == null) return;
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra(URL_EXTRA, url);
        PendingIntent press = PendingIntent.getActivity(context, id.hashCode(), open,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String text = notice.optString("body", "");
        Notification notification = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.sym_action_email)
            .setContentTitle(notice.optString("title", "Postroom"))
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setCategory(Notification.CATEGORY_EMAIL)
            .setAutoCancel(true)
            .setContentIntent(press)
            .build();
        manager.notify(id, 0, notification);
    }
}
