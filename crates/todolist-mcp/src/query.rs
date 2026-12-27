use chrono::{DateTime, FixedOffset, Local, NaiveDate};
use rmcp::schemars;
use serde::de::value::{Error as EnumError, StrDeserializer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use task_core::{Task, Workspace};

pub(crate) const MAX_QUERY_CHARS: usize = 128;
const MAX_FUZZY_QUERY_CHARS: usize = 64;
const MAX_TAG_FILTERS: usize = 50;
const MAX_TAG_FILTER_BYTES: usize = 512;
const MAX_UTC_OFFSET_MINUTES: i32 = 840;
const SEARCH_FIELDS: &[&str] = &[
    "title",
    "description",
    "subtasks",
    "acceptance_criteria",
    "dependencies",
    "tags",
    "files",
];

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Projection {
    #[default]
    Compact,
    Full,
    Ids,
}
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum MatchMode {
    Exact,
    #[default]
    Contains,
    /// Match 1–4 whitespace-separated terms anywhere across the selected fields.
    AllTerms,
    Fuzzy,
}
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Archive {
    #[default]
    Active,
    Archived,
    All,
}
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Sort {
    #[default]
    Manual,
    Relevance,
    DueDate,
    CompletedAt,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct Filter {
    /// Use 1–128 Unicode characters with some nonblank content. A normalized fuzzy query allows at most 64.
    #[schemars(length(min = 1, max = MAX_QUERY_CHARS))]
    pub query: Option<String>,
    /// Search fields. Omit to search all supported fields; files searches filenames.
    #[schemars(length(min = 1, max = SEARCH_FIELDS.len()), extend("items" = json!({"type":"string","enum":SEARCH_FIELDS})))]
    pub fields: Option<Vec<String>>,
    pub match_mode: MatchMode,
    pub project_id: Option<String>,
    #[schemars(with = "Option<Vec<crate::TaskStatusInput>>", length(min = 1))]
    pub statuses: Option<Vec<String>>,
    #[schemars(with = "Option<Vec<crate::PriorityInput>>", length(min = 1))]
    pub priorities: Option<Vec<String>>,
    /// Exact normalized tag filters. Each tag may use at most 512 UTF-8 bytes.
    #[schemars(length(max = MAX_TAG_FILTERS))]
    pub tags: Option<Vec<String>>,
    pub archived: Archive,
    /// Inclusive YYYY-MM-DD bound. Must be on or before due_to if also provided.
    pub due_from: Option<String>,
    /// Inclusive YYYY-MM-DD bound.
    pub due_to: Option<String>,
    /// Inclusive YYYY-MM-DD bound. Must be on or before completed_to if also provided.
    pub completed_from: Option<String>,
    /// Inclusive YYYY-MM-DD bound.
    pub completed_to: Option<String>,
    pub has_attachments: Option<bool>,
    pub has_images: Option<bool>,
    /// Completion calendar dates use this fixed UTC offset; omit for server local offset.
    #[schemars(range(min = -MAX_UTC_OFFSET_MINUTES, max = MAX_UTC_OFFSET_MINUTES))]
    pub utc_offset_minutes: Option<i32>,
}

fn valid_enum<'a, T: Deserialize<'a>>(value: &'a str) -> bool {
    T::deserialize(StrDeserializer::<EnumError>::new(value)).is_ok()
}

fn fold(c: char) -> std::char::ToLowercase {
    if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
        char::from_u32(c as u32 - 0xfee0).unwrap()
    } else {
        c
    }
    .to_lowercase()
}

fn folded(value: &str) -> impl Iterator<Item = char> + '_ {
    value.chars().filter(|c| !c.is_whitespace()).flat_map(fold)
}

