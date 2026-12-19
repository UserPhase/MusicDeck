//! # Smart Playlist SQL Compiler & Evaluator (`playlists::smart::evaluator`)
//!
//! Complete Rust port of `server/src/services/SmartPlaylistEvaluator.ts`.
//!
//! ## Compilation & Security Guarantees
//! 1. **Zero SQL Interpolation of User Values ([`compile_smart_playlist_rule`])**:
//!    - Every user literal (`title`, `artist`, `genre`, `similar_to` seed ID, numeric threshold,
//!      timestamp) is pushed into `CompiledRule::params` and bound via positional `?`
//!      parameters. User input never enters SQL statement strings.
//!    - Wildcard characters (`%`, `_`, `\`) in `contains` predicates and seed searches are
//!      escaped (`replace(['\\', '%', '_'], "\\$&")`) and paired with `ESCAPE '\'` so literal
//!      track titles like `"100%_song"` match accurately.
//! 2. **Deterministic Seeded Ranking ([`fnv1a_mix_rank`])**:
//!    - Replicates `musicdeck_mix_rank(track_id, seed)` using 32-bit FNV-1a (`2166136261`
//!      offset basis, `16777619` prime) over `"{seed}:{track_id}"` so preview pages,
//!      paginated slices, and saved mix snapshots agree on the exact track sequence and
//!      produce an identical 64-character SHA-256 `selectionToken`.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Acquire, QueryBuilder, Row, Sqlite};
use uuid::Uuid;

use crate::catalog::{Available, CatalogListResult};
use crate::db::DbPool;
use crate::playlists::smart::ast::{
    FieldOperator, LeafRule, MixOptions, MixOrder, RuleNode, RuleValue, SmartPlaylistError,
    SmartPlaylistField, parse_smart_playlist_rule,
};
use crate::providers::Track;

/// Typed SQL parameter bound to a `?` placeholder during [`SmartPlaylistEvaluator::evaluate`].
#[derive(Debug, Clone, PartialEq)]
pub enum SqlParam {
    /// Text parameter (`String`).
    Text(String),
    /// 64-bit integer parameter (`i64`).
    Int(i64),
    /// 64-bit float parameter (`f64`).
    Float(f64),
}

/// Output of [`compile_smart_playlist_rule`].
#[derive(Debug, Clone, PartialEq)]
pub struct CompiledRule {
    /// Parameterized SQL `WHERE` predicate (containing only `?` placeholders for user literals).
    pub where_sql: String,
    /// Ordered parameter bindings corresponding to `?` placeholders in `where_sql`.
    pub params: Vec<SqlParam>,
    /// Set of [`SmartPlaylistField`]s referenced in the rule tree (used to determine
    /// whether `LEFT JOIN smart_playlist_activity` or `LEFT JOIN favorites` is required).
    pub fields: HashSet<SmartPlaylistField>,
}

/// Seed track summary returned by [`SmartPlaylistEvaluator::find_seeds`]
/// (`GET /api/v1/smart-playlists/seeds`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeedTrackSummary {
    /// Track ID (`md_...`).
    pub id: String,
    /// Track title.
    pub title: String,
    /// Artist name.
    pub artist: String,
    /// Album title.
    pub album: String,
}

/// Evaluation response returned by [`SmartPlaylistEvaluator::evaluate`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartEvaluationResult {
    /// Total tracks in the resulting collection (capped by `mix.size` when `mix` is active).
    pub total: usize,
    /// Total matching tracks in the catalog prior to `mix.size` capping.
    pub available: usize,
    /// SHA-256 token over the ordered track IDs when `mix` is active (verifies preview-to-save consistency).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection_token: Option<String>,
    /// Hydrated track payloads for the requested `[offset, offset + limit)` window.
    pub tracks: Vec<Value>,
    /// ISO-8601 timestamp when the catalog projection was last refreshed, if ever.
    pub refreshed_at: Option<String>,
    /// Optional degraded/loading warning message.
    pub warning: Option<String>,
}

/// Compiles a validated [`RuleNode`] AST into a parameterized SQLite `WHERE` clause.
#[must_use]
pub fn compile_smart_playlist_rule(rule: &RuleNode, now_ms: i64) -> CompiledRule {
    let mut params = Vec::new();
    let mut fields = HashSet::new();
    let where_sql = visit_rule_node(rule, now_ms, &mut params, &mut fields);
    CompiledRule {
        where_sql,
        params,
        fields,
    }
}

