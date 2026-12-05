import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyAndroidOverlay, patchAndroidManifest } from "../scripts/apply-android-overlay.mjs";

const SAMPLE_TAURI_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name">
        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:label="@string/main_activity_title"
            android:configChanges="orientation|keyboardHidden|keyboard|screenSize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

describe("apply-android-overlay", () => {
  it("patches AndroidManifest.xml cleanly and stays idempotent across repeated runs", () => {
    const first = patchAndroidManifest(SAMPLE_TAURI_MANIFEST);
    expect(first).toContain('android.permission.ACCESS_NETWORK_STATE');
    expect(first).toContain('android.permission.SCHEDULE_EXACT_ALARM');
    expect(first).toContain('android.permission.POST_NOTIFICATIONS');
    expect(first).toContain('android.permission.USE_BIOMETRIC');
    expect(first).toContain('android.permission.USE_FINGERPRINT" android:maxSdkVersion="28"');
    expect(first).toContain('android.permission.RECEIVE_BOOT_COMPLETED');
    expect(first).toContain('android:allowBackup="false"');
    expect(first).not.toContain('android:allowBackup="true"');
    expect(first).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(first).toContain('android:windowSoftInputMode="adjustResize"');
    expect(first).toContain('android:launchMode="singleTask"');
    expect(first).toContain('android.intent.action.SEND');
    expect(first).toContain('android.intent.action.SEND_MULTIPLE');
    expect(first).toContain('android:name="android.app.shortcuts"');
    expect(first).toContain('android:name=".MizeTodayWidgetProvider"');
    expect(first).toContain('android:name=".MizeReminderReceiver"');

    const second = patchAndroidManifest(first);
    expect(second).toBe(first);
  });

  it("ignores commented declarations and preserves single-quoted attributes", () => {
    const singleQuotedWithComment = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android='http://schemas.android.com/apk/res/android'>
    <!-- <uses-permission android:name="android.permission.USE_BIOMETRIC" /> -->
    <!-- <application android:allowBackup='true'><activity android:name='.MainActivity'></activity></application> -->
    <application android:allowBackup='true'>
        <activity android:name='.MainActivity' android:exported='true'>
            <!-- <action android:name="android.intent.action.SEND" /> -->
        </activity>
    </application>
</manifest>
`;
    const patched = patchAndroidManifest(singleQuotedWithComment);
    expect(patched).toContain(
      "<!-- <application android:allowBackup='true'><activity android:name='.MainActivity'></activity></application> -->"
    );
    expect(patched).toContain('<uses-permission android:name="android.permission.USE_BIOMETRIC" />');
    expect(patched).toContain('android:allowBackup="false"');
    expect(patched).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(patched).toContain('android:launchMode="singleTask"');
    expect(patched).toContain('<action android:name="android.intent.action.SEND" />');
    expect(patched).toContain('android:name=".MizeTodayWidgetProvider"');
    expect(patchAndroidManifest(patched)).toBe(patched);
  });

  it("copies all overlay Kotlin and XML assets into generated Android project", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mize-overlay-test-"));
    try {
      const genDir = path.join(tmpRoot, "gen", "android");
      const appMain = path.join(genDir, "app", "src", "main");
      fs.mkdirSync(appMain, { recursive: true });
      fs.writeFileSync(path.join(appMain, "AndroidManifest.xml"), SAMPLE_TAURI_MANIFEST, "utf8");

      const overlayDir = path.resolve(process.cwd(), "src-tauri", "android-overlay");
      const res1 = applyAndroidOverlay(genDir, overlayDir);
      expect(res1.copiedCount).toBeGreaterThanOrEqual(14);

      const ktPlugin = fs.readFileSync(
        path.join(appMain, "java", "com", "mize", "notion", "MizeAndroidPlugin.kt"),
        "utf8"
      );
      expect(ktPlugin).toContain("AndroidKeyStore");
      expect(ktPlugin).toContain("MizeTodayWidgetProvider");
      expect(ktPlugin).toContain("MizeReminderReceiver");
      expect(ktPlugin).toContain("isAppearanceLightStatusBars");
      expect(ktPlugin).toContain("isActiveNetworkMetered");
      expect(ktPlugin).toContain("BiometricPrompt");
      expect(ktPlugin).toContain("OnBackPressedCallback");
      expect(ktPlugin).not.toContain("android.hardware.fingerprint.FingerprintManager");
      expect(ktPlugin).not.toContain("handleIncomingIntent(activity, activity.intent)");

      const ktReceiver = fs.readFileSync(
        path.join(appMain, "java", "com", "mize", "notion", "MizeReminderReceiver.kt"),
        "utf8"
      );
      expect(ktReceiver).toContain("ACTION_BOOT_COMPLETED");
      expect(ktReceiver).toContain("AlarmManager");
      expect(ktReceiver).toContain("R.drawable.ic_stat_mize");
      expect(ktReceiver).toContain(".commit()");
      expect(ktReceiver).toContain("catch (_: SecurityException)");

      const ktActivity = fs.readFileSync(
        path.join(appMain, "java", "com", "mize", "notion", "MainActivity.kt"),
        "utf8"
      );
      expect(ktActivity).toContain("WindowCompat.setDecorFitsSystemWindows");
      expect(ktActivity).toContain("onNewIntent");
      expect(ktActivity).toContain("if (savedInstanceState == null)");

      const xmlShortcuts = fs.readFileSync(
        path.join(appMain, "res", "xml", "shortcuts.xml"),
        "utf8"
      );
      expect(xmlShortcuts).toContain("SHORTCUT_QUICK_NOTE");
      const xmlWidget = fs.readFileSync(
        path.join(appMain, "res", "xml", "mize_today_widget_info.xml"),
        "utf8"
      );
      expect(xmlWidget).toContain("appwidget-provider");

      const xmlKeep = fs.readFileSync(
        path.join(appMain, "res", "raw", "mize_keep.xml"),
        "utf8"
      );
      expect(xmlKeep).toContain("@drawable/ic_stat_mize");

      const xmlExtraction = fs.readFileSync(
        path.join(appMain, "res", "xml", "data_extraction_rules.xml"),
        "utf8"
      );
      expect(xmlExtraction).toContain("mize_secure_vault.xml");
      expect(xmlExtraction).toContain("mize_reminder_alarms_v1.xml");

      const manifestAfter1 = fs.readFileSync(path.join(appMain, "AndroidManifest.xml"), "utf8");
      const res2 = applyAndroidOverlay(genDir, overlayDir);
      expect(res2.copiedCount).toBe(res1.copiedCount);
      const manifestAfter2 = fs.readFileSync(path.join(appMain, "AndroidManifest.xml"), "utf8");
      expect(manifestAfter2).toBe(manifestAfter1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("throws descriptive errors when AndroidManifest is missing application or MainActivity", () => {
    expect(() =>
      patchAndroidManifest('<?xml version="1.0"?><manifest></manifest>')
    ).toThrow("<application>");
    expect(() =>
      patchAndroidManifest(
        '<?xml version="1.0"?><manifest><application></application></manifest>'
      )
    ).toThrow("MainActivity");
  });
});
