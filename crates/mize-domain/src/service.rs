use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::error::DomainError;
use crate::frontmatter::{parse_main, stringify_main};
use crate::models::{MainFrontmatter, PageDetail, PageMeta, TrashEntry};
use crate::ports::{Clock, IdGenerator, IndexCache, PageStore, TrashStore};
use crate::text::{extract_links, page_folder, trash_name_for};

const MAX_ID_ATTEMPTS: usize = 10;

pub struct PageService {
    pages: Arc<dyn PageStore>,
    trash: Arc<dyn TrashStore>,
    cache: Arc<dyn IndexCache>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdGenerator>,
}

impl PageService {
    pub fn new(
        pages: Arc<dyn PageStore>,
        trash: Arc<dyn TrashStore>,
        cache: Arc<dyn IndexCache>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn IdGenerator>,
    ) -> Self {
        Self {
            pages,
            trash,
            cache,
            clock,
            ids,
        }
    }

    async fn resolve_trash_name(
        &self,
        id: &str,
        deleted_at: &str,
    ) -> Result<Option<String>, DomainError> {
        let names = self.pages.list_trash().await?;
        let exact = trash_name_for(id, deleted_at);
        if names.iter().any(|n| n == &exact) {
            return Ok(Some(exact));
        }
        let prefix = format!("{id}_");
        Ok(names.into_iter().find(|n| n.starts_with(&prefix)))
    }

    pub async fn create_page(
        &self,
        title: &str,
        parent_id: &str,
    ) -> Result<PageMeta, DomainError> {
        let clean_title = title.trim();
        if clean_title.is_empty() {
            return Err(DomainError::Validation(
                "title must be a non-empty string".to_string(),
            ));
        }
        if parent_id.is_empty() {
            return Err(DomainError::InvalidParent(
                "parentId must be a non-empty string".to_string(),
            ));
        }

        let view = self.cache.get_view().await?;
        let existing_ids: HashSet<&str> = view.pages.iter().map(|p| p.id.as_str()).collect();
        if parent_id != "root" && !existing_ids.contains(parent_id) {
            return Err(DomainError::InvalidParent(format!(
                "parent not found: {parent_id}"
            )));
        }

        let mut id = String::new();
        for _ in 0..MAX_ID_ATTEMPTS {
            let cand = self.ids.next_short_id();
            if !existing_ids.contains(cand.as_str()) {
                id = cand;
                break;
            }
        }
        if id.is_empty() {
            return Err(DomainError::Validation(format!(
                "id collision: no unique id after {MAX_ID_ATTEMPTS} attempts"
            )));
        }

        let folder = page_folder(clean_title, &id);
        let now = self.clock.now_iso();
        let fm = MainFrontmatter {
            id: id.clone(),
            title: clean_title.to_string(),
            parent_id: parent_id.to_string(),
            created: now.clone(),
            updated: now.clone(),
            icon: None,
            no_sync: false,
        };
        self.pages
            .write_page(&folder, &stringify_main(&fm, ""))
            .await?;

        let meta = PageMeta {
            id,
            title: clean_title.to_string(),
            folder,
            parent_id: parent_id.to_string(),
            updated: now,
            links_out: Vec::new(),
            icon: None,
            no_sync: false,
        };
        self.cache.upsert_page(&meta, "").await?;
        Ok(meta)
    }

    pub async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError> {
        let Some(meta) = self.cache.get_page_meta(id).await? else {
            return Ok(None);
        };
        let Some(raw) = self.pages.read_page(&meta.folder).await? else {
            return Ok(None);
        };
        let (fm, body) = parse_main(&raw)?;
        Ok(Some(PageDetail { meta: fm, body }))
    }

