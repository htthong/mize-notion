use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::NaiveDate;

use crate::error::DomainError;
use crate::frontmatter::{parse_main, stringify_main};
use crate::models::{
    ApplyTemplateInput, CreateFromTemplateInput, MainFrontmatter, PageDetail, PageMeta,
    TemplateSourceKind, TrashEntry,
};
use crate::ports::{Clock, IdGenerator, IndexCache, PageStore, TrashStore};
use crate::templates::{find_builtin_template, format_iso_week_label, resolve_template_vars};
use crate::text::{extract_links, page_folder, trash_name_for};

struct ResolvedTemplateSource {
    icon: Option<String>,
    default_title: String,
    raw_body: String,
    source_folder: Option<String>,
}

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
        self.create_page_with_options(title, parent_id, None, "", false)
            .await
    }

    pub async fn create_page_with_options(
        &self,
        title: &str,
        parent_id: &str,
        icon: Option<String>,
        body: &str,
        is_template: bool,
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
        if is_template && parent_id != "root" {
            return Err(DomainError::InvalidParent(
                "template pages must live at root".to_string(),
            ));
        }

        let view = self.cache.get_view().await?;
        let by_id: HashMap<&str, &PageMeta> =
            view.pages.iter().map(|p| (p.id.as_str(), p)).collect();
        if parent_id != "root" {
            let parent = by_id
                .get(parent_id)
                .ok_or_else(|| DomainError::InvalidParent(format!("parent not found: {parent_id}")))?;
            if parent.is_template {
                return Err(DomainError::InvalidParent(format!(
                    "cannot nest page under template: {parent_id}"
                )));
            }
        }

        let mut id = String::new();
        for _ in 0..MAX_ID_ATTEMPTS {
            let cand = self.ids.next_short_id();
            if !by_id.contains_key(cand.as_str()) {
                id = cand;
                break;
            }
        }
        if id.is_empty() {
            return Err(DomainError::Validation(format!(
                "id collision: no unique id after {MAX_ID_ATTEMPTS} attempts"
            )));
        }

        let clean_icon = icon.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let folder = page_folder(clean_title, &id);
        let now = self.clock.now_iso();
        let fm = MainFrontmatter {
            id: id.clone(),
            title: clean_title.to_string(),
            parent_id: parent_id.to_string(),
            created: now.clone(),
            updated: now.clone(),
            icon: clean_icon.clone(),
            no_sync: false,
            is_template,
        };
        self.pages
            .write_page(&folder, &stringify_main(&fm, body))
            .await?;

        let meta = PageMeta {
            id,
            title: clean_title.to_string(),
            folder,
            parent_id: parent_id.to_string(),
            updated: now,
            links_out: extract_links(body).into_iter().map(|l| l.id).collect(),
            icon: clean_icon,
            no_sync: false,
            is_template,
        };
        self.cache.upsert_page(&meta, body).await?;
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
            is_template: fm.is_template,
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
            is_template: fm.is_template,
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
            is_template: fm.is_template,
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
        meta.is_template = fm.is_template;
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
            is_template: child_fm.is_template,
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
            is_template: child_fm.is_template,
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

        if meta.is_template && new_parent_id != "root" {
            return Err(DomainError::InvalidParent(
                "template pages must live at root".to_string(),
            ));
        }
        if new_parent_id != "root" {
            let target_parent = by_id.get(new_parent_id).ok_or_else(|| {
                DomainError::InvalidParent(format!("parent not found: {new_parent_id}"))
            })?;
            if target_parent.is_template {
                return Err(DomainError::InvalidParent(format!(
                    "cannot nest page under template: {new_parent_id}"
                )));
            }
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
            is_template: fm.is_template,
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
            is_template: fm.is_template,
        };
        self.cache.upsert_page(&next_meta, &body).await?;
        Ok(next_meta)
    }

    async fn update_meta_only(
        &self,
        id: &str,
        mutate: impl FnOnce(&mut MainFrontmatter),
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
        let (mut fm, body) = parse_main(&raw)?;
        let now = self.clock.now_iso();
        fm.id = id.to_string();
        fm.updated = now.clone();
        mutate(&mut fm);

        self.pages
            .write_page(&meta.folder, &stringify_main(&fm, &body))
            .await?;

        let next_meta = PageMeta {
            id: id.to_string(),
            title: fm.title,
            folder: meta.folder,
            parent_id: fm.parent_id,
            updated: now,
            links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
            icon: fm.icon,
            no_sync: fm.no_sync,
            is_template: fm.is_template,
        };
        self.cache.upsert_page(&next_meta, &body).await?;
        Ok(next_meta)
    }

    pub async fn set_icon(
        &self,
        id: &str,
        icon: Option<String>,
    ) -> Result<PageMeta, DomainError> {
        let next_icon = icon
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.update_meta_only(id, move |fm| {
            fm.icon = next_icon;
        })
        .await
    }

    pub async fn set_no_sync(&self, id: &str, no_sync: bool) -> Result<PageMeta, DomainError> {
        self.update_meta_only(id, move |fm| {
            fm.no_sync = no_sync;
        })
        .await
    }

    pub async fn set_is_template(
        &self,
        id: &str,
        is_template: bool,
    ) -> Result<PageMeta, DomainError> {
        if is_template {
            let view = self.cache.get_view().await?;
            if view.pages.iter().any(|p| p.parent_id == id) {
                return Err(DomainError::Validation(format!(
                    "cannot mark page with child pages as template: {id}"
                )));
            }
        }
        self.update_meta_only(id, move |fm| {
            fm.is_template = is_template;
            if is_template {
                fm.parent_id = "root".to_string();
            }
        })
        .await
    }

    pub async fn save_page_as_template(&self, page_id: &str) -> Result<PageMeta, DomainError> {
        let src_meta = self
            .cache
            .get_page_meta(page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {page_id}")))?;
        let raw = self
            .pages
            .read_page(&src_meta.folder)
            .await?
            .ok_or_else(|| {
                DomainError::NotFound(format!("page file missing: {}", src_meta.folder))
            })?;
        let (fm, body) = parse_main(&raw)?;
        let base = fm.title.trim();
        let title = if base.is_empty() {
            "Mẫu mới".to_string()
        } else if fm.is_template {
            format!("{base} (Bản sao)")
        } else {
            base.to_string()
        };
        let created = self
            .create_page_with_options(&title, "root", fm.icon, &body, true)
            .await?;
        self.pages
            .copy_assets(&src_meta.folder, &created.folder)
            .await?;
        Ok(created)
    }

    fn resolve_date_and_week(
        local_date: Option<&str>,
        week_label: Option<&str>,
        fallback_date: NaiveDate,
    ) -> (String, String) {
        let trimmed_date = local_date.map(str::trim).filter(|s| !s.is_empty());
        let parsed = trimmed_date.and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok());
        let parsed_date = parsed.unwrap_or(fallback_date);
        let date_ymd = parsed_date.format("%Y-%m-%d").to_string();
        let invalid_date_passed = trimmed_date.is_some() && parsed.is_none();
        let week = if invalid_date_passed {
            format_iso_week_label(parsed_date)
        } else {
            week_label
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format_iso_week_label(parsed_date))
        };
        (date_ymd, week)
    }

    async fn resolve_template_source(
        &self,
        kind: TemplateSourceKind,
        template_id: &str,
    ) -> Result<ResolvedTemplateSource, DomainError> {
        match kind {
            TemplateSourceKind::Builtin => {
                let tpl = find_builtin_template(template_id).ok_or_else(|| {
                    DomainError::NotFound(format!("template not found: {template_id}"))
                })?;
                Ok(ResolvedTemplateSource {
                    icon: Some(tpl.icon),
                    default_title: tpl.default_title,
                    raw_body: tpl.body,
                    source_folder: None,
                })
            }
            TemplateSourceKind::Custom => {
                let src_meta = self
                    .cache
                    .get_page_meta(template_id)
                    .await?
                    .ok_or_else(|| {
                        DomainError::NotFound(format!("template page not found: {template_id}"))
                    })?;
                let raw = self
                    .pages
                    .read_page(&src_meta.folder)
                    .await?
                    .ok_or_else(|| {
                        DomainError::NotFound(format!("template file missing: {}", src_meta.folder))
                    })?;
                let (fm, body) = parse_main(&raw)?;
                if !fm.is_template {
                    return Err(DomainError::Validation(format!(
                        "page is not a template: {template_id}"
                    )));
                }
                Ok(ResolvedTemplateSource {
                    icon: fm.icon,
                    default_title: format!("{} — {{{{date}}}}", fm.title),
                    raw_body: body,
                    source_folder: Some(src_meta.folder),
                })
            }
        }
    }

    pub async fn create_from_template(
        &self,
        input: &CreateFromTemplateInput,
        fallback_date: NaiveDate,
    ) -> Result<PageMeta, DomainError> {
        let (date_ymd, week_label) = Self::resolve_date_and_week(
            input.local_date.as_deref(),
            input.week_label.as_deref(),
            fallback_date,
        );
        let src = self
            .resolve_template_source(input.kind, &input.template_id)
            .await?;
        let final_title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                resolve_template_vars(&src.default_title, &date_ymd, &week_label, "")
            });
        let resolved_body =
            resolve_template_vars(&src.raw_body, &date_ymd, &week_label, &final_title);

        let created = self
            .create_page_with_options(&final_title, &input.parent_id, src.icon, &resolved_body, false)
            .await?;
        if let Some(src_folder) = src.source_folder {
            self.pages.copy_assets(&src_folder, &created.folder).await?;
        }
        Ok(created)
    }

    pub async fn apply_template_to_page(
        &self,
        input: &ApplyTemplateInput,
        fallback_date: NaiveDate,
    ) -> Result<PageDetail, DomainError> {
        let meta = self
            .cache
            .get_page_meta(&input.page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {}", input.page_id)))?;
        let raw = self
            .pages
            .read_page(&meta.folder)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page file missing: {}", meta.folder)))?;
        let (fm, existing_body) = parse_main(&raw)?;
        if fm.is_template {
            return Err(DomainError::Validation(format!(
                "cannot apply template onto a template page: {}",
                input.page_id
            )));
        }
        if !existing_body.trim().is_empty() {
            return Err(DomainError::Validation(format!(
                "cannot apply template onto a non-empty page: {}",
                input.page_id
            )));
        }

        let (date_ymd, week_label) = Self::resolve_date_and_week(
            input.local_date.as_deref(),
            input.week_label.as_deref(),
            fallback_date,
        );
        let src = self
            .resolve_template_source(input.kind, &input.template_id)
            .await?;

        let final_title = if let Some(explicit) = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            explicit.to_string()
        } else if fm.title.trim().is_empty() || fm.title.trim() == "Trang mới" {
            resolve_template_vars(&src.default_title, &date_ymd, &week_label, "")
        } else {
            fm.title.clone()
        };

        let resolved_body =
            resolve_template_vars(&src.raw_body, &date_ymd, &week_label, &final_title);
        let now = self.clock.now_iso();
        let next_icon = src.icon.or(fm.icon);

        let next_fm = MainFrontmatter {
            id: input.page_id.clone(),
            title: final_title.clone(),
            parent_id: fm.parent_id.clone(),
            created: fm.created,
            updated: now.clone(),
            icon: next_icon.clone(),
            no_sync: fm.no_sync,
            is_template: false,
        };
        self.pages
            .write_page(&meta.folder, &stringify_main(&next_fm, &resolved_body))
            .await?;

        if let Some(src_folder) = src.source_folder {
            if src_folder != meta.folder {
                self.pages.copy_assets(&src_folder, &meta.folder).await?;
            }
        }

        let next_meta = PageMeta {
            id: input.page_id.clone(),
            title: final_title,
            folder: meta.folder,
            parent_id: fm.parent_id,
            updated: now,
            links_out: extract_links(&resolved_body)
                .into_iter()
                .map(|l| l.id)
                .collect(),
            icon: next_icon,
            no_sync: fm.no_sync,
            is_template: false,
        };
        self.cache.upsert_page(&next_meta, &resolved_body).await?;
        Ok(PageDetail {
            meta: next_fm,
            body: resolved_body,
        })
    }

    pub async fn clone_builtin_template(&self, template_id: &str) -> Result<PageMeta, DomainError> {
        let tpl = find_builtin_template(template_id).ok_or_else(|| {
            DomainError::NotFound(format!("template not found: {template_id}"))
        })?;
        let title = format!("{} (Riêng)", tpl.name);
        self.create_page_with_options(&title, "root", Some(tpl.icon), &tpl.body, true)
            .await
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

        let parent_id = if fm.is_template || entry.deleted_from == "root" {
            "root".to_string()
        } else {
            match self.cache.get_page_meta(&entry.deleted_from).await? {
                Some(parent) if !parent.is_template => entry.deleted_from,
                _ => "root".to_string(),
            }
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
            is_template: fm.is_template,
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
            is_template: fm.is_template,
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
