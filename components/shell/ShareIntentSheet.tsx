"use client";

import { useEffect, useState } from "react";
import { FilePlus2, Inbox, Sparkles } from "lucide-react";
import { prepareChatFileBundle } from "@/lib/ai/client-files";
import { editorRemote } from "@/lib/editor/editorRemote";
import { isMediaExtAllowed, mediaContentType, mediaExtOf } from "@/lib/media/shared";
import { BACK_PRIORITY } from "@/lib/mobile/backStack";
import {
  isSupportedImageMime,
  normalizeCameraFilename,
} from "@/lib/mobile/imageCompress";
import { getMizeClient, type SharedFileEntry } from "@/src/client";
import { useAiCapture } from "@/store/useAiCapture";
import { useMobileIntent } from "@/store/useMobileIntent";
import { usePages } from "@/store/usePages";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { MobileActionSheet, type MobileActionItem } from "../ui/MobileActionSheet";
import type { MobileTab } from "./shellLifecycle";

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const chars: string[] = [];
    for (let j = i; j < end; j++) {
      chars.push(String.fromCharCode(bytes[j]));
    }
    binary += chars.join("");
  }
  return btoa(binary);
}

async function readSharedAsFiles(entries: SharedFileEntry[]): Promise<File[]> {
  const client = getMizeClient();
  if (!client.readSharedFileBytes) {
    throw new Error("Thiết bị không hỗ trợ đọc tệp chia sẻ.");
  }
  const files: File[] = [];
  const failedNames: string[] = [];
  for (const entry of entries) {
    try {
      const bytes = await client.readSharedFileBytes(entry.path);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const mime = entry.mimeType || mediaContentType(mediaExtOf(entry.name));
      files.push(new File([copy.buffer], entry.name, { type: mime }));
    } catch (err) {
      console.error("[ShareIntentSheet] Failed reading shared file:", entry.name, err);
      failedNames.push(entry.name);
    }
  }
  if (files.length === 0 || failedNames.length > 0) {
    throw new Error(
      failedNames.length > 0
        ? `Không đọc được tệp chia sẻ: ${failedNames.join(", ")}`
        : "Không đọc được nội dung tệp được chia sẻ."
    );
  }
  return files;
}

