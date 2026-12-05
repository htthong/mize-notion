import type { SecretFinding } from "@/src/client/MizeClient";
import { isTextRelPath } from "./gitSha";

interface SecretRule {
  kind: string;
  regex: RegExp;
  valueGroup: number;
  isPem: boolean;
}

const SECRET_RULES: SecretRule[] = [
  { kind: "Anthropic API Key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, valueGroup: 0, isPem: false },
  { kind: "OpenRouter API Key", regex: /\bsk-or-v1-[0-9a-fA-F]{40,}\b/g, valueGroup: 0, isPem: false },
  { kind: "Stripe Secret Key", regex: /\b[rs]k_(?:live|test)_[0-9A-Za-z]{20,}\b/g, valueGroup: 0, isPem: false },
  {
    kind: "OpenAI API Key",
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    valueGroup: 0,
    isPem: false,
  },
  { kind: "GitHub Fine-grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, valueGroup: 0, isPem: false },
  { kind: "GitHub Token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, valueGroup: 0, isPem: false },
  { kind: "Google / Gemini API Key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, valueGroup: 0, isPem: false },
  { kind: "AWS Access Key ID", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, valueGroup: 0, isPem: false },
  { kind: "Slack Token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, valueGroup: 0, isPem: false },
  { kind: "HuggingFace Token", regex: /\bhf_[A-Za-z0-9]{25,}\b/g, valueGroup: 0, isPem: false },
  { kind: "Groq API Key", regex: /\bgsk_[A-Za-z0-9]{25,}\b/g, valueGroup: 0, isPem: false },
  {
    kind: "Private Key (PEM)",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    valueGroup: 0,
    isPem: true,
  },
  {
    kind: "API Key / Secret",
    regex:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token)\s*[:=]\s*["']?([A-Za-z0-9_\-.]{20,})["']?/gi,
    valueGroup: 1,
    isPem: false,
  },
];

function maskSecret(raw: string, isPem: boolean): string {
  if (isPem) return "-----BEGIN … PRIVATE KEY-----";
  if (raw.length <= 10) return "••••";
  return `${raw.slice(0, 6)}…${raw.slice(-4)}`;
}

export function scanBytesForSecrets(
  relPath: string,
  bytes: Uint8Array,
  pageId?: string,
  title?: string
): SecretFinding[] {
  if (!isTextRelPath(relPath)) return [];
  const text = new TextDecoder().decode(bytes);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(lineText)) !== null) {
        const val = match[rule.valueGroup] ?? match[0];
        if (!val) continue;
        const dedup = `${i + 1}:${rule.kind}:${val}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        findings.push({
          ...(pageId ? { pageId } : {}),
          path: relPath,
          title: title || relPath,
          kind: rule.kind,
          maskedMatch: maskSecret(val, rule.isPem),
          line: i + 1,
        });
      }
    }
  }
  return findings;
}
