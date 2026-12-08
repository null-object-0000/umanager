use crate::feed::FeedApplicationEntry;
use crate::scanner::{SourceKind, UpdateState};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use umanager_catalog::{Application, SourceSpec};

const DPKG_QUERY_BIN: &str = "/usr/bin/dpkg-query";
const DPKG_DEB_BIN: &str = "/usr/bin/dpkg-deb";
const DPKG_BIN: &str = "/usr/bin/dpkg";
const SAFE_SYSTEM_PATH: &str = "/usr/sbin:/usr/bin:/sbin:/bin";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationDetails {
    pub application_id: String,
    pub display_name: String,
    pub package_name: String,
    pub vendor: String,
    pub architecture: String,
    pub source_kind: SourceKind,
    pub source_url: String,
    pub installed_version: Option<String>,
    pub candidate_version: Option<String>,
    pub update_state: UpdateState,
    pub website_version: Option<String>,
    pub expected_size: Option<u64>,
    pub sha256: Option<String>,
    pub metadata_bytes: Option<u64>,
    pub release_tag: Option<String>,
    pub asset_name: Option<String>,
    pub version_updated_at_unix_seconds: Option<u64>,
    pub version_updated_at_source: Option<crate::feed::VersionUpdatedAtSource>,
    pub release_notes: Option<String>,
    pub release_notes_url: Option<String>,
    pub trusted: bool,
    pub evidence: Vec<Evidence>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub label: String,
    pub actual: String,
    pub expected: String,
    pub passed: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadPlan {
    pub archive: Option<crate::zip_deb::ZipDebArtifact>,
    pub application_id: String,
    pub package_name: String,
    pub version: String,
    pub architecture: String,
    pub source_kind: SourceKind,
    pub repository_url: Option<String>,
    pub download_url: String,
    pub file_name: String,
    pub expected_size: u64,
    pub expected_sha256: Option<String>,
    pub target_path: String,
    pub release_tag: Option<String>,
    pub asset_name: Option<String>,
    pub website_version: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub plan: DownloadPlan,
    pub actual_size: u64,
    pub actual_sha256: String,
    pub package_name: String,
    pub version: String,
    pub architecture: String,
    pub reused_existing_file: bool,
    pub verified: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub package_name: String,
    pub phase: &'static str,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub bytes_per_second: u64,
}

pub type ProgressCallback = Arc<dyn Fn(DownloadProgress) + Send + Sync>;

/// 协作式取消检查：返回 true 表示调用方要求中止。后台下载队列用它实现「取消下载」，
/// 下载与校验循环每处理一个块检查一次，因此取消最多延迟一个块。
pub type CancelCheck = Arc<dyn Fn() -> bool + Send + Sync>;

/// 永远不会取消的检查，供不经过下载队列的调用方（例如安装计划里的缓存复核）使用。
pub fn never_cancel() -> CancelCheck {
    Arc::new(|| false)
}

/// 取消时的固定错误文案。下载队列据此把任务标记为「已取消」而不是「失败」。
pub const CANCELED_ERROR: &str = "已取消下载";

/// 取消检查点：命中时返回统一的取消错误，由调用方的错误路径清理临时文件。
fn ensure_not_canceled(cancel: &CancelCheck) -> Result<(), String> {
    if cancel() {
        return Err(CANCELED_ERROR.to_owned());
    }
    Ok(())
}

pub(crate) struct Installable {
    pub(crate) installed_version: Option<String>,
    pub(crate) candidate_version: Option<String>,
    pub(crate) download_plan: Option<DownloadPlan>,
    pub(crate) version_updated_at_unix_seconds: Option<u64>,
    pub(crate) version_updated_at_source: Option<crate::feed::VersionUpdatedAtSource>,
    pub(crate) release_notes: Option<String>,
    pub(crate) release_notes_url: Option<String>,
}

#[derive(Clone, Debug)]
struct DebMetadata {
    package: String,
    version: String,
    architecture: String,
}

type VerifiedFile = (u64, String, DebMetadata);

// ---------------------------------------------------------------------------
// Public entry points — all software metadata now comes exclusively from the
// central feed. The download + verification engine below is unchanged in spirit:
// it downloads from the pinned official URL and re-validates size, SHA-256 and
// the .deb package name/version/architecture before an immutable plan is created.
// ---------------------------------------------------------------------------

pub async fn load_details(
    app: &Application,
    cache_dir: &Path,
) -> Result<ApplicationDetails, String> {
    let entry = required_feed_entry(app).await?;
    feed_details(app, cache_dir, &entry)
}

pub async fn build_download_plan(
    app: &Application,
    cache_dir: &Path,
) -> Result<DownloadPlan, String> {
    let entry = required_feed_entry(app).await?;
    feed_plan(app, cache_dir, &entry)
}

pub(crate) async fn load_installable(
    app: &Application,
    cache_dir: &Path,
) -> Result<Installable, String> {
    let installed = installed_package_version_optional(app)?;
    let Some(entry) = optional_feed_entry(app).await? else {
        // No version data in the feed yet (e.g. CI couldn't scrape a vendor site);
        // mark it as not installable so it never breaks the whole store list.
        return Ok(Installable {
            installed_version: installed,
            candidate_version: None,
            download_plan: None,
            version_updated_at_unix_seconds: None,
            version_updated_at_source: None,
            release_notes: None,
            release_notes_url: None,
        });
    };
    feed_installable(app, cache_dir, &entry, installed)
}

pub async fn download_and_verify(
    app: &Application,
    cache_dir: PathBuf,
    progress: ProgressCallback,
    cancel: CancelCheck,
) -> Result<DownloadResult, String> {
    let plan = build_download_plan(app, &cache_dir).await?;
    ensure_not_canceled(&cancel)?;
    let target_path = PathBuf::from(&plan.target_path);
    let parent = target_path
        .parent()
        .ok_or_else(|| "下载缓存路径无效".to_owned())?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|error| format!("无法创建下载缓存目录：{error}"))?;
    if target_path.is_file() {
        match verify_plan_file(app, &plan, &target_path, Some(&progress), &cancel).await {
            Ok(verified) => {
                emit_progress(&progress, &plan, "completed", verified.0, 0);
                return Ok(result_from_verified(plan, verified, true));
            }
            Err(error) => {
                ensure_not_canceled(&cancel)?;
                if error == CANCELED_ERROR {
                    return Err(error);
                }
                // 无效缓存不能让「重试下载」再次命中同一个坏文件。
                tokio::fs::remove_file(&target_path)
                    .await
                    .map_err(|error| format!("无法清理失效安装包缓存：{error}"))?;
            }
        }
    }

    let temporary_path = parent.join(format!(
        ".{}-{}-{}.tmp",
        plan.package_name,
        std::process::id(),
        unix_timestamp()
    ));
    let verified = match download_plan_file(app, &plan, &temporary_path, &progress, &cancel).await {
        Ok(value) => value,
        Err(error) => {
            let _ = tokio::fs::remove_file(&temporary_path).await;
            return Err(error);
        }
    };
    if let Err(error) = tokio::fs::hard_link(&temporary_path, &target_path).await {
        let _ = tokio::fs::remove_file(&temporary_path).await;
        return Err(format!("无法将已校验安装包写入缓存：{error}"));
    }
    tokio::fs::remove_file(&temporary_path)
        .await
        .map_err(|error| format!("已写入缓存，但无法清理临时下载文件：{error}"))?;
    emit_progress(&progress, &plan, "completed", verified.0, 0);
    Ok(result_from_verified(plan, verified, false))
}