pub fn normalized(value: &str) -> String {
    folded(value).collect()
}
pub fn calendar(value: &str) -> Result<NaiveDate, String> {
    let date = NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| "expected real YYYY-MM-DD calendar date")?;
    if date.format("%Y-%m-%d").to_string() != value || value.starts_with("0000") {
        return Err("expected real YYYY-MM-DD calendar date".into());
    }
    Ok(date)
}
pub fn offset(minutes: Option<i32>) -> Result<FixedOffset, String> {
    match minutes {
        Some(m) if (-MAX_UTC_OFFSET_MINUTES..=MAX_UTC_OFFSET_MINUTES).contains(&m) => {
            Ok(FixedOffset::east_opt(m * 60).unwrap())
        }
        Some(_) => Err(format!(
            "utc_offset_minutes must be -{MAX_UTC_OFFSET_MINUTES} through {MAX_UTC_OFFSET_MINUTES}"
        )),
        None => Ok(*Local::now().offset()),
    }
}
impl Filter {
    pub fn validate(&self) -> Result<(), String> {
        offset(self.utc_offset_minutes)?;
        for (start, end) in [
            (&self.due_from, &self.due_to),
            (&self.completed_from, &self.completed_to),
        ] {
            if let Some(value) = start {
                calendar(value)?;
            }
            if let Some(value) = end {
                calendar(value)?;
            }
            if start.as_ref().zip(end.as_ref()).is_some_and(|(a, b)| a > b) {
                return Err("date range start exceeds end".into());
            }
        }
        if self
            .query
            .as_ref()
            .is_some_and(|q| normalized(q).is_empty() || q.chars().count() > MAX_QUERY_CHARS)
        {
            return Err(format!(
                "query must be nonblank and at most {MAX_QUERY_CHARS} Unicode characters"
            ));
        }
        if self.match_mode == MatchMode::AllTerms
            && self
                .query
                .as_deref()
                .is_none_or(|q| q.split_whitespace().count() > 4)
        {
            return Err("all_terms requires 1 through 4 whitespace-separated terms".into());
        }
        if self.match_mode == MatchMode::Fuzzy
            && self
                .query
                .as_ref()
                .is_some_and(|q| normalized(q).chars().count() > MAX_FUZZY_QUERY_CHARS)
        {
            return Err(format!(
                "fuzzy queries are limited to {MAX_FUZZY_QUERY_CHARS} normalized characters"
            ));
        }
        if let Some(fields) = &self.fields {
            if fields.is_empty()
                || fields.len() > SEARCH_FIELDS.len()
                || fields.iter().any(|f| !SEARCH_FIELDS.contains(&f.as_str()))
            {
                return Err("invalid search fields".into());
            }
        }
        if self.statuses.as_ref().is_some_and(|v| {
            v.is_empty() || v.iter().any(|s| !valid_enum::<crate::TaskStatusInput>(s))
        }) {
            return Err("invalid statuses".into());
        }
        if self.priorities.as_ref().is_some_and(|v| {
            v.is_empty() || v.iter().any(|s| !valid_enum::<crate::PriorityInput>(s))
        }) {
            return Err("invalid priorities".into());
        }
        if self.tags.as_ref().is_some_and(|v| {
            v.len() > MAX_TAG_FILTERS || v.iter().any(|s| s.len() > MAX_TAG_FILTER_BYTES)
        }) {
            return Err(format!("tag filter budget exceeded: use at most {MAX_TAG_FILTERS} tags with {MAX_TAG_FILTER_BYTES} UTF-8 bytes each"));
        }
        Ok(())
    }
}
fn in_range(value: Option<&str>, from: &Option<String>, to: &Option<String>) -> bool {
    if from.is_none() && to.is_none() {
        return true;
    }
    value.is_some_and(|date| {
        from.as_ref().is_none_or(|v| date >= v.as_str())
            && to.as_ref().is_none_or(|v| date <= v.as_str())
    })
}
pub fn completion_day(task: &Task, zone: FixedOffset) -> Option<String> {
    task.completed_at
        .as_deref()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.with_timezone(&zone).format("%Y-%m-%d").to_string())
}
#[derive(Clone, Copy)]
struct SearchField<'a> {
    field: &'static str,
    value: &'a str,
    item_id: Option<&'a str>,
    completed: Option<bool>,
    file_id: Option<&'a str>,
}
impl<'a> SearchField<'a> {
    fn text(field: &'static str, value: &'a str) -> Self {
        Self {
            field,
            value,
            item_id: None,
            completed: None,
            file_id: None,
        }
    }
}
fn field_values(task: &Task) -> impl Iterator<Item = SearchField<'_>> {
    [
        SearchField::text("title", &task.title),
        SearchField::text("description", &task.description),
    ]
    .into_iter()
    .chain(task.subtasks.iter().map(|s| SearchField {
        item_id: Some(&s.id),
        completed: Some(s.completed),
        ..SearchField::text("subtasks", &s.title)
    }))
    .chain(task.acceptance_criteria.iter().map(|s| SearchField {
        item_id: Some(&s.id),
        completed: Some(s.completed),
        ..SearchField::text("acceptance_criteria", &s.title)
    }))
    .chain(
        task.dependencies
            .iter()
            .map(|s| SearchField::text("dependencies", s)),
    )
    .chain(task.tags.iter().map(|s| SearchField::text("tags", s)))
    .chain(
        task.attachments
            .iter()
            .chain(&task.images)
            .map(|s| SearchField {
                file_id: Some(&s.id),
                ..SearchField::text("files", &s.original_name)
            }),
    )
}
// Fuzzy comparisons are exhaustive inside an explicit budget; exceeding it is
// an error, never a misleading complete "no matches" result.
fn near(text: &str, query: &str, budget: &mut usize) -> Result<Option<usize>, String> {
    let a: Vec<_> = text.chars().collect();
    let b: Vec<_> = query.chars().collect();
    if a.len() > 2048 {
        return Err("fuzzy field exceeds 2048 characters; narrow fields or use contains".into());
    }
    let distance = if b.len() < 8 { 1 } else { 2 };
    for start in 0..a.len() {
        for len in
            b.len().saturating_sub(distance).max(1)..=(b.len() + distance).min(a.len() - start)
        {
            if *budget == 0 {
                return Err(
                    "fuzzy comparison budget exceeded; narrow the scope or use contains".into(),
                );
            }
            *budget -= 1;
            let mut row: Vec<usize> = (0..=b.len()).collect();
            for (i, c) in a[start..start + len].iter().enumerate() {
                let mut next = vec![i + 1];
                for (j, d) in b.iter().enumerate() {
                    next.push(
                        (next[j] + 1)
                            .min(row[j + 1] + 1)
                            .min(row[j] + usize::from(c != d)),
                    );
                }
                row = next;
            }
            if row[b.len()] <= distance {
                return Ok(Some(text.char_indices().nth(start).unwrap().0));
            }
        }
    }
    Ok(None)
}

