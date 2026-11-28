// app/api/ai/extract/route.ts — extract readable text from uploaded documents (PDF, DOCX, XLSX, PPTX, text).

import { NextResponse } from "next/server";
import { classifyFile, MAX_UPLOAD_BYTES } from "@/lib/ai/attachments";
import { ExtractError, extractFileBuffer } from "@/lib/ai/extract-server";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const form = await req.formData().catch(() => null);
    if (!form) {
      return NextResponse.json({ error: "Yêu cầu multipart/form-data hợp lệ." }, { status: 400 });
    }
    const entry = form.get("file");
    if (!entry || typeof entry === "string" || typeof entry.arrayBuffer !== "function") {
      return NextResponse.json({ error: "Thiếu tệp (field: file)." }, { status: 400 });
    }

    const fileName = entry.name || "attachment";
    const mimeType = entry.type || "";
    if (entry.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json({ error: "Tệp quá lớn (tối đa 10 MB)." }, { status: 413 });
    }

    const kind = classifyFile(fileName, mimeType);
    if (kind === "unsupported" || kind === "image") {
      return NextResponse.json(
        {
          error:
            kind === "image"
              ? "Ảnh được gửi trực tiếp, không cần trích xuất."
              : `Chưa hỗ trợ định dạng tệp “${fileName}”.`,
        },
        { status: 415 }
      );
    }

    const buffer = Buffer.from(await entry.arrayBuffer());
    const extracted = await extractFileBuffer({ buffer, fileName, mimeType });
    return NextResponse.json(extracted);
  } catch (e) {
    if (e instanceof ExtractError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Không thể đọc nội dung tệp." },
      { status: 500 }
    );
  }
}