pub const CACHE_REVALIDATION_ERROR: &str = "安装包缓存复核失败，请重新下载：";

pub async fn verify_cached(app: &Application, cache_dir: &Path) -> Result<DownloadResult, String> {
    verify_cached_inner(app, cache_dir)
        .await
        .map_err(|error| format!("{CACHE_REVALIDATION_ERROR}{error}"))
}

async fn verify_cached_inner(
    app: &Application,
    cache_dir: &Path,
) -> Result<DownloadResult, String> {
    let plan = build_download_plan(app, cache_dir).await?;
    let target_path = PathBuf::from(&plan.target_path);
    if !target_path.is_file() {
        return Err(format!("当前软件源版本 {} 的安装包尚未下载或不再位于缓存中", plan.version));
    }
    let verified = verify_plan_file(app, &plan, &target_path, None, &never_cancel()).await?;
    Ok(result_from_verified(plan, verified, true))
}

// ---------------------------------------------------------------------------
// Feed-backed details / plan construction
// ---------------------------------------------------------------------------

async fn optional_feed_entry(app: &Application) -> Result<Option<FeedApplicationEntry>, String> {
    if app.application_id == "umanager" {
        crate::feed::self_update_entry().await
    } else {
        crate::feed::entry_for(app).await
    }
}

async fn required_feed_entry(app: &Application) -> Result<FeedApplicationEntry, String> {
    optional_feed_entry(app)
        .await?
        .ok_or_else(|| format!("元数据源中缺少 {} 的最新版本信息", app.display_name))
}

fn feed_details(
    app: &Application,
    _cache_dir: &Path,
    entry: &FeedApplicationEntry,
) -> Result<ApplicationDetails, String> {
    validate_feed_entry_for_app(app, entry)?;
    let installed = installed_package_version_optional(app)?;
    let update_state = match installed.as_deref() {
        Some(installed) if debian_version_is_newer(installed, &entry.version) => {
            UpdateState::UpdateAvailable
        }
        Some(_) => UpdateState::UpToDate,
        None => UpdateState::Unknown,
    };
    let is_apt = matches!(app.source, SourceSpec::AptRepository { .. });
    let kind = if is_apt {
        SourceKind::OfficialRepository
    } else {
        SourceKind::OfficialWebsite
    };
    let display_version = entry
        .website_version
        .clone()
        .unwrap_or_else(|| entry.version.clone());
    Ok(ApplicationDetails {
        application_id: app.application_id.clone(),
        display_name: app.display_name.clone(),
        package_name: entry.package_name.clone(),
        vendor: app.vendor.clone(),
        architecture: entry.architecture.clone(),
        source_kind: kind,
        source_url: entry.download_url.clone(),
        installed_version: installed,
        candidate_version: Some(entry.version.clone()),
        update_state,
        website_version: if is_apt { None } else { Some(display_version) },
        expected_size: Some(entry.size),
        sha256: Some(entry.sha256.clone()),
        metadata_bytes: None,
        release_tag: entry.release_tag.clone(),
        asset_name: entry.asset_name.clone(),
        version_updated_at_unix_seconds: entry.version_updated_at_unix_seconds,
        version_updated_at_source: entry.version_updated_at_source,
        release_notes: entry.release_notes.clone(),
        release_notes_url: entry.release_notes_url.clone(),
        trusted: true,
        evidence: vec![
            Evidence {
                label: "元数据来源".to_owned(),
                actual: "UManager 官方采集镜像（Ed25519 签名）".to_owned(),
                expected: "UManager 官方采集镜像（Ed25519 签名）".to_owned(),
                passed: true,
            },
            Evidence {
                label: "下载域名".to_owned(),
                actual: app.download_hosts().join(", "),
                expected: app.download_hosts().join(", "),
                passed: true,
            },
            Evidence {
                label: if app.is_user_archive() { "应用标识" } else { "Debian 软件包名" }.to_owned(),
                actual: entry.package_name.clone(),
                expected: app.package_name.clone(),
                passed: entry.package_name == app.package_name,
            },
            Evidence {
                label: "软件包架构".to_owned(),
                actual: entry.architecture.clone(),
                expected: app.architecture.clone(),
                passed: entry.architecture == app.architecture,
            },
        ],
    })
}

fn feed_plan(
    app: &Application,
    cache_dir: &Path,
    entry: &FeedApplicationEntry,
) -> Result<DownloadPlan, String> {
    validate_feed_entry_for_app(app, entry)?;
    let is_apt = matches!(app.source, SourceSpec::AptRepository { .. });
    let kind = if is_apt {
        SourceKind::OfficialRepository
    } else {
        SourceKind::OfficialWebsite
    };
    let version_hash = format!("{:x}", Sha256::digest(entry.version.as_bytes()));
    let extension = if app.is_user_archive() { "tar.gz" } else { "deb" };
    let file_name = format!("{}-{}.{extension}", entry.package_name, &version_hash[..16]);
    let target_path = cache_dir
        .join("downloads")
        .join(&file_name)
        .to_string_lossy()
        .into_owned();
    Ok(DownloadPlan {
        archive: entry.archive.clone(),
        application_id: app.application_id.clone(),
        package_name: entry.package_name.clone(),
        version: entry.version.clone(),
        architecture: entry.architecture.clone(),
        source_kind: kind,
        repository_url: if is_apt {
            app.apt_repository_url().map(str::to_owned)
        } else {
            None
        },
        download_url: entry.download_url.clone(),
        file_name: file_name.clone(),
        expected_size: entry.size,
        expected_sha256: Some(entry.sha256.clone()),
        target_path,
        release_tag: entry.release_tag.clone(),
        asset_name: entry.asset_name.clone(),
        website_version: entry.website_version.clone(),
    })
}

