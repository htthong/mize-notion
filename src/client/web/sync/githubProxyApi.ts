import type {
  GithubRepoSummary,
  GithubVerifyResult,
  PageVersionEntry,
} from "@/src/client/MizeClient";
import { DEFAULT_GITIGNORE } from "../domain/gitSha";

export type AuthFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface GitTreeItem {
  path: string;
  mode: string;
  type: "blob" | "tree" | string;
  sha: string;
  size?: number;
}

export interface TreeUpdateSpec {
  path: string;
  mode: "100644";
  type: "blob";
  sha: string | null;
}

export interface GithubProxyApi {
  listAccessibleRepos(defaultRepo?: string): Promise<GithubRepoSummary[]>;
  verifyRepo(repoFullName: string, branch: string): Promise<GithubVerifyResult>;
  getRefSha(repoFullName: string, branch: string): Promise<string | null>;
  getCommitTreeSha(repoFullName: string, commitSha: string): Promise<string>;
  getTreeRecursive(repoFullName: string, treeSha: string): Promise<{ items: GitTreeItem[]; truncated: boolean }>;
  getBlobBytes(repoFullName: string, sha: string): Promise<Uint8Array>;
  createBlob(repoFullName: string, bytes: Uint8Array): Promise<string>;
  createTree(repoFullName: string, baseTreeSha: string, updates: TreeUpdateSpec[]): Promise<string>;
  createCommit(
    repoFullName: string,
    message: string,
    treeSha: string,
    parentSha: string
  ): Promise<string>;
  updateRef(repoFullName: string, branch: string, commitSha: string): Promise<{ ok: boolean; status: number }>;
  bootstrapEmptyRepo(repoFullName: string, branch: string): Promise<string>;
  listPathCommits(
    repoFullName: string,
    branch: string,
    path: string,
    limit?: number
  ): Promise<PageVersionEntry[]>;
  getFileAtCommit(repoFullName: string, path: string, commitSha: string): Promise<string>;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const chars: string[] = [];
    for (let j = i; j < end; j += 1) chars.push(String.fromCharCode(bytes[j]));
    binary += chars.join("");
  }
  return btoa(binary);
}

function base64ToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function splitRepo(fullName: string): [string, string] {
  const parts = fullName.trim().split("/").filter(Boolean);
  if (parts.length !== 2) throw new Error(`Tên repo không hợp lệ: ${fullName}`);
  return [parts[0], parts[1]];
}

