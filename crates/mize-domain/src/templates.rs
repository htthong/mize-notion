use chrono::{Datelike, Days, NaiveDate};

use crate::models::BuiltinTemplate;

pub fn format_iso_week_label(date: NaiveDate) -> String {
    let iso = date.iso_week();
    let days_from_mon = u64::from(date.weekday().num_days_from_monday());
    let monday = date.checked_sub_days(Days::new(days_from_mon)).unwrap_or(date);
    let sunday = monday.checked_add_days(Days::new(6)).unwrap_or(monday);
    format!(
        "W{:02} · {:02}/{:02}–{:02}/{:02}",
        iso.week(),
        monday.day(),
        monday.month(),
        sunday.day(),
        sunday.month()
    )
}

pub fn resolve_template_vars(text: &str, date_ymd: &str, week_label: &str, title: &str) -> String {
    let clean_title = if title.trim().is_empty() {
        "Trang mới"
    } else {
        title.trim()
    };
    text.replace("{{date}}", date_ymd)
        .replace("{{week}}", week_label)
        .replace("{{title}}", clean_title)
}

pub fn builtin_templates() -> Vec<BuiltinTemplate> {
    vec![
        BuiltinTemplate {
            id: "paper-reading".to_string(),
            name: "Đọc Paper / Tài liệu".to_string(),
            tagline: "Keshav Three-Pass · Mục tiêu đọc, hình/bảng & phê bình".to_string(),
            icon: "lucide:book-open".to_string(),
            default_title: "Paper — {{date}}".to_string(),
            body: concat!(
                "> **Mục tiêu đọc:** *Vì sao mình đọc bài này? Cần trả lời câu hỏi gì?*\n\n",
                "| Thông tin | Chi tiết |\n",
                "| :--- | :--- |\n",
                "| **Tác giả & Năm** | *Tên tác giả (202X)* |\n",
                "| **Nguồn / Venue** | *Hội nghị / Tạp chí / arXiv* |\n",
                "| **Link / Code** | *URL paper · GitHub repo* |\n\n",
                "## 1. Đọc lướt (5 phút)\n",
                "- **Bài toán & Lỗ hổng cũ:** *...*\n",
                "- **Đóng góp chính:** *...*\n",
                "- **Chốt sau bước 1:** *Dừng tại đây / Đáng đọc sâu vì...*\n\n",
                "## 2. Phương pháp & Hình/Bảng then chốt\n",
                "- **Ý tưởng / Kiến trúc cốt lõi:** *...*\n",
                "- **Hình / Bảng đáng chú ý:** *Dán ảnh cắt từ PDF kèm nhận xét trục, baseline, error bar...*\n\n",
                "## 3. Đánh giá phê bình *(tùy chọn)*\n",
                "- **Điểm mạnh:** *...*\n",
                "- **Hạn chế / Giả định ẩn:** *...*\n",
                "- **Áp dụng cho việc mình:** *...*\n\n",
                "## 4. Trích dẫn cần đọc tiếp & Liên kết\n",
                "- [ ] *Paper tham khảo đáng xem thêm — lý do...*\n",
                "- Liên kết: *Gõ `[[` để nối sang trang/dự án liên quan*"
            )
            .to_string(),
        },
        BuiltinTemplate {
            id: "experiment-log".to_string(),
            name: "Log Thí nghiệm".to_string(),
            tagline: "Giả thuyết, bảng Δ vs Baseline, Artifact & Error Analysis".to_string(),
            icon: "lucide:flask-conical".to_string(),
            default_title: "Thí nghiệm — {{date}}".to_string(),
            body: concat!(
                "> **Giả thuyết:** *Nếu thay đổi [X] thì [chỉ số Y] sẽ cải thiện vì [lý do]...*\n\n",
                "## 1. Thiết lập cố định & Tái lập\n",
                "| Mục | Giá trị |\n",
                "| :--- | :--- |\n",
                "| **Dataset / Split** | *Tên tập dữ liệu · tỷ lệ chia* |\n",
                "| **Baseline đối chiếu** | *Tên/ID lần chạy gốc* |\n",
                "| **Git Commit / Seed** | *`abc1234` · seed `42`* |\n",
                "| **Artifact / Checkpoint** | *Đường dẫn model / log* |\n\n",
                "## 2. Kết quả & So sánh (Ablation)\n",
                "| Run | Thay đổi (1 biến) | Metric chính | Δ vs Baseline | Ghi chú |\n",
                "| :--- | :--- | :---: | :---: | :--- |\n",
                "| **Baseline** | *Cấu hình gốc* | *—* | *0.0* | *Mốc so sánh* |\n",
                "| **Run 1** | *Thay đổi thử nghiệm* | *—* | *+0.0* | *...* |\n\n",
                "## 3. Error Analysis & Biểu đồ\n",
                "- **Nhóm mẫu hay sai nhất (Failure Modes):** *...*\n",
                "- **Ví dụ cụ thể / Biểu đồ:** *Dán loss curve, confusion matrix hoặc ảnh mẫu lỗi...*\n\n",
                "## 4. Kết luận & Bước tiếp theo\n",
                "- **Kết quả giả thuyết:** *Xác nhận / Bác bỏ / Chưa rõ — vì sao...*\n",
                "- [ ] *Thử nghiệm kế tiếp hoặc chỉnh sửa cần làm*"
            )
            .to_string(),
        },
        BuiltinTemplate {
            id: "meeting-notes".to_string(),
            name: "Biên bản họp".to_string(),
            tagline: "Reader-first · Quyết định & Đầu việc trên đầu, Parking Lot".to_string(),
            icon: "lucide:message-square-text".to_string(),
            default_title: "Họp — {{date}}".to_string(),
            body: concat!(
                "> **Ngày:** {{date}} · **Thành phần:** *...* · **Mục tiêu:** *Cần chốt gì sau buổi này?*\n\n",
                "## 1. Quyết định đã chốt\n",
                "| Quyết định | Lý do / Bối cảnh | Người chốt |\n",
                "| :--- | :--- | :--- |\n",
                "| *...* | *...* | *...* |\n\n",
                "## 2. Đầu việc cần làm *(bôi đen bấm \"Tạo việc\" sang Lịch)*\n",
                "- [ ] *[Người phụ trách]* Việc cụ thể cần làm — *hạn ...*\n",
                "- [ ] *[Người phụ trách]* Việc tiếp theo — *hạn ...*\n\n",
                "## 3. Parking Lot *(để dành buổi sau)*\n",
                "- [ ] *Vấn đề phát sinh ngoài agenda nhưng cần theo dõi...*\n\n",
                "## 4. Ghi chú trao đổi chính\n",
                "- *Tóm ý ngắn các điểm tranh luận hoặc số liệu đáng nhớ (không chép nguyên văn)...*"
            )
            .to_string(),
        },
        BuiltinTemplate {
            id: "weekly-plan".to_string(),
            name: "Kế hoạch tuần".to_string(),
            tagline: "Cal Newport + GTD · Dọn tồn, quét lịch cứng & Top 3 ưu tiên".to_string(),
            icon: "lucide:calendar-days".to_string(),
            default_title: "Kế hoạch tuần {{week}}".to_string(),
            body: concat!(
                "> **Trọng tâm tuần {{week}}:** *1 kết quả quan trọng nhất phải đạt được.*\n",
                "> **Neo mục tiêu:** *Gõ `[[` nối tới trang dự án / mục tiêu quý*\n\n",
                "## 1. Dọn tồn đầu tuần\n",
                "- [ ] Rà lại việc dở từ tuần trước & dọn Inbox / ghi chú rời\n",
                "- [ ] Kiểm tra lịch cứng tuần này để ước lượng quỹ thời gian tập trung\n\n",
                "## 2. Lịch cố định & Mốc cứng\n",
                "- *Thứ ... — Họp / deadline không thể dời*\n\n",
                "## 3. Top 3 ưu tiên bắt buộc xong\n",
                "- [ ] **Ưu tiên 1:** *...*\n",
                "- [ ] **Ưu tiên 2:** *...*\n",
                "- [ ] **Ưu tiên 3:** *...*\n\n",
                "## 4. Việc theo dự án\n",
                "- **Dự án A:** *...*\n",
                "- **Dự án B:** *...*\n\n",
                "## 5. Review cuối tuần *(điền sau)*\n",
                "- **Đã xong / Điểm sáng:** *...*\n",
                "- **Chưa xong & Nguyên nhân:** *...*\n",
                "- **Điều chỉnh tuần tới:** *...*"
            )
            .to_string(),
        },
        BuiltinTemplate {
            id: "tech-spec".to_string(),
            name: "Spec / Thiết kế kỹ thuật".to_string(),
            tagline: "Google / Pragmatic Engineer · Non-goals, Đánh đổi & Rollback".to_string(),
            icon: "lucide:file-code-2".to_string(),
            default_title: "Spec — {{date}}".to_string(),
            body: concat!(
                "> **Tóm tắt:** *1–2 câu mô tả vấn đề và hướng giải quyết đề xuất.*\n\n",
                "## 1. Bối cảnh & Bài toán\n",
                "- **Hiện trạng đang vướng:** *...*\n",
                "- **Vì sao cần làm lúc này:** *...*\n\n",
                "## 2. Mục tiêu & Ngoài phạm vi\n",
                "- **Mục tiêu (Goals):** *Kết quả đo được cần đạt...*\n",
                "- **Không làm (Non-goals):** *Nêu rõ thứ cố tình bỏ qua để chặn phình scope...*\n\n",
                "## 3. Phương án & Đánh đổi\n",
                "| Phương án | Ưu điểm | Nhược điểm / Rủi ro |\n",
                "| :--- | :--- | :--- |\n",
                "| **Không làm gì (Status quo)** | *Không tốn công* | *Vấn đề cũ còn nguyên* |\n",
                "| **Phương án A** | *...* | *...* |\n",
                "| **Phương án B (Chọn)** | *...* | *...* |\n\n",
                "## 4. Thiết kế chi tiết\n",
                "- *Mô hình dữ liệu, API, luồng xử lý chính...*\n\n",
                "```text\n",
                "// Phác thảo schema / interface / luồng dữ liệu\n",
                "```\n\n",
                "## 5. Triển khai, Rollback & Kiểm thử\n",
                "- **Migration & Rollback:** *Dữ liệu cũ xử lý thế nào? Lỗi thì quay lui ra sao?*\n",
                "- **Câu hỏi còn mở:** *Điểm cần kiểm chứng trước khi code...*\n",
                "- [ ] *Tiêu chí kiểm thử & edge cases cần vượt qua*"
            )
            .to_string(),
        },
        BuiltinTemplate {
            id: "project-hub".to_string(),
            name: "Tổng quan Dự án (Hub)".to_string(),
            tagline: "PARA + MOC · Next Action, Definition of Done & Decision Log".to_string(),
            icon: "lucide:layers".to_string(),
            default_title: "Dự án — {{date}}".to_string(),
            body: concat!(
                "> **Mục tiêu 1 câu:** *Dự án này giải quyết gì?*\n",
                "> **Trạng thái:** `Đang triển khai` · **Bước tiếp theo (Next Action):** *Việc đầu tiên cần làm ngay khi quay lại trang này*\n\n",
                "## 1. Tiêu chí hoàn thành (Definition of Done)\n",
                "- [ ] *Điều kiện cụ thể để coi dự án này đã xong*\n",
                "- [ ] *Đầu ra / kiểm chứng cuối cùng*\n\n",
                "## 2. Mốc chính (Milestones)\n",
                "| Mốc | Đầu ra kỳ vọng | Hạn | Trạng thái |\n",
                "| :--- | :--- | :---: | :---: |\n",
                "| **M1** | *...* | *YYYY-MM-DD* | *Đang làm* |\n\n",
                "## 3. Các nhánh tài liệu (Trang con)\n",
                "- *Gõ `/page` để tách nhánh Spec, Log thí nghiệm, Biên bản họp thành trang con...*\n\n",
                "## 4. Rủi ro & Đang vướng\n",
                "- *Rủi ro / blocker chính và hướng xử lý dự phòng...*\n\n",
                "## 5. Nhật ký quyết định (Decision Log)\n",
                "| Ngày | Quyết định | Lý do |\n",
                "| :--- | :--- | :--- |\n",
                "| {{date}} | *...* | *...* |"
            )
            .to_string(),
        },
    ]
}

