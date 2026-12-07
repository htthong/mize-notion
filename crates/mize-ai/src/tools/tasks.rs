use std::collections::{HashMap, HashSet};

use chrono::{Duration, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat, TimeZone, Utc};
use serde_json::{json, Value};

use mize_domain::tasks::{project_virtual_occurrences_in_range, ProjectedTaskOccurrence};
use mize_domain::text::fold_vi;
use mize_domain::{
    canonicalize_utc_iso, AiWorkspacePort, CreateTaskInput, TaskFilter, TaskItem, TaskRepeat,
    TaskStatus, UpdateTaskInput,
};

use crate::prompt::ResolvedTimeContext;

use super::task_plan::analyze_day_schedule;
use super::{err_json, req_str};

const MAX_AI_PROJECTION_DAYS: i64 = 90;

enum ListedTaskEntry {
    Real(TaskItem),
    Virtual(ProjectedTaskOccurrence),
}

impl ListedTaskEntry {
    fn sort_due_date(&self) -> &str {
        match self {
            Self::Real(t) => t.due_date.as_deref().unwrap_or("9999-99-99"),
            Self::Virtual(occ) => occ.occurrence_date.as_str(),
        }
    }

    fn is_virtual(&self) -> bool {
        matches!(self, Self::Virtual(_))
    }

    fn task(&self) -> &TaskItem {
        match self {
            Self::Real(t) => t,
            Self::Virtual(occ) => &occ.source_task,
        }
    }
}

fn clamp_projection_end(from_ymd: &str, to_ymd: &str, today_ymd: &str) -> Option<String> {
    let from_d = NaiveDate::parse_from_str(from_ymd, "%Y-%m-%d").ok()?;
    let to_d = NaiveDate::parse_from_str(to_ymd, "%Y-%m-%d").ok()?;
    let today_d = NaiveDate::parse_from_str(today_ymd, "%Y-%m-%d").ok()?;
    if from_d > to_d {
        return None;
    }
    let cap_end = from_d.max(today_d) + Duration::days(MAX_AI_PROJECTION_DAYS);
    let clamped = to_d.min(cap_end);
    if from_d > clamped {
        return None;
    }
    Some(clamped.format("%Y-%m-%d").to_string())
}

pub(super) fn validate_ymd(raw: &str, field: &str) -> Result<String, String> {
    let s = raw.trim();
    let ok_shape = s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
        && NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok();
    if !ok_shape {
        return Err(format!("{field} phải có định dạng YYYY-MM-DD: {s}"));
    }
    Ok(s.to_string())
}

pub(super) fn validate_hm(raw: &str, field: &str) -> Result<String, String> {
    let s = raw.trim();
    let ok_shape = s.len() == 5
        && s.bytes().enumerate().all(|(i, b)| match i {
            2 => b == b':',
            _ => b.is_ascii_digit(),
        })
        && NaiveTime::parse_from_str(s, "%H:%M").is_ok();
    if !ok_shape {
        return Err(format!("{field} phải có định dạng HH:MM: {s}"));
    }
    Ok(s.to_string())
}

fn parse_naive_local_datetime(raw: &str) -> Option<NaiveDateTime> {
    for fmt in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(raw, fmt) {
            return Some(dt);
        }
    }
    None
}

