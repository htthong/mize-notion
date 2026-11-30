pub mod chat;
pub mod extract;
pub mod models_api;
pub mod prompt;
pub mod tools;
pub mod vision;

pub use chat::{
    build_openai_messages, run_chat_stream, AiChatRequest, AiRuntimeConfig, AiStreamEvent,
    IncomingAttachment, IncomingChatMessage, DEFAULT_MODEL, MAX_AUTO_PAGE_IMAGES, MAX_STEPS,
};
pub use extract::{
    build_document_manifest, classify_file, extract_document_pages, extract_file_bytes,
    extract_file_bytes_with_options, extract_office_image_by_index, list_office_images_summary,
    AttachmentKind, ExtractOptions, ExtractedDocument, ExtractedImage, MAX_TEXT_CHARS,
    MAX_UPLOAD_BYTES,
};
pub use models_api::list_models;
pub use prompt::{
    build_context_block, build_context_block_with_images, build_opencode_headers,
    build_static_system_prompt, build_tree_snapshot, is_opencode_base_url, resolve_session_header,
    truncate_body, BODY_CONTEXT_LIMIT, CLIENT_USER_AGENT, TREE_SNAPSHOT_LIMIT,
};
pub use tools::{execute_tool, execute_tool_with_media, tool_definitions, ToolExecutionOutput, ToolInjectedImage};
pub use vision::{
    encode_dynamic_image_for_vision, optimize_image_data_url, prepare_vision_image,
    PreparedVisionImage, VISION_DOC_MAX_DIM, VISION_MAX_DIM, VISION_MIN_EMBEDDED_DIM,
};
