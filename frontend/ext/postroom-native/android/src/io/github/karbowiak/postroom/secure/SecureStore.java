package io.github.karbowiak.postroom.secure;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/**
 * Postroom's secure store on Android: values the app keeps between launches, such as its session
 * with the server. An AES-GCM key in the Android Keystore encrypts each value; the key never leaves
 * the Keystore. The ciphertext, with its IV, stays in the app's private preferences, and the entry's
 * name is the cipher's associated data, so a value moved to another name does not decrypt. A value
 * that does not decrypt (a backup restored to another device, where the key is not) is forgotten.
 * The app's Rust (postroom-native, src/secure_store.rs) calls these methods through JNI, one at a
 * time from a thread of its own.
 */
public final class SecureStore {
    private static final String PREFS = "postroom.secure";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "postroom.secure";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int TAG_BITS = 128;

    private SecureStore() {}

    /** "" when the Keystore can hold the key, or why not. */
    public static synchronized String available(Context context) {
        try {
            key();
            return "";
        } catch (Exception error) {
            return describe(error);
        }
    }

    /** The value saved under `name` as JSON: {"value": …}, {} when there is none, or {"error": …}. */
    public static synchronized String get(Context context, String name) {
        SharedPreferences prefs = prefs(context);
        String saved = prefs.getString(name, null);
        try {
            if (saved == null) return new JSONObject().toString();
            try {
                return new JSONObject().put("value", decrypt(name, saved)).toString();
            } catch (GeneralSecurityException | IllegalArgumentException error) {
                // Not readable with this device's key: forget it, so the next save starts afresh.
                prefs.edit().remove(name).commit();
                return new JSONObject().put("error", "The saved value could not be decrypted.").toString();
            }
        } catch (Exception error) {
            return "{\"error\":" + JSONObject.quote(describe(error)) + "}";
        }
    }

    /** Saves `value` under `name`, replacing what was there: "" or why it failed. */
    public static synchronized String set(Context context, String name, String value) {
        try {
            if (!prefs(context).edit().putString(name, encrypt(name, value)).commit()) {
                return "The value could not be written.";
            }
            return "";
        } catch (Exception error) {
            return describe(error);
        }
    }

    /** Forgets the value under `name`: "" (also when there was none) or why it failed. */
    public static synchronized String delete(Context context, String name) {
        return prefs(context).edit().remove(name).commit() ? "" : "The value could not be removed.";
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** The Keystore's AES key for the store, made on first use. */
    private static SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        Key key = store.getKey(ALIAS, null);
        if (key instanceof SecretKey) return (SecretKey) key;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    /** Base64 of the IV's length (one byte), the IV the Keystore chose, and the ciphertext with its tag. */
    private static String encrypt(String name, String value) throws Exception {
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        byte[] sealed = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        ByteBuffer out = ByteBuffer.allocate(1 + iv.length + sealed.length);
        out.put((byte) iv.length).put(iv).put(sealed);
        return Base64.getEncoder().encodeToString(out.array());
    }

    private static String decrypt(String name, String saved) throws Exception {
        byte[] bytes = Base64.getDecoder().decode(saved);
        if (bytes.length < 1) throw new GeneralSecurityException("empty value");
        int ivLength = bytes[0] & 0xff;
        if (ivLength < 12 || bytes.length < 1 + ivLength + TAG_BITS / 8) throw new GeneralSecurityException("short value");
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(TAG_BITS, bytes, 1, ivLength));
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        byte[] plain = cipher.doFinal(bytes, 1 + ivLength, bytes.length - 1 - ivLength);
        return new String(plain, StandardCharsets.UTF_8);
    }

    /** The error's kind and message, never a value. */
    private static String describe(Exception error) {
        String message = error.getMessage();
        return error.getClass().getSimpleName() + (message == null ? "" : ": " + message);
    }
}
