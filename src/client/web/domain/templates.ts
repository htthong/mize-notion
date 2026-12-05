import type { BuiltinTemplate } from "@/src/client/MizeClient";

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: "paper-reading",
    name: "Đọc Paper / Tài liệu",
    tagline: "Keshav Three-Pass · Mục tiêu đọc, hình/bảng & phê bình",
    icon: "lucide:book-open",
    defaultTitle: "Paper — {{date}}",
    body: [
      "> **Mục tiêu đọc:** *Vì sao mình đọc bài này? Cần trả lời câu hỏi gì?*\n",
      "| Thông tin | Chi tiết |",
      "| :--- | :--- |",
      "| **Tác giả & Năm** | *Tên tác giả (202X)* |",
      "| **Nguồn / Venue** | *Hội nghị / Tạp chí / arXiv* |",
      "| **Link / Code** | *URL paper · GitHub repo* |\n",
      "## 1. Đọc lướt (5 phút)",
      "- **Bài toán & Lỗ hổng cũ:** *...*",
      "- **Đóng góp chính:** *...*",
      "- **Chốt sau bước 1:** *Dừng tại đây / Đáng đọc sâu vì...*\n",
      "## 2. Phương pháp & Hình/Bảng then chốt",
      "- **Ý tưởng / Kiến trúc cốt lõi:** *...*",
      "- **Hình / Bảng đáng chú ý:** *Dán ảnh cắt từ PDF kèm nhận xét trục, baseline, error bar...*\n",
      "## 3. Đánh giá phê bình *(tùy chọn)*",
      "- **Điểm mạnh:** *...*",
      "- **Hạn chế / Giả định ẩn:** *...*",
      "- **Áp dụng cho việc mình:** *...*\n",
      "## 4. Trích dẫn cần đọc tiếp & Liên kết",
      "- [ ] *Paper tham khảo đáng xem thêm — lý do...*",
      "- Liên kết: *Gõ `[[` để nối sang trang/dự án liên quan*",
    ].join("\n"),
  },
  {
    id: "experiment-log",
    name: "Log Thí nghiệm",
    tagline: "Giả thuyết, bảng Δ vs Baseline, Artifact & Error Analysis",
    icon: "lucide:flask-conical",
    defaultTitle: "Thí nghiệm — {{date}}",
    body: [
      "> **Giả thuyết:** *Nếu thay đổi [X] thì [chỉ số Y] sẽ cải thiện vì [lý do]...*\n",
      "## 1. Thiết lập cố định & Tái lập",
      "| Mục | Giá trị |",
      "| :--- | :--- |",
      "| **Dataset / Split** | *Tên tập dữ liệu · tỷ lệ chia* |",
      "| **Baseline đối chiếu** | *Tên/ID lần chạy gốc* |",
      "| **Git Commit / Seed** | *`abc1234` · seed `42`* |",
      "| **Artifact / Checkpoint** | *Đường dẫn model / log* |\n",
      "## 2. Kết quả & So sánh (Ablation)",
      "| Run | Thay đổi (1 biến) | Metric chính | Δ vs Baseline | Ghi chú |",
      "| :--- | :--- | :---: | :---: | :--- |",
      "| **Baseline** | *Cấu hình gốc* | *—* | *0.0* | *Mốc so sánh* |",
      "| **Run 1** | *Thay đổi thử nghiệm* | *—* | *+0.0* | *...* |\n",
      "## 3. Error Analysis & Biểu đồ",
      "- **Nhóm mẫu hay sai nhất (Failure Modes):** *...*",
      "- **Ví dụ cụ thể / Biểu đồ:** *Dán loss curve, confusion matrix hoặc ảnh mẫu lỗi...*\n",
      "## 4. Kết luận & Bước tiếp theo",
      "- **Kết quả giả thuyết:** *Xác nhận / Bác bỏ / Chưa rõ — vì sao...*",
      "- [ ] *Thử nghiệm kế tiếp hoặc chỉnh sửa cần làm*",
    ].join("\n"),
  },
  {
    id: "meeting-notes",
    name: "Biên bản họp",
    tagline: "Reader-first · Quyết định & Đầu việc trên đầu, Parking Lot",
    icon: "lucide:message-square-text",
    defaultTitle: "Họp — {{date}}",
    body: [
      "> **Ngày:** {{date}} · **Thành phần:** *...* · **Mục tiêu:** *Cần chốt gì sau buổi này?*\n",
      "## 1. Quyết định đã chốt",
      "| Quyết định | Lý do / Bối cảnh | Người chốt |",
      "| :--- | :--- | :--- |",
      "| *...* | *...* | *...* |\n",
      "## 2. Đầu việc cần làm *(bôi đen bấm \"Tạo việc\" sang Lịch)*",
      "- [ ] *[Người phụ trách]* Việc cụ thể cần làm — *hạn ...*",
      "- [ ] *[Người phụ trách]* Việc tiếp theo — *hạn ...*\n",
      "## 3. Parking Lot *(để dành buổi sau)*",
      "- [ ] *Vấn đề phát sinh ngoài agenda nhưng cần theo dõi...*\n",
      "## 4. Ghi chú trao đổi chính",
      "- *Tóm ý ngắn các điểm tranh luận hoặc số liệu đáng nhớ (không chép nguyên văn)...*",
    ].join("\n"),
  },
  {
    id: "weekly-plan",
    name: "Kế hoạch tuần",
    tagline: "Cal Newport + GTD · Dọn tồn, quét lịch cứng & Top 3 ưu tiên",
    icon: "lucide:calendar-days",
    defaultTitle: "Kế hoạch tuần {{week}}",
    body: [
      "> **Trọng tâm tuần {{week}}:** *1 kết quả quan trọng nhất phải đạt được.*",
      "> **Neo mục tiêu:** *Gõ `[[` nối tới trang dự án / mục tiêu quý*\n",
      "## 1. Dọn tồn đầu tuần",
      "- [ ] Rà lại việc dở từ tuần trước & dọn Inbox / ghi chú rời",
      "- [ ] Kiểm tra lịch cứng tuần này để ước lượng quỹ thời gian tập trung\n",
      "## 2. Lịch cố định & Mốc cứng",
      "- *Thứ ... — Họp / deadline không thể dời*\n",
      "## 3. Top 3 ưu tiên bắt buộc xong",
      "- [ ] **Ưu tiên 1:** *...*",
      "- [ ] **Ưu tiên 2:** *...*",
      "- [ ] **Ưu tiên 3:** *...*\n",
      "## 4. Việc theo dự án",
      "- **Dự án A:** *...*",
      "- **Dự án B:** *...*\n",
      "## 5. Review cuối tuần *(điền sau)*",
      "- **Đã xong / Điểm sáng:** *...*",
      "- **Chưa xong & Nguyên nhân:** *...*",
      "- **Điều chỉnh tuần tới:** *...*",
    ].join("\n"),
  },
  {
    id: "tech-spec",
    name: "Spec / Thiết kế kỹ thuật",
    tagline: "Google / Pragmatic Engineer · Non-goals, Đánh đổi & Rollback",
    icon: "lucide:file-code-2",
    defaultTitle: "Spec — {{date}}",
    body: [
      "> **Tóm tắt:** *1–2 câu mô tả vấn đề và hướng giải quyết đề xuất.*\n",
      "## 1. Bối cảnh & Bài toán",
      "- **Hiện trạng đang vướng:** *...*",
      "- **Vì sao cần làm lúc này:** *...*\n",
      "## 2. Mục tiêu & Ngoài phạm vi",
      "- **Mục tiêu (Goals):** *Kết quả đo được cần đạt...*",
      "- **Không làm (Non-goals):** *Nêu rõ thứ cố tình bỏ qua để chặn phình scope...*\n",
      "## 3. Phương án & Đánh đổi",
      "| Phương án | Ưu điểm | Nhược điểm / Rủi ro |",
      "| :--- | :--- | :--- |",
      "| **Không làm gì (Status quo)** | *Không tốn công* | *Vấn đề cũ còn nguyên* |",
      "| **Phương án A** | *...* | *...* |",
      "| **Phương án B (Chọn)** | *...* | *...* |\n",
      "## 4. Thiết kế chi tiết",
      "- *Mô hình dữ liệu, API, luồng xử lý chính...*\n",
      "```text",
      "// Phác thảo schema / interface / luồng dữ liệu",
      "```\n",
      "## 5. Triển khai, Rollback & Kiểm thử",
      "- **Migration & Rollback:** *Dữ liệu cũ xử lý thế nào? Lỗi thì quay lui ra sao?*",
      "- **Câu hỏi còn mở:** *Điểm cần kiểm chứng trước khi code...*",
      "- [ ] *Tiêu chí kiểm thử & edge cases cần vượt qua*",
    ].join("\n"),
  },
  {
    id: "project-hub",
    name: "Tổng quan Dự án (Hub)",
    tagline: "PARA + MOC · Next Action, Definition of Done & Decision Log",
    icon: "lucide:layers",
    defaultTitle: "Dự án — {{date}}",
    body: [
      "> **Mục tiêu 1 câu:** *Dự án này giải quyết gì?*",
      "> **Trạng thái:** `Đang triển khai` · **Bước tiếp theo (Next Action):** *Việc đầu tiên cần làm ngay khi quay lại trang này*\n",
      "## 1. Tiêu chí hoàn thành (Definition of Done)",
      "- [ ] *Điều kiện cụ thể để coi dự án này đã xong*",
      "- [ ] *Đầu ra / kiểm chứng cuối cùng*\n",
      "## 2. Mốc chính (Milestones)",
      "| Mốc | Đầu ra kỳ vọng | Hạn | Trạng thái |",
      "| :--- | :--- | :---: | :---: |",
      "| **M1** | *...* | *YYYY-MM-DD* | *Đang làm* |\n",
      "## 3. Các nhánh tài liệu (Trang con)",
      "- *Gõ `/page` để tách nhánh Spec, Log thí nghiệm, Biên bản họp thành trang con...*\n",
      "## 4. Rủi ro & Đang vướng",
      "- *Rủi ro / blocker chính và hướng xử lý dự phòng...*\n",
      "## 5. Nhật ký quyết định (Decision Log)",
      "| Ngày | Quyết định | Lý do |",
      "| :--- | :--- | :--- |",
      "| {{date}} | *...* | *...* |",
    ].join("\n"),
  },
];

export function formatIsoWeekLabel(date = new Date()): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  const monday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - (dayNum - 1)));
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `W${pad(weekNo)} · ${pad(monday.getUTCDate())}/${pad(monday.getUTCMonth() + 1)}–${pad(sunday.getUTCDate())}/${pad(sunday.getUTCMonth() + 1)}`;
}

export function todayLocalYmd(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function expandTemplateText(
  text: string,
  opts: { localDate?: string; weekLabel?: string; title?: string } = {}
): string {
  const dateYmd = opts.localDate?.trim() || todayLocalYmd();
  const weekLabel = opts.weekLabel?.trim() || formatIsoWeekLabel();
  const cleanTitle = opts.title?.trim() || "Trang mới";
  return text
    .replaceAll("{{date}}", dateYmd)
    .replaceAll("{{week}}", weekLabel)
    .replaceAll("{{title}}", cleanTitle);
}

export function findBuiltinTemplate(id: string): BuiltinTemplate | undefined {
  return BUILTIN_TEMPLATES.find((t) => t.id === id);
}
