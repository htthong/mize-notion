#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_PERMISSIONS = [
  { name: "android.permission.ACCESS_NETWORK_STATE" },
  { name: "android.permission.SCHEDULE_EXACT_ALARM" },
  { name: "android.permission.POST_NOTIFICATIONS" },
  { name: "android.permission.USE_BIOMETRIC" },
  { name: "android.permission.USE_FINGERPRINT", attrs: 'android:maxSdkVersion="28"' },
  { name: "android.permission.RECEIVE_BOOT_COMPLETED" },
];

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

function maskXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " "));
}

function replaceFirstUncommented(xml, regex, buildReplacement) {
  const flags = regex.flags.includes("d") ? regex.flags : `${regex.flags}d`;
  const match = new RegExp(regex.source, flags).exec(maskXmlComments(xml));
  if (!match || !match.indices) return xml;
  const [fullStart, fullEnd] = match.indices[0];
  const captures = match.indices
    .slice(1)
    .map((pair) => (pair ? xml.slice(pair[0], pair[1]) : ""));
  const replacement = buildReplacement(xml.slice(fullStart, fullEnd), ...captures);
  return `${xml.slice(0, fullStart)}${replacement}${xml.slice(fullEnd)}`;
}

function copyDirRecursive(srcDir, dstDir) {
  const copied = [];
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Overlay source directory does not exist: ${srcDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copied.push(...copyDirRecursive(srcPath, dstPath));
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      copied.push(dstPath);
    }
  }
  return copied;
}

function upsertXmlAttribute(openTag, attrName, attrValue) {
  const attrRegex = new RegExp(
    `${attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(?:"[^"]*"|'[^']*')`
  );
  if (attrRegex.test(openTag)) {
    return openTag.replace(attrRegex, `${attrName}="${attrValue}"`);
  }
  return openTag.replace(/\s*(\/?>)$/, ` ${attrName}="${attrValue}"$1`);
}