struct Reason<'a> {
    entry: SearchField<'a>,
    kind: &'static str,
    // UTF-8 byte offset in the normalized text. Convert only the returned page.
    offset: usize,
    term_len: usize,
}

impl Reason<'_> {
    fn render(&self, short: bool) -> Value {
        let entry = self.entry;
        let mut bytes = 0;
        let mut at = 0;
        for (index, c) in entry.value.chars().enumerate() {
            if !c.is_whitespace() {
                bytes += fold(c).map(char::len_utf8).sum::<usize>();
                if bytes > self.offset {
                    at = index;
                    break;
                }
            }
        }
        let length: usize = if short { 96 } else { 160 };
        let before = (length / 4).min(length.saturating_sub(self.term_len));
        let start = at.saturating_sub(before);
        let excerpt: String = entry.value.chars().skip(start).take(length).collect();
        let mut reason = json!({"field":entry.field,"excerpt":excerpt,"kind":self.kind});
        if entry.field == "description" {
            reason["start"] = json!(start);
            reason["end"] = json!(start + excerpt.chars().count());
        }
        if let Some(id) = entry.item_id {
            reason["itemId"] = json!(id);
            reason["completed"] = json!(entry.completed);
        }
        if let Some(id) = entry.file_id {
            reason["fileId"] = json!(id);
        }
        reason
    }
}

pub struct Hit<'a> {
    pub task: &'a Task,
    reasons: Vec<Reason<'a>>,
    score: usize,
    index: usize,
}

