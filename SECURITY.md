# Security Policy

## Security Architecture

**Mize-Notion** is built as a local-first desktop app with minimal external trust surface:

- **Plain local files on disk:** Notes live under `pages/<slug>_<shortId>/main.md` alongside per-page `assets/`. There is no proprietary cloud database and **zero telemetry or analytics**.
- **OS Keychain for secrets:** API keys (OpenAI-compatible providers) and GitHub sync tokens are stored in your operating system's native credential store (Windows Credential Manager, macOS Keychain, or Linux Secret Service) via [`src-tauri/src/keychain.rs`](./src-tauri/src/keychain.rs), never in plaintext inside `settings.json` or Git commits.
- **Strict WebView Content Security Policy (CSP):** Configured in [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json) to disable arbitrary inline scripts (`script-src 'self' 'wasm-unsafe-eval'`), block `<object>`/`<embed>` and framing, and disallow external `fetch`/XHR requests directly from the WebView. All AI and GitHub network requests go through Rust, and GitHub sync includes a pre-push secret scanner.
- **Transparent public builds & provenance:** Release installers are compiled directly on GitHub Actions from public source via [`.github/workflows/release.yml`](./.github/workflows/release.yml), accompanied by `SHA256SUMS.txt` and cryptographic SLSA Build Provenance attestations (`actions/attest-build-provenance`).

## Verifying Downloaded Installers

Before running a release installer downloaded from GitHub Releases, you can verify both its integrity and that it was built cleanly by this repository's official workflow:

```bash
# 1. Verify SLSA Build Provenance with GitHub CLI
gh attestation verify <installer-file> --repo htthong/mize-notion

# 2. Verify SHA-256 checksum (Linux / macOS)
sha256sum -c SHA256SUMS.txt --ignore-missing
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

On Windows PowerShell:

```powershell
Get-FileHash <installer-file> -Algorithm SHA256
```

## Reporting a Vulnerability

If you discover a security vulnerability in Mize-Notion, please **do not** open a public GitHub issue with exploit details.

1. Preferred: Use GitHub **Private Vulnerability Reporting** in the repository's **Security → Advisories → Report a vulnerability** tab.
2. Fallback: Email `huynhthanhthong@gmail.com` with steps to reproduce and affected version/platform details.

Please allow reasonable time for investigation and a fix before public disclosure.
