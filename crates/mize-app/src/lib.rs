pub mod ai;
pub mod app;
pub mod history;
pub mod notifications;
pub mod secrets;
pub mod settings;
pub mod sync;
mod sync_triggers;
pub mod tasks;

pub use app::MizeApp;
pub use mize_ai::{
    build_document_manifest, ActiveReminderContext, AiChatRequest, AiStreamEvent,
    ClientTimeContext, ExtractOptions, ExtractedDocument, ExtractedImage, PreparedVisionImage,
    MAX_UPLOAD_BYTES,
};
pub use mize_domain::{
    CachedChatFileMeta, CachedDocumentPage, ChatCacheStats, CleanupResult, DocumentRenderPort,
    DocumentRenderRequest, NormalizedCrop, RenderedDocumentImage,
};
pub use mize_storage::{
    media_content_type, media_ext_of, FsChatFileCache, WorkspaceWatcher,
};
pub use notifications::{
    run_reminder_loop, InAppNotificationChannel, MAX_OS_SCHEDULED_REMINDERS,
};
pub use secrets::{InMemorySecretStore, NoopEventSink, SECRET_AI_API_KEY, SECRET_GITHUB_TOKEN};
pub use settings::SettingsManager;
pub use sync::{run_auto_sync_loop, CloseSyncOutcome};