fn feed_installable(
    app: &Application,
    cache_dir: &Path,
    entry: &FeedApplicationEntry,
    installed: Option<String>,
) -> Result<Installable, String> {
    if installed.is_some() {
        return Ok(Installable {
            installed_version: installed,
            candidate_version: Some(entry.version.clone()),
            download_plan: None,
            version_updated_at_unix_seconds: entry.version_updated_at_unix_seconds,
            version_updated_at_source: entry.version_updated_at_source,
            release_notes: entry.release_notes.clone(),
            release_notes_url: entry.release_notes_url.clone(),
        });
    }
    Ok(Installable {
        installed_version: None,
        candidate_version: Some(entry.version.clone()),
        download_plan: Some(feed_plan(app, cache_dir, entry)?),
        version_updated_at_unix_seconds: entry.version_updated_at_unix_seconds,
        version_updated_at_source: entry.version_updated_at_source,
        release_notes: entry.release_notes.clone(),
        release_notes_url: entry.release_notes_url.clone(),
    })
}

fn validate_feed_entry_for_app(
    app: &Application,
    entry: &FeedApplicationEntry,
) -> Result<(), String> {
    if entry.package_name != app.package_name || entry.architecture != app.architecture {
        return Err(format!(
            "元数据源中 {} 的包名或架构与软件源不一致",
            app.display_name
        ));
    }
    if app.is_user_archive() && (entry.size == 0 || entry.size > 1024 * 1024 * 1024 || !crate::zip_deb::valid_digest(&entry.sha256)) {
        return Err("tar.gz 签名元数据无效".into());
    }
    match (&app.source, &entry.archive) {
        (SourceSpec::ZipDeb { .. }, Some(archive)) => {
            if !crate::zip_deb::valid_member(&archive.member)
                || archive.size == 0
                || archive.size > crate::zip_deb::MAX_ARTIFACT_BYTES
                || entry.size == 0
                || entry.size > crate::zip_deb::MAX_ARTIFACT_BYTES
                || !crate::zip_deb::valid_digest(&archive.sha256)
                || !crate::zip_deb::valid_digest(&entry.sha256)
            {
                return Err("ZIP 安装包的签名元数据无效".into());
            }
        }
        (SourceSpec::ZipDeb { .. }, None) | (_, Some(_)) => {
            return Err("ZIP 安装包格式与软件源不一致".into());
        }
        _ => {}
    }
    let hosts = app.download_hosts();
    let host = https_host(&entry.download_url).ok_or_else(|| "元数据源下载地址格式无效".to_owned())?;
    if !hosts.iter().any(|allowed| host_matches(host, allowed)) {
        return Err(format!(
            "元数据源下载地址不属于 {} 的允许域名",
            app.display_name
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Shared download + verify implementation
// ---------------------------------------------------------------------------

fn result_from_verified(
    plan: DownloadPlan,
    verified: VerifiedFile,
    reused_existing_file: bool,
) -> DownloadResult {
    DownloadResult {
        package_name: verified.2.package,
        version: verified.2.version,
        architecture: verified.2.architecture,
        actual_size: verified.0,
        actual_sha256: verified.1,
        plan,
        reused_existing_file,
        verified: true,
    }
}

/// Resolve the download URL to actually fetch: re-fetch the version endpoint if
/// `resolve_at_download` is set (Feishu's links expire), then apply any URL
/// signing step (QQ). Other sources return the URL unchanged.
async fn resolve_download_url(app: &Application, plan: &DownloadPlan) -> Result<String, String> {
    let raw_url = &plan.download_url;
    let SourceSpec::VersionEndpoint {
        version_endpoint_url,
        version_endpoint_hosts,
        query,
        payload_kind,
        download_url_field,
        download_hosts,
        sign,
        resolve_at_download,
        ..
    } = &app.source
    else {
        return Ok(raw_url.clone());
    };

    let mut url = raw_url.clone();
    if *resolve_at_download {
        url = re_resolve_endpoint_url(
            version_endpoint_url,
            version_endpoint_hosts,
            query,
            payload_kind,
            download_url_field,
        )
        .await?;
        if !same_artifact_path(raw_url, &url) {
            return Err(format!(
                "{} 官网返回的下载地址与签名源中版本 {} 的记录不一致。请在设置中刷新软件信息源后重试。",
                app.display_name, plan.version
            ));
        }
    }
    if let Some(sign_config) = sign {
        url = sign_url(sign_config, &url).await?;
    }
    let hosts = download_hosts;
    if !url.starts_with("https://") || !host_allowed(https_host(&url), hosts) {
        return Err("下载地址不属于允许域名".to_owned());
    }
    Ok(url)
}

// Expiring links can rotate the CDN host and signature for the same object.
// A different path can point to a different release or build.
fn same_artifact_path(feed_url: &str, resolved_url: &str) -> bool {
    match (url::Url::parse(feed_url), url::Url::parse(resolved_url)) {
        (Ok(feed), Ok(resolved)) => feed.path() == resolved.path(),
        _ => false,
    }
}

/// `md5QuerySign`: sign the URL locally as
/// `?{timestamp_param}={epoch-seconds}&{signature_param}={hex md5(secret + path + t)}`.
/// Mirrors the generator's `md5QuerySignUrl` so the feed's recorded SHA-256
/// still matches what the app downloads.
fn md5_query_sign_url(
    sign: &umanager_catalog::VersionEndpointSign,
    raw_url: &str,
) -> Result<String, String> {
    if sign.secret.is_empty() || sign.timestamp_param.is_empty() || sign.signature_param.is_empty()
    {
        return Err("签名配置不完整".to_owned());
    }
    let mut url = url::Url::parse(raw_url).map_err(|_| "下载地址无效".to_owned())?;
    if url.scheme() != "https" {
        return Err("下载地址必须为 HTTPS".to_owned());
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "系统时钟异常".to_owned())?
        .as_secs()
        .to_string();
    let input = format!("{}{}{}", sign.secret, url.path(), timestamp);
    let signature = format!("{:x}", md5::Md5::digest(input.as_bytes()));
    url.query_pairs_mut()
        .append_pair(&sign.timestamp_param, &timestamp)
        .append_pair(&sign.signature_param, &signature);
    Ok(url.to_string())
}

/// Apply the configured URL-signing step (e.g. QQ's trpc UrlSign) to `raw_url`.
async fn sign_url(
    sign: &umanager_catalog::VersionEndpointSign,
    raw_url: &str,
) -> Result<String, String> {
    if sign.kind == umanager_catalog::VersionEndpointSignKind::Md5QuerySign {
        return md5_query_sign_url(sign, raw_url);
    }
    let client = restricted_client(&sign.endpoint_hosts, Duration::from_secs(20))?;
    let body = sign.body_template.replace("{downloadUrl}", raw_url);
    let mut request = client.post(&sign.endpoint_url);
    request = request.header(reqwest::header::CONTENT_TYPE, "application/json");
    if let Some(headers) = &sign.headers
        && let Some(map) = headers.as_object()
    {
        for (key, value) in map {
            if let Some(text) = value.as_str() {
                request = request.header(key.as_str(), text);
            }
        }
    }
    let response = request
        .body(body)
        .send()
        .await
        .map_err(|error| format!("获取签名下载地址失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("签名接口返回错误：{error}"))?;
    if response.url().scheme() != "https"
        || !host_allowed(response.url().host_str(), &sign.endpoint_hosts)
    {
        return Err("签名接口重定向到未授权域名".to_owned());
    }
    let body_text = response
        .text()
        .await
        .map_err(|error| format!("读取签名接口响应失败：{error}"))?;
    let json: serde_json::Value = serde_json::from_str(&body_text)
        .map_err(|error| format!("签名接口响应无效：{error}"))?;
    let pointer = format!("/{}", sign.signed_url_field.replace('.', "/"));
    json.pointer(&pointer)
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "签名接口未返回下载地址".to_owned())
}

// Dot-path access with array-index support, mirroring the generator's getJsonPath.
// A quoted bracket segment addresses a key that itself contains dots
// (e.g. `download.0["x64.deb"]` for Trae's manifest keys), optionally after an
// array index (`0["x64.deb"]`).
fn json_path<'a>(value: &'a serde_json::Value, path: &str) -> Option<&'a serde_json::Value> {
    let mut current = value;
    // Split on dots outside ["..."] quoted keys.
    let mut segments = Vec::new();
    let bytes = path.as_bytes();
    let mut start = 0usize;
    let mut in_bracket = false;
    for (index, &byte) in bytes.iter().enumerate() {
        if byte == b'[' {
            in_bracket = true;
        } else if byte == b']' {
            in_bracket = false;
        } else if byte == b'.' && !in_bracket {
            segments.push(&path[start..index]);
            start = index + 1;
        }
    }
    segments.push(&path[start..]);
    for segment in segments {
        if segment.is_empty() {
            return None;
        }
        // Optional numeric index followed by a quoted key: 0["x64.deb"].
        if segment.ends_with("\"]") {
            if let Some(open) = segment.find("[\"") {
                let index_part = &segment[..open];
                let key = &segment[open + 2..segment.len() - 2];
                if !index_part.is_empty() {
                    current = current.get(index_part.parse::<usize>().ok()?)?;
                }
                current = current.get(key)?;
                continue;
            }
        }
        if let Ok(index) = segment.parse::<usize>() {
            current = current.get(index)?;
        } else {
            current = current.get(segment)?;
        }
    }
    Some(current)
}

// Extract a balanced JSON object from inside a JS file (e.g. `var params = {...};`).
fn extract_json_object(text: &str) -> Result<&str, String> {
    let start = text.find('{').ok_or_else(|| "未找到 JSON 对象".to_owned())?;
    let bytes = text.as_bytes();
    let mut depth = 0_i32;
    let mut in_str = false;
    let mut esc = false;
    for (index, &byte) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if esc {
                esc = false;
            } else if byte == b'\\' {
                esc = true;
            } else if byte == b'"' {
                in_str = false;
            }
        } else if byte == b'"' {
            in_str = true;
        } else if byte == b'{' {
            depth += 1;
        } else if byte == b'}' {
            depth -= 1;
            if depth == 0 {
                return Ok(&text[start..=index]);
            }
        }
    }
    Err("JSON 对象不完整".to_owned())
}

// Re-fetch the version endpoint and extract a fresh download URL (Feishu etc.).
async fn re_resolve_endpoint_url(
    version_endpoint_url: &str,
    hosts: &[String],
    query: &Option<serde_json::Map<String, serde_json::Value>>,
    payload_kind: &umanager_catalog::VersionEndpointPayload,
    download_url_field: &str,
) -> Result<String, String> {
    let endpoint = build_endpoint_url(version_endpoint_url, query)?;
    let client = restricted_client(hosts, Duration::from_secs(20))?;
    let response = client
        .get(&endpoint)
        .send()
        .await
        .map_err(|error| format!("重新解析下载地址失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("版本端点返回错误：{error}"))?;
    if response.url().scheme() != "https" || !host_allowed(response.url().host_str(), hosts) {
        return Err("版本端点重定向到未授权域名".to_owned());
    }
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取版本端点响应失败：{error}"))?;
    let payload = match payload_kind {
        umanager_catalog::VersionEndpointPayload::Json => serde_json::from_str(&text),
        umanager_catalog::VersionEndpointPayload::JsonInScript => {
            serde_json::from_str(extract_json_object(&text)?)
        }
        umanager_catalog::VersionEndpointPayload::Html => {
            return Err("HTML 端点不支持下载时重新解析".to_owned());
        }
    }
    .map_err(|error| format!("版本端点响应无效：{error}"))?;
    json_path(&payload, download_url_field)
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "版本端点未返回下载地址".to_owned())
}

fn build_endpoint_url(
    base: &str,
    query: &Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<String, String> {
    let mut url = url::Url::parse(base).map_err(|error| format!("版本端点地址无效：{error}"))?;
    if let Some(params) = query {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in params {
            let rendered = match value {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            pairs.append_pair(key, &rendered);
        }
    }
    Ok(url.to_string())
}

async fn download_plan_file(
    app: &Application,
    plan: &DownloadPlan,
    path: &Path,
    progress: &ProgressCallback,
    cancel: &CancelCheck,
) -> Result<VerifiedFile, String> {
    if app.application_id == "umanager" && plan.archive.is_none() {
        return crate::package_transport::verified_fallback(
            crate::package_transport::endpoints(app, plan), path, cancel,
            |endpoint| async move {
                let (size, sha256) = download_blob_file_at(
                    app, plan, path, progress, cancel, &endpoint.url, &endpoint.hosts, endpoint.timeout,
                ).await?;
                let metadata = inspect_artifact(app, plan, path, cancel).await?;
                validate_downloaded_metadata(plan, &metadata)?;
                Ok((size, sha256, metadata))
            },
        ).await;
    }
    if let Some(archive) = &plan.archive {
        let zip_path = path.with_extension("zip.tmp");
        let mut transport = plan.clone();
        transport.archive = None;
        transport.expected_size = archive.size;
        transport.expected_sha256 = Some(archive.sha256.clone());
        let result = async {
            download_blob_file(app, &transport, &zip_path, progress, cancel).await?;
            ensure_not_canceled(cancel)?;
            emit_progress(progress, plan, "verifying", archive.size, 0);
            let input = zip_path.clone();
            let output = path.to_owned();
            let member = archive.member.clone();
            let size = plan.expected_size;
            let hash = plan.expected_sha256.clone().ok_or("缺少 DEB SHA-256")?;
            let canceled = cancel.clone();
            tokio::task::spawn_blocking(move || {
                crate::zip_deb::extract_deb(&input, &output, &member, size, &hash, &canceled)
            })
            .await
            .map_err(|e| format!("ZIP 解压任务失败：{e}"))??;
            ensure_not_canceled(cancel)?;
            // Revalidate the resulting DEB, including package/version/architecture.
            verify_plan_file(app, plan, path, None, cancel).await
        }
        .await;
        let _ = tokio::fs::remove_file(zip_path).await;
        return result;
    }
    let (size, sha256) = download_blob_file(app, plan, path, progress, cancel).await?;
    let metadata = inspect_artifact(app, plan, path, cancel).await?;
    validate_downloaded_metadata(plan, &metadata)?;
    Ok((size, sha256, metadata))
}

async fn download_blob_file(
    app: &Application,
    plan: &DownloadPlan,
    path: &Path,
    progress: &ProgressCallback,
    cancel: &CancelCheck,
) -> Result<(u64, String), String> {
    let download_hosts = app
        .download_hosts()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let download_url = resolve_download_url(app, plan).await?;
    download_blob_file_at(app, plan, path, progress, cancel, &download_url, &download_hosts, Duration::from_secs(30 * 60)).await
}

async fn download_blob_file_at(
    app: &Application,
    plan: &DownloadPlan,
    path: &Path,
    progress: &ProgressCallback,
    cancel: &CancelCheck,
    download_url: &str,
    download_hosts: &[String],
    timeout: Duration,
) -> Result<(u64, String), String> {
    let client = restricted_client(download_hosts, timeout)?;
    let mut response = client
        .get(download_url)
        .send()
        .await
        .map_err(|error| format!("下载 {} 安装包失败：{error}", app.display_name))?
        .error_for_status()
        .map_err(|error| format!("{} 下载服务器返回错误：{error}", app.display_name))?;
    if response.url().scheme() != "https"
        || !host_allowed(response.url().host_str(), &download_hosts)
    {
        return Err(format!("{} 安装包最终下载地址不属于允许域名", app.display_name));
    }
    if response
        .content_length()
        .is_some_and(|length| length != plan.expected_size)
    {
        return Err(format!("{} 安装包响应大小与元数据源声明不一致", app.display_name));
    }

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await
        .map_err(|error| format!("无法创建临时下载文件：{error}"))?;
    let mut hasher = Sha256::new();
    let mut size = 0_u64;
    let mut last_at = Instant::now();
    let mut last_bytes = 0_u64;
    emit_progress(progress, plan, "downloading", 0, 0);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取安装包下载内容失败：{error}"))?
    {
        // 取消检查放在写盘之前：用户点「取消下载」后最多再多读一个块，且不会把
        // 半个包写进缓存（临时文件由调用方的错误路径删除）。
        ensure_not_canceled(cancel)?;
        size = size
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| "安装包大小溢出".to_owned())?;
        if size > plan.expected_size {
            return Err("安装包超过元数据源声明的总大小".to_owned());
        }
        hasher.update(&chunk);
        tokio::io::AsyncWriteExt::write_all(&mut file, &chunk)
            .await
            .map_err(|error| format!("写入安装包失败：{error}"))?;
        let elapsed = last_at.elapsed();
        if elapsed >= Duration::from_millis(250) || size == plan.expected_size {
            let speed = if elapsed.is_zero() {
                0
            } else {
                (size - last_bytes) * 1000 / elapsed.as_millis().max(1) as u64
            };
            emit_progress(progress, plan, "downloading", size, speed);
            last_at = Instant::now();
            last_bytes = size;
        }
    }
    file.flush()
        .await
        .map_err(|error| format!("刷新安装包失败：{error}"))?;
    file.sync_all()
        .await
        .map_err(|error| format!("同步安装包失败：{error}"))?;
    drop(file);

    if size != plan.expected_size {
        return Err("安装包实际大小与元数据源声明不一致".to_owned());
    }
    let sha256 = format!("{:x}", hasher.finalize());
    let expected = plan
        .expected_sha256
        .as_deref()
        .ok_or_else(|| "元数据源缺少该安装包的 SHA-256".to_owned())?;
    if !sha256.eq_ignore_ascii_case(expected) {
        return Err("安装包 SHA-256 与元数据源记录不一致".to_owned());
    }
    emit_progress(progress, plan, "verifying", size, 0);
    ensure_not_canceled(cancel)?;
    Ok((size, sha256))
}

async fn verify_plan_file(
    app: &Application,
    plan: &DownloadPlan,
    path: &Path,
    progress: Option<&ProgressCallback>,
    cancel: &CancelCheck,
) -> Result<VerifiedFile, String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| format!("无法读取缓存安装包：{error}"))?;
    let mut buffer = vec![0_u8; 64 * 1024];
    let mut hasher = Sha256::new();
    let mut size = 0_u64;
    let mut last_at = Instant::now();
    loop {
        ensure_not_canceled(cancel)?;
        let count = file
            .read(&mut buffer)
            .await
            .map_err(|error| format!("读取缓存安装包失败：{error}"))?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > plan.expected_size {
            return Err("缓存安装包大小异常".to_owned());
        }
        hasher.update(&buffer[..count]);
        if let Some(progress) = progress
            && (last_at.elapsed() >= Duration::from_millis(100) || size == plan.expected_size)
        {
            emit_progress(progress, plan, "verifying", size, 0);
            last_at = Instant::now();
        }
    }
    if size != plan.expected_size {
        return Err("缓存安装包大小与元数据源声明不一致".to_owned());
    }
    let sha256 = format!("{:x}", hasher.finalize());
    let expected = plan
        .expected_sha256
        .as_deref()
        .ok_or_else(|| "元数据源缺少该安装包的 SHA-256".to_owned())?;
    if !sha256.eq_ignore_ascii_case(expected) {
        return Err("缓存安装包 SHA-256 与元数据源记录不一致".to_owned());
    }
    let metadata = inspect_artifact(app, plan, path, cancel).await?;
    validate_downloaded_metadata(plan, &metadata)?;
    Ok((size, sha256, metadata))
}

fn validate_downloaded_metadata(plan: &DownloadPlan, metadata: &DebMetadata) -> Result<(), String> {
    if metadata.package != plan.package_name
        || metadata.version != plan.version
        || metadata.architecture != plan.architecture
    {
        return Err("安装包 .deb 元数据与下载计划不一致".to_owned());
    }
    Ok(())
}

async fn inspect_artifact(app: &Application, plan: &DownloadPlan, path: &Path, cancel: &CancelCheck) -> Result<DebMetadata, String> {
    if app.is_user_archive() {
        let app = app.clone();
        let path = path.to_owned();
        let version = plan.version.clone();
        let canceled = cancel.clone();
        tokio::task::spawn_blocking(move || crate::user_archive::validate_archive_cancellable(&app, &path, &version, &canceled))
            .await.map_err(|e| format!("归档校验任务失败：{e}"))??;
        return Ok(DebMetadata { package: plan.package_name.clone(), version: plan.version.clone(), architecture: plan.architecture.clone() });
    }
    inspect_deb(path).await
}

async fn inspect_deb(path: &Path) -> Result<DebMetadata, String> {
    let owned_path = path.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(DebMetadata {
            package: read_deb_field(&owned_path, "Package")?,
            version: read_deb_field(&owned_path, "Version")?,
            architecture: read_deb_field(&owned_path, "Architecture")?,
        })
    })
    .await
    .map_err(|error| format!("安装包元数据检查任务失败：{error}"))?
}