/// Parses raw JSON and compiles it into a [`CompiledRule`].
pub fn parse_and_compile_rule(
    raw_input: &Value,
    now_ms: i64,
) -> Result<CompiledRule, SmartPlaylistError> {
    let ast = parse_smart_playlist_rule(raw_input)?;
    Ok(compile_smart_playlist_rule(&ast, now_ms))
}

fn visit_rule_node(
    node: &RuleNode,
    now_ms: i64,
    params: &mut Vec<SqlParam>,
    fields: &mut HashSet<SmartPlaylistField>,
) -> String {
    match node {
        RuleNode::Group { operator, rules } => {
            let parts: Vec<String> = rules
                .iter()
                .map(|child| visit_rule_node(child, now_ms, params, fields))
                .collect();
            format!("({})", parts.join(&format!(" {} ", operator.as_sql())))
        }
        RuleNode::Leaf(leaf) => compile_leaf(leaf, now_ms, params, fields),
    }
}

fn compile_leaf(
    leaf: &LeafRule,
    now_ms: i64,
    params: &mut Vec<SqlParam>,
    fields: &mut HashSet<SmartPlaylistField>,
) -> String {
    fields.insert(leaf.field);

    if leaf.field == SmartPlaylistField::SimilarTo {
        if let RuleValue::Text(ref seed_id) = leaf.value {
            params.push(SqlParam::Text(seed_id.clone()));
        }
        return String::from(
            r"t.id IN (SELECT candidate.id FROM smart_playlist_tracks candidate
        JOIN smart_playlist_tracks seed ON seed.id=?
        WHERE candidate.id!=seed.id AND (
          (LOWER(TRIM(seed.artist)) NOT IN ('','unknown artist','[unknown artist]','various artists')
            AND candidate.artist COLLATE NOCASE=seed.artist
            AND (seed.genre IS NULL OR candidate.genre IS NULL))
          OR (EXISTS (SELECT 1 FROM smart_playlist_genres cg
            JOIN smart_playlist_genres sg ON sg.track_id=seed.id AND sg.genre COLLATE NOCASE=cg.genre
            WHERE cg.track_id=candidate.id)
            AND (seed.bpm IS NULL OR seed.bpm<=0 OR candidate.bpm IS NULL OR candidate.bpm<=0
              OR ABS(candidate.bpm-seed.bpm)<=seed.bpm*0.15))))",
        );
    }

    let column = sql_column_for_field(leaf.field);

    if leaf.field == SmartPlaylistField::Genre {
        let raw_text = match &leaf.value {
            RuleValue::Text(s) => s.as_str(),
            _ => "",
        };
        if leaf.operator == FieldOperator::Contains {
            params.push(SqlParam::Text(format!("%{}%", escape_like(raw_text))));
            return String::from(r"t.genre LIKE ? ESCAPE '\'");
        }
        params.push(SqlParam::Text(raw_text.to_owned()));
        let not_prefix = if leaf.operator == FieldOperator::NotEquals {
            "NOT "
        } else {
            ""
        };
        return format!(
            "(t.genre IS NOT NULL AND t.id {not_prefix}IN (SELECT g.track_id FROM smart_playlist_genres g WHERE g.genre COLLATE NOCASE = ?))"
        );
    }

    if matches!(
        leaf.operator,
        FieldOperator::InLastDays | FieldOperator::NotInLastDays
    ) {
        let days = match leaf.value {
            RuleValue::Int(d) => d,
            _ => 1,
        };
        let cutoff_ms = now_ms.saturating_sub(days.saturating_mul(86_400_000));
        params.push(SqlParam::Int(cutoff_ms));
        return if leaf.operator == FieldOperator::InLastDays {
            format!("({column}>0 AND {column}>=?)")
        } else {
            format!("({column}=0 OR {column}<?)")
        };
    }

    if leaf.operator == FieldOperator::Contains {
        let raw_text = match &leaf.value {
            RuleValue::Text(s) => s.as_str(),
            _ => "",
        };
        params.push(SqlParam::Text(format!("%{}%", escape_like(raw_text))));
        return format!(r"{column} LIKE ? ESCAPE '\'");
    }

    let sql_op = match leaf.operator {
        FieldOperator::Equals | FieldOperator::Matches => "=",
        FieldOperator::NotEquals => "!=",
        FieldOperator::GreaterThan => ">",
        FieldOperator::LessThan => "<",
        FieldOperator::Contains | FieldOperator::InLastDays | FieldOperator::NotInLastDays => "=",
    };

    if leaf.field == SmartPlaylistField::LastPlayed {
        let ts_ms = match &leaf.value {
            RuleValue::Text(iso) => DateTime::parse_from_rfc3339(iso)
                .map_or(0, |dt| dt.timestamp_millis()),
            RuleValue::Int(n) => *n,
            _ => 0,
        };
        params.push(SqlParam::Int(ts_ms));
        return format!("({column}>0 AND {column} {sql_op} ?)");
    }

    let is_text = match &leaf.value {
        RuleValue::Text(s) => {
            params.push(SqlParam::Text(s.clone()));
            true
        }
        RuleValue::Int(i) => {
            params.push(SqlParam::Int(*i));
            false
        }
        RuleValue::Float(f) => {
            params.push(SqlParam::Float(*f));
            false
        }
        RuleValue::Bool(b) => {
            params.push(SqlParam::Int(i64::from(*b)));
            false
        }
    };

    let collate = if is_text { " COLLATE NOCASE" } else { "" };
    format!("{column}{collate} {sql_op} ?")
}

