use async_trait::async_trait;

use mize_ai::{
    build_document_manifest, classify_file, extract_document_pages,
    extract_file_bytes_with_options, list_models, run_chat_stream, AiChatRequest, AiRuntimeConfig,
    AiStreamEvent, AttachmentKind, ExtractOptions, ExtractedDocument, MAX_UPLOAD_BYTES,
};
use mize_domain::{
    AiWorkspacePort, CachedChatFileMeta, CachedDocumentPage, ChatFileCachePort,
    CreateFromTemplateInput, CreateTaskInput, DocumentRenderRequest, DomainError, FullTextHit,
    IndexView, MediaInput, PageAssetData, PageAssetInfo, PageDetail, PageMeta,
    RenderedDocumentImage, TaskFilter, TaskItem, TrashEntry, UpdateTaskInput,
};

use crate::app::MizeApp;
use crate::secrets::SECRET_AI_API_KEY;

fn attachment_kind_str(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Pdf => "pdf",
        AttachmentKind::Docx => "docx",
        AttachmentKind::Xlsx => "xlsx",
        AttachmentKind::Pptx => "pptx",
        AttachmentKind::Text => "text",
        AttachmentKind::Image => "image",
        AttachmentKind::Unsupported => "unsupported",
    }
}

fn default_mime_for_kind(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Pdf => "application/pdf",
        AttachmentKind::Docx => {
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        }
        AttachmentKind::Xlsx => {
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        }
        AttachmentKind::Pptx => {
            "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        }
        AttachmentKind::Text => "text/plain",
        AttachmentKind::Image => "image/png",
        AttachmentKind::Unsupported => "application/octet-stream",
    }
}

#[async_trait]
impl AiWorkspacePort for MizeApp {
    async fn list_pages(&self, q: Option<&str>) -> Result<IndexView, DomainError> {
        MizeApp::list_pages(self, q).await
    }

    async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError> {
        MizeApp::get_page(self, id).await
    }

    async fn create_page(&self, title: &str, parent_id: &str) -> Result<PageMeta, DomainError> {
        MizeApp::create_page(self, title, parent_id).await
    }

    async fn update_body(&self, id: &str, body: &str) -> Result<PageMeta, DomainError> {
        MizeApp::update_body(self, id, body).await
    }

    async fn rename_page(
        &self,
        id: &str,
        new_title: &str,
        rename_folder: bool,
    ) -> Result<PageMeta, DomainError> {
        MizeApp::rename_page(self, id, new_title, rename_folder).await
    }

    async fn reparent(&self, id: &str, new_parent_id: &str) -> Result<PageMeta, DomainError> {
        MizeApp::reparent(self, id, new_parent_id).await
    }

    async fn unlink_child(&self, parent_id: &str, child_id: &str) -> Result<(), DomainError> {
        MizeApp::unlink_child(self, parent_id, child_id).await
    }

    async fn move_to_trash(&self, id: &str) -> Result<TrashEntry, DomainError> {
        MizeApp::move_to_trash(self, id).await
    }

    async fn restore_page(&self, id: &str) -> Result<PageMeta, DomainError> {
        MizeApp::restore_page(self, id).await
    }

    async fn create_page_from_template(
        &self,
        input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError> {
        MizeApp::create_page_from_template(self, input).await
    }

    async fn save_page_as_template(&self, page_id: &str) -> Result<PageMeta, DomainError> {
        MizeApp::save_page_as_template(self, page_id).await
    }

    async fn search_content(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        MizeApp::search_content(self, query, limit).await
    }

    async fn list_page_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        MizeApp::list_page_assets(self, page_id).await
    }

    async fn read_page_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        MizeApp::read_page_asset(self, page_id, asset_name).await
    }

    async fn save_page_media(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError> {
        MizeApp::save_media(self, page_id, file).await
    }

    async fn get_cached_file_meta(
        &self,
        file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError> {
        MizeApp::get_cached_file_meta(self, file_id).await
    }

    async fn read_cached_file_pages(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        MizeApp::read_cached_file_pages(self, file_id).await
    }

    async fn read_cached_file_bytes(&self, file_id: &str) -> Result<Option<Vec<u8>>, DomainError> {
        MizeApp::read_cached_file_bytes(self, file_id).await
    }

    async fn render_document_page(
        &self,
        req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        self.doc_renderer.render_pdf_page(req).await
    }

    async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        MizeApp::list_tasks(self, filter).await
    }

    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        MizeApp::get_task(self, id).await
    }

    async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        MizeApp::create_task(self, input).await
    }

    async fn update_task(&self, id: &str, patch: UpdateTaskInput) -> Result<TaskItem, DomainError> {
        MizeApp::update_task(self, id, patch).await
    }

    async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError> {
        MizeApp::toggle_task(self, id, done).await
    }

    async fn toggle_task_with_next(
        &self,
        id: &str,
        done: bool,
        utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        MizeApp::toggle_task_with_next_offset(self, id, done, utc_offset_minutes).await
    }

    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        MizeApp::delete_task(self, id).await
    }
}

impl MizeApp {
    pub async fn has_ai_key(&self) -> Result<bool, DomainError> {
        Ok(self
            .secrets
            .get(SECRET_AI_API_KEY)
            .await?
            .map(|s| !s.is_empty())
            .unwrap_or(false))
    }