fn read_deb_field(path: &Path, field: &str) -> Result<String, String> {
    let output = clean_command(DPKG_DEB_BIN)
        .arg("--field")
        .arg(path)
        .arg(field)
        .output()
        .map_err(|error| format!("无法读取 .deb 字段 {field}：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            ".deb 字段 {field} 无效：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if value.is_empty() {
        return Err(format!(".deb 缺少 {field} 字段"));
    }
    Ok(value)
}

// ---------------------------------------------------------------------------
// Local dpkg helpers
// ---------------------------------------------------------------------------

fn installed_package_version_optional(app: &Application) -> Result<Option<String>, String> {
    if app.is_user_archive() { return crate::user_archive::installed_version(app); }
    let output = clean_command(DPKG_QUERY_BIN)
        .args([
            "-W",
            "-f=${db:Status-Abbrev}\t${Version}\t${Architecture}",
            &app.package_name,
        ])
        .output()
        .map_err(|error| format!("无法查询 {} 安装状态：{error}", app.display_name))?;
    if !output.status.success() {
        return Ok(None);
    }
    parse_installed_version_optional(
        String::from_utf8_lossy(&output.stdout).trim_end(),
        app.architecture.as_str(),
    )
}

fn parse_installed_version_optional(
    rendered: &str,
    expected_architecture: &str,
) -> Result<Option<String>, String> {
    let mut fields = rendered.split('\t');
    let status = fields.next();
    let version = fields.next();
    let architecture = fields.next();
    if fields.next().is_some() {
        return Err("dpkg 安装状态格式无效".to_owned());
    }
    if status == Some("ii ") && architecture == Some(expected_architecture) {
        let value = version.filter(|value| !value.is_empty());
        if value.is_some() {
            return Ok(value.map(str::to_owned));
        }
    }
    Ok(None)
}

fn debian_version_is_newer(installed: &str, candidate: &str) -> bool {
    clean_command(DPKG_BIN)
        .args(["--compare-versions", installed, "lt", candidate])
        .status()
        .is_ok_and(|status| status.success())
}

// ---------------------------------------------------------------------------
// HTTP client and process helpers
// ---------------------------------------------------------------------------

/// Whether `host` is accepted by `allowed`. A `*.<domain>` allowed entry also
/// matches the exact domain and any of its subdomains; the leading `.` prevents
/// suffix collisions (e.g. `*.feishucdn.com` does not accept `evilfeishucdn.com`).
/// This is the narrow, documented exception for vendors whose download CDN shards
/// a stable root domain (e.g. Feishu's `lf?-ug-sign.feishucdn.com`).
pub(crate) fn host_matches(host: &str, allowed: &str) -> bool {
    if let Some(domain) = allowed.strip_prefix("*.") {
        let host = host.to_ascii_lowercase();
        let domain = domain.to_ascii_lowercase();
        host == domain || host.ends_with(&format!(".{domain}"))
    } else {
        host.eq_ignore_ascii_case(allowed)
    }
}

pub(crate) fn host_allowed(host: Option<&str>, allowed_hosts: &[String]) -> bool {
    host.is_some_and(|host| {
        allowed_hosts
            .iter()
            .any(|allowed| host_matches(host, allowed))
    })
}

pub(crate) fn https_host(url: &str) -> Option<&str> {
    url.strip_prefix("https://")
        .and_then(|rest| rest.split('/').next())
}

pub(crate) fn restricted_client(
    allowed_hosts: &[String],
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    let hosts = allowed_hosts.to_vec();
    crate::network::apply_proxy(reqwest::Client::builder())
        .https_only(true)
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("请求重定向次数超过限制");
            }
            if attempt.url().scheme() == "https"
                && hosts.iter().any(|host| {
                    attempt
                        .url()
                        .host_str()
                        .is_some_and(|h| host_matches(h, host))
                })
            {
                attempt.follow()
            } else {
                attempt.error("请求重定向到未授权域名")
            }
        }))
        .user_agent("UManager/0.1")
        .build()
        .map_err(|error| format!("无法创建安全请求客户端：{error}"))
}