pub fn find_builtin_template(id: &str) -> Option<BuiltinTemplate> {
    builtin_templates().into_iter().find(|t| t.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn builtin_templates_are_complete_and_monochrome() {
        let templates = builtin_templates();
        assert_eq!(templates.len(), 6);
        let mut ids = HashSet::new();
        for t in &templates {
            assert!(ids.insert(t.id.clone()), "duplicate template id: {}", t.id);
            assert!(t.icon.starts_with("lucide:"), "expected lucide icon: {}", t.icon);
            assert!(!t.name.trim().is_empty());
            assert!(!t.tagline.trim().is_empty());
            assert!(!t.default_title.trim().is_empty());
            assert!(!t.body.trim().is_empty());
            assert!(find_builtin_template(&t.id).is_some());
        }
        assert!(find_builtin_template("missing").is_none());
    }

    #[test]
    fn resolves_template_variables_and_iso_week_labels() {
        let dec1 = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        assert_eq!(format_iso_week_label(dec1), "W49 · 30/11–06/12");

        // Year boundary: 2025-12-29 is Monday of ISO week 2026-W01.
        let dec29 = NaiveDate::from_ymd_opt(2025, 12, 29).unwrap();
        assert_eq!(format_iso_week_label(dec29), "W01 · 29/12–04/01");

        let rendered = resolve_template_vars(
            "# {{title}}\nNgày {{date}} · Tuần {{week}}",
            "2026-12-01",
            "W49 · 30/11–06/12",
            "  Sách Hay  ",
        );
        assert_eq!(rendered, "# Sách Hay\nNgày 2026-12-01 · Tuần W49 · 30/11–06/12");

        let fallback = resolve_template_vars("{{title}}", "2026-12-01", "W49", "   ");
        assert_eq!(fallback, "Trang mới");
    }
}