impl Hit<'_> {
    pub fn snippet(&self) -> Value {
        let task = self.task;
        let mut title: String = task.title.chars().take(80).collect();
        if title.len() < task.title.len() {
            title.pop();
            title.push('…');
        }
        json!({"id":task.id,"projectId":task.project_id,"title":title,"status":task.status,
            "version":task.version,"completedAt":task.completed_at})
    }
    pub fn add_matches(&self, result: &mut Value, short: bool) {
        if !self.reasons.is_empty() {
            let mut matches = Vec::with_capacity(self.reasons.len());
            for reason in &self.reasons {
                let rendered = reason.render(short);
                // Several nearby terms often share one excerpt. Preserve distinct item/file IDs.
                if !matches.contains(&rendered) {
                    matches.push(rendered);
                }
            }
            result["matches"] = Value::Array(matches);
        }
    }
}

pub fn select<'a>(
    workspace: &'a Workspace,
    filter: &Filter,
    sort: Sort,
    include_done: bool,
) -> Result<Vec<Hit<'a>>, String> {
    filter.validate()?;
    let zone = offset(filter.utc_offset_minutes)?;
    let mut terms = Vec::new();
    if let Some(q) = &filter.query {
        if filter.match_mode == MatchMode::AllTerms {
            for term in q.split_whitespace().map(normalized) {
                if !terms.contains(&term) {
                    terms.push(term);
                }
            }
        } else {
            terms.push(normalized(q));
        }
    }
    let mut text = String::new();
    let mut hits = Vec::new();
    let mut fuzzy_budget = 100_000;
    for (index, task) in workspace.tasks.iter().enumerate() {
        if !include_done && task.status == task_core::TaskStatus::Done {
            continue;
        }
        if filter
            .project_id
            .as_ref()
            .is_some_and(|p| p != &task.project_id)
            || match filter.archived {
                Archive::Active => task.archived,
                Archive::Archived => !task.archived,
                Archive::All => false,
            }
        {
            continue;
        }
        if filter.statuses.as_ref().is_some_and(|v| {
            let status = json!(task.status);
            !v.iter().any(|s| status == *s)
        }) || filter.priorities.as_ref().is_some_and(|v| {
            let priority = json!(task.priority);
            !v.iter().any(|s| priority == *s)
        }) {
            continue;
        }
        if filter.tags.as_ref().is_some_and(|v| {
            !v.iter()
                .all(|s| task.tags.iter().any(|t| normalized(t) == normalized(s)))
        }) {
            continue;
        }
        if filter
            .has_attachments
            .is_some_and(|v| v == task.attachments.is_empty())
            || filter
                .has_images
                .is_some_and(|v| v == task.images.is_empty())
        {
            continue;
        }
        if (filter.due_from.is_some() || filter.due_to.is_some())
            && (task.due_date == "9999-12-31"
                || calendar(&task.due_date).is_err()
                || !in_range(Some(&task.due_date), &filter.due_from, &filter.due_to))
        {
            continue;
        }
        if (filter.completed_from.is_some() || filter.completed_to.is_some())
            && !in_range(
                completion_day(task, zone).as_deref(),
                &filter.completed_from,
                &filter.completed_to,
            )
        {
            continue;
        }
        let mut reasons = Vec::new();
        let mut score = 0;
        if !terms.is_empty() {
            let mut best = [0; 4];
            for entry in field_values(task) {
                if filter
                    .fields
                    .as_ref()
                    .is_some_and(|fields| !fields.iter().any(|s| s == entry.field))
                {
                    continue;
                }
                text.clear();
                text.extend(folded(entry.value));
                for (i, q) in terms.iter().enumerate() {
                    let (kind, weight, offset) = if text == *q {
                        ("exact", 100, 0)
                    } else if filter.match_mode == MatchMode::Exact {
                        continue;
                    } else if let Some(at) = text.find(q) {
                        ("contains", 50, at)
                    } else if filter.match_mode == MatchMode::Fuzzy {
                        let Some(at) = near(&text, q, &mut fuzzy_budget)? else {
                            continue;
                        };
                        ("fuzzy", 10, at)
                    } else {
                        continue;
                    };
                    let rank = weight + if entry.field == "title" { 60 } else { 0 };
                    // A repeated checklist label must not outrank an exact title.
                    if (terms.len() == 1 && reasons.len() < 4) || (terms.len() > 1 && best[i] == 0)
                    {
                        reasons.push(Reason {
                            entry,
                            kind,
                            offset,
                            term_len: q.chars().count(),
                        });
                    }
                    best[i] = best[i].max(rank);
                }
            }
            if best[..terms.len()].contains(&0) {
                continue;
            }
            score = best.iter().sum();
        }
        hits.push(Hit {
            task,
            reasons,
            score,
            index,
        });
    }
    hits.sort_by(|a, b| match sort {
        Sort::Manual => a.index.cmp(&b.index),
        Sort::Relevance => b.score.cmp(&a.score).then(a.index.cmp(&b.index)),
        Sort::DueDate => {
            let key = |t: &Task| {
                if calendar(&t.due_date).is_ok() {
                    t.due_date.clone()
                } else {
                    "9999-12-31".into()
                }
            };
            key(a.task).cmp(&key(b.task)).then(a.index.cmp(&b.index))
        }
        Sort::CompletedAt => b
            .task
            .completed_at
            .as_deref()
            .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
            .cmp(
                &a.task
                    .completed_at
                    .as_deref()
                    .and_then(|v| DateTime::parse_from_rfc3339(v).ok()),
            )
            .then(a.index.cmp(&b.index)),
    });
    Ok(hits)
}
pub fn compact(task: &Task) -> Value {
    json!({"id":task.id,"title":task.title,"projectId":task.project_id,"status":task.status,"priority":task.priority,"version":task.version,"dueDate":task.due_date,"completedAt":task.completed_at,"createdAt":task.created_at,"updatedAt":task.updated_at,"archived":task.archived,
        "counts":{"subtasks":task.subtasks.len(),"subtasksCompleted":task.subtasks.iter().filter(|s|s.completed).count(),"acceptanceCriteria":task.acceptance_criteria.len(),"criteriaConfirmed":task.acceptance_criteria.iter().filter(|s|s.completed).count(),"attachments":task.attachments.len(),"images":task.images.len()}})
}
pub fn stats(workspace: &Workspace, filter: &Filter, today: Option<&str>) -> Result<Value, String> {
    let zone = offset(filter.utc_offset_minutes)?;
    let day = today.map(str::to_string).unwrap_or_else(|| {
        Local::now()
            .with_timezone(&zone)
            .format("%Y-%m-%d")
            .to_string()
    });
    calendar(&day)?;
    let hits = select(workspace, filter, Sort::Manual, true)?;
    let mut states = json!({"todo":0,"in_progress":0,"blocked":0,"done":0});
    let (mut overdue, mut due_today, mut completed_today) = (0, 0, 0);
    for hit in &hits {
        let t = hit.task;
        let key = serde_json::to_value(&t.status).unwrap();
        let key = key.as_str().unwrap();
        states[key] = json!(states[key].as_u64().unwrap() + 1);
        if calendar(&t.due_date).is_ok() && t.due_date != "9999-12-31" {
            if t.due_date == day {
                due_today += 1;
            }
            if t.due_date < day && t.status != task_core::TaskStatus::Done {
                overdue += 1;
            }
        }
        if completion_day(t, zone).as_deref() == Some(&day) {
            completed_today += 1;
        }
    }
    Ok(
        json!({"workspaceVersion":workspace.version,"total":hits.len(),"byStatus":states,"overdue":overdue,"dueToday":due_today,"completedToday":completed_today,"completedInRange":if filter.completed_from.is_some()||filter.completed_to.is_some(){Some(hits.len())}else{None},"today":day,"utcOffset":zone.to_string(),"dateSemantics":"inclusive calendar dates at fixed UTC offset; overdue excludes done"}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chinese_normalization_and_fuzzy_are_bounded() {
        assert_eq!(normalized(" 完 成 ＡＢＣ \n"), "完成abc");
        assert_eq!(
            near("完成权限设计", "权限设汁", &mut 10000).unwrap(),
            Some("完成".len())
        );
        assert!(near(&"长".repeat(2049), "权限", &mut 10000).is_err());
        assert!(near("权限设计", "全限设计", &mut 0).is_err());
    }
}