fn emit_progress(
    callback: &ProgressCallback,
    plan: &DownloadPlan,
    phase: &'static str,
    transferred_bytes: u64,
    bytes_per_second: u64,
) {
    callback(DownloadProgress {
        package_name: plan.package_name.clone(),
        phase,
        transferred_bytes: if phase == "completed" {
            plan.archive.as_ref().map_or(transferred_bytes, |a| a.size)
        } else {
            transferred_bytes
        },
        total_bytes: plan.archive.as_ref().map_or(plan.expected_size, |a| a.size),
        bytes_per_second,
    });
}

fn clean_command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", SAFE_SYSTEM_PATH)
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env("LANGUAGE", "C");
    command
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refreshed_download_link_keeps_the_signed_artifact_path() {
        let original = "https://lf9-ug-sign.feishucdn.com/ee-appcenter/build1/Feishu-8.4.13.deb?x-expires=1";
        assert!(same_artifact_path(
            original,
            "https://lf6-ug-sign.feishucdn.com/ee-appcenter/build1/Feishu-8.4.13.deb?x-expires=2"
        ));
        assert!(!same_artifact_path(
            original,
            "https://lf6-ug-sign.feishucdn.com/ee-appcenter/build2/Feishu-7.72.23.deb?x-expires=2"
        ));
        assert!(!same_artifact_path(
            original,
            "https://lf6-ug-sign.feishucdn.com/ee-appcenter/build2/Feishu-8.4.13.deb?x-expires=2"
        ));
    }

    #[test]
    fn host_allowed_exact_plus_documented_subdomain_exception() {
        let exact = |h: &str| host_allowed(Some(h), &["qqdl.gtimg.cn".to_owned()]);
        // Exact whitelist still matches only the exact host.
        assert!(exact("qqdl.gtimg.cn"));
        assert!(!exact("sub.qqdl.gtimg.cn"));
        assert!(!exact("qqdl.gtimg.cn.evil.com"));

        let feishu = |h: &str| host_allowed(Some(h), &["*.feishucdn.com".to_owned()]);
        // `*.<domain>` accepts the root and any subdomain, but not lookalikes.
        assert!(feishu("feishucdn.com"));
        assert!(feishu("lf6-ug-sign.feishucdn.com"));
        assert!(feishu("lf3-ug-sign.feishucdn.com"));
        assert!(!feishu("feishucdn.com.evil.com"));
        assert!(!feishu("notfeishucdn.com"));
        assert!(!feishu("evilfeishucdn.com"));

        // Redirect policy shares the same matcher via host_matches.
        assert!(host_matches("LF6-UG-SIGN.FEISHUCDN.COM", "*.feishucdn.com"));
    }

    #[test]
    fn md5_query_sign_appends_timestamp_and_expected_signature() {
        let sign = umanager_catalog::VersionEndpointSign {
            kind: umanager_catalog::VersionEndpointSignKind::Md5QuerySign,
            endpoint_url: String::new(),
            endpoint_hosts: Vec::new(),
            method: String::new(),
            headers: None,
            body_template: String::new(),
            signed_url_field: String::new(),
            secret: "7f8faaaa468174dc1c9cd62e5f218a5b".to_owned(),
            timestamp_param: "t".to_owned(),
            signature_param: "k".to_owned(),
        };
        // Build the URL with a fixed timestamp by signing and then rewriting `t`
        // would push the signature out of sync, so instead assert the observable
        // properties: scheme/host/path preserved, `t` is epoch seconds, and `k`
        // is the md5 of secret+path+t for the emitted timestamp.
        let raw = "https://wps-linux-personal.wpscdn.cn/wps/download/ep/Linux2023/28080/wps-office_12.1.2.28080_amd64.deb";
        let signed = md5_query_sign_url(&sign, raw).unwrap();
        let parsed = url::Url::parse(&signed).unwrap();
        assert_eq!(parsed.scheme(), "https");
        assert_eq!(parsed.host_str(), Some("wps-linux-personal.wpscdn.cn"));
        assert_eq!(parsed.path(), "/wps/download/ep/Linux2023/28080/wps-office_12.1.2.28080_amd64.deb");
        let t = parsed
            .query_pairs()
            .find(|(key, _)| key == "t")
            .map(|(_, value)| value.into_owned())
            .expect("timestamp param");
        let k = parsed
            .query_pairs()
            .find(|(key, _)| key == "k")
            .map(|(_, value)| value.into_owned())
            .expect("signature param");
        let expected = format!(
            "{:x}",
            md5::Md5::digest(format!("{}{}{}", sign.secret, parsed.path(), t).as_bytes())
        );
        assert_eq!(k, expected);
        assert_eq!(t.parse::<u64>().is_ok(), true);
    }

    #[test]
    fn parses_installed_version_and_only_fully_installed_amd64() {
        assert_eq!(
            parse_installed_version_optional("ii \t1.2.3\tamd64", "amd64").unwrap(),
            Some("1.2.3".to_owned())
        );
        assert_eq!(
            parse_installed_version_optional("ii \t1.2.3\tarm64", "amd64").unwrap(),
            None
        );
        assert_eq!(
            parse_installed_version_optional("un \t1.2.3\tamd64", "amd64").unwrap(),
            None
        );
        assert!(parse_installed_version_optional("ii \t1.2.3\tamd64\textra", "amd64").is_err());
    }

    #[test]
    fn json_path_supports_dotted_keys_via_brackets() {
        let payload = serde_json::json!({
            "data": {
                "manifest": {
                    "linux": {
                        "download": [
                            { "region": "cn", "x64.deb": "https://cdn.example/trae.deb" }
                        ]
                    }
                }
            }
        });
        assert_eq!(
            json_path(&payload, "data.manifest.linux.download.0[\"x64.deb\"]")
                .and_then(serde_json::Value::as_str),
            Some("https://cdn.example/trae.deb")
        );
        // Plain dot paths keep working (array index + object keys).
        assert_eq!(
            json_path(&payload, "data.manifest.linux.download.0.region")
                .and_then(serde_json::Value::as_str),
            Some("cn")
        );
        // A missing dotted key falls through like any other missing key.
        assert!(json_path(&payload, "data.manifest.linux.download.0[\"arm64.deb\"]").is_none());
    }

    #[test]
    fn feed_entry_must_match_the_catalog_application() {
        let catalog = umanager_catalog::Catalog::load().unwrap();
        let code = catalog.by_application_id("vscode").unwrap().clone();
        let good = FeedApplicationEntry {
            archive: None,
            package_name: "code".to_owned(),
            version: "1.2.3".to_owned(),
            architecture: "amd64".to_owned(),
            size: 100,
            sha256: "a".repeat(64),
            download_url: "https://packages.microsoft.com/repos/code/pool/main/c/code.deb".to_owned(),
            release_tag: None,
            asset_name: None,
            website_version: None,
            version_updated_at_unix_seconds: None,
            version_updated_at_source: None,
            release_notes: None,
            release_notes_url: None,
        };
        assert!(validate_feed_entry_for_app(&code, &good).is_ok());

        let bad_host = FeedApplicationEntry {
            download_url: "https://evil.example/code.deb".to_owned(),
            ..good.clone()
        };
        assert!(validate_feed_entry_for_app(&code, &bad_host).is_err());

        let bad_arch = FeedApplicationEntry {
            architecture: "arm64".to_owned(),
            ..good.clone()
        };
        assert!(validate_feed_entry_for_app(&code, &bad_arch).is_err());
    }

    #[test]
    fn feed_plan_locks_the_feed_values_into_a_download_plan() {
        let catalog = umanager_catalog::Catalog::load().unwrap();
        let code = catalog.by_application_id("vscode").unwrap().clone();
        let entry = FeedApplicationEntry {
            archive: None,
            package_name: "code".to_owned(),
            version: "1.2.3".to_owned(),
            architecture: "amd64".to_owned(),
            size: 42,
            sha256: "b".repeat(64),
            download_url: "https://packages.microsoft.com/repos/code/pool/main/c/code.deb".to_owned(),
            release_tag: None,
            asset_name: None,
            website_version: None,
            version_updated_at_unix_seconds: None,
            version_updated_at_source: None,
            release_notes: None,
            release_notes_url: None,
        };
        let plan = feed_plan(&code, Path::new("/tmp/cache"), &entry).unwrap();
        assert_eq!(plan.version, "1.2.3");
        assert_eq!(plan.expected_size, 42);
        assert_eq!(plan.expected_sha256.as_deref(), Some("b".repeat(64).as_str()));
        assert_eq!(plan.source_kind, SourceKind::OfficialRepository);
        assert!(plan.target_path.starts_with("/tmp/cache/downloads/"));
    }
    #[test]
    fn zip_feed_requires_both_layers_and_preserves_deb_integrity_in_the_plan() {
        let mut app = umanager_catalog::Catalog::load()
            .unwrap()
            .by_application_id("vscode")
            .unwrap()
            .clone();
        app.source = SourceSpec::ZipDeb {
            download_url: "https://example.com/app.zip".into(),
            download_hosts: vec!["example.com".into()],
        };
        let mut entry: FeedApplicationEntry = serde_json::from_value(serde_json::json!({
            "packageName": "code", "version": "1.2.3", "architecture": "amd64",
            "size": 42, "sha256": "a".repeat(64), "downloadUrl": "https://example.com/app.zip"
        }))
        .unwrap();
        assert!(feed_plan(&app, Path::new("/tmp/cache"), &entry).is_err());
        entry.archive = Some(crate::zip_deb::ZipDebArtifact {
            member: "app.deb".into(),
            size: 100,
            sha256: "b".repeat(64),
        });
        let plan = feed_plan(&app, Path::new("/tmp/cache"), &entry).unwrap();
        assert_eq!(plan.expected_size, 42);
        assert_eq!(
            plan.expected_sha256.as_deref(),
            Some("a".repeat(64).as_str())
        );
        assert_eq!(plan.archive.unwrap().size, 100);
        entry.archive.as_mut().unwrap().member = "../app.deb".into();
        assert!(feed_plan(&app, Path::new("/tmp/cache"), &entry).is_err());
        entry.archive.as_mut().unwrap().member = "app.deb".into();
        entry.archive.as_mut().unwrap().sha256.clear();
        assert!(feed_plan(&app, Path::new("/tmp/cache"), &entry).is_err());
    }
    #[test]
    #[ignore = "downloads the official mutable Apifox 2.8.53 ZIP over HTTPS"]
    fn official_apifox_download_verifies_zip_and_deb_without_installing() {
        let config: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../feed-sources.json")).unwrap()).unwrap();
        let app: Application = serde_json::from_value(config["applications"].as_array().unwrap().iter().find(|a| a["applicationId"] == "apifox").unwrap().clone()).unwrap();
        let entry: FeedApplicationEntry = serde_json::from_value(serde_json::json!({
            "packageName": "apifox", "version": "2.8.53", "architecture": "amd64",
            "size": 156009548, "sha256": "5c3f19a0c9298ac575871e026160abec4d5aaf1bae9256645913a9e25e0656e3",
            "downloadUrl": "https://file-assets.apifox.com/download/Apifox-linux-deb-latest.zip",
            "archive": { "member": "apifox_2.8.53_amd64.deb", "size": 156025910, "sha256": "79e74ef128a0193b5d7ad6411175a485fcc8a75fbb2869e290af04f23edf535c" }
        })).unwrap();
        let dir = std::env::temp_dir().join(format!("umanager-apifox-download-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        let plan = feed_plan(&app, &dir, &entry).unwrap();
        let output = dir.join("verified.deb");
        let progress: ProgressCallback = Arc::new(|_| {});
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let result = runtime.block_on(download_plan_file(&app, &plan, &output, &progress, &never_cancel()));
        let files = std::fs::read_dir(&dir).unwrap().count();
        std::fs::remove_dir_all(&dir).unwrap();
        let (size, hash, metadata) = result.unwrap();
        assert_eq!(size, entry.size);
        assert_eq!(hash, entry.sha256);
        assert_eq!(metadata.package, "apifox");
        assert_eq!(metadata.version, "2.8.53");
        assert_eq!(metadata.architecture, "amd64");
        assert_eq!(files, 1, "only the verified DEB remains, not the ZIP");
    }

}
