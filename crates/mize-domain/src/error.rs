use thiserror::Error;

use crate::models::SyncConflict;

#[derive(Debug, Error)]
pub enum DomainError {
    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    InvalidParent(String),

    #[error("{0}")]
    CycleDetected(String),

    #[error("{0}")]
    Validation(String),

    #[error("stale content")]
    StaleContent {
        current_body: String,
        current_updated: String,
    },

    #[error("would drop page cards")]
    CardsWouldDrop { dropped: Vec<String> },

    #[error("confirmation required for {action}")]
    NeedsConfirm {
        action: String,
        preview: serde_json::Value,
    },

    #[error("media too large: {size_bytes} bytes (max {max_bytes})")]
    MediaTooLarge { size_bytes: usize, max_bytes: usize },

    #[error("unsupported media type: {0}")]
    UnsupportedMedia(String),

    #[error("sync conflict on {} file(s)", .0.len())]
    SyncConflict(Vec<SyncConflict>),

    #[error("{0}")]
    NonFastForward(String),

    #[error("{0}")]
    AuthRequired(String),

    #[error("{0}")]
    Network(String),

    #[error("{0}")]
    Io(String),
}

impl DomainError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "NOT_FOUND",
            Self::InvalidParent(_) => "INVALID_PARENT",
            Self::CycleDetected(_) => "CYCLE_DETECTED",
            Self::Validation(_) => "VALIDATION",
            Self::StaleContent { .. } => "STALE_CONTENT",
            Self::CardsWouldDrop { .. } => "CARDS_WOULD_DROP",
            Self::NeedsConfirm { .. } => "NEEDS_CONFIRM",
            Self::MediaTooLarge { .. } | Self::UnsupportedMedia(_) => "MEDIA_ERROR",
            Self::SyncConflict(_) => "SYNC_CONFLICT",
            Self::NonFastForward(_) => "NON_FAST_FORWARD",
            Self::AuthRequired(_) => "AUTH_REQUIRED",
            Self::Network(_) => "NETWORK_ERROR",
            Self::Io(_) => "IO_ERROR",
        }
    }
}