    pub async fn list_ai_models(
        &self,
        base_url: Option<&str>,
        api_key: Option<&str>,
    ) -> Result<Vec<String>, DomainError> {
        let settings = self.get_settings().await?;
        let stored_key = self
            .secrets
            .get(SECRET_AI_API_KEY)
            .await?
            .unwrap_or_default();
        let eff_key = api_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(stored_key);
        let eff_base = base_url
            .map(str::trim)
            .map(str::to_string)
            .unwrap_or(settings.ai.base_url);
        list_models(&eff_base, &eff_key).await
    }

    pub async fn extract_document(
        &self,
        filename: String,
        mime_type: Option<String>,
        bytes: Vec<u8>,
    ) -> Result<ExtractedDocument, DomainError> {
        self.extract_document_with_options(filename, mime_type, bytes, ExtractOptions::default())
            .await
    }

    pub async fn extract_document_with_options(
        &self,
        filename: String,
        mime_type: Option<String>,
        bytes: Vec<u8>,
        options: ExtractOptions,
    ) -> Result<ExtractedDocument, DomainError> {
        if bytes.len() > MAX_UPLOAD_BYTES {
            return Err(DomainError::Validation(format!(
                "Tệp quá lớn (tối đa {} MB).",
                MAX_UPLOAD_BYTES / (1024 * 1024)
            )));
        }
        tokio::task::spawn_blocking(move || {
            extract_file_bytes_with_options(&filename, mime_type.as_deref(), &bytes, options)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    pub async fn cache_chat_document(
        &self,
        filename: String,
        mime_type: Option<String>,
        bytes: Vec<u8>,
        client_pages: Option<Vec<CachedDocumentPage>>,
        client_total_pages: Option<usize>,
        client_is_scanned: Option<bool>,
    ) -> Result<(CachedChatFileMeta, String), DomainError> {
        if bytes.len() > MAX_UPLOAD_BYTES {
            return Err(DomainError::Validation(format!(
                "Tệp quá lớn (tối đa {} MB).",
                MAX_UPLOAD_BYTES / (1024 * 1024)
            )));
        }

        let kind = classify_file(&filename, mime_type.as_deref().unwrap_or(""));
        if matches!(kind, AttachmentKind::Image | AttachmentKind::Unsupported) {
            return Err(DomainError::Validation(format!(
                "Không thể lưu dạng tài liệu cho tệp “{filename}”."
            )));
        }

        let (pages, is_scanned, total_pages) = match client_pages {
            Some(p) if !p.is_empty() => {
                let total = client_total_pages.unwrap_or(p.len()).max(p.len());
                let scanned = client_is_scanned.unwrap_or(false);
                (p, scanned, total)
            }
            _ => {
                let fn_clone = filename.clone();
                let mime_clone = mime_type.clone();
                let bytes_clone = bytes.clone();
                let (_, extracted_pages, scanned) = tokio::task::spawn_blocking(move || {
                    extract_document_pages(&fn_clone, mime_clone.as_deref(), &bytes_clone)
                })
                .await
                .map_err(|e| DomainError::Io(e.to_string()))??;
                let total = client_total_pages
                    .unwrap_or(extracted_pages.len())
                    .max(extracted_pages.len());
                let eff_scanned = client_is_scanned.unwrap_or(scanned);
                (extracted_pages, eff_scanned, total)
            }
        };

        let eff_mime = mime_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_mime_for_kind(kind))
            .to_string();

        let meta = {
            let rt = self.runtime.read().await;
            rt.chat_cache
                .put_file(
                    &filename,
                    attachment_kind_str(kind),
                    &eff_mime,
                    bytes,
                    pages.clone(),
                    total_pages,
                    is_scanned,
                )
                .await?
        };

        let manifest = build_document_manifest(&meta, &pages);
        Ok((meta, manifest))
    }

    pub async fn run_ai_chat<F>(
        &self,
        run_id: String,
        request: AiChatRequest,
        emit: F,
    ) -> Result<(), DomainError>
    where
        F: FnMut(AiStreamEvent),
    {
        let settings = self.get_settings().await?;
        let api_key = self
            .secrets
            .get(SECRET_AI_API_KEY)
            .await?
            .unwrap_or_default();
        if api_key.trim().is_empty() {
            return Err(DomainError::AuthRequired(
                "missing API key — thêm trong Cài đặt (⚙)".to_string(),
            ));
        }

        let (tx, rx) = tokio::sync::watch::channel(false);
        {
            let mut guard = self.active_chats.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(run_id.clone(), tx);
        }

        let cfg = AiRuntimeConfig {
            api_key,
            base_url: settings.ai.base_url,
            model: settings.ai.model,
        };

        let res = run_chat_stream(self, &cfg, request, rx, emit).await;

        {
            let mut guard = self.active_chats.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&run_id);
        }

        res
    }

    pub fn abort_ai_chat(&self, run_id: &str) {
        let tx = {
            let guard = self.active_chats.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(run_id).cloned()
        };
        if let Some(sender) = tx {
            let _ = sender.send(true);
        }
    }
}
