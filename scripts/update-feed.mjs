// UManager metadata feed generator.
//
// This is the "software / version info scraping" that used to run inside the
// desktop app. It runs in GitHub Actions (see .github/workflows/update-feed.yml)
// and publishes a single feed.json to GitHub Pages. The UManager app now prefers
// this feed for candidate versions, sizes, SHA-256 digests and download URLs, and
// only falls back to on-device scraping when a source cannot be resolved here.
//
// For every source it is intentionally "best effort": a source that cannot be
// scraped right now reuses its previous published entry when one exists, and is
// only left out of the feed when it was never in the feed before. A single
// failed scrape is never a fatal error for the whole run.
//
// Modes (see DESIGN-multi-source.md §7):
//   default            single-pass full generation (local `npm run update-feed`)
//   --group <id> --out <path>
//                      scrape one source group and publish its final, signed
//                      source feed (feed.<id>.json: that group's apps + its
//                      own signed catalog). Run in parallel, one job per group.
//   --merge --parts <dir> --out <path>
//                      aggregate every source feed in <dir>/<group>/feed.<group>.json
//                      into the central feed.json (canonical app order, full
//                      catalog, selfUpdate + development tools, previous-feed
//                      fallback) and copy the source feeds into the output dir
//                      so Pages hosts them alongside the central feed.
//
// Output schema:
//   schemaVersion: 2
//   generatedAtUnixSeconds: <seconds>
//   applications: { [applicationId]: { packageName, version, architecture,
//                                      size, sha256, downloadUrl, releaseTag?, assetName?, websiteVersion?,
//                                      releaseNotes?, releaseNotesUrl? } }
//   selfUpdate:   { packageName, version, architecture, size, sha256, downloadUrl, releaseTag?, assetName?, websiteVersion?,
//                   releaseNotes?, releaseNotesUrl? }
//   developmentTools: { [toolId]: { npmPackage?, version, channels?, channelReleaseNotes? } }
//                      // channels = every npm dist-tag (tag -> version) for npm
//                      // tools, so the app can switch version lines per tool
//                      // channelReleaseNotes = per-version { releaseNotes?,
//                      // releaseNotesUrl? } for every distinct channel version,
//                      // so the release notes follow the selected version line
//   categories: [ { id, label } ]          // display-only grouping
//   categoryAssignments: { applications: { [applicationId]: categoryId },
//                          developmentTools: { [toolId]: categoryId } }

import { antigravityChangelog, antigravityCliVersion } from "./antigravity-changelog.mjs";
import { tarEntry } from "./tar-source.mjs";
import { fetchZipArtifact } from "./zip-artifact.mjs";
import { windowsEntry } from "./windows-feed.mjs";
import { desktopIconPaths } from "./desktop-icons.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, sign } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomChangelog } from "./changelog-atom.mjs";
import { extractHtmlBlockToMarkdown, extractHtmlVersionSection, htmlChangelogToMarkdown, parseHtmlChangelog, parseHtmlVersionList } from "./changelog-html.mjs";
import { jsonpEntryToMarkdown, parseJsonpChangelog, selectJsonpChangelogEntry } from "./changelog-jsonp.mjs";
import { jsonListEntryToMarkdown, parseJsonListChangelog, selectJsonListChangelogEntry } from "./changelog-json-list.mjs";
import { parseVersionHistoryJson, selectVersionHistoryEntry, versionHistoryEntryMatchesVersion, versionHistoryEntryToMarkdown, versionHistoryEntryToUnixSeconds } from "./changelog-version-history.mjs";
import { resolveUpdaterManifest, releaseCommit } from "./tool-version-source.mjs";
import { parseSmartdocVersionSections, selectSmartdocSection, smartdocSectionToMarkdown, smartdocUpdateTimeToUnixSeconds } from "./changelog-smartdoc.mjs";
import { cleanReleaseNotesMarkdown, extractMarkdownVersionSection } from "./changelog-markdown.mjs";
import { entryOrPrevious } from "./feed-fallback.mjs";
import { applyVersionTime, mergeSourceFeeds, parseCatalogApplications, sourceGroupOf as sourceGroupOfApp, validateSourceGroups } from "./feed-merge.mjs";
import { resolveVersionPlaceholders } from "./version-placeholders.mjs";
import {
  decideDownloadSkip,
  digestProvesUnchanged,
  parseContentRangeTotal,
  summarizeSkipped,
} from "./feed-download-reuse.mjs";
import { collapseDuplicateChannelNotes, sanitizeReleaseNotes, selectReleaseNotesRelease, selectToolRelease, stripReleaseNotesBoilerplate } from "./release-notes.mjs";
import { npmDistTagChannels, resolveNpmDistTagVersion } from "./tool-version.mjs";
import { mergeVersionUpdatedAt, parseLastModified, parseUnixSeconds } from "./version-time.mjs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const CATALOG_PATH = resolve(REPO_ROOT, "src-tauri/resources/vendors.json");
const EXTRA_CATALOG_PATH = resolve(REPO_ROOT, "feed-sources.json");
const CATEGORY_PATH = resolve(REPO_ROOT, "feed-categories.json");

// Source groups (CI-only): which apps are scraped by which generate job, and
// later published as a distinct feed source (DESIGN-multi-source.md §7).
// Built-in (vendors.json) apps are mapped here so vendors.json stays an
// app-compiled artifact; feed-sources.json apps carry their own `sourceGroup`
// field. `selfUpdate` and development tools always stay in the central feed
// (their endpoints — GitHub / npm — are fast, so splitting them adds nothing).
const SOURCE_GROUPS = { tencent: ["wechat", "wemeet"] };
const DEFAULT_SOURCE_GROUP = "common";

// Central feed signing public key (raw Ed25519 hex). Must stay in sync with
// src-tauri/src/feed.rs FEED_PUBLIC_KEY_HEX and crates/umanager-helper.
const CENTRAL_PUBLIC_KEY_HEX = "57d369d3e46b3243073b4535673ffa784dc760e0f14d6d25fb04940b69b0c8f9";

// The desktop client refuses a feed larger than this (see `MAX_FEED_BYTES` in
// src-tauri/src/feed.rs: "元数据源响应大小异常") and keeps serving its cached
// copy. An oversized feed is therefore an **outage for every installed app**,
// including the self-update path — 2026-10-09 the central feed reached 1.09 MB
// because Codex's 51 platform dist-tags each carried an identical 19.8 KB
// changelog, and no app could fetch metadata any more.
//
// So never publish one: stop the run with a loud error instead. Clients keep
// the last good feed, and the workflow turns red. The ceiling must stay at the
// *oldest client's* limit (1 MiB), not a future app's raised one.
const CLIENT_MAX_FEED_BYTES = 1024 * 1024;
const FEED_SIZE_WARN_BYTES = Math.floor(CLIENT_MAX_FEED_BYTES * 0.8);

// Per-source signing key env name (FEED_SIGNING_KEY_TENCENT / _COMMON): the
// v3 world signs each source feed with the source's own private key.
function sourceSigningKeyEnv(group) {
  return `FEED_SIGNING_KEY_${group.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}`;
}
// Bounded concurrency for vendor fetches: network-bound, so a few parallel
// workers collapse the sequential scrape without hammering vendor endpoints.
const CONCURRENCY = 5;

function sourceGroupOf(app) {
  return sourceGroupOfApp(app, SOURCE_GROUPS, DEFAULT_SOURCE_GROUP);
}

// Downloaded .deb cache keyed by applicationId: entry generation downloads a
// vendor .deb once (control version / size / SHA-256) and icon extraction
// reuses the same file instead of downloading it a second time.
const downloadedDebs = new Map();

const errors = [];

function log(message) {
  console.log(message);
}

function fail(context, message) {
  errors.push(`${context}: ${message}`);
  log(`!! ${context}: ${message}`);
}

function parseArgs(argv) {
  const args = { group: null, merge: false, out: null, parts: null, positional: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--group") args.group = argv[++index] ?? null;
    else if (arg === "--merge") args.merge = true;
    else if (arg === "--out") args.out = argv[++index] ?? null;
    else if (arg === "--parts") args.parts = argv[++index] ?? null;
    else if (arg.startsWith("-")) throw new Error(`未知参数：${arg}`);
    else args.positional = arg;
  }
  return args;
}

// Run `fn` over `items` with at most `limit` concurrent workers, preserving
// input order. `fn` is expected to catch its own errors (the entry scrapers
// fail() and return null); a thrown error becomes a failed item.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        results[index] = null;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

