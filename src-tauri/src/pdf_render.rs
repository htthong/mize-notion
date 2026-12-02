use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tauri::Emitter;
use tokio::sync::oneshot;

use mize_app::{DocumentRenderPort, DocumentRenderRequest, RenderedDocumentImage};
use mize_domain::DomainError;

type RenderOutcome = Result<RenderedDocumentImage, String>;

pub struct TauriDocumentRenderer {
    app_handle: tauri::AppHandle,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<RenderOutcome>>>>,
}

struct PendingGuard {
    request_id: String,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<RenderOutcome>>>>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.pending.lock() {
            guard.remove(&self.request_id);
        }
    }
}

impl TauriDocumentRenderer {
    pub fn new(app_handle: tauri::AppHandle) -> Self {
        Self {
            app_handle,
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn complete_render(&self, request_id: &str, outcome: RenderOutcome) {
        let sender = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(request_id)
        };
        if let Some(tx) = sender {
            let _ = tx.send(outcome);
        }
    }
}

#[async_trait]
impl DocumentRenderPort for TauriDocumentRenderer {
    async fn render_pdf_page(
        &self,
        req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(req.request_id.clone(), tx);
        }
        let _cleanup = PendingGuard {
            request_id: req.request_id.clone(),
            pending: self.pending.clone(),
        };

        self.app_handle
            .emit("ai:render-pdf-request", &req)
            .map_err(|e| DomainError::Io(format!("Không gửi được yêu cầu render PDF: {e}")))?;

        let waited = tokio::time::timeout(Duration::from_secs(25), rx).await;
        match waited {
            Ok(Ok(Ok(img))) => Ok(img),
            Ok(Ok(Err(msg))) => Err(DomainError::Validation(msg)),
            Ok(Err(_)) => Err(DomainError::Io(
                "Kết nối render trang PDF đã bị đóng.".to_string(),
            )),
            Err(_) => Err(DomainError::Network(
                "Render trang PDF quá thời gian chờ (25 giây).".to_string(),
            )),
        }
    }
}