    pub async fn update_body(&self, id: &str, body: &str) -> Result<PageMeta, DomainError> {
        let meta = self
            .cache
            .get_page_meta(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?;
        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, _) = parse_main(&raw)?;
        let now = self.clock.now_iso();
        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: fm.title.clone(),
            parent_id: fm.parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: fm.icon.clone(),
            no_sync: fm.no_sync,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, body))
            .await?;

        let next_meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder: meta.folder,
            parent_id: fm.parent_id,
            updated: now,
            links_out: extract_links(body).into_iter().map(|l| l.id).collect(),
            icon: fm.icon,
            no_sync: fm.no_sync,
        };
        self.cache.upsert_page(&next_meta, body).await?;
        Ok(next_meta)
    }

    pub async fn rename_page(
        &self,
        id: &str,
        new_title: &str,
        do_rename_folder: bool,
    ) -> Result<PageMeta, DomainError> {
        let clean_title = new_title.trim();
        if clean_title.is_empty() {
            return Err(DomainError::Validation(
                "title must be a non-empty string".to_string(),
            ));
        }

        let mut meta = self
            .cache
            .get_page_meta(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?;
        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, body) = parse_main(&raw)?;
        let now = self.clock.now_iso();
        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: clean_title.to_string(),
            parent_id: fm.parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: fm.icon.clone(),
            no_sync: fm.no_sync,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, &body))
            .await?;

        if do_rename_folder {
            let next_folder = page_folder(clean_title, id);
            if next_folder != meta.folder {
                self.pages.rename_folder(&meta.folder, &next_folder).await?;
                meta.folder = next_folder;
            }
        }
        meta.title = clean_title.to_string();
        meta.updated = now;
        meta.parent_id = fm.parent_id;
        meta.icon = fm.icon;
        meta.no_sync = fm.no_sync;
        meta.links_out = extract_links(&body).into_iter().map(|l| l.id).collect();
        self.cache.upsert_page(&meta, &body).await?;
        Ok(meta)
    }

    pub async fn unlink_child(&self, parent_id: &str, child_id: &str) -> Result<(), DomainError> {
        let parent = self
            .cache
            .get_page_meta(parent_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {parent_id}")))?;
        let child = self
            .cache
            .get_page_meta(child_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {child_id}")))?;

        let parent_raw = self
            .pages
            .read_page(&parent.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", parent.folder)))?;
        let (_, parent_body) = parse_main(&parent_raw)?;
        let needle = format!("[[page:{child_id}|");
        let kept = parent_body
            .lines()
            .filter(|line| !line.contains(&needle))
            .collect::<Vec<_>>()
            .join("\n");
        let kept = if parent_body.ends_with('\n') && !kept.is_empty() {
            format!("{kept}\n")
        } else {
            kept
        };
        self.update_body(parent_id, &kept).await?;

        let child_raw = self
            .pages
            .read_page(&child.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", child.folder)))?;
        let (child_fm, child_body) = parse_main(&child_raw)?;
        let now = self.clock.now_iso();
        let next_child_fm = MainFrontmatter {
            id: child.id.clone(),
            title: child_fm.title.clone(),
            parent_id: "root".to_string(),
            created: child_fm.created,
            updated: now.clone(),
            icon: child_fm.icon.clone(),
            no_sync: child_fm.no_sync,
        };
        self.pages
            .write_page(&child.folder, &stringify_main(&next_child_fm, &child_body))
            .await?;

        let next_child_meta = PageMeta {
            id: child.id,
            title: child_fm.title,
            folder: child.folder,
            parent_id: "root".to_string(),
            updated: now,
            links_out: extract_links(&child_body).into_iter().map(|l| l.id).collect(),
            icon: child_fm.icon,
            no_sync: child_fm.no_sync,
        };
        self.cache.upsert_page(&next_child_meta, &child_body).await?;
        Ok(())
    }

    pub async fn reparent(&self, id: &str, new_parent_id: &str) -> Result<PageMeta, DomainError> {
        let view = self.cache.get_view().await?;
        let by_id: HashMap<&str, &PageMeta> =
            view.pages.iter().map(|p| (p.id.as_str(), p)).collect();

        let meta = by_id
            .get(id)
            .copied()
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?
            .clone();

        if new_parent_id != "root" && !by_id.contains_key(new_parent_id) {
            return Err(DomainError::InvalidParent(format!(
                "parent not found: {new_parent_id}"
            )));
        }
        if new_parent_id == id {
            return Err(DomainError::CycleDetected(format!(
                "invalid parent: cannot parent to itself: {id}"
            )));
        }

        let mut ancestor = new_parent_id;
        let mut seen = HashSet::new();
        while ancestor != "root" && seen.insert(ancestor) {
            if ancestor == id {
                return Err(DomainError::CycleDetected(format!(
                    "invalid parent: would create a cycle: {new_parent_id}"
                )));
            }
            match by_id.get(ancestor) {
                Some(a) => ancestor = a.parent_id.as_str(),
                None => break,
            }
        }

        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, body) = parse_main(&raw)?;
        let now = self.clock.now_iso();
        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: fm.title.clone(),
            parent_id: new_parent_id.to_string(),
            created: fm.created,
            updated: now.clone(),
            icon: fm.icon.clone(),
            no_sync: fm.no_sync,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, &body))
            .await?;

        let next_meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder: meta.folder,
            parent_id: new_parent_id.to_string(),
            updated: now,
            links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
            icon: fm.icon,
            no_sync: fm.no_sync,
        };
        self.cache.upsert_page(&next_meta, &body).await?;
        Ok(next_meta)
    }

    pub async fn set_icon(
        &self,
        id: &str,
        icon: Option<String>,
    ) -> Result<PageMeta, DomainError> {
        let meta = self
            .cache
            .get_page_meta(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?;
        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, body) = parse_main(&raw)?;
        let next_icon = icon
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let now = self.clock.now_iso();

        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: fm.title.clone(),
            parent_id: fm.parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: next_icon.clone(),
            no_sync: fm.no_sync,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, &body))
            .await?;

        let next_meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder: meta.folder,
            parent_id: fm.parent_id,
            updated: now,
            links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
            icon: next_icon,
            no_sync: fm.no_sync,
        };
        self.cache.upsert_page(&next_meta, &body).await?;
        Ok(next_meta)
    }

    pub async fn set_no_sync(&self, id: &str, no_sync: bool) -> Result<PageMeta, DomainError> {
        let meta = self
            .cache
            .get_page_meta(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?;
        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, body) = parse_main(&raw)?;
        let now = self.clock.now_iso();

        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: fm.title.clone(),
            parent_id: fm.parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: fm.icon.clone(),
            no_sync,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, &body))
            .await?;

        let next_meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder: meta.folder,
            parent_id: fm.parent_id,
            updated: now,
            links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
            icon: fm.icon,
            no_sync,
        };
        self.cache.upsert_page(&next_meta, &body).await?;
        Ok(next_meta)
    }

    pub async fn move_to_trash(&self, id: &str) -> Result<TrashEntry, DomainError> {
        let meta = self
            .cache
            .get_page_meta(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {id}")))?;
        let now = self.clock.now_iso();
        let trash_name = trash_name_for(id, &now);
        self.pages.move_to_trash(&meta.folder, &trash_name).await?;

        let entry = TrashEntry {
            id: id.to_string(),
            title: meta.title,
            deleted_from: meta.parent_id,
            deleted_at: now,
        };
        self.trash.write_meta(&trash_name, &entry).await?;
        self.cache.delete_page(id).await?;
        self.cache.upsert_trash(&entry).await?;
        Ok(entry)
    }

    pub async fn restore_page(&self, id: &str) -> Result<PageMeta, DomainError> {
        let entries = self.trash.list().await?;
        let entry = entries
            .into_iter()
            .find(|e| e.id == id)
            .ok_or_else(|| DomainError::NotFound(format!("trash entry not found: {id}")))?;

        let trash_name = self
            .resolve_trash_name(id, &entry.deleted_at)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("trash data missing: {id}")))?;

        let raw = self
            .pages
            .read_trash(&trash_name)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("trash data missing: {id}")))?;
        let (fm, body) = parse_main(&raw)?;

        let parent_id = if entry.deleted_from != "root"
            && self.cache.get_page_meta(&entry.deleted_from).await?.is_none()
        {
            "root".to_string()
        } else {
            entry.deleted_from
        };

        let folder = page_folder(&fm.title, id);
        let now = self.clock.now_iso();
        self.pages.restore_from_trash(&trash_name, &folder).await?;

        let next_fm = MainFrontmatter {
            id: id.to_string(),
            title: fm.title.clone(),
            parent_id: parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: fm.icon.clone(),
            no_sync: fm.no_sync,
        };
        self.pages
            .write_page(&folder, &stringify_main(&next_fm, &body))
            .await?;

        let meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder,
            parent_id,
            updated: now,
            links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
            icon: fm.icon,
            no_sync: fm.no_sync,
        };
        self.cache.upsert_page(&meta, &body).await?;
        self.cache.delete_trash(id).await?;
        Ok(meta)
    }

    pub async fn delete_permanently(&self, id: &str) -> Result<String, DomainError> {
        let entries = self.trash.list().await?;
        let entry = entries
            .into_iter()
            .find(|e| e.id == id)
            .ok_or_else(|| DomainError::NotFound(format!("trash entry not found: {id}")))?;

        let trash_name = self
            .resolve_trash_name(id, &entry.deleted_at)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("trash data missing: {id}")))?;

        self.pages.remove_trash(&trash_name).await?;
        self.cache.delete_trash(id).await?;
        Ok(id.to_string())
    }

    pub async fn empty_trash(&self) -> Result<(), DomainError> {
        let entries = self.trash.list().await?;
        let names = self.pages.list_trash().await?;
        for name in names {
            self.pages.remove_trash(&name).await?;
        }
        for entry in entries {
            self.cache.delete_trash(&entry.id).await?;
        }
        Ok(())
    }
}