// Best-effort read of the display-only category config. Missing/invalid config
// degrades to an empty block: items simply fall back to the app's built-in
// mapping or the "其他" bucket — never a fatal error for the feed run.
function readCategoryConfig() {
  try {
    return JSON.parse(readFileSync(CATEGORY_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") fail("feed-categories.json", `解析分类配置失败：${error.message}`);
    return {};
  }
}

async function fetchBuffer(url, extraHeaders = {}) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "UManager-feed/1.0", ...extraHeaders },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function fetchText(url, extraHeaders) {
  return (await fetchBuffer(url, extraHeaders)).toString("utf8");
}

// GitHub API calls from a CI runner are unauthenticated by default (60/hr) and
// frequently 403 under runner shared IPs. When GITHUB_TOKEN is available (it is
// inside GitHub Actions) use it to raise the limit to 5000/hr. This token is
// never attached to non-GitHub vendor fetches.
function githubApiHeaders() {
  return process.env.GITHUB_TOKEN
    ? {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
      }
    : {};
}

async function fetchGz(url) {
  const buffer = await fetchBuffer(url);
  return (url.endsWith(".gz") ? gunzipSync(buffer) : buffer).toString("utf8");
}

// ---------------------------------------------------------------------------
// Gateway fallback: some vendor endpoints are only reachable from a China IP,
// so when a `gatewayUrl` is configured on a source and a direct fetch fails,
// retry through the Cloudflare Worker fetch proxy (`{gatewayUrl}/fetch?url=<url>`).
// Used only by the CI metadata generator — the desktop app never uses it.
// ---------------------------------------------------------------------------

function gatewayFetchUrl(gatewayUrl, url) {
  return `${gatewayUrl.replace(/\/+$/, "")}/fetch?url=${encodeURIComponent(url)}`;
}

async function fetchBufferFallback(url, gatewayUrl, extraHeaders = {}) {
  if (!gatewayUrl) return fetchBuffer(url, extraHeaders);
  try {
    return await fetchBuffer(url, extraHeaders);
  } catch (directError) {
    let host = url;
    try { host = new URL(url).hostname; } catch { /* keep raw */ }
    log(`  ↻ 直连失败（${directError.message}），改用网关抓取 ${host}`);
    return fetchBuffer(gatewayFetchUrl(gatewayUrl, url), extraHeaders);
  }
}

async function fetchTextFallback(url, gatewayUrl, extraHeaders = {}) {
  return (await fetchBufferFallback(url, gatewayUrl, extraHeaders)).toString("utf8");
}

async function downloadTempFallback(label, url, gatewayUrl, extraHeaders = {}) {
  const buffer = await fetchBufferFallback(url, gatewayUrl, extraHeaders);
  const path = `/tmp/umanager-feed-${label}-${process.pid}.deb`;
  writeFileSync(path, buffer);
  downloadedDebs.set(label, path);
  return path;
}

// ---------------------------------------------------------------------------
// Version-update-time support: fetch the previous published feed as the state
// reference, and probe .deb Last-Modified for a server-modified timestamp.
// ---------------------------------------------------------------------------

async function fetchPreviousFeed(url) {
  if (!url) return null;
  try {
    return JSON.parse(await fetchText(url));
  } catch (error) {
    log(`  ↻ 读取上一版 feed 失败（${error.message}），按无历史处理`);
    return null;
  }
}

async function lastModifiedOf(url) {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": "UManager-feed/1.0" },
    });
    if (!response.ok) return null;
    return parseLastModified(response.headers.get("last-modified"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// "Unchanged artifact" reuse: skip re-downloading a vendor .deb when the
// previous published feed entry still describes the current artifact.
//
// Determining an app's authoritative version/size/SHA-256 used to cost a full
// .deb download on every run (~4.5 GB per run across the catalog), which is
// tolerable every 6 hours and untenable at a sub-hourly cadence. The decision
// rules live in scripts/feed-download-reuse.mjs (pure,
// unit-tested); this section only supplies the cheap network probe they need.
// Anything the probe cannot establish falls back to the previous full download.
// ---------------------------------------------------------------------------

const skippedDownloads = [];

function noteSkippedDownload(app, previousEntry, reason) {
  skippedDownloads.push({ applicationId: app.applicationId, size: previousEntry.size || 0, reason });
}

// One HEAD request per artifact, with a 1-byte ranged GET fallback for CDNs
// that do not answer HEAD (e.g. Tencent Docs). Probes through the same
// direct-then-gateway path as the real download. Returns null whenever the
// artifact's size cannot be established.
async function probeArtifact(url, gatewayUrl) {
  const targets = [url];
  if (gatewayUrl) targets.push(gatewayFetchUrl(gatewayUrl, url));
  for (const target of targets) {
    try {
      const probe = await probeArtifactTarget(target);
      if (probe) return probe;
    } catch {
      // try the next target (the gateway), else give up and download
    }
  }
  return null;
}

async function probeArtifactTarget(target) {
  const headers = { "User-Agent": "UManager-feed/1.0" };
  try {
    const head = await fetch(target, {
      method: "HEAD",
      redirect: "follow",
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (head.ok) {
      const contentLength = Number(head.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > 0) {
        return {
          contentLength,
          lastModified: parseLastModified(head.headers.get("last-modified")),
        };
      }
    }
  } catch {
    // fall through to the ranged probe
  }
  const ranged = await fetch(target, {
    method: "GET",
    redirect: "follow",
    headers: { ...headers, Range: "bytes=0-0" },
    signal: AbortSignal.timeout(20_000),
  });
  const lastModified = parseLastModified(ranged.headers.get("last-modified"));
  const total = parseContentRangeTotal(ranged.headers.get("content-range"));
  const contentLength = Number(ranged.headers.get("content-length"));
  // Drop the body immediately: a server that ignores Range would otherwise
  // stream the whole artifact — exactly what this probe exists to avoid.
  await ranged.body?.cancel().catch(() => {});
  if (total != null) return { contentLength: total, lastModified };
  if (ranged.ok && Number.isFinite(contentLength) && contentLength > 0) {
    return { contentLength, lastModified };
  }
  return null;
}

// The previous entry, refreshed with this run's identity fields. Returned
// without `_versionTimeCandidate` so applyVersionTime carries the previous
// version-update time forward instead of inventing a new one.
function reusedEntry(app, previousEntry, downloadUrl) {
  const entry = {
    ...previousEntry,
    packageName: app.packageName,
    architecture: app.architecture,
    downloadUrl,
  };
  delete entry._versionTimeCandidate;
  return entry;
}

function logSkippedDownloads() {
  log(`  ↓ ${summarizeSkipped(skippedDownloads)}`);
}

// A probe that established a size but still could not prove reuse is how a
// source reveals it needs an opt-in flag (`immutableDownloadUrl` /
// `dynamicDownloadUrl`) or a `versionField` in its config — keep it visible.
function logReuseRefusal(app, decision, probe) {
  if (probe && !decision.skip) {
    log(`  ↑ ${app.applicationId} 重新下载整包（${decision.reason}）`);
  }
}

function debControlField(filePath, field) {
  const result = spawnSync("dpkg-deb", ["--field", filePath, field], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`dpkg-deb field ${field} failed: ${result.stderr?.trim()}`);
  }
  return result.stdout.trim();
}

function sha256OfFile(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

// Numeric-aware Debian-ish version comparison so we can pick the highest candidate.
function compareVersions(a, b) {
  // `~` is Debian's pre-release / suffix separator — WineHQ ships versions
  // like `11.16~resolute-1` to tag the distro build target. Without splitting
  // on it, "11.16~resolute-1" vs "11.9~resolute-1" falls back to opaque string
  // comparison ("16~resolute" < "9~resolute") and picks the wrong candidate.
  // With the split, "11.16" sorts above "11.9" numerically as intended.
  const split = (value) => value.split(/[.+\-~]/).filter(Boolean);
  const pa = split(a);
  const pb = split(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const xa = pa[i] ?? "0";
    const xb = pb[i] ?? "0";
    const na = Number(xa);
    const nb = Number(xb);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

function highest(records, key) {
  return records.reduce((best, current) => {
    if (!best) return current;
    return compareVersions(current[key], best[key]) > 0 ? current : best;
  }, null);
}

// Parse a Debian Packages file (paragraphs separated by blank lines).
function parsePackages(text, packageName, architecture) {
  const records = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    const fields = {};
    for (const line of paragraph.split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (key && value) fields[key] = value;
      }
    }
    if (
      fields.Package === packageName &&
      fields.Architecture === architecture &&
      fields.Filename &&
      fields.Size &&
      fields.SHA256
    ) {
      records.push(fields);
    }
  }
  return records;
}

async function aptEntry(app) {
  const source = app.source;
  if (!source.packagesIndexUrl) {
    fail(app.applicationId, "apt 仓库未配置 packagesIndexUrl");
    return null;
  }
  let text;
  try {
    text = await fetchGz(source.packagesIndexUrl);
  } catch (error) {
    fail(app.applicationId, `读取 APT 索引失败：${error.message}`);
    return null;
  }
  const records = parsePackages(text, app.packageName, app.architecture);
  if (records.length === 0) {
    fail(app.applicationId, `APT 索引中没有 ${app.packageName}/${app.architecture}`);
    return null;
  }
  const chosen = highest(records, "Version");
  const downloadUrl = `${source.repositoryUrl.replace(/\/+$/, "")}/${chosen.Filename.replace(/^\/+/, "")}`;
  const serverModified = await lastModifiedOf(downloadUrl);
  const entry = {
    packageName: app.packageName,
    version: chosen.Version,
    architecture: app.architecture,
    size: Number(chosen.Size),
    sha256: chosen.SHA256.toLowerCase(),
    downloadUrl,
    releaseTag: null,
    assetName: null,
    websiteVersion: null,
  };
  entry._versionTimeCandidate = serverModified != null
    ? { time: serverModified, source: "serverModified" }
    : null;
  return entry;
}

async function releaseApiEntry(app, source, previousEntry) {
  let json;
  try {
    json = JSON.parse(await fetchText(source.releaseApiUrl, githubApiHeaders()));
  } catch (error) {
    fail(app.applicationId, `读取发布信息失败：${error.message}`);
    return null;
  }
  if (json.draft || json.prerelease) {
    fail(app.applicationId, "最新发布为草稿或预发布版本");
    return null;
  }
  const tagVersion = String(json.tag_name || "").replace(
    new RegExp(`^${escapeRegExp(source.stripTagPrefix || "")}`),
    "",
  );
  const expectedAssetName = (source.assetNamePattern || "").replace("{tagVersion}", tagVersion);
  const asset = (json.assets || []).find((item) => item.name === expectedAssetName);
  if (!asset || !asset.browser_download_url) {
    fail(app.applicationId, `发布中没有匹配资产 ${expectedAssetName}`);
    return null;
  }
  const digest = (asset.digest || "").replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/i.test(digest)) {
    fail(app.applicationId, `发布资产 ${asset.name} 缺少有效 SHA-256 摘要`);
    return null;
  }
  const releaseNotesUrl = typeof json.html_url === "string" && /^https:\/\//.test(json.html_url)
    ? json.html_url
    : null;
  // The Releases API publishes the asset's own SHA-256, so an unchanged digest
  // means the bytes (and therefore the .deb control `Version` field) are
  // bit-identical to the previous feed entry: reuse it without the download.
  const digestMatchesPrevious = digestProvesUnchanged(digest, previousEntry);
  let controlVersion;
  if (digestMatchesPrevious && previousEntry.version) {
    noteSkippedDownload(app, previousEntry, "unchanged-release-digest");
    controlVersion = previousEntry.version;
  } else {
    let windowFile;
    try {
      windowFile = await downloadTemp(app.applicationId, asset.browser_download_url);
      controlVersion = debControlField(windowFile, "Version");
    } catch (error) {
      fail(app.applicationId, `读取发布资产控制信息失败：${error.message}`);
      return null;
    }
  }
  const entry = {
    packageName: app.packageName,
    version: controlVersion,
    architecture: app.architecture,
    size: Number(asset.size),
    sha256: digest.toLowerCase(),
    downloadUrl: asset.browser_download_url,
    releaseTag: json.tag_name,
    assetName: asset.name,
    websiteVersion: tagVersion,
    releaseNotes: sanitizeReleaseNotes(stripReleaseNotesBoilerplate(json.body, app.applicationId)),
    releaseNotesUrl,
  };
  const officialTime = parseUnixSeconds(json.published_at ?? json.created_at);
  entry._versionTimeCandidate = officialTime != null
    ? { time: officialTime, source: "official" }
    : null;
  return entry;
}

// Fetch release notes from a GitHub Releases endpoint, an Atom changelog feed,
// or a versioned HTML / Markdown updates page configured on the app, independent
// of the download source kind. This is what lets non-`releaseApi` sources
// (aptRepository / stableDownloadEndpoint / versionEndpoint) ship a changelog
// through the signed feed. Best-effort: a failure only leaves the note absent,
// it never drops the app entry.
async function fetchReleaseNotes(app, config, entry) {
  if (config?.antigravityProduct) {
    try {
      const notes = antigravityChangelog(await fetchText(`https://antigravity.google/docs/changelog?tab=${config.antigravityProduct}`), config.antigravityProduct, entry.version);
      return { ...notes, releaseNotes: sanitizeReleaseNotes(notes.releaseNotes) };
    } catch (error) { fail(app.applicationId, `读取 Antigravity 更新日志失败：${error.message}`); return null; }
  }
  if (!config || typeof config !== "object") return null;
  if (typeof config.atomUrl === "string") return fetchAtomReleaseNotes(app, config);
  if (typeof config.versionedHtmlUrl === "string") return fetchVersionedHtmlReleaseNotes(app, config, entry);
  if (typeof config.versionedMarkdownUrl === "string") return fetchVersionedMarkdownReleaseNotes(app, config, entry);
  if (typeof config.changelogHtmlUrl === "string") return fetchChangelogHtmlReleaseNotes(app, config, entry);
  if (typeof config.changelogListHtmlUrl === "string") return fetchChangelogListHtmlReleaseNotes(app, config, entry);
  if (typeof config.changelogBlockHtmlUrl === "string") return fetchChangelogBlockHtmlReleaseNotes(app, config);
  if (typeof config.changelogJsonpUrl === "string") return fetchChangelogJsonpReleaseNotes(app, config, entry);
  if (typeof config.changelogJsonListUrl === "string") return fetchChangelogJsonListReleaseNotes(app, config, entry);
  if (typeof config.changelogVersionHistoryUrl === "string") return fetchChangelogVersionHistoryReleaseNotes(app, config, entry);
  if (typeof config.tencentDocsSmartdocUrl === "string") return fetchTencentDocsSmartdocReleaseNotes(app, config, entry);
  if (typeof config.releaseApiUrl !== "string") return null;
  return fetchGitHubReleaseNotes(app, config);
}

async function fetchVersionedHtmlReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  const url = resolveVersionPlaceholders(config.versionedHtmlUrl, version);
  let html;
  try {
    html = await fetchText(url);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(htmlChangelogToMarkdown(parseHtmlChangelog(html)), app.applicationId),
  );
  const releaseNotesUrl = /^https:\/\//.test(url) ? url : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a Markdown changelog, either a per-version file
// (`versionedMarkdownUrl`, e.g. VS Code's `release-notes/v{major}_{minor}.md`) or
// one fixed document holding every version (Cursor's per-product
// `docs/release-notes/ide.md` — a template may carry no placeholder at all).
// The section for the resolved version is extracted; a page that documents one
// minor line per section (`## 3.23`) covers its patch builds (`3.24.9-…` would
// not match it, `3.23.4-…` does).
async function fetchVersionedMarkdownReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  const url = resolveVersionPlaceholders(config.versionedMarkdownUrl, version);
  let text;
  try {
    text = await fetchText(url);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(cleanReleaseNotesMarkdown(text), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl
    ? resolveVersionPlaceholders(config.releaseNotesUrl, version)
    : url;
  const releaseNotesUrl = /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a fixed VitePress-style changelog page (CodeBuddy):
// the page holds every version as `<h3>X.Y.Z (date)</h3>` sections. Select the
// section matching the resolved version, else the first (latest) section.
async function fetchChangelogHtmlReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  let html;
  try {
    html = await fetchText(config.changelogHtmlUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(extractHtmlVersionSection(html, version), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl ?? config.changelogHtmlUrl;
  const releaseNotesUrl = /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a fixed download page whose changelog is the
// `<ul class="version_list">` list inside one platform block (QQ Music's Linux
// block, located by `blockMarker`). Each `<li>` is already a `- …` bullet.
async function fetchChangelogListHtmlReleaseNotes(app, config) {
  let html;
  try {
    html = await fetchText(config.changelogListHtmlUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(
      htmlChangelogToMarkdown(parseHtmlVersionList(html, config.blockMarker)),
      app.applicationId,
    ),
  );
  const notesUrl = config.releaseNotesUrl ?? config.changelogListHtmlUrl;
  const releaseNotesUrl = /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a fixed changelog page whose body is one rich block
// located by `blockMarker` (WPS Linux's `log_main` block, starting at the
// `<h2 class="log_title">` heading). Converted to Markdown via the shared
// HTML→Markdown converter.
async function fetchChangelogBlockHtmlReleaseNotes(app, config) {
  let html;
  try {
    html = await fetchText(config.changelogBlockHtmlUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(extractHtmlBlockToMarkdown(html, config.blockMarker), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl ?? config.changelogBlockHtmlUrl;
  const releaseNotesUrl = /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a JSONP changelog script (QQ): the `#/log` SPA loads
// `.../rainbow/linuxLog.js` whose payload is `var params = [{version, date,
// feature}, ...]`. Select the entry matching the resolved version, else the
// first (latest), and render its `feature` list as Markdown.
async function fetchChangelogJsonpReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  let text;
  try {
    text = await fetchText(config.changelogJsonpUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const selected = selectJsonpChangelogEntry(parseJsonpChangelog(text), version);
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(jsonpEntryToMarkdown(selected), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl;
  const releaseNotesUrl = typeof notesUrl === "string" && /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a plain JSON changelog list (Baidu Netdisk Linux):
// `yun.baidu.com/disk/cmsdata?platform=linux&page=1&num=100` returns a
// newest-first `list` whose entries carry `version`/`title` and a `detail`
// array of `{title, more:[...]}` blocks. Select the entry matching the
// resolved version, else the first (latest), and render it as Markdown.
async function fetchChangelogJsonListReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  let text;
  try {
    text = await fetchText(config.changelogJsonListUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const selected = selectJsonListChangelogEntry(parseJsonListChangelog(text), version);
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(jsonListEntryToMarkdown(selected), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl;
  const releaseNotesUrl = typeof notesUrl === "string" && /^https:\/\//.test(notesUrl) ? notesUrl : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// Fetch release notes from a paged JSON version-history API (HexHub's update-log
// page, https://www.hexhub.cn/history). `data.content` is a newest-first list of
// `{ versionName, env, hotUpdate, created, description }` records; `description`
// is an HTML fragment. Exact-version selection matters here: HexHub's download
// endpoint serves the newest *full* installer while the newest history record is
// usually a beta hot update, so "first entry" would be the wrong changelog. The
// record's `created` is surfaced as the version-update time — the .deb's
// Last-Modified is a legacy date, so this is the vendor's only official date.
// The API answers 403 without a browser-ish Referer, hence `endpointHeaders`.
async function fetchChangelogVersionHistoryReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  let text;
  try {
    text = await fetchText(config.changelogVersionHistoryUrl, config.endpointHeaders ?? {});
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const selected = selectVersionHistoryEntry(parseVersionHistoryJson(text), version);
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(versionHistoryEntryToMarkdown(selected), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl;
  const releaseNotesUrl = typeof notesUrl === "string" && /^https:\/\//.test(notesUrl) ? notesUrl : null;
  // Only an exact-version record may claim a publish date: a fallback entry
  // describes a different version, and "official" is always adopted by the
  // version-time merge. Notes themselves stay best-effort.
  const exact = versionHistoryEntryMatchesVersion(selected, version);
  if (selected && !exact) {
    log(`  releaseNotes: ${app.applicationId} — 历史记录里没有 ${version}，回退到 ${selected.versionName}（不采用其发布时间）`);
  }
  const updatedAtUnixSeconds = exact ? versionHistoryEntryToUnixSeconds(selected) : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl, updatedAtUnixSeconds };
}

// Tencent Docs publishes its Linux desktop changelog as a public smartdoc
// (https://docs.qq.com/aio/p/…), served by a POST JSON API: `records.block` is
// a flat map and the page block's `children` give document order. Version
// headings look like "【Linux】版本号3.11.7" (the newest version sits in the top
// callout as "版本号3.11.8" + "更新时间：…" + "本次更新："), followed by
// "- …" bullets. Select the section matching the resolved version, else the
// first (latest) — same best-effort rule as the other changelog fetchers. The
// vendor's own 更新时间 is also surfaced as the version-update time: the CDN's
// Last-Modified on the download object is a legacy 2023 date and unusable.
// The API rejects requests whose Referer is not the share page (19901), so a
// `refererUrl` is required.
async function fetchTencentDocsSmartdocReleaseNotes(app, config, entry) {
  const version = config.versionField === "version"
    ? entry?.version
    : (entry?.websiteVersion ?? entry?.version);
  if (!version) return null;
  let payload;
  try {
    const response = await fetch(config.tencentDocsSmartdocUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "UManager-feed/1.0",
        Origin: "https://docs.qq.com",
        Referer: config.refererUrl ?? "https://docs.qq.com/",
      },
      body: JSON.stringify({ padId: config.padId, pageId: config.pageId, chunked: 1 }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    payload = JSON.parse(await response.text());
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  if (payload.retcode !== 0) {
    log(`  releaseNotes: ${app.applicationId} — smartdoc 接口返回 ${payload.retcode}`);
    return null;
  }
  const selected = selectSmartdocSection(parseSmartdocVersionSections(payload, config.pageId), version);
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(smartdocSectionToMarkdown(selected), app.applicationId),
  );
  const notesUrl = config.releaseNotesUrl;
  const releaseNotesUrl = typeof notesUrl === "string" && /^https:\/\//.test(notesUrl) ? notesUrl : null;
  const updatedAtUnixSeconds = selected?.updateTime ? smartdocUpdateTimeToUnixSeconds(selected.updateTime) : null;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl, updatedAtUnixSeconds };
}

async function fetchGitHubReleaseNotes(app, config) {
  let payload;
  try {
    payload = JSON.parse(await fetchText(config.releaseApiUrl, githubApiHeaders()));
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const release = selectReleaseNotesRelease(payload, config.tagPrefix);
  if (!release) return null;
  const releaseNotesUrl = typeof release.html_url === "string" && /^https:\/\//.test(release.html_url)
    ? release.html_url
    : null;
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(release.body, app.applicationId),
  );
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

async function fetchAtomReleaseNotes(app, config) {
  let xml;
  try {
    xml = await fetchText(config.atomUrl);
  } catch (error) {
    log(`  releaseNotes: ${app.applicationId} — ${error.message}`);
    return null;
  }
  const parsed = atomChangelog(xml, config.titleContains);
  if (!parsed) return null;
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(parsed.releaseNotes, app.applicationId),
  );
  const releaseNotesUrl = parsed.releaseNotesUrl;
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

// ZIP transport metadata and the extracted DEB metadata are both signed.
// Existing clients see the unknown zipDeb source kind and cannot install it.
async function zipDebEntry(app, source, previousEntry) {
  const url = source.downloadUrl;
  if (!/^https:\/\//.test(url || "") || !hostAllowedInList(url, source.downloadHosts || [])) {
    fail(app.applicationId, "ZIP 下载地址不属于允许域名");
    return null;
  }
  const probe = await probeArtifact(url, source.gatewayUrl);
  const oldArchive = previousEntry?.archive;
  if (oldArchive && oldArchive.member && oldArchive.size && /^[0-9a-f]{64}$/i.test(oldArchive.sha256 || "")) {
    const decision = decideDownloadSkip({ previousEntry: { ...previousEntry, size: oldArchive.size, sha256: oldArchive.sha256 }, rawUrl: url, probe });
    if (decision.skip) {
      noteSkippedDownload(app, previousEntry, decision.reason);
      return reusedEntry(app, previousEntry, url);
    }
  }
  const zipPath = `/tmp/umanager-feed-${app.applicationId}-${process.pid}.zip`;
  const debPath = `/tmp/umanager-feed-${app.applicationId}-${process.pid}.deb`;
  try {
    const bytes = await fetchZipArtifact(url, source.downloadHosts);
    if (bytes.length > 1024 * 1024 * 1024) throw new Error("ZIP 超过大小上限");
    writeFileSync(zipPath, bytes);
    rmSync(debPath, { force: true });
    const extracted = spawnSync("python3", [join(SCRIPT_DIR, "extract-zip-deb.py"), zipPath, debPath], { encoding: "utf8", timeout: 120_000, maxBuffer: 1024 * 1024 });
    if (extracted.status !== 0) throw new Error(`ZIP 解压失败：${extracted.stderr || extracted.error || extracted.status}`);
    const { member } = JSON.parse(extracted.stdout);
    if (debControlField(debPath, "Package") !== app.packageName || debControlField(debPath, "Architecture") !== app.architecture) throw new Error("ZIP 内 DEB 的包名或架构不匹配");
    downloadedDebs.set(app.applicationId, debPath);
    return {
      packageName: app.packageName, version: debControlField(debPath, "Version"), architecture: app.architecture,
      size: statSync(debPath).size, sha256: sha256OfFile(debPath), downloadUrl: url,
      archive: { member, size: bytes.length, sha256: sha256Buf(bytes) },
      releaseTag: null, assetName: null, websiteVersion: null,
      _versionTimeCandidate: probe?.lastModified != null ? { time: probe.lastModified, source: "serverModified" } : null,
    };
  } catch (error) {
    downloadedDebs.delete(app.applicationId);
    rmSync(debPath, { force: true });
    fail(app.applicationId, `读取 ZIP 安装包失败：${error.message}`);
    return null;
  } finally {
    rmSync(zipPath, { force: true });
  }
}

async function stableDownloadEntry(app, source, previousEntry) {
  // The version marker is optional: when absent, skip scraping the page and use
  // the .deb control field's Version as the authoritative version (e.g. Bitwarden's
  // version-pinned "latest" URL, which has no server-rendered version text).
  let displayVersion = null;
  if (source.pageVersionMarker) {
    let html;
    try {
      html = await fetchTextFallback(source.officialPageUrl, source.gatewayUrl);
    } catch (error) {
      fail(app.applicationId, `读取官网页面失败：${error.message}`);
      return null;
    }
    const markerIndex = html.indexOf(source.pageVersionMarker);
    if (markerIndex < 0) {
      fail(app.applicationId, "官网页面中未找到版本节点");
      return null;
    }
    const afterMarker = html.slice(markerIndex + source.pageVersionMarker.length);
    const afterTag = afterMarker.indexOf(">");
    if (afterTag < 0) {
      fail(app.applicationId, "官网版本节点格式无效");
      return null;
    }
    displayVersion = afterMarker.slice(afterTag + 1).split("<")[0].trim();
    if (!displayVersion) {
      fail(app.applicationId, "官网展示版本解析为空");
      return null;
    }
  }

  // The vendor's download endpoint is fixed and configured in vendors.json; the
  // page is only used for the display version, not for the download URL.
  const downloadUrl = source.downloadUrl;
  if (!downloadUrl || !/^https:\/\//.test(downloadUrl)) {
    fail(app.applicationId, "官网下载地址无效");
    return null;
  }
  const probe = await probeArtifact(downloadUrl, source.gatewayUrl);
  const decision = decideDownloadSkip({
    previousEntry,
    rawUrl: downloadUrl,
    websiteVersion: displayVersion,
    probe,
    immutableDownloadUrl: source.immutableDownloadUrl === true,
    dynamicDownloadUrl: source.dynamicDownloadUrl === true,
    forceDownload: source.forceDownload === true,
  });
  if (decision.skip) {
    noteSkippedDownload(app, previousEntry, decision.reason);
    return reusedEntry(app, previousEntry, downloadUrl);
  }
  logReuseRefusal(app, decision, probe);
  let windowFile;
  let controlVersion;
  try {
    windowFile = await downloadTempFallback(app.applicationId, downloadUrl, source.gatewayUrl);
    controlVersion = debControlField(windowFile, "Version");
  } catch (error) {
    fail(app.applicationId, `读取安装包控制信息失败：${error.message}`);
    return null;
  }
  // The probe already read Last-Modified; only HEAD again when it could not.
  const serverModified = probe?.lastModified ?? (await lastModifiedOf(downloadUrl));
  const entry = {
    packageName: app.packageName,
    version: controlVersion,
    architecture: app.architecture,
    size: statSync(windowFile).size,
    sha256: sha256OfFile(windowFile),
    downloadUrl,
    releaseTag: null,
    assetName: null,
    websiteVersion: displayVersion,
  };
  entry._versionTimeCandidate = serverModified != null
    ? { time: serverModified, source: "serverModified" }
    : null;
  return entry;
}

async function downloadTemp(label, url) {
  const buffer = await fetchBuffer(url);
  const path = `/tmp/umanager-feed-${label}-${process.pid}.deb`;
  writeFileSync(path, buffer);
  downloadedDebs.set(label, path);
  return path;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Icon extraction: pull the app icon out of a vendor .deb without installing it.
// ---------------------------------------------------------------------------

function sha256Buf(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

// Parse the PNG IHDR width/height (big-endian at offsets 16/20) to pick the
// largest icon resolution among candidates.
function pngDimensions(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(12) !== 0x49484452) {
    return null; // not a PNG or missing IHDR
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// Some vendors ship their icon only as an SVG whose raster is an embedded
// base64 PNG (e.g. Baidu Netdisk's hicolor icon). Decode the first such image
// so the catalog icon stays a real PNG.
function embeddedPngFromSvg(svgBuffer) {
  const text = svgBuffer.toString("utf8");
  const match = text.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/);
  if (!match) return null;
  try {
    return Buffer.from(match[1], "base64");
  } catch {
    return null;
  }
}

// Extract the best PNG icon from a .deb (dpkg-deb -x, no install). Returns
// { buffer, width, height } of the largest icon found, or null. SVG files
// under the icon dirs are accepted only when they embed a decodable PNG
// (pngDimensions then applies to the decoded bytes).
function extractIcon(debPath) {
  const extractDir = `/tmp/umanager-feed-icon-${process.pid}`;
  try {
    rmSync(extractDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  const result = spawnSync("dpkg-deb", ["-x", debPath, extractDir], {
    encoding: "utf8",
    stdio: "ignore",
  });
  if (result.status !== 0) {
    return null;
  }

  const candidates = desktopIconPaths(extractDir);
  for (const base of [
    join(extractDir, "usr/share/icons/hicolor"),
    join(extractDir, "usr/share/icons"),
    join(extractDir, "usr/share/pixmaps"),
  ]) {
    if (!existsSync(base)) continue;
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          entry.name.toLowerCase().endsWith(".png") ||
          entry.name.toLowerCase().endsWith(".svg")
        ) {
          candidates.push(path);
        }
      }
    };
    walk(base);
  }

  // Chromium-family browsers (Chrome, Edge) ship their icon as
  // /opt/<vendor>/<product>/product_logo_<size>.png. Electron apps (e.g. Tencent
  // Docs) commonly ship /opt/<app>/resources/icon.png. Only match those narrow,
  // well-known patterns so unrelated PNGs elsewhere under /opt are never picked
  // up (the app's own 1024x1024 icon wins the largest-resolution pick anyway).
  const optBase = join(extractDir, "opt");
  if (existsSync(optBase)) {
    const walkLogos = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walkLogos(path);
        else if (
          /^product_logo_\d+\.png$/i.test(entry.name) ||
          (entry.name.toLowerCase() === "icon.png" && basename(dir) === "resources") ||
          // Electron apps commonly ship /opt/<app>/<app>.png (e.g. HexHub).
          (dirname(dir) === optBase && entry.name.toLowerCase() === `${basename(dir).toLowerCase()}.png`) ||
          // Multi-segment icon names like Docker's icon.original.png.
          /^icon\.[a-z0-9]+\.png$/i.test(entry.name)
        ) {
          candidates.push(path);
        }
      }
    };
    walkLogos(optBase);
  }
  if (candidates.length === 0) {
    return null;
  }

  let best = null;
  for (const path of candidates) {
    let buffer = readFileSync(path);
    let dimensions = pngDimensions(buffer);
    if (!dimensions && /\.svg$/i.test(path)) {
      const embedded = embeddedPngFromSvg(buffer);
      if (embedded) {
        buffer = embedded;
        dimensions = pngDimensions(buffer);
      }
    }
    if (!dimensions) continue;
    const area = dimensions.width * dimensions.height;
    if (!best || area > best.area) {
      best = { buffer, area, width: dimensions.width, height: dimensions.height };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// versionEndpoint: resolve a .deb download URL + version from a vendor endpoint
// that returns JSON / JSON-in-script / HTML.
// ---------------------------------------------------------------------------

// Some vendor endpoints (e.g. Tencent Meeting's query-download-info) require
// a fresh random nonce / request id on every call. A static `query` value would
// be rejected on retries, so `versionEndpoint` supports three dynamic tokens in
// string query values:
//   "{nonce}"     -> 16-char random alphanumeric token
//   "{rnds}"      -> 8-char random alphanumeric token
//   "{timestamp}" -> current epoch millis (string)
function randomAlphanumeric(length) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(length);
  let output = "";
  for (let index = 0; index < length; index += 1) {
    output += alphabet[bytes[index] % alphabet.length];
  }
  return output;
}

function buildVersionEndpointUrl(source) {
  const url = new URL(source.versionEndpointUrl);
  for (const [key, value] of Object.entries(source.query || {})) {
    let resolved = value;
    if (value === "{nonce}") resolved = randomAlphanumeric(16);
    else if (value === "{rnds}") resolved = randomAlphanumeric(8);
    else if (value === "{timestamp}") resolved = String(Date.now());
    url.searchParams.set(key, typeof resolved === "string" ? resolved : JSON.stringify(resolved));
  }
  return url.toString();
}

// Dot-path access with array index support: "info-list.0.url" -> obj["info-list"][0]["url"].
// A quoted bracket segment addresses a key that itself contains dots
// (e.g. `download.0["x64.deb"]` for Trae's manifest keys), optionally after an
// array index (`0["x64.deb"]`); the Rust mirror lives in
// src-tauri/src/source_engine.rs.
function getJsonPath(obj, path) {
  if (!path) return undefined;
  let current = obj;
  // Split on dots outside ["..."] quoted keys.
  const segments = [];
  let buffer = "";
  let inBracket = false;
  for (const ch of path) {
    if (ch === "[") inBracket = true;
    else if (ch === "]") inBracket = false;
    if (ch === "." && !inBracket) {
      segments.push(buffer);
      buffer = "";
    } else {
      buffer += ch;
    }
  }
  segments.push(buffer);
  for (const raw of segments) {
    if (current == null) return undefined;
    const bracketed = raw.match(/^(\d+)?\["([^"]*)"\]$/);
    if (bracketed) {
      if (bracketed[1] !== undefined) {
        current = current[Number(bracketed[1])];
        if (current == null) return undefined;
      }
      current = current[bracketed[2]];
    } else if (Array.isArray(current) && /^\d+$/.test(raw)) {
      current = current[Number(raw)];
    } else {
      current = current[raw];
    }
  }
  return current;
}

// Extract a balanced JSON object from inside a JS file (e.g. `var params = {...};`).
function extractJsonObject(text) {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("未找到 JSON 对象");
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error("JSON 对象不完整");
}

// Pick the .deb URL out of HTML: prefer a link ending in `.deb`, else the first
// URL whose path contains `.deb`.
function extractHtmlDebUrl(text) {
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  let fallback = null;
  for (const raw of urls) {
    const clean = raw.replace(/[),;]+$/, "");
    if (clean.endsWith(".deb")) return clean;
    if (!fallback && clean.includes(".deb")) fallback = clean;
  }
  return fallback;
}

// Extract the display version text that follows an HTML marker.
function extractHtmlVersion(text, marker) {
  if (!marker) return null;
  const index = text.indexOf(marker);
  if (index < 0) return null;
  return text.slice(index + marker.length).split(/[<"\s]/)[0] || null;
}

function hostAllowedInList(url, hosts) {
  try {
    const host = new URL(url).hostname;
    return hosts.some((allowed) => {
      if (allowed.startsWith("*.")) {
        const domain = allowed.slice(2);
        return host === domain || host.endsWith("." + domain);
      }
      return allowed === host;
    });
  } catch {
    return false;
  }
}

// Apply the configured URL-signing step (e.g. QQ's trpc UrlSign) to a raw .deb URL.
// md5QuerySign: the vendor CDN requires `?t=<epoch-seconds>&k=<hex md5 of
// secret + pathname + t>` (e.g. WPS). `rawUrl` must already be a valid https
// URL; the signature is appended to it in place.
function md5QuerySignUrl(sign, rawUrl) {
  const url = new URL(rawUrl);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = createHash("md5")
    .update(`${sign.secret}${url.pathname}${timestamp}`)
    .digest("hex");
  url.searchParams.set(sign.timestampParam, timestamp);
  url.searchParams.set(sign.signatureParam, digest);
  return url.toString();
}

async function applySign(sign, rawUrl) {
  if (sign.kind === "md5QuerySign") {
    return md5QuerySignUrl(sign, rawUrl);
  }
  const headers = { "Content-Type": "application/json", ...(sign.headers || {}) };
  const body = sign.bodyTemplate.replace("{downloadUrl}", rawUrl);
  const response = await fetch(sign.endpointUrl, {
    method: sign.method || "POST",
    headers,
    body,
  });
  if (!response.ok) {
    throw new Error(`签名接口返回 HTTP ${response.status}`);
  }
  const json = JSON.parse(await response.text());
  const signed = getJsonPath(json, sign.signedUrlField);
  if (!signed) {
    throw new Error("签名接口未返回下载地址");
  }
  return signed;
}

async function versionEndpointEntry(app, source, previousEntry) {
  let text;
  try {
    text = await fetchTextFallback(
      buildVersionEndpointUrl(source),
      source.gatewayUrl,
      source.endpointHeaders ?? {},
    );
  } catch (error) {
    fail(app.applicationId, `读取版本端点失败：${error.message}`);
    return null;
  }

  let rawUrl;
  let websiteVersion = null;
  let payload = null;
  try {
    if (source.payloadKind === "html") {
      rawUrl = extractHtmlDebUrl(text);
      websiteVersion = extractHtmlVersion(text, source.versionField);
    } else {
      payload =
        source.payloadKind === "jsonInScript" ? JSON.parse(extractJsonObject(text)) : JSON.parse(text);
      rawUrl = getJsonPath(payload, source.downloadUrlField);
      websiteVersion = getJsonPath(payload, source.versionField) ?? null;
    }
  } catch (error) {
    fail(app.applicationId, `解析版本端点失败：${error.message}`);
    return null;
  }

  if (!rawUrl || !rawUrl.startsWith("https://")) {
    fail(app.applicationId, "版本端点未解析出有效的下载地址");
    return null;
  }
  if (!hostAllowedInList(rawUrl, source.downloadHosts || [])) {
    fail(app.applicationId, "下载地址不属于允许域名");
    return null;
  }

  let download = rawUrl;
  if (source.sign) {
    try {
      download = await applySign(source.sign, rawUrl);
    } catch (error) {
      fail(app.applicationId, `获取签名下载地址失败：${error.message}`);
      return null;
    }
  }

  // Probe the *fetchable* URL (a signed one — some CDNs 403 the bare URL), but
  // compare/record the raw URL: that is what the feed stores and what the app
  // re-signs or re-resolves at download time.
  const probe = await probeArtifact(download, source.gatewayUrl);
  const decision = decideDownloadSkip({
    previousEntry,
    rawUrl,
    websiteVersion,
    probe,
    immutableDownloadUrl: source.immutableDownloadUrl === true,
    // `resolveAtDownload` sources hand out a short-lived signed URL that rotates
    // on every scrape, so URL identity can never hold for them.
    dynamicDownloadUrl: source.dynamicDownloadUrl === true || source.resolveAtDownload === true,
    forceDownload: source.forceDownload === true,
  });
  if (decision.skip) {
    noteSkippedDownload(app, previousEntry, decision.reason);
    return reusedEntry(app, previousEntry, rawUrl);
  }
  logReuseRefusal(app, decision, probe);

  let debPath;
  let controlVersion;
  try {
    debPath = await downloadTempFallback(app.applicationId, download, source.gatewayUrl).catch((error) => {
      // An interrupted CDN response must not strand clients on an expired link
      // when the vendor has already switched the package served by its endpoint.
      if (!source.resolveAtDownload || !(error instanceof TypeError)) throw error;
      log(`  ↻ ${app.applicationId} 安装包传输中断，重试一次`);
      return downloadTempFallback(app.applicationId, download, source.gatewayUrl);
    });
    controlVersion = debControlField(debPath, "Version");
  } catch (error) {
    fail(app.applicationId, `读取安装包控制信息失败：${error.message}`);
    return null;
  }

  const entry = {
    packageName: app.packageName,
    version: controlVersion,
    architecture: app.architecture,
    size: statSync(debPath).size,
    sha256: sha256OfFile(debPath),
    downloadUrl: rawUrl,
    releaseTag: null,
    assetName: null,
    websiteVersion: websiteVersion ? String(websiteVersion) : null,
  };
  // JSON payload + configured releaseTimeField -> official publish time.
  entry._versionTimeCandidate = null;
  if (source.payloadKind !== "html" && source.releaseTimeField && payload) {
    const releaseTime = parseUnixSeconds(getJsonPath(payload, source.releaseTimeField));
    if (releaseTime != null) {
      entry._versionTimeCandidate = { time: releaseTime, source: "official" };
    }
  }
  return entry;
}

async function toolEntry(tool, versionOverrides) {
  const versionOverride = versionOverrides?.[tool.toolId];
  if (!tool.npmPackage && !versionOverride) {
    fail(tool.toolId, "未配置 npm 包，也没有版本覆盖源");
    return null;
  }

  let version;
  let versionCommit;
  let publishTime = null;
  // Every npm dist-tag channel of the package (tag -> version), shipped so the
  // app can offer a per-tool version-line switch. npm tools only; the resolved
  // `version` below stays the configured channel's version (the default line).
  let channels = null;
  if (versionOverride?.antigravityManifestUrl) {
    try { version = antigravityCliVersion(JSON.parse(await fetchText(versionOverride.antigravityManifestUrl))); }
    catch (error) { fail(tool.toolId, `读取 Antigravity CLI 版本失败：${error.message}`); return null; }
  } else if (versionOverride?.updaterManifestUrl) {
    try {
      const release = resolveUpdaterManifest(
        await fetchText(versionOverride.updaterManifestUrl),
        versionOverride.platforms,
      );
      version = release.version;
      publishTime = parseUnixSeconds(release.date);
    } catch (error) {
      fail(tool.toolId, `读取官方更新索引失败：${error.message}`);
      return null;
    }
  } else if (versionOverride) {
    // Non-npm tools (e.g. git/Python installers like Hermes Agent): resolve the
    // latest version from the vendor's GitHub releases, parsing it out of the
    // newest release title (e.g. "Hermes Agent v0.21.0 (v2026.8.31)" -> 0.21.0).
    let payload;
    try {
      payload = JSON.parse(await fetchText(versionOverride.releaseApiUrl, githubApiHeaders()));
    } catch (error) {
      fail(tool.toolId, `读取版本覆盖源失败：${error.message}`);
      return null;
    }
    const releases = Array.isArray(payload) ? payload : [payload];
    const release = releases.find(
      (item) => item && typeof item === "object" && !item.draft && !item.prerelease,
    );
    if (!release) {
      fail(tool.toolId, "版本覆盖源未返回正式发布");
      return null;
    }
    const title = String(release.name ?? release.tag_name ?? "");
    const match = title.match(new RegExp(versionOverride.versionTitleRegex));
    if (!match?.[1]) {
      fail(tool.toolId, `无法从发布标题解析版本：${title}`);
      return null;
    }
    version = match[1];
    if (versionOverride.commitApiUrl) {
      try {
        versionCommit = releaseCommit(JSON.parse(await fetchText(
          `${versionOverride.commitApiUrl}/${encodeURIComponent(release.tag_name)}`,
          githubApiHeaders(),
        )));
      } catch (error) {
        // Keep version discovery useful even when the optional identity lookup
        // is unavailable. Never reuse another release's commit.
        console.warn(`[${tool.toolId}] 无法解析发布提交：${error.message}`);
      }
    }
    publishTime = parseUnixSeconds(release.published_at);
  } else {
    const pkg = tool.npmPackage;
    let doc;
    try {
      doc = JSON.parse(await fetchText(`https://registry.npmjs.org/${encodeURIComponent(pkg)}`));
    } catch (error) {
      fail(tool.toolId, `读取 npm 包信息失败：${error.message}`);
      return null;
    }
    // tools may pin the npm dist-tag channel they track (e.g. dsh tracks
    // `alpha`); an unconfigured tool follows npm's `latest` tag.
    try {
      version = resolveNpmDistTagVersion(doc, tool.distTag);
    } catch (error) {
      fail(tool.toolId, `npm ${pkg}：${error.message}`);
      return null;
    }
    publishTime = parseUnixSeconds(doc?.time?.[version]);
    channels = npmDistTagChannels(doc);
  }

  const entry = {
    version: String(version),
  };
  if (versionCommit) entry.versionCommit = versionCommit;
  // Ship every dist-tag channel for npm tools so the app can offer a version
  // line switch (e.g. dsh: latest / alpha / next). Non-npm tools (GitHub
  // release based) have no channels and omit the field entirely.
  if (channels) {
    entry.channels = channels;
  }
  // Omit `npmPackage` for tools distributed outside npm (e.g. Hermes Agent)
  // instead of emitting `null`. `FeedToolEntry.npm_package` is optional
  // (`#[serde(default)]`), so omitting the key is the canonical representation;
  // older app versions that require a string still can't parse such entries,
  // so non-npm tools effectively need a recent app version.
  if (tool.npmPackage) {
    entry.npmPackage = `${tool.npmPackage}`;
  }
  entry._versionTimeCandidate = publishTime != null
    ? { time: publishTime, source: "official" }
    : null;
  return entry;
}

// Fetch a dev tool's changelog from either a fixed CHANGELOG.md-style Markdown
// URL (extracting the section for the resolved version) or a GitHub Releases
// endpoint (selecting the release whose tag matches the version). CI-only
// config lives in `toolReleaseNotesOverrides` keyed by tool id. Best-effort: a
// failure leaves the note absent, never drops the tool entry.
// Memoized fetch of a tool's release-notes source document (a CHANGELOG.md
// text or a GitHub Releases payload), keyed by URL. Channels of one tool share
// the same source, so per-channel notes reuse a single fetch per URL.
const toolNotesSourceCache = new Map();

async function toolNotesSource(config) {
  if (!config || typeof config !== "object") return null;
  if (config?.antigravityProduct) {
    const url = `https://antigravity.google/docs/changelog?tab=${config.antigravityProduct}`;
    if (!toolNotesSourceCache.has(url)) {
      try { toolNotesSourceCache.set(url, { kind: "antigravity", text: await fetchText(url) }); }
      catch (error) { log(`  toolReleaseNotes: ${url} — ${error.message}`); toolNotesSourceCache.set(url, null); }
    }
    return toolNotesSourceCache.get(url);
  }
  if (typeof config.changelogMarkdownUrl === "string") {
    const url = config.changelogMarkdownUrl;
    if (!toolNotesSourceCache.has(url)) {
      try {
        toolNotesSourceCache.set(url, { kind: "markdown", text: await fetchText(url) });
      } catch (error) {
        log(`  toolReleaseNotes: ${url} — ${error.message}`);
        toolNotesSourceCache.set(url, null);
      }
    }
    return toolNotesSourceCache.get(url);
  }
  if (typeof config.releaseApiUrl === "string") {
    const url = config.releaseApiUrl;
    if (!toolNotesSourceCache.has(url)) {
      try {
        toolNotesSourceCache.set(url, {
          kind: "releases",
          payload: JSON.parse(await fetchText(url, githubApiHeaders())),
        });
      } catch (error) {
        log(`  toolReleaseNotes: ${url} — ${error.message}`);
        toolNotesSourceCache.set(url, null);
      }
    }
    return toolNotesSourceCache.get(url);
  }
  return null;
}

/// Extract a version's release notes from a cached source document. Pure — the
/// same source serves the default version and every channel version.
function releaseNotesFromSource(source, tool, config, version) {
  if (!source) return null;
  if (source.kind === "antigravity") {
    const notes = antigravityChangelog(source.text, config.antigravityProduct, version);
    return { ...notes, releaseNotes: sanitizeReleaseNotes(notes.releaseNotes) };
  }
  if (source.kind === "markdown") {
    const section = extractMarkdownVersionSection(source.text, version);
    const releaseNotes = sanitizeReleaseNotes(
      stripReleaseNotesBoilerplate(cleanReleaseNotesMarkdown(section), tool.toolId),
    );
    const releaseNotesUrl =
      typeof config.releaseNotesUrl === "string" && /^https:\/\//.test(config.releaseNotesUrl)
        ? config.releaseNotesUrl
        : null;
    if (!releaseNotes && !releaseNotesUrl) return null;
    return { releaseNotes, releaseNotesUrl };
  }
  const release = selectToolRelease(source.payload, config.tagPrefix, version, {
    requireExactVersion: config.requireExactVersion === true,
  });
  if (!release) return null;
  const releaseNotesUrl =
    typeof release.html_url === "string" && /^https:\/\//.test(release.html_url)
      ? release.html_url
      : null;
  const releaseNotes = sanitizeReleaseNotes(
    stripReleaseNotesBoilerplate(release.body, tool.toolId),
  );
  if (!releaseNotes && !releaseNotesUrl) return null;
  return { releaseNotes, releaseNotesUrl };
}

async function fetchToolReleaseNotes(tool, config, entry) {
  if (!config || typeof config !== "object" || !entry?.version) return null;
  return releaseNotesFromSource(await toolNotesSource(config), tool, config, entry.version);
}

// ---------------------------------------------------------------------------
// Config loading / source-group helpers
// ---------------------------------------------------------------------------

function loadConfig() {
  const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

  let extra = { applications: [], sources: {} };
  try {
    extra = JSON.parse(readFileSync(EXTRA_CATALOG_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      fail("feed-sources.json", `解析额外软件源失败：${error.message}`);
    }
  }
  const extraApplications = extra.applications || [];
  const sourceRegistry = extra.sources || {};
  const releaseNotesOverrides = extra.releaseNotesOverrides || {};
  const toolReleaseNotesOverrides = extra.toolReleaseNotesOverrides || {};
  const toolVersionOverrides = extra.toolVersionOverrides || {};

  const categoryConfig = readCategoryConfig();
  const categories = (categoryConfig.categories || [])
    .map((category) => ({ id: String(category?.id ?? ""), label: String(category?.label ?? category?.id ?? "") }))
    .filter((category) => category.id !== "");
  const categoryAssignments = {
    applications: categoryConfig.assignments?.applications ?? {},
    developmentTools: categoryConfig.assignments?.developmentTools ?? {},
  };

  return {
    catalog,
    extraApplications,
    sourceRegistry,
    releaseNotesOverrides,
    toolReleaseNotesOverrides,
    toolVersionOverrides,
    windowsApplications: extra.windowsApplications ?? {},
    categories,
    categoryAssignments,
  };
}

function logCategoryNotes(catalog, extraApplications) {
  const { categories, assignments } = readCategoryConfig();
  const knownCategoryIds = new Set((categories || []).map((category) => String(category?.id ?? "")).filter(Boolean));
  const appAssignments = assignments?.applications ?? {};
  const toolAssignments = assignments?.developmentTools ?? {};
  const missingAssignments = [];
  for (const app of [...(catalog.applications || []), ...extraApplications]) {
    if (!appAssignments[app.applicationId]) missingAssignments.push(`应用 ${app.applicationId}`);
  }
  for (const tool of catalog.developmentTools || []) {
    if (!toolAssignments[tool.toolId]) missingAssignments.push(`工具 ${tool.toolId}`);
  }
  if (missingAssignments.length > 0) log(`分类缺失：${missingAssignments.join("、")} 将落入「其他」`);
  const unknownCategoryIds = [
    ...Object.entries(appAssignments).filter(([, id]) => !knownCategoryIds.has(id)).map(([appId, id]) => `应用 ${appId}->${id}`),
    ...Object.entries(toolAssignments).filter(([, id]) => !knownCategoryIds.has(id)).map(([toolId, id]) => `工具 ${toolId}->${id}`),
  ];
  if (unknownCategoryIds.length > 0) log(`未知分类 id：${unknownCategoryIds.join("、")}`);
}

// Discover source feeds under <partsDir>/<group>/feed.<group>.json. A group
// whose directory exists but carries no feed (its generate job failed or was
// cancelled before upload) is simply absent from the result; the merge then
// falls back to the previous central feed for everything that group owns.
function discoverSourceFeeds(partsDir) {
  const sourceFeeds = {};
  if (!existsSync(partsDir)) return sourceFeeds;
  for (const entry of readdirSync(partsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(partsDir, entry.name, `feed.${entry.name}.json`);
    if (existsSync(file)) {
      try {
        sourceFeeds[entry.name] = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        fail(`源 feed ${entry.name}`, `解析失败：${error.message}`);
      }
    }
  }
  return sourceFeeds;
}

// ---------------------------------------------------------------------------
// Entry scraping (shared by full + partial modes)
// ---------------------------------------------------------------------------

async function scrapeAppEntry(app, releaseNotesOverrides, previousFeed = null) {
  const kind = app.source?.kind;
  const previousEntry = previousFeed?.applications?.[app.applicationId] ?? null;
  let entry = null;
  if (kind === "tarGz" || kind === "tarGzV2") {
    try { entry = await tarEntry(app, previousEntry); }
    catch (error) { fail(app.applicationId, `读取官方 tar.gz 失败：${error.message}`); }
  } else if (kind === "zipDeb") {
    entry = await zipDebEntry(app, app.source, previousEntry);
  } else if (kind === "aptRepository") {
    entry = await aptEntry(app);
  } else if (kind === "releaseApi") {
    entry = await releaseApiEntry(app, app.source, previousEntry);
  } else if (kind === "stableDownloadEndpoint") {
    entry = await stableDownloadEntry(app, app.source, previousEntry);
  } else if (kind === "versionEndpoint") {
    entry = await versionEndpointEntry(app, app.source, previousEntry);
  }
  // browserImport and unknown kinds yield no entry (previous-feed fallback handles it).
  // Non-releaseApi sources may still publish a changelog (GitHub release, Atom
  // feed, or a versioned HTML updates page); attach it best-effort.
  // releaseApiEntry already set these, so only fill gaps. Built-in apps whose
  // changelog config is CI-only live in `releaseNotesOverrides` keyed by id.
  const releaseNotesConfig = app.releaseNotes ?? releaseNotesOverrides[app.applicationId];
  if (entry && entry.releaseNotes == null && entry.releaseNotesUrl == null && releaseNotesConfig) {
    const notes = await fetchReleaseNotes(app, releaseNotesConfig, entry);
    if (notes) {
      entry.releaseNotes = notes.releaseNotes;
      entry.releaseNotesUrl = notes.releaseNotesUrl;
      // A vendor-published release date (e.g. Tencent Docs' changelog 更新时间)
      // is the authoritative version-update time; it overrides the CDN's
      // Last-Modified probe (which can be a legacy date for that vendor).
      if (notes.updatedAtUnixSeconds != null) {
        entry._versionTimeCandidate = { time: notes.updatedAtUnixSeconds, source: "official" };
      }
    }
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Catalog / icon helpers
// ---------------------------------------------------------------------------

// A CI-only application record destined for the signed catalog: strip fields
// the desktop app / helper must never see (private gateway endpoint,
// release-notes fetch config, CI-only source group).
function toCatalogApplication(app) {
  const record = structuredClone(app);
  if (record.source && "gatewayUrl" in record.source) delete record.source.gatewayUrl;
  // `endpointHeaders` is a CI-only fetch hint (e.g. HexHub's version API needs
  // a Referer); the desktop app must never see it.
  if (record.source && "endpointHeaders" in record.source) delete record.source.endpointHeaders;
  // Download-reuse hints are CI-only too: they describe how the *generator*
  // decides whether a .deb needs re-downloading and mean nothing to the app.
  for (const hint of ["immutableDownloadUrl", "dynamicDownloadUrl", "forceDownload", "downloadVersionPattern"]) {
    if (record.source && hint in record.source) delete record.source[hint];
  }
  if ("releaseNotes" in record) delete record.releaseNotes;
  if ("sourceGroup" in record) delete record.sourceGroup;
  return record;
}

// For versionEndpoint sources, the feed `downloadUrl` is not always directly
// downloadable (QQ: raw URL needs URL-signing; Feishu: signed link expires).
// Resolve a fresh downloadable URL so icon extraction reuses the same logic
// as entry generation (sign / resolveAtDownload), otherwise these icons 4xx.
async function iconDownloadUrl(app, entry) {
  const source = app.source;
  if (source?.kind !== "versionEndpoint") return entry.downloadUrl;
  let url = entry.downloadUrl;
  if (source.resolveAtDownload) {
    const text = await fetchTextFallback(buildVersionEndpointUrl(source), source.gatewayUrl);
    const payload = source.payloadKind === "html"
      ? null
      : JSON.parse(source.payloadKind === "jsonInScript" ? extractJsonObject(text) : text);
    if (payload) url = getJsonPath(payload, source.downloadUrlField);
  }
  if (source.sign) url = await applySign(source.sign, url);
  return url;
}

// Extract + publish icons for feed-added applications and inject iconUrl /
// iconSha256 into their catalog records. Built-in apps keep their bundled
// icons. Two optimizations over the original single-pass run:
//   - the vendor .deb downloaded for the entry is reused (downloadedDebs)
//     instead of being downloaded a second time;
//   - when the resolved entry is byte-identical to the previous feed's
//     (same sha256) and the previous catalog already carried the icon, the
//     download is skipped entirely — the old icon is provably still correct.
async function buildCatalogRecords({ extraApps, applications, previousFeed, iconsDir, iconBase }) {
  const records = {};
  for (const app of extraApps) {
    records[app.applicationId] = toCatalogApplication(app);
  }
  if (!iconBase) return records;

  mkdirSync(iconsDir, { recursive: true });
  const previousCatalogMap = parseCatalogApplications(previousFeed?.catalogJson);
  for (const app of extraApps) {
    const record = records[app.applicationId];
    // tar.gz apps install their official archive icon locally; never pass a tar to dpkg-deb.
    if (["tarGz", "tarGzV2"].includes(app.source?.kind)) continue;
    const entry = applications[app.applicationId];
    if (!entry?.downloadUrl) {
      log(`  icon: ${app.applicationId} — 无下载地址，跳过`);
      continue;
    }
    const previousApp = previousFeed?.applications?.[app.applicationId];
    const previousIcon = previousCatalogMap?.[app.applicationId];
    if (previousApp && previousIcon?.iconUrl && previousIcon?.iconSha256 && entry.sha256 === previousApp.sha256) {
      record.iconUrl = previousIcon.iconUrl;
      record.iconSha256 = previousIcon.iconSha256;
      log(`  icon: ${app.applicationId} — 版本未变，沿用上一版图标`);
      // Pages deploys are full replacements: if the icon file is not written
      // this run it vanishes from the site (and the merge's previous-deploy
      // fallback then 404s). Re-extract from the deb the entry scrape already
      // downloaded so every run republishes the icon (skip only when no deb is
      // cached, e.g. aptRepository sources that never download one).
      const cachedDeb = downloadedDebs.get(app.applicationId);
      if (cachedDeb) {
        try {
          const icon = extractIcon(cachedDeb);
          if (icon) {
            writeFileSync(join(iconsDir, `${app.applicationId}.png`), icon.buffer);
            log(`  icon: ${app.applicationId} ✓ (${icon.width}x${icon.height})（沿用重提取）`);
          }
        } catch (error) {
          log(`  icon: ${app.applicationId} — 沿用重提取失败：${error.message}`);
        }
      }
      continue;
    }
    const freshDeb = downloadedDebs.get(app.applicationId);
    let debPath = freshDeb;
    let downloadedHere = false;
    if (!debPath) {
      try {
        if (app.source?.kind === "zipDeb") {
          if (!await zipDebEntry(app, app.source, null)) throw new Error("无法重新读取 ZIP 安装包");
          debPath = downloadedDebs.get(app.applicationId);
        } else {
          debPath = await downloadTemp(app.applicationId, await iconDownloadUrl(app, entry));
        }
        downloadedHere = true;
      } catch (error) {
        fail(app.applicationId, `图标下载失败：${error.message}`);
        continue;
      }
    }
    try {
      const icon = extractIcon(debPath);
      if (!icon) {
        log(`  icon: ${app.applicationId} — 未找到图标`);
        continue;
      }
      const iconPath = join(iconsDir, `${app.applicationId}.png`);
      writeFileSync(iconPath, icon.buffer);
      // catalogJson uses camelCase to match the serde Application model.
      record.iconUrl = `${iconBase}/icons/${app.applicationId}.png`;
      record.iconSha256 = sha256Buf(icon.buffer);
      log(`  icon: ${app.applicationId} ✓ (${icon.width}x${icon.height})`);
    } catch (error) {
      fail(app.applicationId, `图标提取失败：${error.message}`);
    } finally {
      if (downloadedHere) rmSync(debPath, { force: true });
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Output writers
// ---------------------------------------------------------------------------

// Refuse to publish a feed the desktop client would reject outright (see
// `CLIENT_MAX_FEED_BYTES`). Throwing is deliberate: clients then keep the last
// good feed instead of erroring on every refresh.
function assertFeedFitsClient(bytes, label, breakdown = null) {
  if (bytes.length > CLIENT_MAX_FEED_BYTES) {
    const detail = breakdown ? `（${breakdown}）` : "";
    throw new Error(
      `${label} 为 ${bytes.length} 字节，超过客户端上限 ${CLIENT_MAX_FEED_BYTES} 字节${detail}；` +
        "已中止发布 —— 客户端会以「元数据源响应大小异常」拒收整份 feed 并停留在旧缓存",
    );
  }
  if (bytes.length > FEED_SIZE_WARN_BYTES) {
    log(`  ⚠ ${label} ${bytes.length} 字节，已达客户端上限的 ${Math.round((bytes.length / CLIENT_MAX_FEED_BYTES) * 100)}%`);
  }
}

function writeSignedOutput(OUT_PATH, feed) {
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  const feedBytes = Buffer.from(JSON.stringify(feed, null, 2));
  assertFeedFitsClient(feedBytes, `源 feed ${basename(OUT_PATH)}`);
  writeFileSync(OUT_PATH, feedBytes);
  log(`Wrote ${OUT_PATH}`);

  if (process.env.FEED_SIGNING_KEY) {
    const signature = sign(null, feedBytes, process.env.FEED_SIGNING_KEY);
    writeFileSync(`${OUT_PATH}.sig`, signature.toString("hex"));
    log(`Wrote ${OUT_PATH}.sig (Ed25519)`);
  } else {
    log("FEED_SIGNING_KEY not set — feed published unsigned");
  }
}

function logReused(reusedEntries) {
  if (reusedEntries.length > 0) {
    log(`\n${reusedEntries.length} source(s) failed and reused the previous feed entry:`);
    for (const e of reusedEntries) log(`  - ${e}`);
  }
}

function logErrors(errorList) {
  if (errorList.length > 0) {
    log(`\n${errorList.length} source(s) were skipped and will be unavailable in the feed:`);
    for (const e of errorList) log(`  - ${e}`);
  }
}

// ---------------------------------------------------------------------------
// Generation modes
// ---------------------------------------------------------------------------

// Scrape the central-only data (selfUpdate + development tools) with
// previous-feed fallback and version-time merging. Used by full generation
// and by the merge step — source feeds never carry these (they are
// central-only per DESIGN-multi-source.md §4.2).
async function scrapeCentralData(config, previousFeed, nowUnixSeconds, reusedEntries) {
  const { catalog, toolReleaseNotesOverrides, toolVersionOverrides } = config;
  let selfUpdate = null;
  if (catalog.selfUpdate) {
    selfUpdate = await releaseApiEntry(
      {
        applicationId: "selfUpdate",
        packageName: catalog.selfUpdate.packageName,
        architecture: catalog.selfUpdate.architecture,
      },
      catalog.selfUpdate,
    );
    if (!selfUpdate && previousFeed?.selfUpdate) {
      selfUpdate = { ...previousFeed.selfUpdate };
      reusedEntries.push("selfUpdate");
    }
  }
  if (selfUpdate) applyVersionTime(selfUpdate, previousFeed?.selfUpdate, nowUnixSeconds);

  const developmentTools = {};
  const tools = catalog.developmentTools || [];
  const scrapedTools = await mapLimit(tools, CONCURRENCY, async (tool) => {
    const entry = await toolEntry(tool, toolVersionOverrides);
    if (!entry) return null;
    const notesConfig = toolReleaseNotesOverrides[tool.toolId];
    // Attach a changelog for tools configured in `toolReleaseNotesOverrides`.
    if (entry.releaseNotes == null && entry.releaseNotesUrl == null) {
      const notes = await fetchToolReleaseNotes(tool, notesConfig, entry);
      if (notes) {
        entry.releaseNotes = notes.releaseNotes;
        entry.releaseNotesUrl = notes.releaseNotesUrl;
        if (notes.updatedAtUnixSeconds != null) entry._versionTimeCandidate = { time: notes.updatedAtUnixSeconds, source: "official" };
      }
    }
    // Per-channel release notes: every distinct version among the npm
    // dist-tag channels gets its own notes (keyed by version, so channels
    // pointing at the same version share one entry). The app shows the notes
    // of the version line the user selected. The shared source is memoized,
    // so this costs at most one fetch per notes URL.
    if (entry.channels) {
      const versions = [...new Set(Object.values(entry.channels))];
      const source = await toolNotesSource(notesConfig);
      // Platform-suffixed dist-tags (Codex: 51 of them) resolve to the same
      // release section, so collapse identical notes — see
      // `collapseDuplicateChannelNotes` for why this is lossless and why an
      // uncollapsed map once pushed the whole feed past the client's cap.
      const resolved = [];
      for (const version of versions) {
        resolved.push([version, releaseNotesFromSource(source, tool, notesConfig, version)]);
      }
      const channelReleaseNotes = collapseDuplicateChannelNotes(resolved);
      if (Object.keys(channelReleaseNotes).length > 0) {
        entry.channelReleaseNotes = channelReleaseNotes;
      }
    }
    return entry;
  });
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index];
    const resolved = entryOrPrevious(scrapedTools[index], previousFeed?.developmentTools?.[tool.toolId]);
    if (resolved) {
      developmentTools[tool.toolId] = resolved;
      if (!scrapedTools[index]) reusedEntries.push(`工具 ${tool.toolId}`);
    }
    if (resolved) applyVersionTime(resolved, previousFeed?.developmentTools?.[tool.toolId], nowUnixSeconds);
  }
  const windowsApplications = {};
  for (const [id, source] of Object.entries(config.windowsApplications)) {
    try { windowsApplications[id] = await windowsEntry(source); }
    catch (error) {
      fail(`Windows ${id}`, error.message);
      if (previousFeed?.windowsApplications?.[id]) {
        windowsApplications[id] = { ...previousFeed.windowsApplications[id] };
        reusedEntries.push(`Windows ${id}`);
      }
    }
    // Windows 安装包只有 HTTP `Last-Modified` 这一个时间信号，走与主程序条目
    // 相同的合并规则（版本未变时不抖动；拿不到官方时间就用采集推断）。
    if (windowsApplications[id]) {
      applyVersionTime(
        windowsApplications[id],
        previousFeed?.windowsApplications?.[id],
        nowUnixSeconds,
      );
    }
  }
  return { selfUpdate, developmentTools, windowsApplications };
}

// Generation: app entries + icons + catalog for either the central feed
// (group == null, full single pass, local `npm run update-feed`) or one source
// group (group == <id>, producing that group's final signed source feed).
// Every mode does the never-silently-drop fallback and version-time merge
// inline, with bounded concurrency and .deb reuse.
async function runGenerate({ OUT_PATH, config, previousFeed, group = null }) {
  const {
    catalog,
    extraApplications,
    releaseNotesOverrides,
    categories,
    categoryAssignments,
  } = config;
  const nowUnixSeconds = Math.floor(Date.now() / 1000);
  const reusedEntries = [];
  const isGroup = group !== null;
  const groupApps = [...(catalog.applications || []), ...extraApplications].filter(
    (app) => !isGroup || sourceGroupOf(app) === group,
  );
  const groupExtra = extraApplications.filter((app) => !isGroup || sourceGroupOf(app) === group);

  const applications = {};
  const scraped = await mapLimit(groupApps, CONCURRENCY, (app) =>
    scrapeAppEntry(app, releaseNotesOverrides, previousFeed),
  );
  for (let index = 0; index < groupApps.length; index += 1) {
    const app = groupApps[index];
    const entry = scraped[index];
    const resolved = entryOrPrevious(entry, previousFeed?.applications?.[app.applicationId]);
    if (resolved) {
      applications[app.applicationId] = resolved;
      if (!entry) reusedEntries.push(`应用 ${app.applicationId}`);
    }
  }
  for (const [id, entry] of Object.entries(applications)) {
    applyVersionTime(entry, previousFeed?.applications?.[id], nowUnixSeconds);
  }

  const iconBase = catalog.metadataFeed?.url?.replace(/\/[^/]*$/, "");
  const iconsDir = join(dirname(OUT_PATH), "icons");
  const catalogRecords = await buildCatalogRecords({
    extraApps: groupExtra,
    applications,
    previousFeed,
    iconsDir,
    iconBase,
  });
  const catalogList = groupExtra.map((app) => catalogRecords[app.applicationId]).filter(Boolean);
  const catalogJson = JSON.stringify(catalogList);
  const catalogSignature = process.env.FEED_SIGNING_KEY
    ? sign(null, Buffer.from(catalogJson), process.env.FEED_SIGNING_KEY).toString("hex")
    : null;

  const feed = {
    schemaVersion: 2,
    generatedAtUnixSeconds: nowUnixSeconds,
    applications,
    catalogJson,
    catalogSignature,
  };
  if (!isGroup) {
    // Central feed only: selfUpdate, development tools and categories live
    // exclusively in the central source; source feeds are apps-only.
    const { selfUpdate, developmentTools, windowsApplications } = await scrapeCentralData(config, previousFeed, nowUnixSeconds, reusedEntries);
    feed.selfUpdate = selfUpdate;
    feed.developmentTools = developmentTools;
    feed.windowsApplications = windowsApplications;
    feed.categories = categories;
    feed.categoryAssignments = categoryAssignments;
  }

  writeSignedOutput(OUT_PATH, feed);
  if (isGroup) {
    log(`  apps=${Object.keys(applications).length} catalog=${catalogList.length}`);
  } else {
    log(
      `applications=${Object.keys(applications).length} extraCatalog=${catalogList.length} selfUpdate=${feed.selfUpdate !== null} tools=${Object.keys(feed.developmentTools || {}).length}`,
    );
  }
  logReused(reusedEntries);
  logSkippedDownloads();
  logErrors(errors);
}

// Merge mode: aggregate every discovered source feed into the central
// feed.json. Source feeds are final (their group job already did fallback +
// version-time merge), so this step unions them in canonical app order,
// falls back to the previous central feed for a missing group, scrapes the
// central-only selfUpdate + development tools, assembles + signs the full
// catalog, and copies each source feed (+ its signature) into the output dir
// so Pages hosts feed.tencent.json / feed.common.json alongside feed.json.
// Publish the v3 world under <outDir>/v3/ (DESIGN-multi-source.md §4/§8):
//   - one final source feed per group: schemaVersion 3, self-describing
//     `source`, the group's own `catalogJson` re-signed with the group's key;
//   - the thin central feed: `source` self-description + `sources[]` registry,
//     selfUpdate / developmentTools / categories — NO full applications.
// The v2 world (/feed.json + root source feeds) is unaffected. Publishing is
// skipped entirely when any required signing key is missing (central or a
// published group's), so a half-signed v3 world is never deployed.
async function writeV3World({ OUT_PATH, sourceFeeds, config, nowUnixSeconds, selfUpdate, developmentTools, windowsApplications }) {
  const { catalog, sourceRegistry } = config;
  const metadataFeed = catalog.metadataFeed;
  if (!metadataFeed?.url || !metadataFeed?.hosts?.length) {
    log("  v3: 缺少 metadataFeed 配置，跳过 /v3/ 发布");
    return false;
  }
  const baseDir = metadataFeed.url.replace(/\/[^/]*$/, "");
  // `metadataFeed.url` points at the v3 central feed (…/v3/feed.json), so the
  // v3 world lives in its directory; the source feeds are siblings
  // (…/v3/feed.<id>.json). Do NOT append another `/v3` here (that used to be
  // correct when the central was at the site root, but now double-prefixes).
  const v3Base = baseDir;
  const registryOrder = Object.keys(sourceRegistry || {});
  const publishedGroups = registryOrder.filter((group) => sourceFeeds[group]);
  if (publishedGroups.length === 0) {
    log("  v3: 本次没有可发布的源 feed，跳过 /v3/ 发布");
    return false;
  }
  const missingKeys = publishedGroups
    .map((group) => sourceSigningKeyEnv(group))
    .filter((env) => !process.env[env]);
  if (!process.env.FEED_SIGNING_KEY) missingKeys.push("FEED_SIGNING_KEY");
  if (missingKeys.length > 0) {
    log(`  v3: 缺少签名密钥（${missingKeys.join("、")}），跳过 /v3/ 发布（v2 世界不受影响）`);
    return false;
  }

  const outDir = join(dirname(OUT_PATH), "v3");
  mkdirSync(outDir, { recursive: true });

  // Catalog `iconUrl`s reference the v3 base (…/v3/icons/<app>.png, since
  // `iconBase` is derived from metadataFeed.url). Pages deployments are full
  // replacements, so the icons must be published inside the v3 directory —
  // otherwise every icon 404s and feed-added apps show up without one.
  const v2IconsDir = join(dirname(OUT_PATH), "icons");
  if (existsSync(v2IconsDir)) {
    cpSync(v2IconsDir, join(outDir, "icons"), { recursive: true });
    log(`  v3: 已复制图标到 ${v3Base}/icons/`);
  }

  for (const group of publishedGroups) {
    const src = sourceFeeds[group];
    const v3Feed = {
      schemaVersion: 3,
      source: {
        id: group,
        name: sourceRegistry?.[group]?.name ?? group,
        role: sourceRegistry?.[group]?.role ?? "vendor",
        url: `${v3Base}/feed.${group}.json`,
        hosts: metadataFeed.hosts,
        publicKeyHex: sourceRegistry?.[group]?.publicKeyHex ?? "",
      },
      generatedAtUnixSeconds: nowUnixSeconds,
      applications: src.applications ?? {},
      catalogJson: src.catalogJson ?? null,
      catalogSignature: src.catalogJson
        ? sign(null, Buffer.from(src.catalogJson), process.env[sourceSigningKeyEnv(group)]).toString("hex")
        : null,
    };
    const outPath = join(outDir, `feed.${group}.json`);
    const bytes = Buffer.from(JSON.stringify(v3Feed, null, 2));
    writeFileSync(outPath, bytes);
    writeFileSync(`${outPath}.sig`, sign(null, bytes, process.env[sourceSigningKeyEnv(group)]).toString("hex"));
    log(`  v3: 已签名源 feed ${group}（schemaVersion 3）`);
  }

  const sources = publishedGroups.map((group) => {
    const feedUrl = `${v3Base}/feed.${group}.json`;
    const publicKeyHex = sourceRegistry?.[group]?.publicKeyHex ?? "";
    // Endorsement: the central key signs this source's reduced record. The byte
    // encoding must match serde_json::to_vec(SourceRef) on the app side
    // (fields sourceId, feedUrl, publicKeyHex — compact, no spaces), so the
    // helper can re-verify it against the built-in central key.
    const endorsement = sign(
      null,
      Buffer.from(JSON.stringify({ sourceId: group, feedUrl, publicKeyHex })),
      process.env.FEED_SIGNING_KEY,
    ).toString("hex");
    return {
      id: group,
      name: sourceRegistry?.[group]?.name ?? group,
      role: sourceRegistry?.[group]?.role ?? "vendor",
      url: feedUrl,
      hosts: metadataFeed.hosts,
      publicKeyHex,
      defaultEnabled: true,
      endorsement,
    };
  });
  const centralFeed = {
    schemaVersion: 3,
    source: {
      id: "umanager",
      name: "UManager 中央源",
      role: "central",
      url: `${v3Base}/feed.json`,
      hosts: metadataFeed.hosts,
      publicKeyHex: CENTRAL_PUBLIC_KEY_HEX,
    },
    sources,
    generatedAtUnixSeconds: nowUnixSeconds,
    selfUpdate,
    developmentTools,
    windowsApplications,
    categories: config.categories,
    categoryAssignments: config.categoryAssignments,
  };
  const outPath = join(outDir, "feed.json");
  const bytes = Buffer.from(JSON.stringify(centralFeed, null, 2));
  // Section sizes make an oversized central feed diagnosable from the job log
  // alone (developmentTools/channelReleaseNotes is the usual suspect).
  const breakdown = [
    ["developmentTools", developmentTools],
    ["selfUpdate", selfUpdate],
    ["windowsApplications", windowsApplications],
  ]
    .map(([name, value]) => `${name}=${Buffer.byteLength(JSON.stringify(value ?? null), "utf8")}`)
    .join(", ");
  assertFeedFitsClient(bytes, "中央 feed.json", breakdown);
  writeFileSync(outPath, bytes);
  writeFileSync(`${outPath}.sig`, sign(null, bytes, process.env.FEED_SIGNING_KEY).toString("hex"));
  log(`  v3: 已签名瘦中央 feed（sources=${sources.length}）→ ${v3Base}/feed.json`);
  return true;
}

async function runMerge({ OUT_PATH, partsDir, config, previousFeed, previousSourceFeeds }) {
  const {
    catalog,
    extraApplications,
    sourceRegistry,
    categories,
    categoryAssignments,
  } = config;
  const nowUnixSeconds = Math.floor(Date.now() / 1000);
  const sourceFeeds = discoverSourceFeeds(partsDir);
  for (const [group, feed] of Object.entries(sourceFeeds)) {
    log(`  发现源 feed：${group}（apps=${Object.keys(feed.applications || {}).length}）`);
  }

  const merged = mergeSourceFeeds({
    allApps: [...(catalog.applications || []), ...extraApplications],
    extraApps: extraApplications,
    sourceFeeds,
    previousFeed,
    previousSourceFeeds,
    builtinGroups: SOURCE_GROUPS,
  });
  const { applications, catalogApps } = merged;
  for (const group of merged.missingGroups) {
    log(`!! 源组 ${group} 未产出 feed，该组应用回落上一版条目`);
  }

  // Icons: prefer the group artifacts; fall back to the previous Pages deploy.
  const iconBase = catalog.metadataFeed?.url?.replace(/\/[^/]*$/, "");
  const iconsDir = join(dirname(OUT_PATH), "icons");
  if (iconBase) {
    mkdirSync(iconsDir, { recursive: true });
    for (const [appId, record] of Object.entries(catalogApps)) {
      if (!record?.iconUrl) continue;
      const target = join(iconsDir, `${appId}.png`);
      if (existsSync(target)) continue;
      let copied = false;
      for (const group of Object.keys(sourceFeeds)) {
        const candidate = join(partsDir, group, "icons", `${appId}.png`);
        if (existsSync(candidate)) {
          copyFileSync(candidate, target);
          copied = true;
          break;
        }
      }
      if (copied) continue;
      try {
        const buffer = await fetchBuffer(record.iconUrl);
        writeFileSync(target, buffer);
        log(`  icon: ${appId} — 从上一版页面补取`);
      } catch (error) {
        // Repair path: the icon never made it to Pages (e.g. apps whose icon
        // was only extracted before the v3 icon publish existed). Re-download
        // the app's current .deb once and extract the icon from it; afterwards
        // the previous-deploy fetch above succeeds on every run. Only apps
        // that have an iconUrl (i.e. shipped an icon at some point) reach
        // this branch, so icon-less debs (e.g. wine, gh) are never re-fetched.
        const entry = applications[appId];
        if (entry?.downloadUrl) {
          try {
            const debPath = await downloadTemp(appId, entry.downloadUrl);
            try {
              const icon = extractIcon(debPath);
              if (icon) {
                writeFileSync(target, icon.buffer);
                log(`  icon: ${appId} — 从发布 deb 修复提取 (${icon.width}x${icon.height})`);
                continue;
              }
              log(`  icon: ${appId} — 发布 deb 中未找到图标`);
            } finally {
              rmSync(debPath, { force: true });
            }
          } catch (repairError) {
            log(`  icon: ${appId} — 修复提取失败：${repairError.message}`);
          }
        }
        fail(appId, `图标补取失败：${error.message}`);
      }
    }
  }

  // Central-only data: selfUpdate + development tools are scraped here (a few
  // fast GitHub/npm calls), with previous-feed fallback + version-time merge.
  const reusedEntries = [];
  const { selfUpdate, developmentTools, windowsApplications } = await scrapeCentralData(config, previousFeed, nowUnixSeconds, reusedEntries);

  const catalogList = extraApplications.map((app) => catalogApps[app.applicationId]).filter(Boolean);
  const catalogJson = JSON.stringify(catalogList);
  const catalogSignature = process.env.FEED_SIGNING_KEY
    ? sign(null, Buffer.from(catalogJson), process.env.FEED_SIGNING_KEY).toString("hex")
    : null;

  const feed = {
    schemaVersion: 2,
    generatedAtUnixSeconds: nowUnixSeconds,
    applications,
    catalogJson,
    catalogSignature,
    selfUpdate,
    developmentTools,
    windowsApplications,
    categories,
    categoryAssignments,
  };

  // Publish the per-source feeds alongside the central feed: copy each source
  // feed + signature into the output directory so upload-pages deploys them.
  for (const group of Object.keys(sourceFeeds)) {
    const src = join(partsDir, group, `feed.${group}.json`);
    if (!existsSync(src)) continue;
    const dstDir = dirname(OUT_PATH);
    const dst = join(dstDir, `feed.${group}.json`);
    copyFileSync(src, dst);
    const sig = `${src}.sig`;
    if (existsSync(sig)) copyFileSync(sig, `${dst}.sig`);
    log(`  已复制 ${group} 源 feed 到发布目录`);
  }

  // Publish the v3 world (/v3/feed.json + /v3/feed.<group>.json, thin central
  // + per-source keys) alongside the v2 world; skipped if keys are missing.
  await writeV3World({
    OUT_PATH,
    sourceFeeds,
    config,
    nowUnixSeconds,
    selfUpdate,
    developmentTools,
    windowsApplications,
  });

  writeSignedOutput(OUT_PATH, feed);
  log(
    `applications=${Object.keys(applications).length} extraCatalog=${catalogList.length} selfUpdate=${selfUpdate !== null} tools=${Object.keys(developmentTools).length}`,
  );
  logReused([...merged.reused, ...reusedEntries]);
  for (const note of merged.notes) log(`  ${note}`);
  logErrors(errors);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.merge && args.group) {
    throw new Error("--merge 不能与 --group 同时使用");
  }
  if (args.merge && !args.parts) {
    throw new Error("--merge 需要 --parts <dir>");
  }

  const config = loadConfig();
  const knownGroups = [...new Set([...Object.keys(config.sourceRegistry), ...Object.keys(SOURCE_GROUPS), DEFAULT_SOURCE_GROUP])];
  if (args.group && !knownGroups.includes(args.group)) {
    throw new Error(`未知源组：${args.group}（可用：${knownGroups.join("、")}）`);
  }
  for (const problem of validateSourceGroups([...(config.catalog.applications || []), ...config.extraApplications], SOURCE_GROUPS, knownGroups)) {
    fail("sourceGroup", problem);
  }
  logCategoryNotes(config.catalog, config.extraApplications);

  const OUT_PATH = args.out ?? args.positional ?? resolve(REPO_ROOT, "dist", "feed.json");

  // The previous published feed is fetched up front in every mode: it is the
  // state reference for version-update-time merging, the fallback when a
  // scrape fails, and — in generation mode — the reference for skipping
  // unchanged-icon re-downloads. Never silently drop an app that was in the
  // previous feed just because a single scrape failed.
  //
  // v3 世界：中央源是瘦的（`applications` 为空），所以「上一版」对源组来说必须是
  // 该组自己上一版发布的源 feed（…/v3/feed.<group>.json）——否则某次抓取失败
  // （如飞书 CDN 在 CI 海外 IP 上超时）会因为没有历史可回退而把应用永久丢弃
  // （「本次抓取失败且历史上从未入 feed」），尽管它之前一直在线。
  const centralPrevious = await fetchPreviousFeed(config.catalog.metadataFeed?.url);
  const baseDir = config.catalog.metadataFeed?.url
    ? config.catalog.metadataFeed.url.replace(/\/[^/]*$/, "")
    : null;
  const previousSourceFeeds = {};
  for (const group of knownGroups) {
    previousSourceFeeds[group] = await fetchPreviousFeed(
      baseDir ? `${baseDir}/feed.${group}.json` : null,
    );
  }
  const previousFeed = args.group
    ? (previousSourceFeeds[args.group] ?? centralPrevious)
    : centralPrevious;

  if (args.merge) {
    await runMerge({ OUT_PATH, partsDir: args.parts, config, previousFeed, previousSourceFeeds });
    return;
  }
  if (args.group) {
    await runGenerate({ OUT_PATH, config, previousFeed, group: args.group });
    return;
  }
  await runGenerate({ OUT_PATH, config, previousFeed });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
