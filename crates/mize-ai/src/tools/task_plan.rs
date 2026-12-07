use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Value};

use mize_domain::tasks::project_virtual_occurrences_in_range;
use mize_domain::{AiWorkspacePort, TaskFilter, TaskItem, TaskStatus};

use crate::prompt::ResolvedTimeContext;

use super::tasks::{
    parse_double_opt_str, parse_minutes_before, parse_task_repeat, resolve_reminder_input,
    validate_hm, validate_ymd, verify_page_exists,
};
use super::{err_json, req_str};

fn parse_hm_minutes(hm: &str) -> Option<i32> {
    let trimmed = hm.trim();
    if trimmed.len() != 5 || trimmed.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    let h: i32 = trimmed[..2].parse().ok()?;
    let m: i32 = trimmed[3..].parse().ok()?;
    if !(0..=23).contains(&h) || !(0..=59).contains(&m) {
        return None;
    }
    Some(h * 60 + m)
}

fn format_minutes_hm(mins: i32) -> String {
    format!("{:02}:{:02}", mins / 60, mins % 60)
}

pub(super) struct DayScheduleAnalysis {
    pub(super) busy_times: Vec<Value>,
    pub(super) suggested_free_slots: Vec<String>,
    pub(super) conflicts: Vec<String>,
}

pub(super) fn analyze_day_schedule(
    tasks: &[TaskItem],
    target_date: &str,
    excluded_ids: &HashSet<&str>,
    proposed_times: &[(&str, &str)],
    time_ctx: &ResolvedTimeContext,
) -> DayScheduleAnalysis {
    let mut existing_timed: Vec<(i32, bool, TaskItem)> = tasks
        .iter()
        .filter(|t| {
            t.status == TaskStatus::Todo
                && !excluded_ids.contains(t.id.as_str())
                && t.due_date.as_deref() == Some(target_date)
        })
        .filter_map(|t| {
            t.due_time
                .as_deref()
                .and_then(parse_hm_minutes)
                .map(|m| (m, false, t.clone()))
        })
        .collect();

    let candidates: Vec<TaskItem> = tasks
        .iter()
        .filter(|t| !excluded_ids.contains(t.id.as_str()))
        .cloned()
        .collect();
    for occ in project_virtual_occurrences_in_range(
        &candidates,
        target_date,
        target_date,
        &time_ctx.local_date,
    ) {
        if let Some(m) = occ
            .source_task
            .due_time
            .as_deref()
            .and_then(parse_hm_minutes)
        {
            existing_timed.push((m, true, occ.source_task));
        }
    }

    existing_timed.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    let busy_times: Vec<Value> = existing_timed
        .iter()
        .map(|(_, is_virtual, t)| {
            if *is_virtual {
                json!({
                    "id": t.id,
                    "sourceTaskId": t.id,
                    "title": t.title,
                    "dueTime": t.due_time.as_deref().unwrap_or(""),
                    "repeat": t.repeat,
                    "isVirtualOccurrence": true,
                })
            } else {
                json!({
                    "id": t.id,
                    "title": t.title,
                    "dueTime": t.due_time.as_deref().unwrap_or(""),
                })
            }
        })
        .collect();

    let mut occupied: Vec<(i32, String, String, bool)> = existing_timed
        .iter()
        .map(|(m, is_virtual, t)| {
            (
                *m,
                t.due_time.clone().unwrap_or_default(),
                t.title.clone(),
                *is_virtual,
            )
        })
        .collect();

    let mut conflicts = Vec::new();
    for (prop_title, prop_hm) in proposed_times {
        if let Some(prop_mins) = parse_hm_minutes(prop_hm) {
            for (occ_mins, occ_hm, occ_title, occ_virtual) in &occupied {
                if (prop_mins - occ_mins).abs() < 45 {
                    let suffix = if *occ_virtual {
                        " (lặp dự kiến)"
                    } else {
                        ""
                    };
                    conflicts.push(format!(
                        "{target_date} {prop_hm}: “{prop_title}” gần sát/trùng với “{occ_title}” lúc {occ_hm}{suffix}"
                    ));
                }
            }
            occupied.push((
                prop_mins,
                (*prop_hm).to_string(),
                (*prop_title).to_string(),
                false,
            ));
        }
    }

    let now_mins = if target_date == time_ctx.local_date {
        parse_hm_minutes(&time_ctx.local_time).unwrap_or(-1)
    } else {
        -1
    };

    let mut suggested_free_slots = Vec::new();
    let mut slot_mins = 8 * 60;
    while slot_mins <= 21 * 60 && suggested_free_slots.len() < 4 {
        if slot_mins > now_mins
            && occupied
                .iter()
                .all(|(occ_mins, _, _, _)| (slot_mins - occ_mins).abs() >= 60)
        {
            suggested_free_slots.push(format_minutes_hm(slot_mins));
        }
        slot_mins += 30;
    }

    DayScheduleAnalysis {
        busy_times,
        suggested_free_slots,
        conflicts,
    }
}

