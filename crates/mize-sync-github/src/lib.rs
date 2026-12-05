pub mod blob;
pub mod commit_msg;
pub mod engine;
pub mod github_api;
pub mod history;
pub mod oauth;
pub mod secret_scan;

pub use blob::{
    collect_excluded_prefixes, git_blob_sha1, is_media_asset_rel_path, is_path_excluded,
    is_synced_rel_path, normalize_for_hash, read_synced_file, remove_file_and_prune,
    scan_local_workspace, write_file_atomic, DEFAULT_GITIGNORE,
};
pub use engine::{
    build_sync_commit_message, SyncEngine, SyncOptions, SyncOutcome, MAX_BLOB_CONCURRENCY,
    MAX_NON_FAST_FORWARD_RETRIES, META_CACHE_REBUILD_PENDING,
};
pub use github_api::{validate_repo_slug, GithubApiClient};
pub use history::{
    compute_version_diff, encode_rel_path_segments, percent_encode_component, validate_commit_sha,
};
pub use oauth::{
    parse_device_poll_json, parse_device_poll_response, poll_device_token, start_device_flow,
    RawDevicePoll,
};
pub use secret_scan::{mask_secret, scan_bytes_for_secrets};
