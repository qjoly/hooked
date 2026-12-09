package dev.qjoly.hooked

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.core.content.edit
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The device token at rest: AES-GCM with a key that never leaves the Android Keystore, the IV and
 * ciphertext in the app's prefs. No dependency beyond the platform. A key that is gone (a restore on
 * another device, a wiped keystore) reads as no token: the user pairs again.
 */
object TokenStore {
    private const val TAG = "hooked"
    private const val ALIAS = "hooked-device-token"
    private const val PREF = "token"

    @Volatile private var loaded = false

    /** Loads the stored token into [Auth] once per process: the activity and the watcher both call it. */
    fun ensureLoaded(ctx: Context) {
        if (loaded) return
        synchronized(this) {
            if (loaded) return
            Auth.token = load(ctx)
            loaded = true
        }
    }

    /** Stores `token` (null clears it) and makes it the one every request carries. */
    fun save(ctx: Context, token: String?) {
        val t = Auth.clean(token)
        val enc = t?.let { runCatching { encrypt(it) }.onFailure { e -> Log.w(TAG, "token not stored", e) }.getOrNull() }
        prefs(ctx).edit { if (enc == null) remove(PREF) else putString(PREF, enc) }
        Auth.token = t
        loaded = true
    }

    fun load(ctx: Context): String? {
        val raw = prefs(ctx).getString(PREF, null) ?: return null
        return runCatching { decrypt(raw) }.onFailure { e -> Log.w(TAG, "stored token unreadable", e) }.getOrNull()
    }

    /** What this device is called on the service once it paired. */
    fun deviceName(): String = "hooked Android (${listOf(Build.MANUFACTURER, Build.MODEL).filter { !it.isNullOrBlank() }.distinct().joinToString(" ")})"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val out = cipher.iv + cipher.doFinal(plain.toByteArray())
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String): String {
        val all = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12))
        return String(cipher.doFinal(all, 12, all.size - 12))
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("hooked", Context.MODE_PRIVATE)
}