pub(super) async fn exec_propose_task_plan(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(summary) = req_str(args, "summary").map(str::to_string) else {
        return err_json("proposeTaskPlan: summary is required");
    };
    let Some(raw_items) = args.get("items").and_then(Value::as_array) else {
        return err_json("proposeTaskPlan: items phải là một mảng");
    };
    if raw_items.is_empty() || raw_items.len() > 20 {
        return err_json("proposeTaskPlan: items phải có từ 1 đến 20 mục");
    }

    let all_todo_tasks = match app.list_tasks(TaskFilter::default()).await {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let page_titles: HashMap<String, String> = app
        .list_pages(None)
        .await
        .map(|v| v.pages.into_iter().map(|p| (p.id, p.title)).collect())
        .unwrap_or_default();

    let mut seen_task_ids: HashSet<String> = HashSet::new();
    let mut touched_ids: HashSet<String> = HashSet::new();
    let mut proposed_by_date: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    let mut items_out: Vec<Value> = Vec::with_capacity(raw_items.len());

    for (idx, raw_item) in raw_items.iter().enumerate() {
        let Some(obj) = raw_item.as_object() else {
            return err_json(format!("proposeTaskPlan: items[{idx}] phải là object"));
        };
        let Some(op) = req_str(raw_item, "op") else {
            return err_json(format!("proposeTaskPlan: items[{idx}].op is required"));
        };
        let item_id = format!("p_{idx}");
        let reason = req_str(raw_item, "reason").map(str::to_string);

        match op {
            "create" => {
                let Some(title) = req_str(raw_item, "title").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].title is required"));
                };
                let due_date = match req_str(raw_item, "dueDate") {
                    Some(raw) => match validate_ymd(raw, "dueDate") {
                        Ok(v) => Some(v),
                        Err(e) => return err_json(e),
                    },
                    None => None,
                };
                let due_time = match req_str(raw_item, "dueTime") {
                    Some(raw) => match validate_hm(raw, "dueTime") {
                        Ok(v) => Some(v),
                        Err(e) => return err_json(e),
                    },
                    None => None,
                };
                let page_id = req_str(raw_item, "pageId").map(str::to_string);
                let page_title = if let Some(ref pid) = page_id {
                    match verify_page_exists(app, pid).await {
                        Ok(pt) => Some(pt),
                        Err(e) => return err_json(e),
                    }
                } else {
                    None
                };
                let minutes_before = match parse_minutes_before(obj.get("reminderMinutesBefore")) {
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let reminder_at = match resolve_reminder_input(
                    obj.get("reminderAt"),
                    minutes_before,
                    due_date.as_deref(),
                    due_time.as_deref(),
                    time_ctx.utc_offset_minutes,
                ) {
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let repeat = match parse_double_opt_str(Some(obj), "repeat") {
                    Ok(Some(Some(r))) => match parse_task_repeat(&r) {
                        Ok(valid) => Some(valid.as_str().to_string()),
                        Err(e) => return err_json(e),
                    },
                    Ok(_) => None,
                    Err(e) => return err_json(e),
                };
                let notes = obj
                    .get("notes")
                    .and_then(Value::as_str)
                    .map(str::to_string);

                if let (Some(d), Some(tm)) = (due_date.as_deref(), due_time.as_deref()) {
                    proposed_by_date
                        .entry(d.to_string())
                        .or_default()
                        .push((title.clone(), tm.to_string()));
                }

                items_out.push(json!({
                    "itemId": item_id,
                    "op": "create",
                    "title": title,
                    "dueDate": due_date,
                    "dueTime": due_time,
                    "reminderAt": reminder_at,
                    "repeat": repeat,
                    "pageId": page_id,
                    "pageTitle": page_title,
                    "notes": notes,
                    "reason": reason,
                }));
            }
            "update" => {
                let Some(task_id) = req_str(raw_item, "taskId").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].taskId is required"));
                };
                if !seen_task_ids.insert(task_id.clone()) {
                    return err_json(format!("proposeTaskPlan: taskId bị trùng trong kế hoạch: {task_id}"));
                }
                touched_ids.insert(task_id.clone());
                let prev_task = match app.get_task(&task_id).await {
                    Ok(Some(t)) => t,
                    Ok(None) => return err_json(format!("Không tìm thấy công việc: {task_id}")),
                    Err(e) => return err_json(e.to_string()),
                };

                let title_patch = match obj.get("title") {
                    None => None,
                    Some(Value::String(s)) => {
                        let clean = s.trim();
                        if clean.is_empty() {
                            return err_json("title không được rỗng");
                        }
                        Some(clean.to_string())
                    }
                    Some(_) => return err_json("title phải là chuỗi"),
                };
                let due_date_patch = match parse_double_opt_str(Some(obj), "dueDate") {
                    Ok(Some(Some(raw))) => match validate_ymd(&raw, "dueDate") {
                        Ok(v) => Some(Some(v)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let due_time_patch = match parse_double_opt_str(Some(obj), "dueTime") {
                    Ok(Some(Some(raw))) => match validate_hm(&raw, "dueTime") {
                        Ok(v) => Some(Some(v)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let page_id_patch = match parse_double_opt_str(Some(obj), "pageId") {
                    Ok(Some(Some(raw))) => match verify_page_exists(app, &raw).await {
                        Ok(_) => Some(Some(raw)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let repeat_patch = match parse_double_opt_str(Some(obj), "repeat") {
                    Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
                        Ok(valid) => Some(Some(valid.as_str().to_string())),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let notes_patch = match obj.get("notes") {
                    None => None,
                    Some(Value::Null) => Some(String::new()),
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => return err_json("notes phải là chuỗi"),
                };

                let eff_title = title_patch
                    .as_deref()
                    .unwrap_or(&prev_task.title)
                    .to_string();
                let eff_due_date = match &due_date_patch {
                    None => prev_task.due_date.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_due_time = match &due_time_patch {
                    None => prev_task.due_time.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let rem_at_val = obj.get("reminderAt");
                let mins_val = obj.get("reminderMinutesBefore");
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

                let eff_reminder_at = match &reminder_patch {
                    None => prev_task.reminder_at.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_page_id = match &page_id_patch {
                    None => prev_task.page_id.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_repeat: Option<String> = match &repeat_patch {
                    None => prev_task.repeat.map(|r| r.as_str().to_string()),
                    Some(opt) => opt.clone(),
                };
                let page_title = eff_page_id.and_then(|pid| page_titles.get(pid)).cloned();

                if let (Some(d), Some(tm)) = (eff_due_date, eff_due_time) {
                    proposed_by_date
                        .entry(d.to_string())
                        .or_default()
                        .push((eff_title.clone(), tm.to_string()));
                }

                let mut patch_map = serde_json::Map::new();
                if let Some(t) = title_patch {
                    patch_map.insert("title".to_string(), Value::String(t));
                }
                if let Some(dd) = &due_date_patch {
                    patch_map.insert(
                        "dueDate".to_string(),
                        dd.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(dt) = &due_time_patch {
                    patch_map.insert(
                        "dueTime".to_string(),
                        dt.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(ra) = &reminder_patch {
                    patch_map.insert(
                        "reminderAt".to_string(),
                        ra.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(pi) = &page_id_patch {
                    patch_map.insert(
                        "pageId".to_string(),
                        pi.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(rp) = &repeat_patch {
                    patch_map.insert(
                        "repeat".to_string(),
                        rp.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(n) = &notes_patch {
                    patch_map.insert("notes".to_string(), Value::String(n.clone()));
                }

                items_out.push(json!({
                    "itemId": item_id,
                    "op": "update",
                    "taskId": task_id,
                    "title": eff_title,
                    "dueDate": eff_due_date,
                    "dueTime": eff_due_time,
                    "reminderAt": eff_reminder_at,
                    "pageId": eff_page_id,
                    "pageTitle": page_title,
                    "repeat": eff_repeat,
                    "notes": notes_patch,
                    "reason": reason,
                    "patch": Value::Object(patch_map),
                    "prevTask": prev_task,
                }));
            }
            "complete" | "delete" => {
                let Some(task_id) = req_str(raw_item, "taskId").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].taskId is required"));
                };
                if !seen_task_ids.insert(task_id.clone()) {
                    return err_json(format!("proposeTaskPlan: taskId bị trùng trong kế hoạch: {task_id}"));
                }
                touched_ids.insert(task_id.clone());
                let prev_task = match app.get_task(&task_id).await {
                    Ok(Some(t)) => t,
                    Ok(None) => return err_json(format!("Không tìm thấy công việc: {task_id}")),
                    Err(e) => return err_json(e.to_string()),
                };
                let page_title = prev_task
                    .page_id
                    .as_deref()
                    .and_then(|pid| page_titles.get(pid))
                    .cloned();

                if op == "complete" {
                    let done = match obj.get("done") {
                        None | Some(Value::Null) => true,
                        Some(Value::Bool(b)) => *b,
                        Some(_) => return err_json("done phải là boolean"),
                    };
                    items_out.push(json!({
                        "itemId": item_id,
                        "op": "complete",
                        "taskId": task_id,
                        "title": prev_task.title,
                        "done": done,
                        "pageId": prev_task.page_id,
                        "pageTitle": page_title,
                        "reason": reason,
                        "prevTask": prev_task,
                    }));
                } else {
                    items_out.push(json!({
                        "itemId": item_id,
                        "op": "delete",
                        "taskId": task_id,
                        "title": prev_task.title,
                        "pageId": prev_task.page_id,
                        "pageTitle": page_title,
                        "reason": reason,
                        "prevTask": prev_task,
                    }));
                }
            }
            other => {
                return err_json(format!(
                    "proposeTaskPlan: op không hợp lệ (create | update | complete | delete): {other}"
                ));
            }
        }
    }

    let excluded_refs: HashSet<&str> = touched_ids.iter().map(String::as_str).collect();
    let mut conflicts: Vec<String> = Vec::new();
    let mut free_slots: Vec<String> = Vec::new();
    let mut free_slots_by_date: Vec<Value> = Vec::new();

    for (date, slots) in &proposed_by_date {
        let slot_refs: Vec<(&str, &str)> = slots
            .iter()
            .map(|(title, hm)| (title.as_str(), hm.as_str()))
            .collect();
        let sched =
            analyze_day_schedule(&all_todo_tasks, date, &excluded_refs, &slot_refs, time_ctx);
        conflicts.extend(sched.conflicts);
        if !sched.suggested_free_slots.is_empty() {
            free_slots_by_date.push(json!({
                "date": date,
                "slots": sched.suggested_free_slots,
            }));
        }
        if date == &time_ctx.local_date || free_slots.is_empty() {
            free_slots = sched.suggested_free_slots;
        }
    }

    json!({
        "proposal": true,
        "kind": "taskPlan",
        "summary": summary,
        "conflicts": conflicts,
        "suggestedFreeSlots": free_slots,
        "suggestedFreeSlotsByDate": free_slots_by_date,
        "items": items_out,
    })
}