fn local_dt_to_utc_iso(dt: NaiveDateTime, utc_offset_minutes: i32) -> Result<String, String> {
    if !(-720..=840).contains(&utc_offset_minutes) {
        return Err(format!("utcOffsetMinutes không hợp lệ: {utc_offset_minutes}"));
    }
    let offset = FixedOffset::east_opt(utc_offset_minutes * 60)
        .ok_or_else(|| format!("utcOffsetMinutes không hợp lệ: {utc_offset_minutes}"))?;
    let local_dt = offset
        .from_local_datetime(&dt)
        .single()
        .ok_or_else(|| "Không thể quy đổi mốc giờ địa phương sang UTC".to_string())?;
    Ok(local_dt
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn time_ctx_to_utc_iso(time_ctx: &ResolvedTimeContext) -> String {
    let d = NaiveDate::parse_from_str(&time_ctx.local_date, "%Y-%m-%d")
        .unwrap_or_else(|_| Utc::now().date_naive());
    let t = NaiveTime::parse_from_str(&time_ctx.local_time, "%H:%M")
        .unwrap_or_else(|_| NaiveTime::from_hms_opt(0, 0, 0).expect("00:00"));
    local_dt_to_utc_iso(d.and_time(t), time_ctx.utc_offset_minutes)
        .unwrap_or_else(|_| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub(super) fn parse_minutes_before(val: Option<&Value>) -> Result<Option<i64>, String> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) if n.as_i64().is_some() => Ok(n.as_i64()),
        Some(_) => Err("reminderMinutesBefore phải là số nguyên hoặc null".to_string()),
    }
}

pub fn resolve_reminder_input(
    reminder_at: Option<&Value>,
    minutes_before: Option<i64>,
    due_date: Option<&str>,
    due_time: Option<&str>,
    utc_offset_minutes: i32,
) -> Result<Option<String>, String> {
    if let Some(val) = reminder_at {
        match val {
            Value::Null => {}
            Value::String(raw) => {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    if let Ok(canon) = canonicalize_utc_iso(trimmed) {
                        return Ok(Some(canon));
                    }
                    if let Some(naive) = parse_naive_local_datetime(trimmed) {
                        return local_dt_to_utc_iso(naive, utc_offset_minutes).map(Some);
                    }
                    return Err(format!(
                        "reminderAt không hợp lệ (dùng ISO RFC3339 hoặc YYYY-MM-DDTHH:MM): {trimmed}"
                    ));
                }
            }
            _ => {
                return Err("reminderAt phải là chuỗi thời gian hoặc null".to_string());
            }
        }
    }

    if let Some(mins) = minutes_before {
        if !(0..=10080).contains(&mins) {
            return Err("reminderMinutesBefore phải nằm trong khoảng 0..=10080".to_string());
        }
        let date_str = due_date
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Cần có dueDate để tính reminderMinutesBefore".to_string())?;
        let d = NaiveDate::parse_from_str(date_str, "%Y-%m-%d")
            .map_err(|_| format!("dueDate không hợp lệ: {date_str}"))?;
        let time_str = due_time
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("09:00");
        let t = NaiveTime::parse_from_str(time_str, "%H:%M")
            .map_err(|_| format!("dueTime không hợp lệ: {time_str}"))?;
        let fire_local = d.and_time(t) - Duration::minutes(mins);
        return local_dt_to_utc_iso(fire_local, utc_offset_minutes).map(Some);
    }

    Ok(None)
}

async fn resolve_page_title(app: &dyn AiWorkspacePort, page_id: Option<&str>) -> Option<String> {
    let pid = page_id.map(str::trim).filter(|s| !s.is_empty())?;
    app.get_page(pid).await.ok().flatten().map(|d| d.meta.title)
}

pub(super) async fn verify_page_exists(
    app: &dyn AiWorkspacePort,
    page_id: &str,
) -> Result<String, String> {
    let clean = page_id.trim();
    if clean.is_empty() {
        return Err("pageId không được rỗng".to_string());
    }
    match app.get_page(clean).await {
        Ok(Some(detail)) => Ok(detail.meta.title),
        Ok(None) => Err(format!("Không tìm thấy trang với pageId: {clean}")),
        Err(e) => Err(e.to_string()),
    }
}

pub(super) fn parse_double_opt_str(
    obj: Option<&serde_json::Map<String, Value>>,
    key: &str,
) -> Result<Option<Option<String>>, String> {
    let Some(map) = obj else {
        return Ok(None);
    };
    let Some(val) = map.get(key) else {
        return Ok(None);
    };
    match val {
        Value::Null => Ok(Some(None)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(Some(None))
            } else {
                Ok(Some(Some(trimmed.to_string())))
            }
        }
        _ => Err(format!("{key} phải là chuỗi hoặc null")),
    }
}

pub(super) fn parse_task_repeat(raw: &str) -> Result<TaskRepeat, String> {
    TaskRepeat::parse(raw).ok_or_else(|| {
        format!(
            "repeat không hợp lệ (chọn daily, weekdays hoặc weekly): {}",
            raw.trim()
        )
    })
}