export function patchAndroidManifest(rawXml) {
  let xml = rawXml.replace(/\r\n/g, "\n");
  const cleanForChecks = () => stripXmlComments(xml);

  // 1. Permissions (insert right before <application if missing)
  const xmlNoComments = cleanForChecks();
  const missingPerms = REQUIRED_PERMISSIONS.filter(
    ({ name }) =>
      !new RegExp(`android:name\\s*=\\s*(?:"${name.replace(/\./g, "\\.")}"|'${name.replace(/\./g, "\\.")}')`).test(
        xmlNoComments
      )
  );
  if (missingPerms.length > 0) {
    if (!/<application\b/.test(xmlNoComments)) {
      throw new Error("AndroidManifest.xml missing <application> tag");
    }
    xml = replaceFirstUncommented(
      xml,
      /^([ \t]*)(<application\b)/m,
      (_, indent, tag) => {
        const indentedBlock = missingPerms
          .map(
            ({ name, attrs }) =>
              `${indent}<uses-permission android:name="${name}"${attrs ? ` ${attrs}` : ""} />`
          )
          .join("\n");
        return `${indentedBlock}\n\n${indent}${tag}`;
      }
    );
  }

  // 2. Disable cloud backup & D2D transfer so Keystore-encrypted prefs stay device-bound
  xml = replaceFirstUncommented(xml, /<application\b[^>]*>/, (tag) => {
    const withoutBackup = upsertXmlAttribute(tag, "android:allowBackup", "false");
    return upsertXmlAttribute(withoutBackup, "android:dataExtractionRules", "@xml/data_extraction_rules");
  });

  // 3. Configure MainActivity attributes + intent filters + shortcuts meta-data
  const mainActivityRegex =
    /(<activity\b[^>]*\bandroid:name\s*=\s*(?:"(?:\.MainActivity|com\.mize\.notion\.MainActivity)"|'(?:\.MainActivity|com\.mize\.notion\.MainActivity)')[^>]*>)([\s\S]*?)(<\/activity>)/;
  if (!mainActivityRegex.test(cleanForChecks())) {
    throw new Error("AndroidManifest.xml missing MainActivity <activity> element");
  }
  xml = replaceFirstUncommented(xml, mainActivityRegex, (_, openTag, inner, closeTag) => {
    let nextOpen = upsertXmlAttribute(openTag, "android:windowSoftInputMode", "adjustResize");
    nextOpen = upsertXmlAttribute(nextOpen, "android:launchMode", "singleTask");

    let nextInner = inner;
    const innerNoComments = stripXmlComments(nextInner);
    if (!/["']android\.intent\.action\.SEND["']/.test(innerNoComments)) {
      nextInner +=
        `\n            <intent-filter>` +
        `\n                <action android:name="android.intent.action.SEND" />` +
        `\n                <category android:name="android.intent.category.DEFAULT" />` +
        `\n                <data android:mimeType="text/plain" />` +
        `\n                <data android:mimeType="image/*" />` +
        `\n                <data android:mimeType="application/pdf" />` +
        `\n            </intent-filter>`;
    }
    if (!/["']android\.intent\.action\.SEND_MULTIPLE["']/.test(innerNoComments)) {
      nextInner +=
        `\n            <intent-filter>` +
        `\n                <action android:name="android.intent.action.SEND_MULTIPLE" />` +
        `\n                <category android:name="android.intent.category.DEFAULT" />` +
        `\n                <data android:mimeType="image/*" />` +
        `\n            </intent-filter>`;
    }
    if (!/["']android\.app\.shortcuts["']/.test(innerNoComments)) {
      nextInner +=
        `\n            <meta-data` +
        `\n                android:name="android.app.shortcuts"` +
        `\n                android:resource="@xml/shortcuts" />`;
    }
    if (!nextInner.endsWith("\n        ") && !nextInner.endsWith("\n")) {
      nextInner += "\n        ";
    } else if (nextInner.endsWith("\n")) {
      nextInner += "        ";
    }
    return `${nextOpen}${nextInner}${closeTag}`;
  });

  // 4. Register MizeTodayWidgetProvider & MizeReminderReceiver inside <application>
  if (!/["'](?:\.MizeTodayWidgetProvider|com\.mize\.notion\.MizeTodayWidgetProvider)["']/.test(cleanForChecks())) {
    const widgetBlock = [
      `        <receiver`,
      `            android:name=".MizeTodayWidgetProvider"`,
      `            android:exported="true">`,
      `            <intent-filter>`,
      `                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />`,
      `            </intent-filter>`,
      `            <meta-data`,
      `                android:name="android.appwidget.provider"`,
      `                android:resource="@xml/mize_today_widget_info" />`,
      `        </receiver>`,
    ].join("\n");
    if (!/<\/application>/.test(cleanForChecks())) {
      throw new Error("AndroidManifest.xml missing </application> tag");
    }
    xml = replaceFirstUncommented(
      xml,
      /((?:\n[ \t]*)?<\/application>)/,
      (closing) => `\n${widgetBlock}${closing.startsWith("\n") ? "" : "\n"}${closing}`
    );
  }

  if (!/["'](?:\.MizeReminderReceiver|com\.mize\.notion\.MizeReminderReceiver)["']/.test(cleanForChecks())) {
    const alarmReceiverBlock = [
      `        <receiver`,
      `            android:name=".MizeReminderReceiver"`,
      `            android:exported="false">`,
      `            <intent-filter>`,
      `                <action android:name="android.intent.action.BOOT_COMPLETED" />`,
      `                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />`,
      `                <action android:name="android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" />`,
      `            </intent-filter>`,
      `        </receiver>`,
    ].join("\n");
    if (!/<\/application>/.test(cleanForChecks())) {
      throw new Error("AndroidManifest.xml missing </application> tag");
    }
    xml = replaceFirstUncommented(
      xml,
      /((?:\n[ \t]*)?<\/application>)/,
      (closing) => `\n${alarmReceiverBlock}${closing.startsWith("\n") ? "" : "\n"}${closing}`
    );
  }

  return xml.endsWith("\n") ? xml : `${xml}\n`;
}

export function applyAndroidOverlay(androidGenDir, overlayDir) {
  const appMainDir = path.join(androidGenDir, "app", "src", "main");
  const overlayMainDir = path.join(overlayDir, "src", "main");
  if (!fs.existsSync(appMainDir)) {
    throw new Error(`Generated Android app/src/main directory not found: ${appMainDir}`);
  }
  const copied = copyDirRecursive(overlayMainDir, appMainDir);

  const manifestPath = path.join(appMainDir, "AndroidManifest.xml");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`AndroidManifest.xml not found at: ${manifestPath}`);
  }
  const before = fs.readFileSync(manifestPath, "utf8");
  const after = patchAndroidManifest(before);
  if (after !== before) {
    fs.writeFileSync(manifestPath, after, "utf8");
  }
  return { copiedCount: copied.length, manifestPath };
}

function isCliEntry() {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();
}

if (isCliEntry()) {
  const rootDir = process.cwd();
  const androidGenDir = path.join(rootDir, "src-tauri", "gen", "android");
  const overlayDir = path.join(rootDir, "src-tauri", "android-overlay");
  const res = applyAndroidOverlay(androidGenDir, overlayDir);
  process.stdout.write(
    `Applied Mize Android overlay (${res.copiedCount} files) and patched ${path.relative(rootDir, res.manifestPath)}\n`
  );
}
