# Lộ trình tăng độ tin cậy khi phát hành (Release Trust Checklist)

Tài liệu này tổng hợp những phần đã tự động hóa sẵn trong mã nguồn/CI và danh sách các đăng ký **miễn phí (\$0)** cần chủ dự án xác minh danh tính trực tiếp trên từng nền tảng để hệ điều hành tin cậy hoàn toàn bộ cài đặt.

---

## 1. Những gì đã bật sẵn trong repo (\$0)

- **WebView CSP chặt chẽ** trong [`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json): tắt inline `<script>` ở bản production (`public/theme-init.js` tách file riêng), khóa `connect-src` không cho frontend tự gửi request ra ngoài, giữ `'wasm-unsafe-eval'` cho `pdfjs-dist`, và bật `hardenedRuntime: true` cho macOS.
- **Metadata gói cài đầy đủ** trong [`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json): `publisher`, `homepage`, `copyright`, `license`, `category`, `shortDescription`, `longDescription`.
- **SHA-256 & SLSA Build Provenance** trong [`.github/workflows/release.yml`](../.github/workflows/release.yml): mỗi lần release tự sinh `SHA256SUMS.txt` cho cả Windows, Linux, macOS và Android, gắn chữ ký chứng thực `actions/attest-build-provenance@v2`, và chèn hướng dẫn kiểm tra vào Release Notes qua [`scripts/release-version.mjs`](../scripts/release-version.mjs).
- **Android Signed Release APK (`$0`):** job `build-android` trong [`.github/workflows/release.yml`](../.github/workflows/release.yml) đồng bộ `versionName`/`versionCode`, chạy `zipalign` + `apksigner` bằng upload keystore cá nhân lưu trong GitHub Secrets và đính kèm `Mize-Notion_<version>_android-arm64.apk` trực tiếp lên Draft Release.
- **Least-privilege permissions & Dependabot**: giới hạn `permissions` tối thiểu trong CI/Release workflows và bật [`.github/dependabot.yml`](../.github/dependabot.yml) cho `npm`, `cargo`, và `github-actions`.
- **Chính sách bảo mật công khai**: [`SECURITY.md`](../SECURITY.md).

---

## 2. Đăng ký miễn phí cần thao tác tay (\$0)

### Windows (\$0 — xóa cảnh báo SmartScreen)

1. **SignPath Foundation (Khuyên dùng cho GitHub Releases):**
   - Dự án dùng **MIT License** và repo công khai nên đủ điều kiện xin ký số miễn phí tại <https://signpath.org/apply.html>.
   - Sau khi được duyệt, tích hợp action `SignPath/github-action-submit-signing-request` vào [`.github/workflows/release.yml`](../.github/workflows/release.yml) để ký `.exe`/`.msi` bằng HSM của SignPath Foundation.
2. **Microsoft Store (Gói MSIX do Microsoft tự ký):**
   - Đăng ký tài khoản cá nhân **miễn phí (\$0)** qua cổng chính thức <https://storedeveloper.microsoft.com> (xác minh bằng giấy tờ tùy thân + selfie; tránh đi qua link Partner Center cũ có thể vẫn hiện phí cũ).
   - Ứng dụng phát hành qua Store được Microsoft ký trực tiếp bằng chứng chỉ Microsoft → **không hiện cảnh báo SmartScreen**.
3. **Winget (`microsoft/winget-pkgs`):**
   - Sau khi có bản release ổn định kèm `SHA256SUMS.txt`, gửi PR manifest lên `microsoft/winget-pkgs` để người dùng cài qua `winget install`.

### Linux (\$0 — dấu tick Verified trên Flathub)

1. **Flathub (Flatpak):**
   - Chuẩn bị manifest Flatpak dùng App ID theo chuẩn reverse-DNS: `io.github.htthong.MizeNotion`.
   - Nộp app lên [Flathub](https://flathub.org/) và xác minh quyền sở hữu GitHub repo `htthong/mize-notion` để nhận huy hiệu **Verified**.

### Android (\$0 — Ký APK bằng Upload Keystore cá nhân)

1. Tạo một PKCS12 keystore cá nhân miễn phí bằng `keytool` (JDK 17+):
   ```bash
   keytool -genkey -v -keystore mize-release.keystore -alias mize -keyalg RSA -keysize 2048 -validity 10000
   base64 -w 0 mize-release.keystore
   ```
2. Lưu keystore an toàn ngoài repo (tuyệt đối không commit) và nạp 4 GitHub Secrets cho `build-android`:
   - `ANDROID_KEYSTORE_BASE64`
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS`
   - `ANDROID_KEY_PASSWORD`
3. Khi 4 secret đã cấu hình, release trên `production` tự xuất bản `Mize-Notion_<version>_android-arm64.apk` đã ký V2/V3 kèm `SHA256SUMS.txt` và SLSA attestation (`apksigner verify --verbose`). Nếu chưa cấu hình secret, release Desktop vẫn chạy bình thường.

### GitHub Repository Security (\$0)

Trong **Settings → Code security** của repo công khai trên GitHub, bật các mục miễn phí sau:
- **Private vulnerability reporting** (khớp với hướng dẫn trong [`SECURITY.md`](../SECURITY.md)).
- **Dependabot alerts** & **Dependabot security updates**.
- **Secret scanning** & **Push protection**.

---

## 3. Tùy chọn trả phí sau này: macOS Gatekeeper (\$99/năm)

Trên macOS, Gatekeeper chỉ bỏ cảnh báo hoàn toàn khi app được ký **Developer ID Application** và **Notarization** qua **Apple Developer Program** (\$99/năm). Khi sẵn sàng, `tauri-apps/tauri-action` trong [`.github/workflows/release.yml`](../.github/workflows/release.yml) đã hỗ trợ sẵn chỉ bằng cách thêm các GitHub Secrets sau:

- `APPLE_CERTIFICATE` (file `.p12` encode base64)
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY` (vd: `Developer ID Application: <Tên> (<TEAM_ID>)`)
- `APPLE_API_KEY` (App Store Connect API Key ID)
- `APPLE_API_ISSUER` (Issuer UUID)
- `APPLE_API_KEY_PATH` hoặc nội dung key theo tài liệu của `tauri-apps/tauri-action`