const fn sql_column_for_field(field: SmartPlaylistField) -> &'static str {
    match field {
        SmartPlaylistField::Title => "t.title",
        SmartPlaylistField::Artist => "t.artist",
        SmartPlaylistField::Album => "t.album",
        SmartPlaylistField::Genre => "t.genre",
        SmartPlaylistField::Year => "t.year",
        SmartPlaylistField::EraYear => "COALESCE(t.original_year,t.year)",
        SmartPlaylistField::Bpm => "t.bpm",
        SmartPlaylistField::PlayCount => "MAX(COALESCE(s.plays,0),COALESCE(s.recent_plays,0))",
        SmartPlaylistField::SkipCount => "COALESCE(s.skips,0)",
        SmartPlaylistField::IsFavorite => "(f.track_id IS NOT NULL)",
        SmartPlaylistField::LastPlayed => {
            "MAX(COALESCE(s.last_played,0),COALESCE(s.recent_last_played,0))"
        }
        SmartPlaylistField::SimilarTo => "t.id",
    }
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Deterministic 32-bit FNV-1a rank matching `musicdeck_mix_rank(value, seed)`
/// in `server/src/services/SmartPlaylistEvaluator.ts` with zero heap allocations.
#[must_use]
pub fn fnv1a_mix_rank(track_id: &str, seed: u32) -> u32 {
    let mut hash: u32 = 2_166_136_261;
    let mut seed_buf = [0u8; 10];
    let mut seed_len = 0usize;
    let mut n = seed;
    if n == 0 {
        seed_buf[0] = b'0';
        seed_len = 1;
    } else {
        while n > 0 {
            seed_buf[seed_len] = b'0' + (n % 10) as u8;
            seed_len += 1;
            n /= 10;
        }
        seed_buf[..seed_len].reverse();
    }
    for &b in &seed_buf[..seed_len] {
        hash = (hash ^ u32::from(b)).wrapping_mul(16_777_619);
    }
    hash = (hash ^ u32::from(b':')).wrapping_mul(16_777_619);
    for unit in track_id.encode_utf16() {
        hash = (hash ^ u32::from(unit)).wrapping_mul(16_777_619);
    }
    hash
}

fn find_first_similar_seed(node: &RuleNode) -> Option<String> {
    let mut stack = vec![node];
    while let Some(curr) = stack.pop() {
        match curr {
            RuleNode::Group { rules, .. } => {
                for child in rules {
                    stack.push(child);
                }
            }
            RuleNode::Leaf(leaf) => {
                if leaf.field == SmartPlaylistField::SimilarTo
                    && let RuleValue::Text(ref s) = leaf.value
                {
                    return Some(s.clone());
                }
            }
        }
    }
    None
}

