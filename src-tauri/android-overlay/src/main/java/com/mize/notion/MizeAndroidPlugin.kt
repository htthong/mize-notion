package com.mize.notion

import android.app.Activity
import android.app.KeyguardManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.provider.OpenableColumns
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import java.nio.charset.StandardCharsets
import java.security.InvalidAlgorithmParameterException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

@InvokeArg
class KeyArgs {
  var key: String = ""
}

@InvokeArg
class SetKeyArgs {
  var key: String = ""
  var value: String = ""
}

@InvokeArg
class ThemeArgs {
  var isDark: Boolean = false
}

@InvokeArg
class BiometricPromptArgs {
  var title: String = "Mize-Notion"
  var subtitle: String = "Xác thực để mở khóa"
}

@InvokeArg
class JsonPayloadArg {
  var payloadJson: String = "{}"
}

@InvokeArg
class AlarmIdArg {
  var id: Int = 0
}

@TauriPlugin
class MizeAndroidPlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val MASTER_KEY_ALIAS = "mize_master_aes_gcm_v1"
    private const val PREFS_NAME = "mize_secure_vault"
    private const val MAX_SHARED_BYTES = 25L * 1024L * 1024L
    private const val MAX_SHARED_FILES = 20
    private const val EXTRA_NOTIFICATION_ID = "NotificationId"
    private const val EXTRA_MIZE_INTENT_HANDLED = "com.mize.notion.INTENT_HANDLED"
    private const val GCM_TAG_BITS = 128

    private val queueLock = Any()
    private val vaultLock = Any()
    private val shareExecutor = Executors.newSingleThreadExecutor()
    private val pendingIntents = ArrayDeque<Map<String, Any?>>()
    @Volatile private var webViewRef: WeakReference<WebView>? = null

    private fun enqueueAndNotifyWebView(entries: List<Map<String, Any?>>) {
      if (entries.isEmpty()) return
      synchronized(queueLock) {
        for (item in entries) {
          pendingIntents.addLast(item)
        }
      }
      webViewRef?.get()?.let { wv ->
        wv.post {
          wv.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('mize:android-intent'));",
            null
          )
        }
      }
    }

    fun handleIncomingIntent(context: Context, intent: Intent?) {
      if (intent == null) return
      if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
        return
      }
      val action = intent.action
      val notifId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, Int.MIN_VALUE)
      val entries = mutableListOf<Map<String, Any?>>()
      if (notifId != Int.MIN_VALUE) {
        entries.add(mapOf("kind" to "notificationTap", "notificationId" to notifId))
      }

      var pendingSingleUri: Uri? = null
      var pendingMultipleUris: List<Uri> = emptyList()
      var defaultShareMime = "application/octet-stream"

      when (action) {
        Intent.ACTION_SEND -> {
          defaultShareMime = intent.type?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
          val sharedStream = getParcelableUri(intent, Intent.EXTRA_STREAM)
          if (sharedStream != null) {
            pendingSingleUri = sharedStream
          } else {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
            if (!text.isNullOrBlank()) {
              entries.add(mapOf("kind" to "shareText", "text" to text, "subject" to subject))
            }
          }
        }
        Intent.ACTION_SEND_MULTIPLE -> {
          defaultShareMime = intent.type?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
          pendingMultipleUris = getParcelableUriList(intent, Intent.EXTRA_STREAM)
        }
        "com.mize.notion.SHORTCUT_QUICK_NOTE",
        "com.mize.notion.SHORTCUT_TODAY_TASKS",
        "com.mize.notion.SHORTCUT_ASK_AI",
        "com.mize.notion.OPEN_TODAY" -> {
          entries.add(mapOf("kind" to "shortcut", "action" to action))
        }
      }

      val hasSharedUris = pendingSingleUri != null || pendingMultipleUris.isNotEmpty()
      if (entries.isEmpty() && !hasSharedUris) return

      synchronized(queueLock) {
        if (intent.getBooleanExtra(EXTRA_MIZE_INTENT_HANDLED, false)) {
          return
        }
        intent.putExtra(EXTRA_MIZE_INTENT_HANDLED, true)
        for (item in entries) {
          pendingIntents.addLast(item)
        }
      }

      if (entries.isNotEmpty()) {
        webViewRef?.get()?.let { wv ->
          wv.post {
            wv.evaluateJavascript(
              "window.dispatchEvent(new CustomEvent('mize:android-intent'));",
              null
            )
          }
        }
      }

      if (hasSharedUris) {
        val appCtx = context.applicationContext
        val singleUri = pendingSingleUri
        val multiUris = pendingMultipleUris
        val mime = defaultShareMime
        shareExecutor.execute {
          pruneOldSharedFiles(appCtx)
          val uris = (if (singleUri != null) listOf(singleUri) else multiUris).take(MAX_SHARED_FILES)
          val paths = mutableListOf<String>()
          val mimes = mutableListOf<String>()
          for (uri in uris) {
            val copied = try {
              copySharedUri(appCtx, uri, mime)
            } catch (_: Exception) {
              null
            }
            if (copied != null) {
              paths.add(copied.first)
              mimes.add(copied.second)
            }
          }
          if (paths.isNotEmpty()) {
            enqueueAndNotifyWebView(
              listOf(mapOf("kind" to "shareFiles", "paths" to paths, "mimeTypes" to mimes))
            )
          }
        }
      }
    }

    fun dispatchHardwareBack(activity: Activity) {
      val wv = webViewRef?.get()
      if (wv == null) {
        activity.moveTaskToBack(true)
        return
      }
      wv.post {
        wv.evaluateJavascript(
          "(window.__mizeHandleAndroidBack ? Boolean(window.__mizeHandleAndroidBack()) : false)"
        ) { result ->
          if (result != "true") {
            activity.runOnUiThread {
              activity.moveTaskToBack(true)
            }
          }
        }
      }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUri(intent: Intent, extra: String): Uri? {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(extra, Uri::class.java)
      } else {
        intent.getParcelableExtra(extra)
      }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUriList(intent: Intent, extra: String): List<Uri> {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(extra, Uri::class.java) ?: emptyList()
      } else {
        intent.getParcelableArrayListExtra<Uri>(extra) ?: emptyList()
      }
    }

    private fun copySharedUri(
      context: Context,
      uri: Uri,
      fallbackMime: String
    ): Pair<String, String>? {
      if (!"content".equals(uri.scheme, ignoreCase = true)) {
        return null
      }
      val authority = uri.authority?.trim()
      if (authority.isNullOrEmpty()) {
        return null
      }
      val cleanAuthority = authority.substringAfterLast('@').substringBefore(':')
      val pkg = context.packageName
      if (cleanAuthority.isEmpty() ||
        cleanAuthority.equals(pkg, ignoreCase = true) ||
        cleanAuthority.startsWith("$pkg.", ignoreCase = true)
      ) {
        return null
      }
      val resolvedPkg = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          context.packageManager
            .resolveContentProvider(cleanAuthority, PackageManager.ComponentInfoFlags.of(0L))
            ?.packageName
        } else {
          @Suppress("DEPRECATION")
          context.packageManager.resolveContentProvider(cleanAuthority, 0)?.packageName
        }
      } catch (_: Exception) {
        null
      }
      if (resolvedPkg != null && resolvedPkg.equals(pkg, ignoreCase = true)) {
        return null
      }
      val resolver = context.contentResolver
      val detectedMime = try {
        resolver.getType(uri)?.takeIf { it.isNotBlank() }
      } catch (_: Exception) {
        null
      } ?: fallbackMime
      var ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(detectedMime)
      var rawName = "shared"
      try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) {
              val candidate = cursor.getString(idx)
              if (!candidate.isNullOrBlank()) {
                rawName = candidate.replace(Regex("[^A-Za-z0-9._-]"), "_")
              }
            }
          }
        }
      } catch (_: Exception) {
        rawName = "shared"
      }
      if (ext.isNullOrBlank() && rawName.contains('.')) {
        ext = rawName.substringAfterLast('.')
      }
      val safeExt = ext?.replace(Regex("[^A-Za-z0-9]"), "")?.takeIf { it.isNotBlank() } ?: "bin"
      val sharedDir = File(context.cacheDir, "shared")
      if (!sharedDir.exists()) sharedDir.mkdirs()

      val destFile = File(sharedDir, "${UUID.randomUUID()}.$safeExt")
      return try {
        resolver.openInputStream(uri)?.use { input ->
          FileOutputStream(destFile).use { output ->
            val buf = ByteArray(16 * 1024)
            var total = 0L
            while (true) {
              val read = input.read(buf)
              if (read <= 0) break
              total += read
              if (total > MAX_SHARED_BYTES) {
                destFile.delete()
                return null
              }
              output.write(buf, 0, read)
            }
          }
        } ?: return null
        if (destFile.length() == 0L) {
          destFile.delete()
          return null
        }
        Pair(destFile.absolutePath, detectedMime)
      } catch (_: Exception) {
        destFile.delete()
        null
      }
    }

    private fun pruneOldSharedFiles(context: Context) {
      val sharedDir = File(context.cacheDir, "shared")
      if (!sharedDir.isDirectory) return
      // Prune shared temp files older than 24h to keep cache lean.
      val cutoffMs = System.currentTimeMillis() - 86_400_000L
      sharedDir.listFiles()?.forEach { old ->
        if (old.isFile && old.lastModified() < cutoffMs) {
          old.delete()
        }
      }
    }
  }

  private var backCallbackRegistered = false

  override fun load(webView: WebView) {
    super.load(webView)
    webViewRef = WeakReference(webView)
    if (!backCallbackRegistered) {
      val componentActivity = activity as? ComponentActivity
      componentActivity?.onBackPressedDispatcher?.addCallback(
        componentActivity,
        object : OnBackPressedCallback(true) {
          override fun handleOnBackPressed() {
            dispatchHardwareBack(activity)
          }
        }
      )
      backCallbackRegistered = true
    }
    val hasPending = synchronized(queueLock) { pendingIntents.isNotEmpty() }
    if (hasPending) {
      webView.post {
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('mize:android-intent'));",
          null
        )
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handleIncomingIntent(activity, intent)
  }

  private fun prefs() = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  private fun getOrCreateMasterKey(): SecretKey {
    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = keyStore.getKey(MASTER_KEY_ALIAS, null) as? SecretKey
    if (existing != null) return existing

    val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      MASTER_KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setRandomizedEncryptionRequired(true)
      .build()
    keyGen.init(spec)
    return keyGen.generateKey()
  }

  private fun encryptSecret(keyName: String, plaintext: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, getOrCreateMasterKey())
    cipher.updateAAD(keyName.toByteArray(StandardCharsets.UTF_8))
    val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
    val ivB64 = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
    val ctB64 = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
    return "v1:$ivB64:$ctB64"
  }

  private sealed interface DecryptOutcome {
    data class Ok(val value: String) : DecryptOutcome
    data class Corrupted(val reason: String) : DecryptOutcome
    data class KeyInvalidated(val reason: String) : DecryptOutcome
    data class TransientFailure(val error: Exception) : DecryptOutcome
  }

  private fun decryptSecret(keyName: String, stored: String): DecryptOutcome {
    val parts = stored.split(':')
    if (parts.size != 3 || parts[0] != "v1") {
      return DecryptOutcome.Corrupted("Malformed ciphertext format")
    }
    val iv: ByteArray
    val ciphertext: ByteArray
    try {
      iv = Base64.decode(parts[1], Base64.NO_WRAP)
      ciphertext = Base64.decode(parts[2], Base64.NO_WRAP)
    } catch (ex: IllegalArgumentException) {
      return DecryptOutcome.Corrupted("Invalid base64 secret: ${ex.message}")
    }
    if (iv.size != 12) {
      return DecryptOutcome.Corrupted("Invalid GCM IV length: ${iv.size}")
    }
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, getOrCreateMasterKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
      cipher.updateAAD(keyName.toByteArray(StandardCharsets.UTF_8))
      val plain = cipher.doFinal(ciphertext)
      DecryptOutcome.Ok(String(plain, StandardCharsets.UTF_8))
    } catch (ex: AEADBadTagException) {
      DecryptOutcome.Corrupted("GCM tag verification failed: ${ex.message}")
    } catch (ex: IllegalArgumentException) {
      DecryptOutcome.Corrupted("Invalid GCM argument: ${ex.message}")
    } catch (ex: InvalidAlgorithmParameterException) {
      DecryptOutcome.Corrupted("Invalid GCM parameters: ${ex.message}")
    } catch (ex: KeyPermanentlyInvalidatedException) {
      DecryptOutcome.KeyInvalidated("Keystore key permanently invalidated: ${ex.message}")
    } catch (ex: UnrecoverableKeyException) {
      DecryptOutcome.KeyInvalidated("Keystore key unrecoverable: ${ex.message}")
    } catch (ex: Exception) {
      DecryptOutcome.TransientFailure(ex)
    }
  }

  private fun resetMasterKeyAndVaultLocked() {
    try {
      val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
      if (ks.containsAlias(MASTER_KEY_ALIAS)) {
        ks.deleteEntry(MASTER_KEY_ALIAS)
      }
    } catch (_: Exception) {
      // Best-effort delete invalidated master alias before clearing ciphertext.
    }
    prefs().edit().clear().apply()
  }

  @Command
  fun secretGet(invoke: Invoke) {
    val args = invoke.parseArgs(KeyArgs::class.java)
    try {
      val value: String? = synchronized(vaultLock) {
        val raw = prefs().getString(args.key, null) ?: return@synchronized null
        when (val res = decryptSecret(args.key, raw)) {
          is DecryptOutcome.Ok -> res.value
          is DecryptOutcome.Corrupted -> {
            prefs().edit().remove(args.key).apply()
            null
          }
          is DecryptOutcome.KeyInvalidated -> {
            resetMasterKeyAndVaultLocked()
            null
          }
          is DecryptOutcome.TransientFailure -> throw res.error
        }
      }
      invoke.resolveObject(mapOf("value" to value))
    } catch (ex: Exception) {
      invoke.reject("AndroidKeyStore decrypt failed: ${ex.message}", ex)
    }
  }

  @Command
  fun secretSet(invoke: Invoke) {
    val args = invoke.parseArgs(SetKeyArgs::class.java)
    try {
      synchronized(vaultLock) {
        val encrypted = try {
          encryptSecret(args.key, args.value)
        } catch (ex: KeyPermanentlyInvalidatedException) {
          resetMasterKeyAndVaultLocked()
          encryptSecret(args.key, args.value)
        } catch (ex: UnrecoverableKeyException) {
          resetMasterKeyAndVaultLocked()
          encryptSecret(args.key, args.value)
        }
        prefs().edit().putString(args.key, encrypted).apply()
      }
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject("AndroidKeyStore encrypt failed: ${ex.message}", ex)
    }
  }

  @Command
  fun secretDelete(invoke: Invoke) {
    val args = invoke.parseArgs(KeyArgs::class.java)
    synchronized(vaultLock) {
      prefs().edit().remove(args.key).apply()
    }
    invoke.resolve()
  }

  @Command
  fun setSystemBarTheme(invoke: Invoke) {
    val args = invoke.parseArgs(ThemeArgs::class.java)
    activity.runOnUiThread {
      val window = activity.window
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        if (args.isDark || Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          @Suppress("DEPRECATION")
          window.navigationBarColor = Color.TRANSPARENT
        }
      }
      val controller = WindowCompat.getInsetsController(window, window.decorView)
      controller.isAppearanceLightStatusBars = !args.isDark
      controller.isAppearanceLightNavigationBars = !args.isDark
    }
    invoke.resolve()
  }

  @Command
  fun isNetworkMetered(invoke: Invoke) {
    val metered = try {
      val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      cm?.isActiveNetworkMetered ?: false
    } catch (_: Exception) {
      false
    }
    invoke.resolveObject(mapOf("metered" to metered))
  }

  @Command
  fun openNotificationSettings(invoke: Invoke) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent("android.settings.APP_NOTIFICATION_SETTINGS").apply {
          putExtra("app_package", activity.packageName)
          putExtra("app_uid", activity.applicationInfo.uid)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      activity.startActivity(intent)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject("Could not open notification settings: ${ex.message}", ex)
    }
  }

  @Command
  fun consumePendingIntents(invoke: Invoke) {
    val drained = synchronized(queueLock) {
      val items = pendingIntents.toList()
      pendingIntents.clear()
      items
    }
    invoke.resolveObject(mapOf("intents" to drained))
  }

  @Command
  fun checkBiometricAvailable(invoke: Invoke) {
    var available = false
    var enrolled = false
    try {
      val kg = activity.getSystemService(KeyguardManager::class.java)
      val deviceSecure = kg?.isDeviceSecure == true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val bm = activity.getSystemService(BiometricManager::class.java)
        val status = bm?.canAuthenticate(
          BiometricManager.Authenticators.BIOMETRIC_WEAK or
            BiometricManager.Authenticators.DEVICE_CREDENTIAL
        )
        available = status == BiometricManager.BIOMETRIC_SUCCESS ||
          status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED
        enrolled = status == BiometricManager.BIOMETRIC_SUCCESS
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val bm = activity.getSystemService(BiometricManager::class.java)
        @Suppress("DEPRECATION")
        val status = bm?.canAuthenticate()
        val bioAvailable = status == BiometricManager.BIOMETRIC_SUCCESS ||
          status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED
        available = bioAvailable || deviceSecure
        enrolled = (status == BiometricManager.BIOMETRIC_SUCCESS) || deviceSecure
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val hasFp = activity.packageManager.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)
        val fpEnrolled = if (hasFp) {
          try {
            // FingerprintManager was removed from compileSdk 36 stubs, but still exists at runtime on API 28 devices.
            @Suppress("WrongConstant")
            val fpMgr = activity.getSystemService("fingerprint")
            fpMgr?.javaClass?.getMethod("hasEnrolledFingerprints")?.invoke(fpMgr) == true
          } catch (_: Exception) {
            false
          }
        } else {
          false
        }
        // API 28 platform BiometricPrompt has no device-credential fallback, so PIN-only devices must not lock out.
        available = hasFp
        enrolled = fpEnrolled
      }
    } catch (_: Exception) {
      available = false
      enrolled = false
    }
    invoke.resolveObject(mapOf("available" to available, "enrolled" to enrolled))
  }

  @Command
  fun claimPendingAlarm(invoke: Invoke) {
    val args = invoke.parseArgs(AlarmIdArg::class.java)
    val claimed = MizeReminderReceiver.claimPendingAlarmForLiveDelivery(activity, args.id)
    invoke.resolveObject(mapOf("claimed" to claimed))
  }

  @Command
  fun authenticateBiometric(invoke: Invoke) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
      invoke.resolveObject(mapOf("authenticated" to false))
      return
    }
    val args = invoke.parseArgs(BiometricPromptArgs::class.java)
    val settled = AtomicBoolean(false)
    val resolveAuth: (Boolean) -> Unit = { authenticated ->
      if (settled.compareAndSet(false, true)) {
        invoke.resolveObject(mapOf("authenticated" to authenticated))
      }
    }
    activity.runOnUiThread {
      try {
        val builder = BiometricPrompt.Builder(activity)
          .setTitle(args.title.ifBlank { "Mize-Notion" })
          .setSubtitle(args.subtitle.ifBlank { "Xác thực để mở khóa" })

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          builder.setAllowedAuthenticators(
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
              BiometricManager.Authenticators.DEVICE_CREDENTIAL
          )
        } else if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
          @Suppress("DEPRECATION")
          builder.setDeviceCredentialAllowed(true)
        } else {
          builder.setNegativeButton("Hủy", activity.mainExecutor) { _, _ ->
            resolveAuth(false)
          }
        }

        val prompt = builder.build()
        prompt.authenticate(
          CancellationSignal(),
          activity.mainExecutor,
          object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) {
              resolveAuth(true)
            }

            override fun onAuthenticationFailed() {
              // System keeps prompt open for retry until error/cancel.
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
              resolveAuth(false)
            }
          }
        )
      } catch (ex: Exception) {
        if (settled.compareAndSet(false, true)) {
          invoke.reject("Biometric prompt failed: ${ex.message}", ex)
        }
      }
    }
  }

  @Command
  fun syncScheduledAlarms(invoke: Invoke) {
    val args = invoke.parseArgs(JsonPayloadArg::class.java)
    try {
      val root = JSONObject(args.payloadJson)
      val forceReschedule = root.optBoolean("forceReschedule", false)
      val alarmsArr = root.optJSONArray("alarms")
      val alarms = mutableListOf<MizeReminderReceiver.AlarmRecord>()
      if (alarmsArr != null) {
        for (i in 0 until alarmsArr.length()) {
          val obj = alarmsArr.optJSONObject(i) ?: continue
          val id = obj.optInt("id", 0)
          val fireAt = obj.optLong("fireAtMillis", 0L)
          val title = obj.optString("title", "")
          val body = obj.optString("body", "")
          if (id > 0 && fireAt > 0L) {
            alarms.add(MizeReminderReceiver.AlarmRecord(id, fireAt, title, body))
          }
        }
      }
      MizeReminderReceiver.syncScheduledAlarms(activity, alarms, forceReschedule)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject("Sync scheduled alarms failed: ${ex.message}", ex)
    }
  }

  @Command
  fun clearActiveNotifications(invoke: Invoke) {
    val args = invoke.parseArgs(JsonPayloadArg::class.java)
    try {
      val root = JSONObject(args.payloadJson)
      val idsArr = root.optJSONArray("ids")
      val ids = mutableListOf<Int>()
      if (idsArr != null) {
        for (i in 0 until idsArr.length()) {
          val id = idsArr.optInt(i, 0)
          if (id > 0) ids.add(id)
        }
      }
      MizeReminderReceiver.clearActiveNotifications(activity, ids)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject("Clear notifications failed: ${ex.message}", ex)
    }
  }

  @Command
  fun refreshTodayWidget(invoke: Invoke) {
    try {
      val appContext = activity.applicationContext
      val mgr = AppWidgetManager.getInstance(appContext)
      val ids = mgr.getAppWidgetIds(ComponentName(appContext, MizeTodayWidgetProvider::class.java))
      if (ids.isNotEmpty()) {
        val updateIntent = Intent(appContext, MizeTodayWidgetProvider::class.java).apply {
          action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
          putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
        }
        appContext.sendBroadcast(updateIntent)
      }
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject("Widget refresh failed: ${ex.message}", ex)
    }
  }
}