pub(super) async fn exec_list_tasks(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let overdue_only = args
        .get("overdueOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let status = if overdue_only {
        Some(TaskStatus::Todo)
    } else {
        match args.get("status").and_then(Value::as_str).map(str::trim) {
            None | Some("") | Some("todo") => Some(TaskStatus::Todo),
            Some("done") => Some(TaskStatus::Done),
            Some("all") => None,
            Some(other) => return err_json(format!("listTasks: status không hợp lệ: {other}")),
        }
    };

    let from_date = match req_str(args, "fromDate") {
        Some(s) => match validate_ymd(s, "fromDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let to_date = match req_str(args, "toDate") {
        Some(s) => match validate_ymd(s, "toDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let single_day = match (&from_date, &to_date) {
        (Some(a), Some(b)) if a == b => Some(a.clone()),
        _ => None,
    };

    let filter = TaskFilter {
        status,
        page_id: req_str(args, "pageId").map(str::to_string),
        from_date: from_date.clone(),
        to_date: to_date.clone(),
        include_undated: args.get("includeUndated").and_then(Value::as_bool),
    };

    let mut real_tasks = match app.list_tasks(filter.clone()).await {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let should_project =
        !overdue_only && status != Some(TaskStatus::Done) && filter.to_date.is_some();

    let (day_schedule, virtual_occurrences) = if should_project {
        let all_for_proj = match app
            .list_tasks(TaskFilter {
                page_id: filter.page_id.clone(),
                ..Default::default()
            })
            .await
        {
            Ok(list) => list,
            Err(e) => return err_json(e.to_string()),
        };
        let sched = single_day
            .as_deref()
            .map(|day| analyze_day_schedule(&all_for_proj, day, &HashSet::new(), &[], time_ctx));
        let proj_from = filter
            .from_date
            .as_deref()
            .unwrap_or(time_ctx.local_date.as_str());
        let virtuals = filter
            .to_date
            .as_deref()
            .and_then(|to| clamp_projection_end(proj_from, to, &time_ctx.local_date))
            .map(|clamped_to| {
                project_virtual_occurrences_in_range(
                    &all_for_proj,
                    proj_from,
                    &clamped_to,
                    &time_ctx.local_date,
                )
            })
            .unwrap_or_default();
        (sched, virtuals)
    } else {
        let sched = single_day
            .as_deref()
            .map(|day| analyze_day_schedule(&real_tasks, day, &HashSet::new(), &[], time_ctx));
        (sched, Vec::new())
    };

    if overdue_only {
        let today = time_ctx.local_date.as_str();
        real_tasks.retain(|t| t.due_date.as_deref().is_some_and(|d| d < today));
    }

    let mut entries: Vec<ListedTaskEntry> = real_tasks
        .into_iter()
        .map(ListedTaskEntry::Real)
        .chain(virtual_occurrences.into_iter().map(ListedTaskEntry::Virtual))
        .collect();

    if let Some(q) = req_str(args, "q") {
        let fq = fold_vi(q).trim().to_string();
        if !fq.is_empty() {
            entries.retain(|entry| {
                let t = entry.task();
                fold_vi(&t.title).contains(&fq) || fold_vi(&t.notes).contains(&fq)
            });
        }
    }

    if should_project {
        entries.sort_by(|a, b| {
            a.sort_due_date()
                .cmp(b.sort_due_date())
                .then_with(|| a.is_virtual().cmp(&b.is_virtual()))
                .then_with(|| a.task().due_time.is_none().cmp(&b.task().due_time.is_none()))
                .then_with(|| {
                    a.task()
                        .due_time
                        .as_deref()
                        .unwrap_or("")
                        .cmp(b.task().due_time.as_deref().unwrap_or(""))
                })
                .then_with(|| a.task().created.cmp(&b.task().created))
                .then_with(|| a.task().id.cmp(&b.task().id))
        });
    }

    let total = entries.len();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 100) as usize)
        .unwrap_or(50);
    let truncated = total > limit;
    entries.truncate(limit);

    let page_titles: HashMap<String, String> = app
        .list_pages(None)
        .await
        .map(|v| v.pages.into_iter().map(|p| (p.id, p.title)).collect())
        .unwrap_or_default();

    let rows: Vec<Value> = entries
        .into_iter()
        .map(|entry| match entry {
            ListedTaskEntry::Real(task) => {
                let page_title = task
                    .page_id
                    .as_deref()
                    .and_then(|pid| page_titles.get(pid))
                    .cloned();
                let mut val = serde_json::to_value(&task).unwrap_or(Value::Null);
                if let Some(obj) = val.as_object_mut() {
                    if let Some(pt) = page_title {
                        obj.insert("pageTitle".to_string(), Value::String(pt));
                    }
                }
                val
            }
            ListedTaskEntry::Virtual(occ) => {
                let src = occ.source_task;
                let page_title = src
                    .page_id
                    .as_deref()
                    .and_then(|pid| page_titles.get(pid))
                    .cloned();
                let mut map = serde_json::Map::new();
                map.insert(
                    "id".to_string(),
                    Value::String(format!("{}::{}", src.id, occ.occurrence_date)),
                );
                map.insert("sourceTaskId".to_string(), Value::String(src.id));
                if let Some(s_due) = src.due_date {
                    map.insert("sourceDueDate".to_string(), Value::String(s_due));
                }
                map.insert("isVirtualOccurrence".to_string(), Value::Bool(true));
                map.insert("fileName".to_string(), Value::String(src.file_name));
                map.insert("title".to_string(), Value::String(src.title));
                map.insert("status".to_string(), Value::String("todo".to_string()));
                map.insert("dueDate".to_string(), Value::String(occ.occurrence_date));
                if let Some(dt) = src.due_time {
                    map.insert("dueTime".to_string(), Value::String(dt));
                }
                if let Some(rep) = src.repeat {
                    map.insert("repeat".to_string(), json!(rep));
                }
                if let Some(pid) = src.page_id {
                    map.insert("pageId".to_string(), Value::String(pid));
                }
                if let Some(pt) = page_title {
                    map.insert("pageTitle".to_string(), Value::String(pt));
                }
                map.insert("notes".to_string(), Value::String(src.notes));
                map.insert("created".to_string(), Value::String(src.created));
                map.insert("updated".to_string(), Value::String(src.updated));
                Value::Object(map)
            }
        })
        .collect();

    let mut out = json!({
        "today": time_ctx.local_date,
        "total": total,
        "truncated": truncated,
        "tasks": rows,
    });
    if let (Some(sched), Some(obj)) = (day_schedule, out.as_object_mut()) {
        obj.insert("busyTimes".to_string(), Value::Array(sched.busy_times));
        obj.insert(
            "suggestedFreeSlots".to_string(),
            json!(sched.suggested_free_slots),
        );
    }
    out
}

pub(super) async fn exec_create_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(title) = req_str(args, "title") else {
        return err_json("createTask: title is required");
    };
    let due_date = match req_str(args, "dueDate") {
        Some(raw) => match validate_ymd(raw, "dueDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let due_time = match req_str(args, "dueTime") {
        Some(raw) => match validate_hm(raw, "dueTime") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };

    let page_id = req_str(args, "pageId").map(str::to_string);
    let page_title = if let Some(ref pid) = page_id {
        match verify_page_exists(app, pid).await {
            Ok(pt) => Some(pt),
            Err(e) => return err_json(e),
        }
    } else {
        None
    };

    let minutes_before = match parse_minutes_before(args.get("reminderMinutesBefore")) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let reminder_at = match resolve_reminder_input(
        args.get("reminderAt"),
        minutes_before,
        due_date.as_deref(),
        due_time.as_deref(),
        time_ctx.utc_offset_minutes,
    ) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };

    let repeat = match parse_double_opt_str(args.as_object(), "repeat") {
        Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        Ok(_) => None,
        Err(e) => return err_json(e),
    };

    let notes = args
        .get("notes")
        .and_then(Value::as_str)
        .map(str::to_string);

    match app
        .create_task(CreateTaskInput {
            title: title.to_string(),
            due_date,
            due_time,
            reminder_at,
            repeat,
            page_id,
            notes,
        })
        .await
    {
        Ok(task) => json!({
            "action": "create",
            "task": task,
            "pageTitle": page_title,
        }),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_update_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("updateTask: id is required");
    };
    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };

    let obj = args.as_object();
    let title = match obj.and_then(|m| m.get("title")) {
        None => None,
        Some(Value::String(s)) => {
            let clean = s.trim();
            if clean.is_empty() {
                return err_json("updateTask: title không được rỗng");
            }
            Some(clean.to_string())
        }
        Some(_) => return err_json("updateTask: title phải là chuỗi"),
    };

    let due_date_patch = match parse_double_opt_str(obj, "dueDate") {
        Ok(Some(Some(raw))) => match validate_ymd(&raw, "dueDate") {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };
    let due_time_patch = match parse_double_opt_str(obj, "dueTime") {
        Ok(Some(Some(raw))) => match validate_hm(&raw, "dueTime") {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };
    let page_id_patch = match parse_double_opt_str(obj, "pageId") {
        Ok(Some(Some(pid))) => match verify_page_exists(app, &pid).await {
            Ok(_) => Some(Some(pid)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };

    let eff_due_date = match &due_date_patch {
        None => prev_task.due_date.as_deref(),
        Some(opt) => opt.as_deref(),
    };
    let eff_due_time = match &due_time_patch {
        None => prev_task.due_time.as_deref(),
        Some(opt) => opt.as_deref(),
    };

    let rem_at_val = obj.and_then(|m| m.get("reminderAt"));
    let mins_val = obj.and_then(|m| m.get("reminderMinutesBefore"));
    let minutes_before = match parse_minutes_before(mins_val) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let reminder_patch: Option<Option<String>> = if rem_at_val.is_some() || mins_val.is_some() {
        match resolve_reminder_input(
            rem_at_val,
            minutes_before,
            eff_due_date,
            eff_due_time,
            time_ctx.utc_offset_minutes,
        ) {
            Ok(opt) => Some(opt),
            Err(e) => return err_json(e),
        }
    } else {
        None
    };

    let repeat_patch: Option<Option<TaskRepeat>> = match parse_double_opt_str(obj, "repeat") {
        Ok(None) => None,
        Ok(Some(None)) => Some(None),
        Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Err(e) => return err_json(e),
    };

    let status_patch = match obj.and_then(|m| m.get("status")) {
        None => None,
        Some(Value::String(s)) => match TaskStatus::parse(s) {
            Some(st) => Some(st),
            None => return err_json(format!("status không hợp lệ: {s}")),
        },
        Some(_) => return err_json("status phải là todo hoặc done"),
    };

    let notes_patch = match obj.and_then(|m| m.get("notes")) {
        None => None,
        Some(Value::Null) => Some(String::new()),
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return err_json("notes phải là chuỗi"),
    };

    let completing_recurring = status_patch == Some(TaskStatus::Done)
        && prev_task.status == TaskStatus::Todo;
    let has_other_fields = title.is_some()
        || due_date_patch.is_some()
        || due_time_patch.is_some()
        || reminder_patch.is_some()
        || repeat_patch.is_some()
        || page_id_patch.is_some()
        || notes_patch.is_some();

    if completing_recurring {
        if has_other_fields {
            if let Err(e) = app
                .update_task(
                    id,
                    UpdateTaskInput {
                        title,
                        due_date: due_date_patch,
                        due_time: due_time_patch,
                        reminder_at: reminder_patch,
                        repeat: repeat_patch,
                        page_id: page_id_patch,
                        notes: notes_patch,
                        status: None,
                    },
                )
                .await
            {
                return err_json(e.to_string());
            }
        }
        return match app
            .toggle_task_with_next(id, true, Some(time_ctx.utc_offset_minutes))
            .await
        {
            Ok((task, spawned)) => {
                let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
                let mut out = json!({
                    "action": "update",
                    "task": task,
                    "prevTask": prev_task,
                    "pageTitle": page_title,
                });
                if let (Some(obj), Some(sp)) = (out.as_object_mut(), spawned) {
                    obj.insert("spawnedTask".to_string(), json!(sp));
                }
                out
            }
            Err(e) => err_json(e.to_string()),
        };
    }

    match app
        .update_task(
            id,
            UpdateTaskInput {
                title,
                due_date: due_date_patch,
                due_time: due_time_patch,
                reminder_at: reminder_patch,
                repeat: repeat_patch,
                page_id: page_id_patch,
                notes: notes_patch,
                status: status_patch,
            },
        )
        .await
    {
        Ok(task) => {
            let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
            json!({
                "action": "update",
                "task": task,
                "prevTask": prev_task,
                "pageTitle": page_title,
            })
        }
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_complete_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("completeTask: id is required");
    };
    let done = args.get("done").and_then(Value::as_bool).unwrap_or(true);
    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };

    match app
        .toggle_task_with_next(id, done, Some(time_ctx.utc_offset_minutes))
        .await
    {
        Ok((task, spawned)) => {
            let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
            let mut out = json!({
                "action": "complete",
                "done": done,
                "task": task,
                "prevTask": prev_task,
                "pageTitle": page_title,
            });
            if let (Some(obj), Some(sp)) = (out.as_object_mut(), spawned) {
                obj.insert("spawnedTask".to_string(), json!(sp));
            }
            out
        }
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_reschedule_tasks(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(mode) = req_str(args, "mode") else {
        return err_json("rescheduleTasks: mode is required (overdue | ids)");
    };
    if mode != "overdue" && mode != "ids" {
        return err_json(format!("rescheduleTasks: mode không hợp lệ: {mode}"));
    }
    let Some(raw_target_date) = req_str(args, "targetDate") else {
        return err_json("rescheduleTasks: targetDate is required");
    };
    let target_date = match validate_ymd(raw_target_date, "targetDate") {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let target_time = match req_str(args, "targetTime") {
        Some(raw) => match validate_hm(raw, "targetTime") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let clear_past_reminders = args
        .get("clearPastReminders")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let open_tasks = match app
        .list_tasks(TaskFilter {
            status: Some(TaskStatus::Todo),
            ..Default::default()
        })
        .await
    {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let targets: Vec<TaskItem> = if mode == "overdue" {
        let today = time_ctx.local_date.as_str();
        open_tasks
            .into_iter()
            .filter(|t| t.due_date.as_deref().is_some_and(|d| d < today))
            .collect()
    } else {
        let Some(arr) = args.get("taskIds").and_then(Value::as_array) else {
            return err_json("rescheduleTasks: taskIds array is required when mode=ids");
        };
        let wanted: HashSet<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if wanted.is_empty() {
            return err_json("rescheduleTasks: taskIds không được rỗng");
        }
        open_tasks
            .into_iter()
            .filter(|t| wanted.contains(&t.id))
            .collect()
    };

    if targets.is_empty() {
        return json!({
            "action": "reschedule",
            "targetDate": target_date,
            "count": 0,
            "updated": [],
            "prevTasks": [],
            "message": "Không có công việc chưa xong nào khớp điều kiện cần dời."
        });
    }

    if !confirm {
        let preview_tasks: Vec<Value> = targets
            .iter()
            .map(|t| {
                json!({
                    "id": t.id,
                    "title": t.title,
                    "fromDate": t.due_date,
                    "toDate": target_date,
                })
            })
            .collect();
        return json!({
            "needsConfirm": true,
            "preview": {
                "mode": mode,
                "targetDate": target_date,
                "targetTime": target_time,
                "count": targets.len(),
                "tasks": preview_tasks,
            }
        });
    }

    let now_utc_iso = time_ctx_to_utc_iso(time_ctx);
    let mut updated = Vec::with_capacity(targets.len());
    let mut prev_tasks = Vec::with_capacity(targets.len());

    for prev in targets {
        let clear_rem = clear_past_reminders
            && prev
                .reminder_at
                .as_deref()
                .is_some_and(|rem| {
                    canonicalize_utc_iso(rem)
                        .map(|c| c < now_utc_iso)
                        .unwrap_or(true)
                });
        let patch = UpdateTaskInput {
            due_date: Some(Some(target_date.clone())),
            due_time: target_time.as_ref().map(|tm| Some(tm.clone())),
            reminder_at: if clear_rem { Some(None) } else { None },
            ..Default::default()
        };
        match app.update_task(&prev.id, patch).await {
            Ok(next) => {
                prev_tasks.push(prev);
                updated.push(next);
            }
            Err(e) => return err_json(e.to_string()),
        }
    }

    json!({
        "action": "reschedule",
        "targetDate": target_date,
        "targetTime": target_time,
        "count": updated.len(),
        "updated": updated,
        "prevTasks": prev_tasks,
    })
}

pub(super) async fn exec_delete_task(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("deleteTask: id is required");
    };
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };
    let page_title = resolve_page_title(app, prev_task.page_id.as_deref()).await;

    if !confirm {
        return json!({
            "needsConfirm": true,
            "preview": {
                "id": prev_task.id,
                "title": prev_task.title,
                "status": prev_task.status,
                "dueDate": prev_task.due_date,
                "dueTime": prev_task.due_time,
                "pageId": prev_task.page_id,
                "pageTitle": page_title,
            }
        });
    }

    match app.delete_task(id).await {
        Ok(deleted) => json!({
            "action": "delete",
            "deleted": deleted,
            "id": id,
            "prevTask": prev_task,
            "pageTitle": page_title,
        }),
        Err(e) => err_json(e.to_string()),
    }
}