/// Evaluates smart playlist rules against the SQLite catalog projection (`smart_playlist_tracks`,
/// `smart_playlist_genres`, `smart_playlist_track_payloads`, `smart_playlist_activity`, and `favorites`).
#[derive(Debug, Clone)]
pub struct SmartPlaylistEvaluator {
    db: DbPool,
}

impl SmartPlaylistEvaluator {
    /// Creates a new [`SmartPlaylistEvaluator`].
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }

    /// Searches up to 12 seed tracks by title/artist (`query.trim().len() >= 2`) or resolves
    /// an exact seed track by `id`.
    pub async fn find_seeds(
        &self,
        query: &str,
        id: Option<&str>,
    ) -> Result<Vec<SeedTrackSummary>, SmartPlaylistError> {
        if let Some(seed_id) = id.filter(|s| !s.trim().is_empty()) {
            let rows = sqlx::query(
                "SELECT id, title, artist, album FROM smart_playlist_tracks WHERE id = ?;",
            )
            .bind(seed_id)
            .fetch_all(self.db.inner())
            .await?;

            return rows
                .into_iter()
                .map(|r| {
                    Ok(SeedTrackSummary {
                        id: r.try_get("id")?,
                        title: r.try_get("title")?,
                        artist: r.try_get("artist")?,
                        album: r.try_get("album")?,
                    })
                })
                .collect();
        }

        let trimmed = query.trim();
        if trimmed.chars().count() < 2 {
            return Ok(Vec::new());
        }

        let pattern = format!("%{}%", escape_like(trimmed));
        let rows = sqlx::query(
            r"
            SELECT id, title, artist, album
            FROM smart_playlist_tracks
            WHERE title LIKE ? ESCAPE '\' OR artist LIKE ? ESCAPE '\'
            ORDER BY title COLLATE NOCASE ASC, id ASC
            LIMIT 12;
            ",
        )
        .bind(&pattern)
        .bind(&pattern)
        .fetch_all(self.db.inner())
        .await?;

        rows.into_iter()
            .map(|r| {
                Ok(SeedTrackSummary {
                    id: r.try_get("id")?,
                    title: r.try_get("title")?,
                    artist: r.try_get("artist")?,
                    album: r.try_get("album")?,
                })
            })
            .collect()
    }

    /// Projects a [`CatalogListResult<Track>`] snapshot into `smart_playlist_tracks`,
    /// `smart_playlist_track_payloads`, `smart_playlist_genres`, and `smart_playlist_catalog_state`.
    pub async fn replace_catalog(
        &self,
        snapshot: &CatalogListResult<Track>,
    ) -> Result<(), SmartPlaylistError> {
        self.replace_catalog_items(&snapshot.items, snapshot.degraded).await
    }

    /// Marks an unavailable refresh without discarding the last successful index.
    pub(crate) async fn mark_catalog_degraded(&self) -> Result<(), SmartPlaylistError> {
        sqlx::query("UPDATE smart_playlist_catalog_state SET degraded = 1 WHERE singleton = 1 AND degraded = 0")
            .execute(self.db.inner()).await?;
        Ok(())
    }

    /// Build the same atomic projection directly from a shared immutable window.
    /// Bound SQLite round trips and bind counts without cloning the entire catalog.
    pub(crate) async fn replace_catalog_items(
        &self, items: &[Available<Track>], degraded: bool,
    ) -> Result<(), SmartPlaylistError> {
        let revision = Uuid::new_v4().to_string();
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;

        // 100 * 9 columns stays below even SQLite's historical 999-variable cap.
        for batch in items.chunks(100) {
            // Keep the last metadata occurrence if a supplied snapshot repeats an ID.
            let mut seen = HashSet::new();
            let batch: Vec<_> = batch.iter().rev().filter(|track| seen.insert(&track.item.id)).collect();
            let mut tracks = QueryBuilder::<Sqlite>::new(
                "INSERT INTO smart_playlist_tracks (id, title, artist, album, genre, year, bpm, revision, original_year) ");
            tracks.push_values(&batch, |mut row, available_track| {
                let track = &available_track.item;
                let joined_genres = track.genres.as_ref().filter(|g| !g.is_empty()).map(|g| g.join("\u{001f}"));
                row.push_bind(&track.id).push_bind(&track.title).push_bind(&track.artist_name)
                    .push_bind(&track.album_name).push_bind(joined_genres).push_bind(track.year)
                    .push_bind(track.bpm).push_bind(&revision).push_bind(track.original_release_year);
            });
            tracks.push(r" ON CONFLICT(id) DO UPDATE SET
                  title = excluded.title,
                  artist = excluded.artist,
                  album = excluded.album,
                  genre = excluded.genre,
                  year = excluded.year,
                  bpm = excluded.bpm,
                  revision = excluded.revision,
                  original_year = excluded.original_year;");
            tracks.build().execute(&mut *tx).await?;

            let mut payloads = QueryBuilder::<Sqlite>::new("INSERT INTO smart_playlist_track_payloads (track_id, track_json) ");
            payloads.push_values(&batch, |mut row, available_track| {
                row.push_bind(&available_track.item.id).push_bind(serde_json::to_string(available_track).unwrap_or_else(|_| String::from("{}")));
            });
            payloads.push(" ON CONFLICT(track_id) DO UPDATE SET track_json = excluded.track_json WHERE track_json != excluded.track_json");
            payloads.build().execute(&mut *tx).await?;

            let mut clear = QueryBuilder::<Sqlite>::new("DELETE FROM smart_playlist_genres WHERE track_id IN (");
            {
                let mut ids = clear.separated(",");
                for track in &batch { ids.push_bind(&track.item.id); }
                ids.push_unseparated(")");
            }
            clear.build().execute(&mut *tx).await?;

            let mut pairs = Vec::<(&str, &str)>::new();
            for available_track in &batch {
                let track = &available_track.item;
                for genre in track.genres.iter().flatten() {
                    pairs.push((track.id.as_str(), genre.as_str()));
                }
            }
            for chunk in pairs.chunks(400) {
                let mut genres = QueryBuilder::<Sqlite>::new("INSERT OR IGNORE INTO smart_playlist_genres (track_id, genre) ");
                genres.push_values(chunk, |mut row, &(id, genre)| { row.push_bind(id).push_bind(genre); });
                genres.build().execute(&mut *tx).await?;
            }
        }

        if !degraded {
            sqlx::query("DELETE FROM smart_playlist_tracks WHERE revision != ?;")
                .bind(&revision)
                .execute(&mut *tx)
                .await?;
        }

        sqlx::query(
            r"
            INSERT INTO smart_playlist_catalog_state (singleton, refreshed_at, degraded)
            VALUES (1, ?, ?)
            ON CONFLICT(singleton) DO UPDATE SET
              refreshed_at = excluded.refreshed_at,
              degraded = excluded.degraded,
              mix_revision = mix_revision + 1;
            ",
        )
        .bind(&now_iso)
        .bind(i64::from(degraded))
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Evaluates `rule` for `user_id` at timestamp `now_ms`, applying optional `mix` ordering
    /// and `[offset, offset + limit)` pagination.
    pub async fn evaluate_at(
        &self,
        user_id: &str,
        rule: &RuleNode,
        limit: usize,
        offset: usize,
        mix: Option<MixOptions>,
        now_ms: i64,
    ) -> Result<SmartEvaluationResult, SmartPlaylistError> {
        if !(1..=500).contains(&limit) {
            return Err(SmartPlaylistError::InvalidRule(String::from(
                "Invalid smart playlist result window",
            )));
        }
        if let Some(ref m) = mix {
            m.validate()?;
        }

        let compiled = compile_smart_playlist_rule(rule, now_ms);
        let needs_activity = compiled.fields.contains(&SmartPlaylistField::PlayCount)
            || compiled.fields.contains(&SmartPlaylistField::SkipCount)
            || compiled.fields.contains(&SmartPlaylistField::LastPlayed)
            || mix.is_some_and(|m| m.order == MixOrder::Rediscover);
        let needs_favorite = compiled.fields.contains(&SmartPlaylistField::IsFavorite);

        let similar_seed = match mix {
            Some(m) if m.order == MixOrder::Similar => find_first_similar_seed(rule),
            _ => None,
        };

        let similarity_expr = if similar_seed.is_some() {
            r"(SELECT (CASE WHEN t.artist COLLATE NOCASE=seed.artist THEN 20 ELSE 0 END)
              + 35*(SELECT COUNT(*) FROM smart_playlist_genres g JOIN smart_playlist_genres sg
                ON sg.track_id=seed.id AND sg.genre COLLATE NOCASE=g.genre WHERE g.track_id=t.id)
              + CASE WHEN t.bpm>0 AND seed.bpm>0 THEN MAX(0,20-ABS(t.bpm-seed.bpm)) ELSE 0 END
              FROM smart_playlist_tracks seed WHERE seed.id=?)"
        } else {
            "0"
        };

        let last_played_expr = if needs_activity {
            "MAX(COALESCE(s.last_played,0),COALESCE(s.recent_last_played,0))"
        } else {
            "0"
        };

        let activity_join = if needs_activity {
            "LEFT JOIN smart_playlist_activity s ON s.track_id = t.id AND s.user_id = ?"
        } else {
            ""
        };
        let favorite_join = if needs_favorite {
            "LEFT JOIN favorites f ON f.track_id = t.id AND f.user_id = ?"
        } else {
            ""
        };

        // A background catalog refresh can commit between SQL statements. Keep
        // candidate IDs, payloads, counts and freshness in one read snapshot.
        let mut read = self.db.inner().begin().await?;
        async fn fetch_payloads_for_ids(read: &mut sqlx::SqliteConnection, ids: Vec<String>) -> Result<Vec<Value>, SmartPlaylistError> {
            if ids.is_empty() {
                return Ok::<Vec<Value>, SmartPlaylistError>(Vec::new());
            }
            let mut by_id: std::collections::HashMap<String, Value> =
                std::collections::HashMap::with_capacity(ids.len());
            for chunk in ids.chunks(400) {
                let placeholders = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "SELECT track_id, track_json FROM smart_playlist_track_payloads WHERE track_id IN ({placeholders});"
                );
                let mut q = sqlx::query(&sql);
                for id in chunk {
                    q = q.bind(id);
                }
                let rows = q.fetch_all(&mut *read).await?;
                for r in rows {
                    let tid: String = r.try_get("track_id")?;
                    let raw: String = r.try_get("track_json")?;
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        by_id.insert(tid, val);
                    }
                }
            }
            Ok(ids.into_iter().filter_map(|id| by_id.remove(&id)).collect())
        }

        let (available, total, selection_token, page_ids) = if let Some(mix_opts) = mix {
            let sql = format!(
                r"
                SELECT
                  t.id AS track_id,
                  {last_played_expr} AS last_played_val,
                  {similarity_expr} AS sim_score
                FROM smart_playlist_tracks t
                {activity_join}
                {favorite_join}
                WHERE {}
                ",
                compiled.where_sql
            );

            let mut query_builder = sqlx::query(&sql);
            if let Some(ref seed) = similar_seed {
                query_builder = query_builder.bind(seed);
            }
            if needs_activity {
                query_builder = query_builder.bind(user_id);
            }
            if needs_favorite {
                query_builder = query_builder.bind(user_id);
            }
            for param in &compiled.params {
                query_builder = match param {
                    SqlParam::Text(s) => query_builder.bind(s),
                    SqlParam::Int(i) => query_builder.bind(*i),
                    SqlParam::Float(f) => query_builder.bind(*f),
                };
            }

            let raw_rows = query_builder.fetch_all(&mut *read).await?;
            let available = raw_rows.len();

            struct CandidateRow {
                id: String,
                last_played: i64,
                sim_score: f64,
                mix_rank: u32,
            }

            let mut candidates: Vec<CandidateRow> = Vec::with_capacity(available);
            for r in raw_rows {
                let id: String = r.try_get("track_id")?;
                let mix_rank = fnv1a_mix_rank(&id, mix_opts.seed);
                candidates.push(CandidateRow {
                    id,
                    last_played: r.try_get::<i64, _>("last_played_val").unwrap_or(0),
                    sim_score: r.try_get::<f64, _>("sim_score").unwrap_or(0.0),
                    mix_rank,
                });
            }

            let cmp_candidate = |a: &CandidateRow, b: &CandidateRow| {
                let primary_cmp = match mix_opts.order {
                    MixOrder::Similar if similar_seed.is_some() => b
                        .sim_score
                        .partial_cmp(&a.sim_score)
                        .unwrap_or(std::cmp::Ordering::Equal),
                    MixOrder::Rediscover => a.last_played.cmp(&b.last_played),
                    _ => std::cmp::Ordering::Equal,
                };
                primary_cmp
                    .then_with(|| a.mix_rank.cmp(&b.mix_rank))
                    .then_with(|| a.id.cmp(&b.id))
            };

            let capped_total = available.min(mix_opts.size);
            if capped_total > 0 && capped_total < candidates.len() {
                candidates.select_nth_unstable_by(capped_total - 1, cmp_candidate);
                candidates.truncate(capped_total);
            }
            candidates.sort_by(cmp_candidate);

            let token_rows: Vec<Value> = candidates
                .iter()
                .take(capped_total)
                .map(|c| json!({ "id": c.id }))
                .collect();
            let digest =
                Sha256::digest(serde_json::to_string(&token_rows).unwrap_or_default().as_bytes());
            let mut token_hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write;
                let _ = write!(&mut token_hex, "{b:02x}");
            }

            let take_count = capped_total.saturating_sub(offset).min(limit);
            let ids: Vec<String> = candidates
                .into_iter()
                .skip(offset)
                .take(take_count)
                .map(|c| c.id)
                .collect();
            (available, capped_total, Some(token_hex), ids)
        } else {
            let count_sql = format!(
                "SELECT COUNT(*) AS cnt FROM smart_playlist_tracks t {activity_join} {favorite_join} WHERE {};",
                compiled.where_sql
            );
            let mut count_q = sqlx::query(&count_sql);
            if needs_activity {
                count_q = count_q.bind(user_id);
            }
            if needs_favorite {
                count_q = count_q.bind(user_id);
            }
            for param in &compiled.params {
                count_q = match param {
                    SqlParam::Text(s) => count_q.bind(s),
                    SqlParam::Int(i) => count_q.bind(*i),
                    SqlParam::Float(f) => count_q.bind(*f),
                };
            }
            let available: usize = count_q
                .fetch_one(&mut *read)
                .await?
                .try_get::<i64, _>("cnt")
                .unwrap_or(0)
                .max(0) as usize;

            let page_sql = format!(
                "SELECT t.id AS track_id FROM smart_playlist_tracks t {activity_join} {favorite_join} WHERE {} ORDER BY t.title COLLATE NOCASE ASC, t.id ASC LIMIT ? OFFSET ?;",
                compiled.where_sql
            );
            let mut page_q = sqlx::query(&page_sql);
            if needs_activity {
                page_q = page_q.bind(user_id);
            }
            if needs_favorite {
                page_q = page_q.bind(user_id);
            }
            for param in &compiled.params {
                page_q = match param {
                    SqlParam::Text(s) => page_q.bind(s),
                    SqlParam::Int(i) => page_q.bind(*i),
                    SqlParam::Float(f) => page_q.bind(*f),
                };
            }
            page_q = page_q
                .bind(i64::try_from(limit).unwrap_or(500))
                .bind(i64::try_from(offset).unwrap_or(0));

            let page_rows = page_q.fetch_all(&mut *read).await?;
            let ids: Vec<String> = page_rows
                .into_iter()
                .filter_map(|r| r.try_get::<String, _>("track_id").ok())
                .collect();
            (available, available, None, ids)
        };

        let sliced = fetch_payloads_for_ids(&mut read, page_ids).await?;

        let state_row = sqlx::query(
            "SELECT refreshed_at, degraded FROM smart_playlist_catalog_state WHERE singleton = 1;",
        )
        .fetch_optional(&mut *read)
        .await?;
        read.commit().await?;

        let (refreshed_at, warning) = match state_row {
            None => (
                None,
                Some(String::from(
                    "The local catalog index is still loading. Try previewing again shortly.",
                )),
            ),
            Some(row) => {
                let ref_at: String = row.try_get("refreshed_at")?;
                let deg: i64 = row.try_get("degraded")?;
                let warn = (deg != 0).then(|| {
                    String::from(
                        "Some library sources are unavailable. Results include their last indexed metadata.",
                    )
                });
                (Some(ref_at), warn)
            }
        };

        Ok(SmartEvaluationResult {
            total,
            available,
            selection_token,
            tracks: sliced,
            refreshed_at,
            warning,
        })
    }
}
