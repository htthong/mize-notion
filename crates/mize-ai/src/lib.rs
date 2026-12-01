pub mod chat;
pub mod extract;
pub mod models_api;
pub mod prompt;
pub mod tools;
pub mod vision;

pub use chat::{
    build_compacted_continuation, build_openai_messages, prune_old_tool_images, run_chat_stream,
    tool_action_group, AiChatRequest, AiRuntimeConfig, AiStreamEvent, IncomingAttachment,
    IncomingChatMessage, IncomingPart, ProgressLedger, StallDetector, StepBudget, DEFAULT_MODEL,
    MAX_AUTO_COMPACTS, MAX_AUTO_PAGE_IMAGES, MAX_RAW_ROUNDS, MAX_RECENT_TOOL_IMAGE_TURNS,
    MAX_SAME_GROUP_MERGE, MAX_STEPS, MAX_STEP_INJECTED_IMAGES,
};
pub use extract::{
    build_document_manifest, classify_file, extract_document_pages, extract_file_bytes,
    extract_file_bytes_with_options, extract_office_image_by_index, list_office_images_summary,
    AttachmentKind, ExtractOptions, ExtractedDocument, ExtractedImage, MAX_TEXT_CHARS,
    MAX_UPLOAD_BYTES,
};
pub use models_api::list_models;
pub use prompt::{
    build_active_reminders_block, build_context_block, build_context_block_full,
    build_context_block_with_assets, build_context_block_with_images, build_opencode_headers,
    build_static_system_prompt, build_task_summary_block, build_time_context_block,
    build_tree_snapshot, is_opencode_base_url, resolve_session_header, truncate_body,
    ActiveReminderContext, ClientTimeContext, ResolvedTimeContext, BODY_CONTEXT_LIMIT,
    CLIENT_USER_AGENT, TREE_SNAPSHOT_LIMIT,
};
pub use tools::{
    execute_tool, execute_tool_with_context, execute_tool_with_media, execute_tool_with_options,
    resolve_reminder_input, tool_definitions, ToolExecutionOutput, ToolInjectedImage,
};
pub use vision::{
    encode_dynamic_image_for_vision, optimize_image_data_url, prepare_vision_image,
    PreparedVisionImage, VISION_DOC_MAX_DIM, VISION_MAX_DIM, VISION_MIN_EMBEDDED_DIM,
};
