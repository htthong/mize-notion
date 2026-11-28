use async_trait::async_trait;

use mize_ai::{
    extract_file_bytes, list_models, run_chat_stream, AiChatRequest, AiRuntimeConfig,
    AiStreamEvent, ExtractedDocument, MAX_UPLOAD_BYTES,
};
use mize_domain::{
    AiWorkspacePort, DomainError, FullTextHit, IndexView, PageDetail, PageMeta, TrashEntry,
};

use crate::app::MizeApp;
use crate::secrets::SECRET_AI_API_KEY;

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

    async fn search_content(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        MizeApp::search_content(self, query, limit).await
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
        if bytes.len() > MAX_UPLOAD_BYTES {
            return Err(DomainError::Validation(
                "Tệp quá lớn (tối đa 10 MB).".to_string(),
            ));
        }
        tokio::task::spawn_blocking(move || {
            extract_file_bytes(&filename, mime_type.as_deref(), &bytes)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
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
            let mut guard = self.active_chats.lock().unwrap();
            guard.insert(run_id.clone(), tx);
        }

        let cfg = AiRuntimeConfig {
            api_key,
            base_url: settings.ai.base_url,
            model: settings.ai.model,
        };

        let res = run_chat_stream(self, &cfg, request, rx, emit).await;

        {
            let mut guard = self.active_chats.lock().unwrap();
            guard.remove(&run_id);
        }

        res
    }

    pub fn abort_ai_chat(&self, run_id: &str) {
        let tx = {
            let guard = self.active_chats.lock().unwrap();
            guard.get(run_id).cloned()
        };
        if let Some(sender) = tx {
            let _ = sender.send(true);
        }
    }
}