export function ShareIntentSheet({
  onSelectPage,
  onSetMobileTab,
  onRefreshPages,
}: {
  onSelectPage: (id: string) => void;
  onSetMobileTab: (tab: MobileTab) => void;
  onRefreshPages: () => Promise<void>;
}) {
  const pendingShare = useMobileIntent((s) => s.pendingShare);
  const clearPendingShare = useMobileIntent((s) => s.clearPendingShare);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [pendingShare]);

  if (!pendingShare) return null;

  const summary =
    pendingShare.kind === "text"
      ? pendingShare.subject?.trim() || pendingShare.text.trim().slice(0, 80)
      : `${pendingShare.files.length} tệp được chia sẻ (${pendingShare.files.map((f) => f.name).join(", ")})`;

  const saveIntoPage = async (targetMode: "inbox" | "new") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const client = getMizeClient();
      const sharedFiles =
        pendingShare.kind === "files" ? await readSharedAsFiles(pendingShare.files) : null;

      let targetId: string;
      if (targetMode === "inbox") {
        let activePages = usePages.getState().pages;
        if (typeof client.listPages === "function") {
          const index = await client.listPages("");
          const nextMap: Record<string, (typeof index.pages)[number]> = {};
          for (const p of index.pages) nextMap[p.id] = p;
          activePages = nextMap;
        }
        const existingInbox = Object.values(activePages).find(
          (p) => !p.isTemplate && p.title.trim().toLowerCase() === "inbox"
        );
        if (existingInbox) {
          targetId = existingInbox.id;
        } else {
          const created = await client.createPage("Inbox", "root");
          targetId = created.id;
        }
      } else {
        const title =
          pendingShare.kind === "text"
            ? pendingShare.subject?.trim() || "Ghi chú chia sẻ"
            : pendingShare.files[0]?.name.replace(/\.[^/.]+$/, "") || "Tệp chia sẻ";
        const created = await client.createPage(title, "root");
        targetId = created.id;
      }

      await editorRemote.flushSave?.();
      const detail = await client.getPage(targetId);
      const chunks: string[] = [];
      if (detail.body.trim()) chunks.push(detail.body.trimEnd());

      if (pendingShare.kind === "text") {
        if (pendingShare.subject?.trim() && targetMode === "inbox") {
          chunks.push(`### ${pendingShare.subject.trim()}\n\n${pendingShare.text.trim()}`);
        } else {
          chunks.push(pendingShare.text.trim());
        }
      } else if (sharedFiles) {
        for (const file of sharedFiles) {
          if (!isMediaExtAllowed(file.name) && !isSupportedImageMime(file.type)) {
            chunks.push(`- Đính kèm chia sẻ: ${file.name}`);
            continue;
          }
          const safeName = normalizeCameraFilename(file.name, file.type);
          if (!isMediaExtAllowed(safeName)) {
            chunks.push(`- Đính kèm chia sẻ: ${file.name}`);
            continue;
          }
          const bytes = new Uint8Array(await file.arrayBuffer());
          const saved = await client.saveMedia({
            pageId: targetId,
            filename: safeName,
            mime: file.type || mediaContentType(mediaExtOf(safeName)),
            base64: bytesToBase64(bytes),
          });
          if (saved.path.toLowerCase().endsWith(".pdf")) {
            chunks.push(`[${safeName}](${saved.path})`);
          } else {
            chunks.push(`![${safeName}](${saved.path})`);
          }
        }
      }

      const nextBody = `${chunks.join("\n\n")}\n`;
      await client.updatePage(targetId, { body: nextBody });
      if (usePages.getState().currentId === targetId) {
        editorRemote.setBody?.(nextBody, { force: true });
      }
      await onRefreshPages();
      useWorkspaceView.getState().openPage();
      onSelectPage(targetId);
      onSetMobileTab("page");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("mize:open-main-view"));
      }
      clearPendingShare();
    } catch (err) {
      console.error("[ShareIntentSheet] Save shared content failed:", err);
      setError(err instanceof Error ? err.message : "Không thể lưu nội dung chia sẻ.");
    } finally {
      setBusy(false);
    }
  };

  const sendToAi = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (pendingShare.kind === "text") {
        const combined = pendingShare.subject?.trim()
          ? `${pendingShare.subject.trim()}\n\n${pendingShare.text.trim()}`
          : pendingShare.text.trim();
        useAiCapture.getState().enqueueSelection({
          text: combined,
          intent: "ask",
        });
      } else {
        const files = await readSharedAsFiles(pendingShare.files);
        for (const file of files) {
          const bundle = await prepareChatFileBundle(file);
          for (const item of bundle) {
            useAiCapture.getState().enqueueAttachment(item);
          }
        }
      }
      onSetMobileTab("ai");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("mize:open-ai"));
      }
      clearPendingShare();
    } catch (err) {
      console.error("[ShareIntentSheet] Send to AI failed:", err);
      setError(err instanceof Error ? err.message : "Không thể gửi nội dung cho Mize AI.");
    } finally {
      setBusy(false);
    }
  };

  const actions: MobileActionItem[] = [
    {
      id: "inbox",
      label: "Lưu vào Inbox",
      description: "Thêm nhanh vào trang Inbox",
      icon: <Inbox className="h-4 w-4" strokeWidth={1.75} />,
      disabled: busy,
      closeOnSelect: false,
      onSelect: () => void saveIntoPage("inbox"),
    },
    {
      id: "new-page",
      label: "Tạo trang mới",
      description: "Tạo trang Markdown riêng trong workspace",
      icon: <FilePlus2 className="h-4 w-4" strokeWidth={1.75} />,
      disabled: busy,
      closeOnSelect: false,
      onSelect: () => void saveIntoPage("new"),
    },
    {
      id: "ask-ai",
      label: "Gửi cho Mize AI",
      description: "Phân tích nội dung hoặc tệp bằng trợ lý AI",
      icon: <Sparkles className="h-4 w-4" strokeWidth={1.75} />,
      disabled: busy,
      closeOnSelect: false,
      onSelect: () => void sendToAi(),
    },
  ];

  return (
    <MobileActionSheet
      open
      title="Nhận nội dung chia sẻ"
      subtitle={busy ? "Đang xử lý nội dung chia sẻ…" : summary}
      actions={actions}
      closeDisabled={busy}
      onClose={() => {
        if (!busy) {
          setError(null);
          clearPendingShare();
        }
      }}
    >
      {error && (
        <div
          role="alert"
          className="mt-2 rounded-xl border border-red-200 bg-red-50/90 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          {error}
        </div>
      )}
    </MobileActionSheet>
  );
}
