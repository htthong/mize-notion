pub mod chat;
pub mod extract;
pub mod models_api;
pub mod prompt;
pub mod tools;

pub use chat::{
    run_chat_stream, AiChatRequest, AiRuntimeConfig, AiStreamEvent, IncomingAttachment,
    IncomingChatMessage, DEFAULT_MODEL, MAX_STEPS,
};
pub use extract::{
    classify_file, extract_file_bytes, AttachmentKind, ExtractedDocument, MAX_TEXT_CHARS,
    MAX_UPLOAD_BYTES,
};
pub use models_api::list_models;
pub use prompt::{
    build_context_block, build_opencode_headers, build_static_system_prompt, build_tree_snapshot,
    is_opencode_base_url, resolve_session_header, truncate_body, BODY_CONTEXT_LIMIT,
    CLIENT_USER_AGENT, TREE_SNAPSHOT_LIMIT,
};
pub use tools::{execute_tool, tool_definitions};