function repoBase(fullName: string): string {
  const [owner, repo] = splitRepo(fullName);
  return `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const j = (await res.json()) as { message?: string; error?: string };
    return j.message || j.error || `${fallback} (HTTP ${res.status})`;
  } catch {
    return `${fallback} (HTTP ${res.status})`;
  }
}

export function createGithubProxyApi(fetchAuth: AuthFetchFn): GithubProxyApi {
  return {
    async listAccessibleRepos(defaultRepo?: string): Promise<GithubRepoSummary[]> {
      const seen = new Map<string, GithubRepoSummary>();
      const instRes = await fetchAuth("/api/github/user/installations?per_page=100");
      if (instRes.ok) {
        const instData = (await instRes.json()) as {
          installations?: Array<{ id: number }>;
        };
        for (const inst of instData.installations ?? []) {
          const reposRes = await fetchAuth(
            `/api/github/user/installations/${inst.id}/repositories?per_page=100`
          );
          if (!reposRes.ok) continue;
          const reposData = (await reposRes.json()) as {
            repositories?: Array<{
              full_name: string;
              private: boolean;
              default_branch: string;
              permissions?: { push?: boolean };
            }>;
          };
          for (const r of reposData.repositories ?? []) {
            seen.set(r.full_name, {
              fullName: r.full_name,
              private: Boolean(r.private),
              defaultBranch: r.default_branch || "main",
              permissionsPush: r.permissions?.push !== false,
            });
          }
        }
      }
      if (defaultRepo && !seen.has(defaultRepo)) {
        try {
          const verified = await this.verifyRepo(defaultRepo, "main");
          if (verified.ok) {
            seen.set(verified.fullName, {
              fullName: verified.fullName,
              private: verified.private,
              defaultBranch: verified.defaultBranch,
              permissionsPush: true,
            });
          }
        } catch {
          // Ignore fallback verify failure if repo isn't accessible yet.
        }
      }
      return Array.from(seen.values()).sort((a, b) => a.fullName.localeCompare(b.fullName));
    },

    async verifyRepo(repoFullName: string, branch: string): Promise<GithubVerifyResult> {
      const base = repoBase(repoFullName);
      const res = await fetchAuth(base);
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, "Không truy cập được repository"));
      }
      const data = (await res.json()) as {
        full_name: string;
        private: boolean;
        default_branch: string;
        size?: number;
      };
      const targetBranch = branch.trim() || data.default_branch || "main";
      const refSha = await this.getRefSha(data.full_name, targetBranch);
      return {
        ok: true,
        fullName: data.full_name,
        private: Boolean(data.private),
        defaultBranch: data.default_branch || "main",
        branchExists: Boolean(refSha),
        isEmpty: !refSha && (data.size ?? 0) === 0,
      };
    },

    async getRefSha(repoFullName: string, branch: string): Promise<string | null> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/ref/heads/${encodeURIComponent(branch)}`);
      if (res.status === 404 || res.status === 409) return null;
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không đọc được nhánh Git"));
      const data = (await res.json()) as { object?: { sha?: string } };
      return data.object?.sha ?? null;
    },

    async getCommitTreeSha(repoFullName: string, commitSha: string): Promise<string> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/commits/${encodeURIComponent(commitSha)}`);
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không đọc được commit"));
      const data = (await res.json()) as { tree?: { sha?: string } };
      if (!data.tree?.sha) throw new Error("Commit không có tree SHA");
      return data.tree.sha;
    },

    async getTreeRecursive(repoFullName: string, treeSha: string) {
      const res = await fetchAuth(
        `${repoBase(repoFullName)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`
      );
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không đọc được cây tệp Git"));
      const data = (await res.json()) as { tree?: GitTreeItem[]; truncated?: boolean };
      return { items: data.tree ?? [], truncated: Boolean(data.truncated) };
    },

    async getBlobBytes(repoFullName: string, sha: string): Promise<Uint8Array> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/blobs/${encodeURIComponent(sha)}`);
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không tải được blob từ GitHub"));
      const data = (await res.json()) as { content?: string; encoding?: string };
      if (data.encoding === "base64" && typeof data.content === "string") {
        return base64ToBytes(data.content);
      }
      return new TextEncoder().encode(data.content ?? "");
    },

    async createBlob(repoFullName: string, bytes: Uint8Array): Promise<string> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/blobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: bytesToBase64(bytes), encoding: "base64" }),
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không tạo được Git blob"));
      const data = (await res.json()) as { sha?: string };
      if (!data.sha) throw new Error("GitHub không trả về blob SHA");
      return data.sha;
    },

    async createTree(repoFullName: string, baseTreeSha: string, updates: TreeUpdateSpec[]): Promise<string> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/trees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_tree: baseTreeSha, tree: updates }),
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không tạo được Git tree"));
      const data = (await res.json()) as { sha?: string };
      if (!data.sha) throw new Error("GitHub không trả về tree SHA");
      return data.sha;
    },

    async createCommit(repoFullName: string, message: string, treeSha: string, parentSha: string) {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/commits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, tree: treeSha, parents: [parentSha] }),
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không tạo được Git commit"));
      const data = (await res.json()) as { sha?: string };
      if (!data.sha) throw new Error("GitHub không trả về commit SHA");
      return data.sha;
    },

    async updateRef(repoFullName: string, branch: string, commitSha: string) {
      const res = await fetchAuth(`${repoBase(repoFullName)}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha: commitSha, force: false }),
      });
      return { ok: res.ok, status: res.status };
    },

    async bootstrapEmptyRepo(repoFullName: string, branch: string): Promise<string> {
      const res = await fetchAuth(`${repoBase(repoFullName)}/contents/.gitignore`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "chore: initialize Mize-Notion workspace",
          content: bytesToBase64(DEFAULT_GITIGNORE),
          branch,
        }),
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không khởi tạo được repo trống"));
      const data = (await res.json()) as { commit?: { sha?: string } };
      if (!data.commit?.sha) throw new Error("Không lấy được commit khởi tạo");
      return data.commit.sha;
    },

    async listPathCommits(repoFullName: string, branch: string, path: string, limit = 25) {
      const qs = new URLSearchParams({ sha: branch, path, per_page: String(limit) });
      const res = await fetchAuth(`${repoBase(repoFullName)}/commits?${qs.toString()}`);
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không tải được lịch sử phiên bản"));
      const rows = (await res.json()) as Array<{
        sha: string;
        html_url?: string;
        commit?: {
          message?: string;
          author?: { name?: string; date?: string };
        };
      }>;
      return rows.map((r) => ({
        commitSha: r.sha,
        shortSha: r.sha.slice(0, 7),
        message: (r.commit?.message ?? "").split("\n")[0] || "Cập nhật",
        authorName: r.commit?.author?.name ?? "Unknown",
        committedAt: r.commit?.author?.date ?? "",
        ...(r.html_url ? { htmlUrl: r.html_url } : {}),
      }));
    },

    async getFileAtCommit(repoFullName: string, path: string, commitSha: string): Promise<string> {
      const encoded = path
        .split("/")
        .map((s) => encodeURIComponent(s))
        .join("/");
      const res = await fetchAuth(
        `${repoBase(repoFullName)}/contents/${encoded}?ref=${encodeURIComponent(commitSha)}`,
        { headers: { Accept: "application/vnd.github.raw+json" } }
      );
      if (!res.ok) throw new Error(await readErrorMessage(res, "Không đọc được nội dung phiên bản cũ"));
      return res.text();
    },
  };
}
