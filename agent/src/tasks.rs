use crate::asn_lookup::AsnResolver;
use crate::{percent_encode_query, Config, HttpClient, AGENT_VERSION};
use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, OnceLock,
};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

pub(crate) const TASK_POLL_SEC: u64 = 600;
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_EXCERPT_CHARS: usize = 16 * 1024;
const MAX_NODEQUALITY_ARTIFACT_BYTES: usize = 24 * 1024;
const MAX_NODEQUALITY_CAPTURE_CHARS: usize = 180 * 1024;
const MAX_JSON_PARSE_ATTEMPTS: usize = 256;
const IP_UNLOCK_TIMEOUT_SEC: u64 = 600;
const NODEQUALITY_DEFAULT_TIMEOUT_SEC: u64 = 3600;
const NODEQUALITY_MAX_TIMEOUT_SEC: u64 = 7200;
pub(crate) const BACKROUTE_TIMEOUT_SEC: u64 = 900;
const BACKROUTE_TARGETS: [(&str, &str, &str); 3] = [
    ("telecom", "219.141.136.12", "电信"),
    ("unicom", "202.106.50.1", "联通"),
    ("mobile", "221.130.33.52", "移动"),
];
// Beijing Unicom's DNS target frequently answers only from the destination
// itself while every transit router filters TTL-exceeded replies, leaving the
// 联通 direction with no backbone evidence. When a direction is unresolved the
// Agent probes these additional well-known carrier targets and merges the hop
// evidence before giving up.
const BACKROUTE_FALLBACKS: [(&str, &[&str]); 3] = [
    ("telecom", &["202.96.209.133"]),
    ("unicom", &["210.22.97.1", "221.5.88.88"]),
    ("mobile", &["211.136.192.6"]),
];
const BACKROUTE_SCRIPT: &str = include_str!("../scripts/backroute.sh");
const NODEQUALITY_CAPTURE_BEGIN: &str = "__NIE_SLA_NQ_ARTIFACTS_V1_BEGIN__";
const NODEQUALITY_CAPTURE_END: &str = "__NIE_SLA_NQ_ARTIFACTS_V1_END__";

static TASK_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// True while a fixed task is executing on this host. The automatic updater
/// consults this before restarting the manager, because a restart kills the
/// task worker and interrupts the running task.
pub(crate) fn task_in_progress() -> bool {
    TASK_IN_PROGRESS.load(Ordering::Relaxed)
}

/// Clears the in-progress flag on every exit path, including panics.
struct TaskRunGuard;

impl Drop for TaskRunGuard {
    fn drop(&mut self) {
        TASK_IN_PROGRESS.store(false, Ordering::Relaxed);
    }
}

pub(crate) fn runner_instance_id() -> &'static str {
    static RUNNER_INSTANCE_ID: OnceLock<String> = OnceLock::new();
    RUNNER_INSTANCE_ID.get_or_init(|| {
        let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "unknown-boot".to_string());
        let pid = std::process::id();
        let start_nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("{}-{}-{}", boot_id, pid, start_nanos)
    })
}
const IP_UNLOCK_ARGS: [&str; 3] = ["-4", "-n", "-p"];
const MAX_IP_UNLOCK_REPORT_CHARS: usize = 64 * 1024;
const SYSTEM_TASK_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const OPTIONAL_DIG_HELPER: &[u8] =
    b"#!/bin/sh\nexec \"$NIE_SLA_DNS_COMPAT_EXECUTABLE\" --dns-compat dig \"$@\"\n";
const OPTIONAL_NSLOOKUP_HELPER: &[u8] =
    b"#!/bin/sh\nexec \"$NIE_SLA_DNS_COMPAT_EXECUTABLE\" --dns-compat nslookup \"$@\"\n";
const JQ_RELEASE_BASE: &str = "https://github.com/jqlang/jq/releases/download/jq-1.8.1";
const MAX_JQ_BYTES: usize = 4 * 1024 * 1024;
const NODEQUALITY_SCRIPT_SHA256: &str =
    "ecdfcc0ef06b9fae4a669d36687bca84f6da5b59d2f1380b289f1ed2c462bd9e";
const IP_UNLOCK_SCRIPT_SHA256: &str =
    "69e7a8d0b9018a508fa7a54a3f7e98c9fa8c19eeb6995d60675070361cb76c03";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct JqAsset {
    name: &'static str,
    sha256: &'static str,
}

pub(crate) fn poll_once_manager(cfg: &Config, http: &HttpClient) -> Result<()> {
    poll_once(cfg, http)
}

const PENDING_TASK_RESULT_FILE: &str = "pending-task-result.json";

fn pending_task_result_path() -> PathBuf {
    Path::new(crate::manager::MANAGER_STATE_DIR).join(PENDING_TASK_RESULT_FILE)
}

/// A second slot keeps one older undelivered result alive when a newer task
/// finishes before the previous result could be delivered.
fn pending_task_result_backup_path() -> PathBuf {
    pending_task_result_path().with_extension("backup.json")
}

fn write_pending_task_result(path: &Path, task_id: &str, payload: &Value) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("pending task result path has no parent"))?;
    fs::create_dir_all(parent)?;
    let body = serde_json::to_vec(&json!({ "task_id": task_id, "payload": payload }))?;
    let unique = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let temp = path.with_extension(format!("tmp-{}-{unique}", std::process::id()));
    if temp.exists() || temp.is_symlink() {
        fs::remove_file(&temp).context("remove stale pending result temp")?;
    }
    {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp)
            .with_context(|| format!("create {}", temp.display()))?;
        use std::io::Write;
        file.write_all(&body)?;
        file.sync_all()?;
    }
    fs::rename(&temp, path).with_context(|| format!("install {}", path.display()))
}

fn read_pending_task_result(path: &Path) -> Result<Option<(String, Value)>> {
    if !path.exists() || path.is_symlink() {
        return Ok(None);
    }
    // Bound the read like the sample queue: a leftover oversized file must
    // not be parsed into a multi-hundred-megabyte DOM on every poll.
    let size = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    if size > 4 * 1024 * 1024 {
        eprintln!("pending task result oversized ({size} bytes); quarantining");
        let _ = fs::rename(path, path.with_extension("oversized"));
        return Ok(None);
    }
    // A corrupt pending file must not block every future poll before a task is
    // even claimed: quarantine it and let the channel recover.
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) => {
            eprintln!("pending task result unreadable; quarantining: {error}");
            let _ = fs::rename(path, path.with_extension("corrupt"));
            return Ok(None);
        }
    };
    let value: Value = match serde_json::from_slice(&data) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("pending task result unparsable; quarantining: {error}");
            let _ = fs::rename(path, path.with_extension("corrupt"));
            return Ok(None);
        }
    };
    let task_id = value
        .get("task_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let Some(payload) = value.get("payload").cloned().filter(|item| !item.is_null()) else {
        return Ok(None);
    };
    if task_id.is_empty() {
        return Ok(None);
    }
    Ok(Some((task_id, payload)))
}

fn task_result_url(cfg: &Config, task_id: &str) -> String {
    format!(
        "{}/api/agent/tasks/{}?agent_id={}",
        cfg.api.trim_end_matches('/'),
        percent_encode_query(task_id),
        percent_encode_query(&cfg.agent_id)
    )
}

// A finished task result must not be lost just because the network dropped at
// that exact second: the completed payload is persisted (0600) and retried on
// the next poll before claiming anything new. Terminal 4xx answers mean the
// Worker no longer accepts the result and the file is discarded. Two slots keep
// one older result alive when a newer task finishes first.
fn flush_pending_task_result(cfg: &Config, http: &HttpClient) -> Result<bool> {
    let mut flushed = false;
    for path in [
        pending_task_result_path(),
        pending_task_result_backup_path(),
    ] {
        if !path.exists() || path.is_symlink() {
            continue;
        }
        let Some((task_id, payload)) = read_pending_task_result(&path)? else {
            if path.exists() {
                let _ = fs::rename(&path, path.with_extension("corrupt"));
                eprintln!("{{\"ok\":false,\"pending_task_result\":\"quarantined\"}}");
            }
            continue;
        };
        let url = task_result_url(cfg, &task_id);
        match http.post_json(&url, &cfg.token, &payload.to_string()) {
            Ok(_) => {
                let _ = fs::remove_file(&path);
                println!("{{\"ok\":true,\"pending_task_result\":\"flushed\"}}");
                flushed = true;
            }
            Err(error) => {
                if let Some(status) = terminal_task_status(&error) {
                    let _ = fs::remove_file(&path);
                    eprintln!("{{\"ok\":false,\"pending_task_result\":\"discarded\",\"status\":{status}}}");
                    continue;
                }
                eprintln!("{{\"ok\":false,\"pending_task_result_retry\":true}}");
                // Keep the slot and do not claim new work until it is delivered.
                return Ok(true);
            }
        }
    }
    Ok(flushed)
}

/// Terminal task results are answered with a client error; everything else
/// (including 408/429) is worth retrying. Read the status from the typed error
/// chain instead of guessing from message substrings.
fn terminal_task_status(error: &anyhow::Error) -> Option<u16> {
    error.chain().find_map(|cause| {
        cause
            .downcast_ref::<ureq::Error>()
            .and_then(|inner| match inner {
                ureq::Error::StatusCode(code)
                    if (400..500).contains(code) && *code != 408 && *code != 429 =>
                {
                    Some(*code)
                }
                _ => None,
            })
    })
}

fn poll_once(cfg: &Config, http: &HttpClient) -> Result<()> {
    if flush_pending_task_result(cfg, http)? {
        return Ok(());
    }
    let url = format!(
        "{}/api/agent/tasks?agent_id={}&runner_instance_id={}",
        cfg.api.trim_end_matches('/'),
        percent_encode_query(&cfg.agent_id),
        percent_encode_query(runner_instance_id())
    );
    let response: Value = serde_json::from_str(&http.get(&url, &cfg.token)?)?;
    let Some(task) = response.get("task").filter(|value| !value.is_null()) else {
        return Ok(());
    };
    let task_id = task
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("task response has no id"))?;
    let action = task
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("task response has no action"))?;
    let timeout_sec = task.get("timeout_sec").and_then(Value::as_u64);
    let options = task.get("options").cloned();

    let cancellation = TaskCancellation::new(cfg, http, task_id);
    TASK_IN_PROGRESS.store(true, Ordering::Relaxed);
    let _task_run_guard = TaskRunGuard;
    let outcome = execute_fixed_task(
        cfg,
        http,
        action,
        timeout_sec,
        options.as_ref(),
        Some(&cancellation),
    );
    let payload = match outcome {
        Ok(result) => json!({
            "status": "succeeded",
            "result": result.result,
            "output_excerpt": result.excerpt,
            "agent_version": format!("v{}", AGENT_VERSION),
        }),
        Err(error) => json!({
            "status": "failed",
            "error": format!("{error:#}"),
            "agent_version": format!("v{}", AGENT_VERSION),
        }),
    };
    let result_url = task_result_url(cfg, task_id);
    // Losing a finished result forces a full re-run after the Worker expires
    // the orphaned task. Retry delivery, then persist to disk so the next poll
    // can flush it before claiming new work.
    let body = payload.to_string();
    let mut last_error = None;
    for attempt in 1..=3 {
        match http.post_json(&result_url, &cfg.token, &body) {
            Ok(_) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 3 {
                    thread::sleep(Duration::from_secs(attempt * 2));
                }
            }
        }
    }
    let primary = pending_task_result_path();
    let target = if primary.exists() {
        eprintln!("{{\"ok\":false,\"pending_task_result_slot\":\"backup\"}}");
        pending_task_result_backup_path()
    } else {
        primary
    };
    if let Err(write_error) = write_pending_task_result(&target, task_id, &payload) {
        eprintln!(
            "{{\"ok\":false,\"pending_task_result_write_error\":{}}}",
            serde_json::to_string(&write_error.to_string())
                .unwrap_or_else(|_| "\"write failed\"".into())
        );
    }
    Err(last_error.unwrap_or_else(|| anyhow!("任务结果回传失败")))
}

struct TaskOutput {
    result: Value,
    excerpt: String,
}

struct TaskCancellation {
    api: String,
    token: String,
    agent_id: String,
    task_id: String,
    http: HttpClient,
}

impl TaskCancellation {
    fn new(cfg: &Config, http: &HttpClient, task_id: &str) -> Self {
        Self {
            api: cfg.api.trim_end_matches('/').to_string(),
            token: cfg.token.clone(),
            agent_id: cfg.agent_id.clone(),
            task_id: task_id.to_string(),
            http: http.clone(),
        }
    }

    fn is_cancelled(&self) -> bool {
        let url = format!(
            "{}/api/agent/tasks/{}/cancel-status?agent_id={}",
            self.api,
            percent_encode_query(&self.task_id),
            percent_encode_query(&self.agent_id),
        );
        let outcome = self
            .http
            .get(&url, &self.token)
            .map_err(|error| error.to_string())
            .and_then(|body| {
                serde_json::from_str::<Value>(&body)
                    .map(|value| value.get("cancelled").and_then(Value::as_bool) == Some(true))
                    .map_err(|error| error.to_string())
            });
        match outcome {
            Ok(cancelled) => cancelled,
            Err(error) => {
                eprintln!(
                    "{{\"ok\":false,\"task_cancel_status_error\":{}}}",
                    serde_json::to_string(&error)
                        .unwrap_or_else(|_| "\"cancel status check failed\"".into())
                );
                false
            }
        }
    }
}

#[derive(Default)]
struct NodeQualityArtifacts {
    header: String,
    hardware: String,
    ip: String,
    network: String,
    route: String,
}

fn execute_fixed_task(
    cfg: &Config,
    http: &HttpClient,
    action: &str,
    timeout_sec: Option<u64>,
    options: Option<&Value>,
    cancellation: Option<&TaskCancellation>,
) -> Result<TaskOutput> {
    if !cfg!(target_os = "linux") {
        return Err(anyhow!("Beta task actions currently require Linux"));
    }
    match action {
        "nodequality" => run_nodequality(cfg, http, timeout_sec, options, cancellation),
        "ip_unlock" => run_ip_unlock(cfg, http, timeout_sec, cancellation),
        "backroute" => run_backroute(timeout_sec, cancellation),
        _ => Err(anyhow!("unsupported fixed task action")),
    }
}

fn run_nodequality(
    cfg: &Config,
    http: &HttpClient,
    timeout_sec: Option<u64>,
    options: Option<&Value>,
    cancellation: Option<&TaskCancellation>,
) -> Result<TaskOutput> {
    let stdin = nodequality_stdin(options);
    let accelerator = nodequality_accelerator(options);
    let output = run_fixed_remote_script(
        cfg,
        http,
        Some(nodequality_timeout_sec(timeout_sec)),
        "https://run.NodeQuality.com",
        &[],
        Some(&stdin),
        &[("NQ_ACCELERATOR", accelerator.as_str())],
        cancellation,
    )?;
    nodequality_task_output(&output)
}

fn nodequality_timeout_sec(timeout_sec: Option<u64>) -> u64 {
    timeout_sec
        .unwrap_or(NODEQUALITY_DEFAULT_TIMEOUT_SEC)
        .min(NODEQUALITY_MAX_TIMEOUT_SEC)
}

fn nodequality_stdin(options: Option<&Value>) -> Vec<u8> {
    let option = |key: &str, allowed: &[&str], fallback: &str| -> String {
        let value = options
            .and_then(|value| value.get(key))
            .and_then(Value::as_str)
            .map(|text| text.trim().to_ascii_lowercase())
            .unwrap_or_else(|| fallback.to_string());
        if allowed.iter().any(|candidate| *candidate == value) {
            value
        } else {
            fallback.to_string()
        }
    };
    format!(
        "{}\n{}\n{}\n{}\n",
        option("hardware", &["y", "f", "v", "n"], "f"),
        option("ip", &["y", "n"], "y"),
        option("net", &["y", "l", "n"], "y"),
        option("route", &["y", "n"], "y"),
    )
    .into_bytes()
}

fn nodequality_accelerator(options: Option<&Value>) -> String {
    let value = options
        .and_then(|value| value.get("accelerator"))
        .and_then(Value::as_str)
        .map(|text| text.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "auto".to_string());
    match value.as_str() {
        "cf" => value,
        _ => "auto".to_string(),
    }
}

fn nodequality_task_output(output: &FixedScriptOutput) -> Result<TaskOutput> {
    let clean = strip_ansi_codes(&output.text);
    if let Some(report_url) = extract_report_url(&clean) {
        let report = nodequality_report(&report_url, output.nodequality.as_ref());
        return Ok(TaskOutput {
            result: json!({ "report_url": report_url, "report": report }),
            excerpt: format!("NodeQuality 测试完成：{}", report_url),
        });
    }
    ensure_script_success(output)?;
    Err(anyhow!("NodeQuality completed without a report URL"))
}

fn backroute_timeout_sec(timeout_sec: Option<u64>) -> u64 {
    timeout_sec
        .unwrap_or(BACKROUTE_TIMEOUT_SEC)
        .min(BACKROUTE_TIMEOUT_SEC)
}

// The line names are deliberately derived from route evidence, never from
// the destination carrier label. A Telecom destination can therefore still
// be reached over 9929/CMI/CMIN2, and an unknown route is shown as unknown
// instead of the misleading "电信/联通/移动" fallback.
fn line_from_asn(asn: u32) -> Option<&'static str> {
    match asn {
        4134 => Some("163"),
        4809 => Some("CN2"),
        4837 => Some("4837"),
        9929 => Some("9929"),
        10099 => Some("10099"),
        58453 => Some("CMI"),
        58807 => Some("CMIN2"),
        9808 => Some("CMNET"),
        _ => None,
    }
}

fn line_priority(line: &str) -> u8 {
    match line {
        "CN2 GIA" => 100,
        "CN2 GT" => 95,
        "CMIN2" => 90,
        "CMI" => 85,
        "9929" => 80,
        "10099" => 75,
        "4837" => 70,
        "CN2" => 65,
        "163" => 60,
        "CMNET" => 50,
        _ => 0,
    }
}

fn line_from_text(text: &str) -> Option<&'static str> {
    let normalized = text.to_ascii_lowercase().replace('-', " ");
    if normalized.contains("cn2 gia") {
        Some("CN2 GIA")
    } else if normalized.contains("cn2 gt") {
        Some("CN2 GT")
    } else if normalized.contains("cmin2") {
        Some("CMIN2")
    } else if normalized.contains("cmi") {
        Some("CMI")
    } else {
        None
    }
}

fn line_from_ip(ip: &str) -> Option<&'static str> {
    let address = ip.parse::<std::net::IpAddr>().ok()?;
    let octets = match address {
        std::net::IpAddr::V4(value) => value.octets(),
        std::net::IpAddr::V6(_) => return None,
    };
    let [a, b, c, _] = octets;
    match (a, b, c) {
        (59, 43, _) => Some("CN2"),
        (202, 97, _) => Some("163"),
        (58, _, c) if (14..=60).contains(&c) => Some("163"),
        (219, 158, _) => Some("4837"),
        (218, 105, _) => Some("9929"),
        (210, 78, _) => Some("9929"),
        (112, 4, _) => Some("9929"),
        // Team Cymru confirms 223.120.128.0/17 is AS58807 (CMIN2) while the
        // lower half of 223.120/16 and 223.118/119/121 belong to AS58453.
        (223, 120, c) if c >= 128 => Some("CMIN2"),
        (223, 120, _) | (223, 121, _) | (223, 118, _) | (223, 119, _) => Some("CMI"),
        (221, 176, _) | (221, 183, _) | (211, 136, _) | (120, 192, _) => Some("CMNET"),
        _ => None,
    }
}

// CN2 GT (Global Transit) keeps the Telecom 163 backbone (202.97.x.x) for the
// domestic leg, while CN2 GIA runs on 59.43.x.x end to end. That difference is
// only visible in the hop addresses, so the two are separated here and kept at
// medium confidence unless the route text itself names the product.
fn cn2_family_line(hop_ips: &[String]) -> Option<&'static str> {
    let has_cn2 = hop_ips.iter().any(|ip| ip.starts_with("59.43."));
    if !has_cn2 {
        return None;
    }
    if hop_ips.iter().any(|ip| ip.starts_with("202.97.")) {
        return Some("CN2 GT");
    }
    let cn2_hops = hop_ips.iter().filter(|ip| ip.starts_with("59.43.")).count();
    if cn2_hops < 2 {
        return Some("CN2");
    }
    let last_hop = hop_ips
        .iter()
        .rev()
        .find(|ip| ip.parse::<std::net::IpAddr>().is_ok())?;
    if last_hop.starts_with("59.43.") {
        Some("CN2 GIA")
    } else {
        Some("CN2")
    }
}

fn parse_asn_token(token: &str) -> Option<u32> {
    let trimmed = token.trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
    let number = trimmed
        .strip_prefix("AS")
        .or_else(|| trimmed.strip_prefix("as"))?;
    number.parse::<u32>().ok()
}

fn extract_asns(text: &str) -> Vec<u32> {
    let mut asns = Vec::new();
    for token in text.split(|ch: char| !ch.is_ascii_alphanumeric()) {
        if let Some(asn) = parse_asn_token(token) {
            if !asns.contains(&asn) {
                asns.push(asn);
            }
        }
    }
    asns
}

fn route_line(asns: &[u32], hop_ips: &[String], text: &str) -> (&'static str, &'static str) {
    if let Some(line) = line_from_text(text) {
        return (line, "high");
    }
    let mut best_asn: Option<&'static str> = None;
    for asn in asns {
        if let Some(line) = line_from_asn(*asn) {
            if best_asn
                .as_ref()
                .map(|current| line_priority(current))
                .unwrap_or(0)
                < line_priority(line)
            {
                best_asn = Some(line);
            }
        }
    }
    if let Some(line) = best_asn {
        if line == "CN2" {
            if hop_ips.iter().any(|ip| ip.starts_with("202.97.")) {
                return ("CN2 GT", "high");
            }
            let cn2_hops = hop_ips.iter().filter(|ip| ip.starts_with("59.43.")).count();
            if cn2_hops >= 2
                && hop_ips
                    .iter()
                    .rev()
                    .find(|ip| ip.parse::<std::net::IpAddr>().is_ok())
                    .is_some_and(|ip| ip.starts_with("59.43."))
            {
                return ("CN2 GIA", "high");
            }
        }
        return (line, "high");
    }
    if let Some(line) = cn2_family_line(hop_ips) {
        return (line, "medium");
    }
    let mut best_ip: Option<&'static str> = None;
    for ip in hop_ips {
        if let Some(line) = line_from_ip(ip) {
            if best_ip
                .as_ref()
                .map(|current| line_priority(current))
                .unwrap_or(0)
                < line_priority(line)
            {
                best_ip = Some(line);
            }
        }
    }
    best_ip
        .map(|line| (line, "medium"))
        .unwrap_or(("未识别", "low"))
}

struct RouteSummary {
    line: String,
    confidence: String,
    asns: Vec<u32>,
    hops: Vec<String>,
    report: String,
}

fn parse_trace_hops(text: &str) -> (Vec<String>, Vec<String>) {
    let mut hops = Vec::new();
    let mut hop_ips = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let Some((prefix, rest)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let prefix = prefix.trim_end_matches([':', '?']);
        if !prefix.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }
        let hop: usize = prefix.parse().unwrap_or(0);
        if hop == 0 {
            continue;
        }
        let ips: Vec<String> = rest
            .split_whitespace()
            .filter_map(|token| {
                token.parse::<std::net::IpAddr>().ok().or_else(|| {
                    token
                        .trim_matches(|ch: char| "()[]<>,;".contains(ch))
                        .parse()
                        .ok()
                })
            })
            .map(|ip| ip.to_string())
            .collect();
        if ips.is_empty() {
            hops.push(format!("{hop}: *"));
            continue;
        }
        hop_ips.extend(ips.iter().cloned());
        let asns = extract_asns(rest);
        let asn_text = if asns.is_empty() {
            String::new()
        } else {
            format!(
                " [{}]",
                asns.iter()
                    .map(|asn| format!("AS{asn}"))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        hops.push(format!("{hop}: {}{asn_text}", ips[0]));
    }
    (hops, hop_ips)
}

fn summarize_traceroute_with_asns(
    text: &str,
    target_label: &str,
    target_ip: &str,
    resolved_asns: &[u32],
) -> RouteSummary {
    let (hops, hop_ips) = parse_trace_hops(text);
    let mut asns = extract_asns(text);
    for asn in resolved_asns {
        if !asns.contains(asn) {
            asns.push(*asn);
        }
    }
    let (line, confidence) = route_line(&asns, &hop_ips, text);
    let hops_text = if hops.is_empty() {
        "无回显".to_string()
    } else {
        hops.join(" | ")
    };
    let asn_text = if asns.is_empty() {
        "未获得 ASN".to_string()
    } else {
        asns.iter()
            .map(|asn| format!("AS{asn}"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let diagnostics = if hops.is_empty() {
        text.lines()
            .filter(|raw| {
                let line = raw.trim().to_ascii_lowercase();
                line.contains("probe_exit=")
                    || line.contains("probe_skip=")
                    || line.contains("permission")
                    || line.contains("operation not permitted")
                    || line.contains("usage:")
                    || line.contains("error")
            })
            .take(12)
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(" | ")
    } else {
        String::new()
    };
    let report = if diagnostics.is_empty() {
        format!(
            "{target_label}({target_ip}): 线路 {line}（识别置信度 {confidence}；观测 {asn_text}）\n  {hops_text}"
        )
    } else {
        format!(
            "{target_label}({target_ip}): 线路 {line}（识别置信度 {confidence}；观测 {asn_text}）\n  {hops_text}\n  诊断：{diagnostics}"
        )
    };
    RouteSummary {
        line: line.to_string(),
        confidence: confidence.to_string(),
        asns,
        hops,
        report,
    }
}

#[cfg(test)]
fn summarize_traceroute(text: &str, target_label: &str, target_ip: &str) -> RouteSummary {
    summarize_traceroute_with_asns(text, target_label, target_ip, &[])
}

fn backroute_script_command(target_ip: &str) -> Command {
    // `sh -s <name> <arg>` assigns <name> to $1, so passing the target as an
    // operand made the script receive the script name instead of the IP and
    // silently answer "unsupported backroute destination" for every run.
    // The fixed target is therefore injected through the environment; PATH is
    // reset so no caller environment can influence the probe.
    let mut command = Command::new("/bin/sh");
    command
        .arg("-s")
        .env_clear()
        .env("PATH", SYSTEM_TASK_PATH)
        .env("NIE_SLA_BACKROUTE_TARGET", target_ip)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// Keep at most `limit` bytes but consume the whole pipe: a capped read that
/// stops early would leave the child blocked on a full pipe while we wait
/// forever for it to exit.
fn read_capped_and_drain(pipe: impl Read, limit: u64) -> Vec<u8> {
    let mut reader = pipe.take(limit);
    let mut kept = Vec::new();
    let _ = reader.read_to_end(&mut kept);
    let mut inner = reader.into_inner();
    let mut sink = [0u8; 8192];
    loop {
        match inner.read(&mut sink) {
            Ok(0) | Err(_) => break,
            Ok(_) => continue,
        }
    }
    kept
}

fn run_backroute_script(target_ip: &str) -> Result<String> {
    const BACKROUTE_OUTPUT_MAX_BYTES: u64 = 1024 * 1024;
    let mut child = backroute_script_command(target_ip)
        .spawn()
        .context("启动固定回程检测脚本")?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("无法打开回程检测脚本 stdin"))?;
    stdin.write_all(BACKROUTE_SCRIPT.as_bytes())?;
    drop(stdin);
    // Bounded reads: wait_with_output() would buffer an unbounded amount of
    // script output in memory (this is the only root-run task with no 1 MiB
    // cap elsewhere).
    let stdout = child
        .stdout
        .take()
        .map(|pipe| read_capped_and_drain(pipe, BACKROUTE_OUTPUT_MAX_BYTES))
        .unwrap_or_default();
    let stderr = child
        .stderr
        .take()
        .map(|pipe| read_capped_and_drain(pipe, BACKROUTE_OUTPUT_MAX_BYTES))
        .unwrap_or_default();
    let status = child.wait().context("等待固定回程检测脚本")?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&stdout),
        String::from_utf8_lossy(&stderr)
    );
    if !status.success() {
        return Err(anyhow!(
            "回程检测脚本执行失败（exit {}）：{}",
            status
                .code()
                .map(|code| code.to_string())
                .unwrap_or_else(|| "signal".to_string()),
            text.trim().chars().take(240).collect::<String>()
        ));
    }
    Ok(text)
}

fn resolve_asns_for_text(
    resolver: &mut AsnResolver,
    text: &str,
    resolved: &mut Vec<u32>,
    budget: Duration,
) {
    let (_, hop_ips) = parse_trace_hops(text);
    let deadline = Instant::now() + budget;
    for hop in hop_ips.iter().take(24) {
        if Instant::now() >= deadline {
            break;
        }
        if let Some(asn) = resolver.resolve(hop) {
            if !resolved.contains(&asn) {
                resolved.push(asn);
            }
        }
    }
}

fn run_backroute(
    timeout_sec: Option<u64>,
    cancellation: Option<&TaskCancellation>,
) -> Result<TaskOutput> {
    if !cfg!(target_os = "linux") {
        return Err(anyhow!("回程检测目前仅支持 Linux"));
    }
    // Mirror the nodequality / ip_unlock privilege gate: every fixed task is
    // privileged work and rootless installs must refuse it as well.
    ensure_privileged_fixed_task_context()?;
    let total_deadline =
        std::time::Instant::now() + Duration::from_secs(backroute_timeout_sec(timeout_sec));
    let mut asn_resolver = AsnResolver::new();
    let mut routes = Vec::new();
    let mut reports = Vec::new();
    for (key, ip, label) in BACKROUTE_TARGETS {
        if Instant::now() >= total_deadline {
            return Err(anyhow!("回程检测总超时，已跳过剩余方向"));
        }
        if let Some(cancellation) = cancellation {
            if cancellation.is_cancelled() {
                return Err(anyhow!("回程检测已被取消"));
            }
        }
        let mut text =
            run_backroute_script(ip).with_context(|| format!("运行固定回程检测脚本 {ip}"))?;
        // Authoritative ASN data beats the small IP-prefix table: dedicated
        // lines (9929/10099/CMIN2…) are otherwise reported as 4837/CMI/163.
        let mut resolved_asns = Vec::new();
        resolve_asns_for_text(
            &mut asn_resolver,
            &text,
            &mut resolved_asns,
            Duration::from_secs(10),
        );
        let mut summary = summarize_traceroute_with_asns(&text, label, ip, &resolved_asns);
        if summary.line == "未识别" {
            if let Some((_, fallbacks)) = BACKROUTE_FALLBACKS.iter().find(|(name, _)| *name == key)
            {
                for fallback in fallbacks.iter() {
                    if Instant::now() >= total_deadline {
                        break;
                    }
                    if let Some(cancellation) = cancellation {
                        if cancellation.is_cancelled() {
                            return Err(anyhow!("回程检测已被取消"));
                        }
                    }
                    let extra = match run_backroute_script(fallback) {
                        Ok(extra) => extra,
                        Err(error) => {
                            eprintln!("backroute fallback {fallback} unavailable: {error:#}");
                            continue;
                        }
                    };
                    text = format!("{text}\n=== fallback {fallback} ===\n{extra}");
                    resolve_asns_for_text(
                        &mut asn_resolver,
                        &extra,
                        &mut resolved_asns,
                        Duration::from_secs(10),
                    );
                    summary = summarize_traceroute_with_asns(&text, label, ip, &resolved_asns);
                    if summary.line != "未识别" {
                        break;
                    }
                }
            }
        }
        let RouteSummary {
            line,
            confidence,
            asns,
            hops,
            report,
        } = summary;
        routes.push(json!({
            "carrier": label,
            "target": ip,
            "line": line,
            "confidence": confidence,
            "asns": asns,
            "hops": hops,
        }));
        reports.push(report);
    }
    let report = reports.join("\n\n");
    Ok(TaskOutput {
        result: json!({ "routes": routes, "report": report }),
        excerpt: output_excerpt(&report),
    })
}

fn run_ip_unlock(
    cfg: &Config,
    http: &HttpClient,
    timeout_sec: Option<u64>,
    cancellation: Option<&TaskCancellation>,
) -> Result<TaskOutput> {
    let output = run_fixed_remote_script(
        cfg,
        http,
        Some(
            timeout_sec
                .unwrap_or(IP_UNLOCK_TIMEOUT_SEC)
                .min(IP_UNLOCK_TIMEOUT_SEC),
        ),
        "https://IP.Check.Place",
        &IP_UNLOCK_ARGS,
        None,
        &[],
        cancellation,
    )?;
    if let Some(result) = parse_ip_unlock_task_output(&output.text) {
        return Ok(result);
    }
    ensure_script_success(&output)?;
    Err(anyhow!("IP unlock check produced no IPv4 unlock rows"))
}

fn parse_ip_unlock_task_output(output: &str) -> Option<TaskOutput> {
    let clean = strip_ansi_codes(output);
    let services = parse_unlock_json(&clean).unwrap_or_else(|| parse_unlock_services(&clean));
    if services.is_empty() {
        return None;
    }
    Some(TaskOutput {
        result: json!({ "services": services, "report": ip_unlock_report_text(output) }),
        excerpt: output_excerpt(&unlock_section(&clean)),
    })
}

struct FixedScriptOutput {
    text: String,
    status: std::process::ExitStatus,
    nodequality: Option<NodeQualityArtifacts>,
}

fn ensure_script_success(output: &FixedScriptOutput) -> Result<()> {
    if output.status.success() {
        return Ok(());
    }
    Err(anyhow!(
        "fixed Beta task exited with {}; {}",
        output.status,
        output_excerpt(&strip_ansi_codes(&output.text))
    ))
}

fn parse_unlock_json(output: &str) -> Option<Vec<Value>> {
    json_object_starts(output)
        .take(MAX_JSON_PARSE_ATTEMPTS)
        .find_map(|(start, _)| {
            let value = serde_json::Deserializer::from_str(&output[start..])
                .into_iter::<Value>()
                .next()?
                .ok()?;
            unlock_services_from_json(&value)
        })
}

// Stray braces (progress bars, Minerva noise, shell fragments) used to consume
// the capped JSON parse budget before the real payload was reached. Only
// braces that can actually start an object (optionally whitespace, then a
// quoted key) are worth a parse attempt; the pre-filter itself is a cheap
// linear scan over the already size-capped task output.
fn json_object_starts(output: &str) -> impl Iterator<Item = (usize, &str)> + '_ {
    output
        .match_indices('{')
        .filter(|(start, _)| output[*start + 1..].trim_start().starts_with('"'))
}

fn unlock_services_from_json(value: &Value) -> Option<Vec<Value>> {
    let media = value.get("Media")?.as_object()?;
    let keys = [
        ("tiktok", "TikTok", "TikTok"),
        ("disney_plus", "Disney+", "DisneyPlus"),
        ("netflix", "Netflix", "Netflix"),
        ("youtube", "Youtube", "Youtube"),
        ("amazon_pv", "AmazonPV", "AmazonPrimeVideo"),
        ("reddit", "Reddit", "Reddit"),
        ("chatgpt", "ChatGPT", "ChatGPT"),
    ];
    let services = keys
        .iter()
        .filter_map(|(id, name, key)| {
            let item = media.get(*key)?.as_object()?;
            let status = json_text(item.get("Status"));
            let region = json_text(item.get("Region"));
            let method = json_text(item.get("Type"));
            (!status.is_empty() || !region.is_empty() || !method.is_empty()).then(|| {
                json!({ "id": id, "name": name, "status": status, "region": region, "method": method })
            })
        })
        .collect::<Vec<_>>();
    (!services.is_empty()).then_some(services)
}

fn json_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().chars().take(80).collect(),
        Some(Value::Object(map)) => {
            // Structured fields occasionally nest the scalar, e.g.
            // {"dataType":"...","value":"US"}; never emit raw JSON here.
            for key in ["value", "Value", "text", "Text", "name", "Name"] {
                if let Some(inner) = map.get(key) {
                    let text = match inner {
                        Value::String(text) => text.trim().to_string(),
                        other if !other.is_null() => other.to_string(),
                        _ => String::new(),
                    };
                    if !text.is_empty() {
                        return text.chars().take(80).collect();
                    }
                }
            }
            String::new()
        }
        Some(value) if !value.is_null() => value.to_string().chars().take(80).collect(),
        _ => String::new(),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_fixed_remote_script(
    cfg: &Config,
    http: &HttpClient,
    timeout_sec: Option<u64>,
    url: &str,
    args: &[&str],
    stdin: Option<&[u8]>,
    envs: &[(&str, &str)],
    cancellation: Option<&TaskCancellation>,
) -> Result<FixedScriptOutput> {
    if !matches!(
        url,
        "https://run.NodeQuality.com" | "https://IP.Check.Place"
    ) {
        return Err(anyhow!("unsupported fixed task source"));
    }

    ensure_privileged_fixed_task_context()?;
    let task_dir = secure_task_directory(cfg)?.join(format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    fs::create_dir(&task_dir).context("create isolated fixed task directory")?;
    set_private_directory_permissions(&task_dir)?;
    let _cleanup = TaskDirectoryCleanup(task_dir.clone());
    let script_path = task_dir.join("task.sh");
    let agent_executable =
        env::current_exe().context("locate Agent DNS compatibility executable")?;
    let mirrored_url = fixed_script_asset_url(&cfg.api, url)?;
    let mut script = http.get_public_bytes_limited(&mirrored_url, 2 * 1024 * 1024)?;
    if script.is_empty() {
        return Err(anyhow!("fixed Beta task download is empty"));
    }
    let expected_script_sha256 = fixed_script_sha256(url)?;
    let actual_script_sha256 = sha256_hex(&script);
    if actual_script_sha256 != expected_script_sha256 {
        return Err(anyhow!(
            "fixed task source changed; refusing unreviewed script {}",
            url
        ));
    }
    let nodequality_result_dir = if url == "https://run.NodeQuality.com" {
        let path = task_dir.join("nodequality-result");
        fs::create_dir(&path).context("create NodeQuality result directory")?;
        set_private_directory_permissions(&path)?;
        script = inject_nodequality_capture(&script)?;
        Some(path)
    } else {
        None
    };
    let mut script_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&script_path)
        .context("create fixed Beta task file")?;
    set_private_file_permissions(&script_path)?;
    script_file
        .write_all(&script)
        .context("write fixed Beta task file")?;
    drop(script_file);
    let task_path = prepare_fixed_task_path(&task_dir, url, SYSTEM_TASK_PATH, http, &cfg.api)?;
    reject_task_symlinks(&task_dir)?;

    let mut command = fixed_task_command(timeout_sec);
    command
        .arg(&script_path)
        .args(args)
        .current_dir(&task_dir)
        .env_clear()
        .env("PATH", task_path)
        .env("HOME", &task_dir)
        .env("LANG", "C.UTF-8")
        .env("NIE_SLA_DNS_COMPAT_EXECUTABLE", agent_executable)
        .envs(envs.iter().copied())
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = &nodequality_result_dir {
        command.env("NIE_SLA_NQ_RESULTS_DIR", path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().context("failed to start fixed Beta task")?;
    if let (Some(input), Some(mut handle)) = (stdin, child.stdin.take()) {
        handle
            .write_all(input)
            .context("failed to send fixed task input")?;
    }
    let stdout = child.stdout.take().context("capture fixed task stdout")?;
    let stderr = child.stderr.take().context("capture fixed task stderr")?;
    let (status, bytes) =
        collect_task_output(&mut child, stdout, stderr, timeout_sec, cancellation)?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    let disk_artifacts = nodequality_result_dir
        .as_deref()
        .map(read_nodequality_artifacts)
        .transpose()?;
    let nodequality = merge_nodequality_artifacts(
        parse_nodequality_artifacts_from_output(&text),
        disk_artifacts,
    );
    Ok(FixedScriptOutput {
        text,
        status,
        nodequality,
    })
}

fn fixed_script_sha256(url: &str) -> Result<&'static str> {
    match url {
        "https://run.NodeQuality.com" => Ok(NODEQUALITY_SCRIPT_SHA256),
        "https://IP.Check.Place" => Ok(IP_UNLOCK_SCRIPT_SHA256),
        _ => Err(anyhow!("unsupported fixed task source")),
    }
}

fn fixed_script_asset_url(api_base: &str, url: &str) -> Result<String> {
    let asset = match url {
        "https://run.NodeQuality.com" => "nodequality.sh",
        "https://IP.Check.Place" => "ip-check.sh",
        _ => return Err(anyhow!("unsupported fixed task source")),
    };
    Ok(format!(
        "{}/vendor/tasks/{}",
        api_base.trim_end_matches('/'),
        asset
    ))
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(target_os = "linux")]
fn rootless_mode_requested() -> bool {
    ["NIE_SLA_ROOTLESS", "NSTATUS_ROOTLESS"].iter().any(|key| {
        std::env::var(key)
            .map(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes"
                )
            })
            .unwrap_or(false)
    })
}

#[cfg(target_os = "linux")]
fn ensure_privileged_fixed_task_context() -> Result<()> {
    // A rootless install must never run privileged fixed tasks, even when the
    // process happens to run as root (forced install): the user opted out of
    // the privileged manager, and the Worker treats these nodes as
    // telemetry-only.
    if rootless_mode_requested() {
        return Err(anyhow!(
            "rootless installs cannot run fixed tasks; reinstall the full Agent to use NodeQuality, IP unlock or backroute"
        ));
    }
    // Require both real and effective UID to be 0: a setuid bit (for example
    // added by mistake) would otherwise let an unprivileged user run fixed
    // tasks with euid 0.
    if unsafe { libc::getuid() } != 0 || unsafe { libc::geteuid() } != 0 {
        return Err(anyhow!(
            "NodeQuality and IP unlock tasks require the privileged Agent manager"
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn ensure_privileged_fixed_task_context() -> Result<()> {
    Err(anyhow!("fixed Beta tasks currently require Linux"))
}

fn fixed_task_command(timeout_sec: Option<u64>) -> Command {
    if let Some(secs) = timeout_sec {
        let mut command = Command::new("timeout");
        command
            .args(["-k", "5s"])
            .arg(format!("{}s", secs))
            .arg("bash");
        command
    } else {
        Command::new("bash")
    }
}

fn reject_task_symlinks(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).context("inspect task sandbox path")?;
    if metadata.file_type().is_symlink() {
        return Err(anyhow!("task sandbox must not contain symbolic links"));
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path).context("inspect task sandbox directory")? {
            reject_task_symlinks(&entry?.path())?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn terminate_task_process_group(child: &mut Child) -> Option<ExitStatus> {
    let pid = child.id() as i32;
    if pid <= 1 {
        return None;
    }
    unsafe {
        libc::killpg(pid, libc::SIGTERM);
    }
    for _ in 0..25 {
        if let Some(status) = child.try_wait().ok().flatten() {
            return Some(status);
        }
        thread::sleep(Duration::from_millis(200));
    }
    unsafe {
        libc::killpg(pid, libc::SIGKILL);
    }
    child.wait().ok()
}

#[cfg(unix)]
fn collect_task_output(
    child: &mut Child,
    stdout: ChildStdout,
    stderr: ChildStderr,
    timeout_sec: Option<u64>,
    cancellation: Option<&TaskCancellation>,
) -> Result<(ExitStatus, Vec<u8>)> {
    let stop = Arc::new(AtomicBool::new(false));
    let hard_deadline =
        timeout_sec.map(|sec| Instant::now() + Duration::from_secs(sec.saturating_add(5)));
    let stdout_stop = Arc::clone(&stop);
    let stderr_stop = Arc::clone(&stop);
    let stdout_reader = thread::spawn(move || {
        read_pipe_tail_bounded(stdout, MAX_OUTPUT_BYTES / 2, stdout_stop, hard_deadline)
    });
    let stderr_reader = thread::spawn(move || {
        read_pipe_tail_bounded(stderr, MAX_OUTPUT_BYTES / 2, stderr_stop, hard_deadline)
    });
    let mut last_cancel_check = Instant::now() - Duration::from_secs(10);
    let mut cancel_check_interval = Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().context("failed to poll fixed Beta task")? {
            break status;
        }
        let now = Instant::now();
        if hard_deadline.is_some_and(|deadline| now >= deadline) {
            if let Some(status) = terminate_task_process_group(child) {
                break status;
            }
            break child
                .wait()
                .context("failed to wait for timed-out fixed Beta task")?;
        }
        if now.duration_since(last_cancel_check) >= cancel_check_interval {
            last_cancel_check = now;
            cancel_check_interval = (cancel_check_interval * 2).min(Duration::from_secs(10));
            if let Some(cancellation) = cancellation {
                if cancellation.is_cancelled() {
                    if let Some(status) = terminate_task_process_group(child) {
                        break status;
                    }
                    break child
                        .wait()
                        .context("failed to wait for cancelled fixed Beta task")?;
                }
            }
        }
        thread::sleep(Duration::from_millis(200));
    };
    stop.store(true, Ordering::Release);
    let mut bytes = stdout_reader.join().unwrap_or_default();
    bytes.push(b'\n');
    bytes.extend(stderr_reader.join().unwrap_or_default());
    Ok((status, bytes))
}

#[cfg(not(unix))]
fn collect_task_output(
    child: &mut Child,
    stdout: ChildStdout,
    stderr: ChildStderr,
    _timeout_sec: Option<u64>,
    _cancellation: Option<&TaskCancellation>,
) -> Result<(ExitStatus, Vec<u8>)> {
    let stdout_reader = thread::spawn(move || read_tail_capped(stdout, MAX_OUTPUT_BYTES / 2));
    let stderr_reader = thread::spawn(move || read_tail_capped(stderr, MAX_OUTPUT_BYTES / 2));
    let status = child.wait().context("failed to wait for fixed Beta task")?;
    let mut bytes = stdout_reader.join().unwrap_or_default();
    bytes.push(b'\n');
    bytes.extend(stderr_reader.join().unwrap_or_default());
    Ok((status, bytes))
}

fn inject_nodequality_capture(script: &[u8]) -> Result<Vec<u8>> {
    let source = String::from_utf8(script.to_vec()).context("NodeQuality script is not UTF-8")?;
    let marker = "    upload_result\n";
    let capture = concat!(
        "    if [[ -n \"${NIE_SLA_NQ_RESULTS_DIR:-}\" ]]; then\n",
        "        cp \"$result_directory\"/header_info.log \"$NIE_SLA_NQ_RESULTS_DIR\"/ 2>/dev/null || true\n",
        "        cp \"$result_directory\"/hardware_quality.log \"$NIE_SLA_NQ_RESULTS_DIR\"/ 2>/dev/null || true\n",
        "        cp \"$result_directory\"/ip_quality.log \"$NIE_SLA_NQ_RESULTS_DIR\"/ 2>/dev/null || true\n",
        "        cp \"$result_directory\"/net_quality.log \"$NIE_SLA_NQ_RESULTS_DIR\"/ 2>/dev/null || true\n",
        "        cp \"$result_directory\"/backroute_trace.log \"$NIE_SLA_NQ_RESULTS_DIR\"/ 2>/dev/null || true\n",
        "        printf '\\n__NIE_SLA_NQ_ARTIFACTS_V1_BEGIN__\\n'\n",
        "        printf 'header:'; [[ -f \"$result_directory\"/header_info.log ]] && head -c 24576 \"$result_directory\"/header_info.log | base64 | tr -d '\\r\\n'; printf '\\n'\n",
        "        printf 'hardware:'; [[ -f \"$result_directory\"/hardware_quality.log ]] && head -c 24576 \"$result_directory\"/hardware_quality.log | base64 | tr -d '\\r\\n'; printf '\\n'\n",
        "        printf 'ip:'; [[ -f \"$result_directory\"/ip_quality.log ]] && head -c 24576 \"$result_directory\"/ip_quality.log | base64 | tr -d '\\r\\n'; printf '\\n'\n",
        "        printf 'network:'; [[ -f \"$result_directory\"/net_quality.log ]] && head -c 24576 \"$result_directory\"/net_quality.log | base64 | tr -d '\\r\\n'; printf '\\n'\n",
        "        printf 'route:'; [[ -f \"$result_directory\"/backroute_trace.log ]] && head -c 24576 \"$result_directory\"/backroute_trace.log | base64 | tr -d '\\r\\n'; printf '\\n'\n",
        "        printf '__NIE_SLA_NQ_ARTIFACTS_V1_END__\\n'\n",
        "    fi\n",
        "    upload_result\n",
    );
    if !source.contains(marker) {
        return Err(anyhow!(
            "NodeQuality script no longer exposes the expected upload step"
        ));
    }
    Ok(source.replacen(marker, capture, 1).into_bytes())
}

fn merge_nodequality_artifacts(
    primary: Option<NodeQualityArtifacts>,
    fallback: Option<NodeQualityArtifacts>,
) -> Option<NodeQualityArtifacts> {
    match (primary, fallback) {
        (Some(mut primary), Some(fallback)) => {
            for (field, fallback_value) in [
                (&mut primary.header, fallback.header),
                (&mut primary.hardware, fallback.hardware),
                (&mut primary.ip, fallback.ip),
                (&mut primary.network, fallback.network),
                (&mut primary.route, fallback.route),
            ] {
                if field.is_empty() {
                    *field = fallback_value;
                }
            }
            Some(primary)
        }
        (Some(primary), None) => Some(primary),
        (None, fallback) => fallback,
    }
}

fn parse_nodequality_artifacts_from_output(output: &str) -> Option<NodeQualityArtifacts> {
    let begin = output.rfind(NODEQUALITY_CAPTURE_BEGIN)? + NODEQUALITY_CAPTURE_BEGIN.len();
    let remaining = output.get(begin..)?;
    let end = remaining.find(NODEQUALITY_CAPTURE_END)?;
    let block = remaining.get(..end)?;
    if block.len() > MAX_NODEQUALITY_CAPTURE_CHARS {
        return None;
    }
    Some(NodeQualityArtifacts {
        header: decode_nodequality_capture_field(block, "header"),
        hardware: decode_nodequality_capture_field(block, "hardware"),
        ip: decode_nodequality_capture_field(block, "ip"),
        network: decode_nodequality_capture_field(block, "network"),
        route: decode_nodequality_capture_field(block, "route"),
    })
}

fn decode_nodequality_capture_field(block: &str, name: &str) -> String {
    let prefix = format!("{name}:");
    let max_encoded_len = MAX_NODEQUALITY_ARTIFACT_BYTES.div_ceil(3) * 4;
    let Some(encoded) = block
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .filter(|value| value.len() <= max_encoded_len)
    else {
        return String::new();
    };
    let Ok(decoded) = BASE64_STANDARD.decode(encoded) else {
        return String::new();
    };
    if decoded.len() > MAX_NODEQUALITY_ARTIFACT_BYTES {
        return String::new();
    }
    String::from_utf8_lossy(&decoded).trim().to_string()
}

fn read_nodequality_artifacts(path: &Path) -> Result<NodeQualityArtifacts> {
    Ok(NodeQualityArtifacts {
        header: read_text_file_capped(&path.join("header_info.log"))?,
        hardware: read_text_file_capped(&path.join("hardware_quality.log"))?,
        ip: read_text_file_capped(&path.join("ip_quality.log"))?,
        network: read_text_file_capped(&path.join("net_quality.log"))?,
        route: read_text_file_capped(&path.join("backroute_trace.log"))?,
    })
}

fn read_text_file_capped(path: &Path) -> Result<String> {
    if !path.exists() {
        return Ok(String::new());
    }
    let file = fs::File::open(path)
        .with_context(|| format!("open NodeQuality artifact {}", path.display()))?;
    let mut bytes = Vec::new();
    file.take(MAX_NODEQUALITY_ARTIFACT_BYTES as u64)
        .read_to_end(&mut bytes)
        .with_context(|| format!("read NodeQuality artifact {}", path.display()))?;
    Ok(String::from_utf8_lossy(&bytes).trim().to_string())
}

fn nodequality_report(report_url: &str, artifacts: Option<&NodeQualityArtifacts>) -> Value {
    let Some(artifacts) = artifacts else {
        return Value::Null;
    };
    let basic = [artifacts.header.trim(), artifacts.hardware.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut tabs = Vec::new();
    for (id, title, content) in [
        ("basic", "基本信息", basic.as_str()),
        ("ip", "IP质量", artifacts.ip.as_str()),
        ("network", "网络质量", artifacts.network.as_str()),
        ("route", "回程路由", artifacts.route.as_str()),
    ] {
        if !content.trim().is_empty() {
            tabs.push(json!({ "id": id, "title": title, "kind": "ansi", "content": content }));
        }
    }
    if tabs.is_empty() {
        Value::Null
    } else {
        json!({ "version": 1, "source": "agent", "link": report_url, "tabs": tabs })
    }
}

fn prepare_fixed_task_path(
    task_dir: &Path,
    url: &str,
    system_path: &str,
    http: &HttpClient,
    api_base: &str,
) -> Result<OsString> {
    if url != "https://IP.Check.Place" {
        return Ok(OsString::from(system_path));
    }
    let needs_dig = !task_command_exists(system_path, "dig");
    let needs_nslookup = !task_command_exists(system_path, "nslookup");
    let needs_jq = !task_command_exists(system_path, "jq");
    if !needs_dig && !needs_nslookup && !needs_jq {
        return Ok(OsString::from(system_path));
    }

    let bin_dir = task_dir.join("bin");
    fs::create_dir(&bin_dir).context("create fixed task compatibility directory")?;
    set_private_directory_permissions(&bin_dir)?;
    if needs_dig {
        write_private_executable(
            &bin_dir.join("dig"),
            OPTIONAL_DIG_HELPER,
            "optional DNS compatibility helper",
        )?;
    }
    if needs_nslookup {
        write_private_executable(
            &bin_dir.join("nslookup"),
            OPTIONAL_NSLOOKUP_HELPER,
            "optional DNS compatibility helper",
        )?;
    }
    if needs_jq {
        install_pinned_task_jq(http, &bin_dir, api_base)?;
    }

    let mut path = bin_dir.into_os_string();
    path.push(":");
    path.push(system_path);
    Ok(path)
}

fn install_pinned_task_jq(http: &HttpClient, bin_dir: &Path, api_base: &str) -> Result<()> {
    let asset = jq_asset_for_current_target()
        .ok_or_else(|| anyhow!("IP unlock compatibility does not support this CPU architecture"))?;
    let mut failures = Vec::new();
    for url in jq_download_urls(api_base, asset) {
        match http.get_public_bytes_limited(&url, MAX_JQ_BYTES) {
            Ok(bytes) => {
                let actual = format!("{:x}", Sha256::digest(&bytes));
                if actual == asset.sha256 {
                    return write_private_executable(
                        &bin_dir.join("jq"),
                        &bytes,
                        "pinned jq compatibility asset",
                    );
                }
                failures.push(format!("{} returned SHA-256 {}", url, actual));
            }
            Err(error) => failures.push(format!("{}: {:#}", url, error)),
        }
    }
    Err(anyhow!(
        "download pinned jq compatibility asset {} failed: {}",
        asset.name,
        failures.join("; ")
    ))
}

fn jq_download_urls(api_base: &str, asset: JqAsset) -> [String; 2] {
    [
        format!("{}/bin/{}", api_base.trim_end_matches('/'), asset.name),
        format!("{}/{}", JQ_RELEASE_BASE, asset.name),
    ]
}

fn jq_asset_for_current_target() -> Option<JqAsset> {
    let abi = if cfg!(target_abi = "eabihf") {
        "eabihf"
    } else {
        ""
    };
    jq_asset_for(std::env::consts::ARCH, abi)
}

fn jq_asset_for(arch: &str, abi: &str) -> Option<JqAsset> {
    match (arch, abi) {
        ("x86_64", _) => Some(JqAsset {
            name: "jq-linux-amd64",
            sha256: "020468de7539ce70ef1bceaf7cde2e8c4f2ca6c3afb84642aabc5c97d9fc2a0d",
        }),
        ("aarch64", _) => Some(JqAsset {
            name: "jq-linux-arm64",
            sha256: "6bc62f25981328edd3cfcfe6fe51b073f2d7e7710d7ef7fcdac28d4e384fc3d4",
        }),
        ("x86", _) => Some(JqAsset {
            name: "jq-linux-i386",
            sha256: "ee8489cb8acfddf2e6d2ab4308877b5cbb6ec6b55beedb7c6d5a4fafb2879c86",
        }),
        ("arm", "eabihf") => Some(JqAsset {
            name: "jq-linux-armhf",
            sha256: "ac304e50cf7cd24933d83dc7d0e4f79892a71a92fb02336d4ecaffa8933760bd",
        }),
        ("arm", _) => Some(JqAsset {
            name: "jq-linux-armel",
            sha256: "b98e283ff26cd7478f6fb18cc081ca0e0cb2e9980300f0bfc8bb26854d347eb2",
        }),
        _ => None,
    }
}

fn write_private_executable(path: &Path, contents: &[u8], label: &str) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("create {}", label))?;
    file.write_all(contents)
        .with_context(|| format!("write {}", label))?;
    drop(file);
    set_private_executable_permissions(path)
}

#[cfg(unix)]
fn task_command_exists(system_path: &str, name: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;

    system_path.split(':').any(|directory| {
        let Ok(metadata) = fs::metadata(Path::new(directory).join(name)) else {
            return false;
        };
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    })
}

#[cfg(not(unix))]
fn task_command_exists(_system_path: &str, _name: &str) -> bool {
    false
}

struct TaskDirectoryCleanup(PathBuf);

impl Drop for TaskDirectoryCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
fn set_private_file_permissions(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(unix)]
fn set_private_directory_permissions(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(unix)]
fn set_private_executable_permissions(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_private_file_permissions(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(not(unix))]
fn set_private_directory_permissions(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(not(unix))]
fn set_private_executable_permissions(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(target_os = "linux")]
fn secure_task_directory(cfg: &Config) -> Result<PathBuf> {
    use std::os::unix::fs::MetadataExt;

    let uid = fs::metadata("/proc/self")
        .context("inspect fixed task process identity")?
        .uid();
    let path = task_runtime_directory(&cfg.queue_file, uid);
    prepare_secure_task_directory(&path, uid)?;
    Ok(path)
}

#[cfg(any(target_os = "linux", all(test, unix)))]
fn prepare_secure_task_directory(path: &Path, uid: u32) -> Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    fs::create_dir_all(path).context("create fixed task runtime directory")?;
    let metadata = fs::symlink_metadata(path).context("inspect fixed task runtime directory")?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != uid
        || metadata.mode() & 0o022 != 0
    {
        return Err(anyhow!(
            "fixed task runtime directory is not owned by the Agent process and private"
        ));
    }

    fs::set_permissions(path, fs::Permissions::from_mode(0o711))?;
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn secure_task_directory(_cfg: &Config) -> Result<PathBuf> {
    Err(anyhow!("fixed Beta tasks currently require Linux"))
}

#[cfg(any(target_os = "linux", test))]
fn task_runtime_directory(queue_file: &Path, uid: u32) -> PathBuf {
    if uid == 0 {
        return PathBuf::from("/var/lib/nie-sla-agent-manager/tasks");
    }
    queue_file
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/var/lib/nie-sla-agent"))
        .join("tasks")
}

#[cfg(any(test, not(unix)))]
fn read_tail_capped<R: Read>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut kept = Vec::with_capacity(limit.min(64 * 1024));
    let mut buffer = [0u8; 8192];
    while let Ok(count) = reader.read(&mut buffer) {
        if count == 0 {
            break;
        }
        if count >= limit {
            kept.clear();
            kept.extend_from_slice(&buffer[count - limit..count]);
            continue;
        }
        let overflow = kept.len().saturating_add(count).saturating_sub(limit);
        if overflow > 0 {
            kept.drain(..overflow);
        }
        kept.extend_from_slice(&buffer[..count]);
    }
    kept
}

#[cfg(unix)]
fn read_pipe_tail_bounded<R>(
    mut reader: R,
    limit: usize,
    stop: Arc<AtomicBool>,
    hard_deadline: Option<Instant>,
) -> Vec<u8>
where
    R: Read + std::os::fd::AsRawFd,
{
    use std::io::ErrorKind;
    let fd = reader.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Vec::new();
    }

    let mut kept = Vec::with_capacity(limit.min(64 * 1024));
    let mut buffer = [0u8; 8192];
    let mut stop_deadline = None;
    loop {
        let now = Instant::now();
        if stop.load(Ordering::Acquire) && stop_deadline.is_none() {
            stop_deadline = Some(now + Duration::from_millis(100));
        }
        if hard_deadline.is_some_and(|deadline| now >= deadline)
            || stop_deadline.is_some_and(|deadline| now >= deadline)
        {
            break;
        }
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => append_tail(&mut kept, &buffer[..count], limit),
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                let mut poll_fd = libc::pollfd {
                    fd,
                    events: libc::POLLIN | libc::POLLHUP,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&mut poll_fd, 1, 25);
                }
            }
            Err(_) => break,
        }
    }
    kept
}

fn append_tail(kept: &mut Vec<u8>, bytes: &[u8], limit: usize) {
    if bytes.len() >= limit {
        kept.clear();
        kept.extend_from_slice(&bytes[bytes.len() - limit..]);
        return;
    }
    let overflow = kept.len().saturating_add(bytes.len()).saturating_sub(limit);
    if overflow > 0 {
        kept.drain(..overflow);
    }
    kept.extend_from_slice(bytes);
}

fn extract_report_url(output: &str) -> Option<String> {
    let direct = output
        .split_whitespace()
        .filter_map(|part| part.find("https://").map(|index| &part[index..]))
        .map(|part| part.trim_matches(|ch: char| "[](){}<>\"',，。；;：:".contains(ch)))
        .filter_map(normalize_nodequality_report_url)
        .next_back();
    direct.or_else(|| {
        extract_nodequality_token(output).map(|token| format!("https://nodequality.com/r/{token}"))
    })
}

fn normalize_nodequality_report_url(value: &str) -> Option<String> {
    let raw = value.split(['?', '#']).next()?.trim_end_matches('/');
    let lower = raw.to_ascii_lowercase();
    let prefix_len = if lower.starts_with("https://nodequality.com/r/") {
        "https://nodequality.com/r/".len()
    } else if lower.starts_with("https://www.nodequality.com/r/") {
        "https://www.nodequality.com/r/".len()
    } else {
        return None;
    };
    let path = &raw[prefix_len..];
    valid_nodequality_token(path).then(|| format!("https://nodequality.com/r/{path}"))
}

fn extract_nodequality_token(output: &str) -> Option<String> {
    json_object_starts(output)
        .take(MAX_JSON_PARSE_ATTEMPTS)
        .filter_map(|(start, _)| {
            serde_json::Deserializer::from_str(&output[start..])
                .into_iter::<Value>()
                .next()?
                .ok()
        })
        .filter(|value| value.get("success").and_then(Value::as_bool) != Some(false))
        .filter_map(|value| {
            value
                .pointer("/data/token")
                .or_else(|| value.get("token"))
                .and_then(Value::as_str)
                .filter(|token| valid_nodequality_token(token))
                .map(str::to_string)
        })
        .last()
}

fn valid_nodequality_token(value: &str) -> bool {
    (8..=128).contains(&value.len())
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
}

pub(crate) fn parse_unlock_services(output: &str) -> Vec<Value> {
    let clean = strip_ansi_codes(output);
    let lines: Vec<String> = clean
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    let start = lines
        .iter()
        .rposition(|line| line.contains("服务商") && line.contains("TikTok"))
        .or_else(|| {
            lines
                .iter()
                .rposition(|line| line.contains("流媒体") && line.contains("解锁"))
        })
        .unwrap_or(0);
    let section = &lines[start..lines.len().min(start + 14)];
    let providers = section
        .iter()
        .find(|line| line.contains("服务商"))
        .map(|line| unlock_row_values(line))
        .unwrap_or_default();
    let statuses = unlock_section_row(section, "状态");
    let regions = unlock_section_row(section, "地区");
    let methods = unlock_section_row(section, "方式");

    unlock_service_order()
        .iter()
        .enumerate()
        .filter_map(|(default_index, (id, name))| {
            let key = service_key(name);
            let index = providers
                .iter()
                .position(|provider| service_key(provider) == key)
                .unwrap_or(default_index);
            let status = statuses.get(index).cloned().unwrap_or_default();
            let region = regions.get(index).cloned().unwrap_or_default();
            let method = methods.get(index).cloned().unwrap_or_default();
            if status.is_empty() && region.is_empty() && method.is_empty() {
                None
            } else {
                Some(json!({ "id": id, "name": name, "status": status, "region": region, "method": method }))
            }
        })
        .collect()
}

fn unlock_service_order() -> [(&'static str, &'static str); 7] {
    [
        ("tiktok", "TikTok"),
        ("disney_plus", "Disney+"),
        ("netflix", "Netflix"),
        ("youtube", "Youtube"),
        ("amazon_pv", "AmazonPV"),
        ("reddit", "Reddit"),
        ("chatgpt", "ChatGPT"),
    ]
}

fn unlock_section_row(lines: &[String], label: &str) -> Vec<String> {
    lines
        .iter()
        .find(|line| {
            line.starts_with(label)
                || line.contains(&format!("{}:", label))
                || line.contains(&format!("{}：", label))
        })
        .map(|line| unlock_row_values(line))
        .unwrap_or_default()
}

fn unlock_row_values(line: &str) -> Vec<String> {
    let after = line
        .split_once(':')
        .map(|(_, value)| value)
        .or_else(|| line.split_once('：').map(|(_, value)| value))
        .unwrap_or(line);
    after
        .split_whitespace()
        .map(|part| {
            let part = part.trim().trim_matches('\u{feff}');
            // Some IP.Check.Place builds leak raw script fragments such as
            // `{dataType:a.MinervaValueDataType.STRING,` into a value row.
            // Blank the cell instead of keeping the garbage, and keep the
            // slot so the remaining values stay aligned with their services.
            if part.contains('{')
                || part.contains('}')
                || part.contains("dataType")
                || part.contains("Minerva")
            {
                String::new()
            } else {
                part.to_string()
            }
        })
        .collect()
}

fn service_key(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

fn unlock_section(output: &str) -> String {
    let lines: Vec<&str> = output.lines().collect();
    let start = lines
        .iter()
        .rposition(|line| line.contains("服务商") && line.contains("TikTok"))
        .unwrap_or(0);
    lines[start..lines.len().min(start + 14)].join("\n")
}

pub(crate) fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    let mut line_start = 0usize;
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for code in chars.by_ref() {
                if ('@'..='~').contains(&code) {
                    break;
                }
            }
        } else if ch == '\u{1b}' && chars.peek() == Some(&']') {
            // OSC sequence: ESC ] ... (BEL | ESC \)
            chars.next();
            let mut last_was_escape = false;
            for code in chars.by_ref() {
                if code == '\u{7}' || (last_was_escape && code == '\\') {
                    break;
                }
                last_was_escape = code == '\u{1b}';
            }
        } else if ch == '\r' {
            if chars.peek() != Some(&'\n') {
                out.truncate(line_start);
            }
        } else {
            out.push(ch);
            if ch == '\n' {
                line_start = out.len();
            }
        }
    }
    out
}

fn output_excerpt(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    chars[chars.len().saturating_sub(MAX_EXCERPT_CHARS)..]
        .iter()
        .collect::<String>()
        .trim()
        .to_string()
}

fn ip_unlock_report_text(value: &str) -> String {
    let lines: Vec<&str> = value.lines().collect();
    let mut end = lines.len();
    let mut footer = None;
    for (index, raw_line) in lines.iter().enumerate() {
        let plain = strip_ansi_codes(raw_line);
        let line = plain.trim();
        if line.contains("今日IP检测量")
            || line.contains("总检测量")
            || line.contains("感谢使用xy系列脚本")
            || line.contains("报告链接")
            || line.contains("Report Link")
        {
            footer = Some(index);
        }
    }
    if let Some(index) = footer {
        end = index + 1;
    } else {
        for (index, raw_line) in lines.iter().enumerate() {
            let plain = strip_ansi_codes(raw_line);
            let line = plain.trim();
            if line.starts_with("TERM environment variable not set.") || is_report_ad_banner(line) {
                // Only treat a banner as the ad footer when it is near the
                // tail: legitimate report rows like `AS9929` or `CMIN2` are
                // 6+ uppercase characters and previously cut the report at
                // the first such row, dropping every later result.
                if index >= lines.len().saturating_sub(6) {
                    end = index;
                    break;
                }
            }
        }
    }
    lines[..end]
        .join("\n")
        .trim_end()
        .chars()
        .take(MAX_IP_UNLOCK_REPORT_CHARS)
        .collect()
}

fn is_report_ad_banner(line: &str) -> bool {
    let trimmed = line.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    chars.len() >= 6
        && chars
            .iter()
            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || *ch == '.')
        && chars.iter().any(|ch| ch.is_ascii_uppercase())
        && !trimmed.contains('：')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_error;

    #[test]
    fn idle_task_polling_uses_the_cost_aware_interval() {
        assert_eq!(TASK_POLL_SEC, 600);
    }

    #[test]
    fn task_run_guard_tracks_and_clears_in_progress() {
        assert!(!task_in_progress());
        TASK_IN_PROGRESS.store(true, Ordering::Relaxed);
        {
            let _guard = TaskRunGuard;
            assert!(task_in_progress());
        }
        assert!(!task_in_progress());
    }

    #[test]
    fn runner_instance_id_is_stable_and_safe_for_query_strings() {
        let first = runner_instance_id();
        let second = runner_instance_id();
        assert_eq!(first, second);
        assert!(!first.is_empty());
        assert!(first
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '.' | '_' | '~')));
    }

    #[test]
    fn extracts_nodequality_report_url() {
        assert_eq!(
            extract_report_url("完成：https://nodequality.com/r/abc12345。"),
            Some("https://nodequality.com/r/abc12345".to_string())
        );
    }

    #[test]
    fn ignores_script_entrypoint_and_builds_report_url_from_upload_token() {
        let output = concat!(
            "脚本入口：https://run.NodeQuality.com\n",
            "{\"success\":true,\"data\":{\"token\":\"VLDpQuy3AFgJ8e3f4QA8BerZwBEwEldB\"}}\n",
        );
        assert_eq!(
            extract_report_url(output),
            Some("https://nodequality.com/r/VLDpQuy3AFgJ8e3f4QA8BerZwBEwEldB".to_string())
        );
        assert_eq!(extract_report_url("https://run.nodequality.com/"), None);
        assert_eq!(
            extract_report_url("https://api.nodequality.com/api/v1/record"),
            None
        );
        assert_eq!(extract_report_url("https://nodequality.com/"), None);
        assert_eq!(
            extract_report_url(concat!(
                "脚本入口：https://run.NodeQuality.com\n",
                "测试完成，点击查看你的结果链接： ",
                "https://nodequality.com/r/VLDpQuy3AFgJ8e3f4QA8BerZwBEwEldB\n",
            )),
            Some("https://nodequality.com/r/VLDpQuy3AFgJ8e3f4QA8BerZwBEwEldB".to_string())
        );
    }

    #[test]
    fn injects_capture_before_the_official_upload_step() {
        let script = b"main(){\n    upload_result\n    post_cleanup\n}\n";
        let patched = String::from_utf8(inject_nodequality_capture(script).unwrap()).unwrap();
        assert!(patched.contains("fi\n    upload_result\n"));
        assert!(patched.contains("backroute_trace.log"));
        assert!(patched.contains(NODEQUALITY_CAPTURE_BEGIN));
        assert!(patched.contains(NODEQUALITY_CAPTURE_END));
        assert!(patched.find("header_info.log").unwrap() < patched.find("upload_result").unwrap());
        assert!(patched.find("upload_result").unwrap() < patched.find("post_cleanup").unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn injected_capture_survives_the_upstream_cleanup_boundary() {
        let base = std::env::temp_dir().join(format!(
            "nie-sla-nq-capture-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let results = base.join("results");
        let captured = base.join("captured");
        fs::create_dir_all(&results).unwrap();
        fs::create_dir_all(&captured).unwrap();
        for (name, content) in [
            ("header_info.log", "header"),
            ("hardware_quality.log", "hardware"),
            ("ip_quality.log", "ip"),
            ("net_quality.log", "\u{1b}[32m网络成功\u{1b}[0m"),
            ("backroute_trace.log", "route"),
        ] {
            fs::write(results.join(name), content).unwrap();
        }
        let script = b"upload_result(){ printf 'https://nodequality.com/r/testtoken\\n'; }\nmain(){\n    result_directory=\"$1\"\n    upload_result\n}\nmain \"$@\"\n";
        let patched = String::from_utf8(inject_nodequality_capture(script).unwrap()).unwrap();
        let output = Command::new("bash")
            .args(["-c", &patched, "--"])
            .arg(&results)
            .env("NIE_SLA_NQ_RESULTS_DIR", &captured)
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        let artifacts = parse_nodequality_artifacts_from_output(&text).unwrap();
        assert_eq!(artifacts.header, "header");
        assert_eq!(artifacts.hardware, "hardware");
        assert_eq!(artifacts.ip, "ip");
        assert_eq!(artifacts.network, "\u{1b}[32m网络成功\u{1b}[0m");
        assert_eq!(artifacts.route, "route");
        assert!(text.find(NODEQUALITY_CAPTURE_END).unwrap() < text.find("https://").unwrap());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn streamed_nodequality_capture_is_bounded_and_fills_from_disk() {
        let malformed =
            format!("{NODEQUALITY_CAPTURE_BEGIN}\nnetwork:not-base64!\n{NODEQUALITY_CAPTURE_END}");
        assert!(parse_nodequality_artifacts_from_output(&malformed)
            .unwrap()
            .network
            .is_empty());
        let oversized = format!(
            "{NODEQUALITY_CAPTURE_BEGIN}{}{NODEQUALITY_CAPTURE_END}",
            "x".repeat(MAX_NODEQUALITY_CAPTURE_CHARS + 1)
        );
        assert!(parse_nodequality_artifacts_from_output(&oversized).is_none());

        let merged = merge_nodequality_artifacts(
            Some(NodeQualityArtifacts {
                network: "streamed network".into(),
                ..NodeQualityArtifacts::default()
            }),
            Some(NodeQualityArtifacts {
                header: "disk header".into(),
                route: "disk route".into(),
                ..NodeQualityArtifacts::default()
            }),
        )
        .unwrap();
        assert_eq!(merged.header, "disk header");
        assert_eq!(merged.network, "streamed network");
        assert_eq!(merged.route, "disk route");
    }

    #[test]
    fn nodequality_defaults_to_fast_hardware_mode() {
        assert_eq!(nodequality_stdin(None), b"f\ny\ny\ny\n");
        assert_eq!(nodequality_accelerator(None), "auto");
    }

    #[test]
    fn nodequality_options_map_to_stdin_with_allowlist() {
        let options = json!({"hardware": "v", "ip": "n", "net": "l", "route": "n"});
        assert_eq!(nodequality_stdin(Some(&options)), b"v\nn\nl\nn\n");
        assert_eq!(nodequality_accelerator(Some(&options)), "auto");
        let invalid = json!({"hardware": "x", "ip": "maybe", "net": "z", "route": ""});
        assert_eq!(nodequality_stdin(Some(&invalid)), b"f\ny\ny\ny\n");
        assert_eq!(nodequality_accelerator(Some(&invalid)), "auto");
        let forced = json!({"accelerator": "cf"});
        assert_eq!(nodequality_accelerator(Some(&forced)), "cf");
        let removed_earthone = json!({"accelerator": "eo"});
        assert_eq!(nodequality_accelerator(Some(&removed_earthone)), "auto");
        let invalid_accelerator = json!({"accelerator": "evil"});
        assert_eq!(nodequality_accelerator(Some(&invalid_accelerator)), "auto");
    }

    #[cfg(unix)]
    #[test]
    fn nodequality_report_url_wins_over_upstream_cleanup_exit_code() {
        use std::os::unix::process::ExitStatusExt;

        let output = FixedScriptOutput {
            text: "Fio test 85%\rFio test 100%\nhttps://nodequality.com/r/abc12345\n".into(),
            status: std::process::ExitStatus::from_raw(256),
            nodequality: None,
        };
        let result = nodequality_task_output(&output).unwrap();
        assert_eq!(
            result.result["report_url"],
            "https://nodequality.com/r/abc12345"
        );
    }

    #[test]
    fn terminal_progress_keeps_only_the_latest_frame() {
        assert_eq!(
            strip_ansi_codes("Fio 84%\rFio 85%\rFio 86%\nreport\n"),
            "Fio 86%\nreport\n"
        );
    }

    #[test]
    fn capped_task_output_keeps_the_tail() {
        let output = read_tail_capped(std::io::Cursor::new(b"0123456789"), 6);
        assert_eq!(output, b"456789");
    }

    #[cfg(unix)]
    #[test]
    fn task_output_reader_stops_when_a_descendant_keeps_the_pipe_open() {
        use std::io::Write;
        use std::os::unix::net::UnixStream;
        use std::sync::mpsc;

        let (reader, mut inherited_writer) = UnixStream::pair().unwrap();
        inherited_writer.write_all(b"task output").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let reader_stop = Arc::clone(&stop);
        let (result_tx, result_rx) = mpsc::channel();
        thread::spawn(move || {
            let output = read_pipe_tail_bounded(
                reader,
                1024,
                reader_stop,
                Some(Instant::now() + Duration::from_secs(5)),
            );
            result_tx.send(output).unwrap();
        });

        stop.store(true, Ordering::Release);
        let output = result_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("reader must not wait for an inherited writer to close");
        assert_eq!(output, b"task output");
    }

    #[cfg(unix)]
    #[test]
    fn terminate_task_process_group_kills_descendants() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;

        let mut child = Command::new("sh")
            .arg("-c")
            .arg("sleep 30 & echo $!; wait")
            .process_group(0)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn descendant test shell");
        let mut pid_text = String::new();
        let mut stdout = BufReader::new(child.stdout.take().expect("capture descendant pid"));
        stdout
            .read_line(&mut pid_text)
            .expect("read descendant pid");
        drop(stdout);
        let grandchild: i32 = pid_text.trim().parse().expect("parse descendant pid");
        let status = terminate_task_process_group(&mut child).expect("task group should be reaped");
        assert!(!status.success());
        assert_eq!(
            unsafe { libc::kill(grandchild, 0) },
            -1,
            "descendant must be terminated with the task group"
        );
    }

    #[test]
    fn parses_only_unlock_grid() {
        let output = "纯净度： 99\n服务商： TikTok Disney+ Netflix Youtube AmazonPV Reddit ChatGPT\n状态： 解锁 失败 解锁 解锁 解锁 解锁 解锁\n地区： [US] [] [US] [US] [US] [US] [US]\n方式： 原生 DNS 原生 原生 原生 原生 原生";
        let services = parse_unlock_services(output);
        assert_eq!(services.len(), 7);
        assert_eq!(services[0]["name"], "TikTok");
        assert_eq!(services[0]["status"], "解锁");
        assert!(services
            .iter()
            .all(|service| service.get("purity").is_none()));
    }

    #[test]
    fn usable_unlock_rows_are_kept_even_when_optional_checks_fail() {
        let output = "服务商： TikTok Disney+ Netflix Youtube AmazonPV Reddit ChatGPT\n状态： 解锁 失败 解锁 解锁 解锁 解锁 解锁\n地区： [US] [] [US] [US] [US] [US] [US]\n方式： 原生 DNS 原生 原生 原生 原生 原生\nbash: dig: command not found";
        let result = parse_ip_unlock_task_output(output).unwrap();
        assert_eq!(result.result["services"].as_array().unwrap().len(), 7);
        assert!(result.excerpt.contains("服务商"));
        assert!(result.result["report"].as_str().unwrap().contains("服务商"));
    }

    #[test]
    fn unlock_grid_blanks_script_noise_tokens() {
        let output = "服务商： TikTok Disney+ Netflix Youtube AmazonPV Reddit ChatGPT\n状态： 解锁 屏蔽 解锁 解锁 解锁 解锁 解锁\n地区： {dataType:a.MinervaValueDataType.STRING, [US] [] [US] [US] [US] [US] [US]\n方式： 原生 DNS 原生 原生 原生 原生 原生";
        let services = parse_unlock_services(output);
        assert_eq!(services.len(), 7);
        assert_eq!(services[0]["region"], "");
        assert_eq!(services[1]["region"], "[US]");
        assert!(!services.iter().any(|service| service["region"]
            .as_str()
            .unwrap_or("")
            .contains("dataType")));
    }

    #[test]
    fn json_text_extracts_nested_scalar_values() {
        let value: Value = serde_json::json!({
            "Status": {"dataType": "STRING", "value": "Yes"},
            "Region": {"value": "US"},
            "Type": "Native"
        });
        assert_eq!(json_text(value.get("Status")), "Yes");
        assert_eq!(json_text(value.get("Region")), "US");
        assert_eq!(json_text(value.get("Type")), "Native");
    }

    #[test]
    fn parses_structured_ip_check_media_only() {
        let output = r#"progress\n{"Score":{"IP2Location":99},"Media":{"TikTok":{"Status":"Yes","Region":"US","Type":"Native"},"Netflix":{"Status":"No","Region":"null","Type":"null"}}}"#;
        let services = parse_unlock_json(output).unwrap();
        assert_eq!(services.len(), 2);
        assert_eq!(services[0]["name"], "TikTok");
        assert_eq!(services[0]["region"], "US");
        assert!(services
            .iter()
            .all(|service| service.get("purity").is_none()));
    }

    #[test]
    fn parses_structured_media_from_mixed_output() {
        let output = r#"ad {not-json}\nprogress\n{"Media":{"TikTok":{"Status":"Yes","Region":"JP","Type":"Native"}}}\nbash: dig: command not found"#;
        let services = parse_unlock_json(output).unwrap();
        assert_eq!(services.len(), 1);
        assert_eq!(services[0]["region"], "JP");
    }

    #[test]
    fn json_scan_attempts_are_capped() {
        let unlock = r#"{"Media":{"TikTok":{"Status":"Yes","Region":"US","Type":"Native"}}}"#;
        // Stray brace noise must not consume the parse budget any more (P3),
        // while object-shaped noise still caps the number of real attempts.
        let stray = format!("{}{}", "{".repeat(MAX_JSON_PARSE_ATTEMPTS + 8), unlock);
        assert!(parse_unlock_json(&stray).is_some());
        let noisy = format!(
            "{}{}",
            r#"{"x":1}"#.repeat(MAX_JSON_PARSE_ATTEMPTS + 8),
            unlock
        );
        assert!(parse_unlock_json(&noisy).is_none());

        let token = r#"{"success":true,"data":{"token":"abcdefgh"}}"#;
        let stray_token = format!("{}{}", "{".repeat(MAX_JSON_PARSE_ATTEMPTS + 8), token);
        assert_eq!(
            extract_nodequality_token(&stray_token).as_deref(),
            Some("abcdefgh")
        );
        let noisy_token = format!(
            "{}{}",
            r#"{"x":1}"#.repeat(MAX_JSON_PARSE_ATTEMPTS + 8),
            token
        );
        assert!(extract_nodequality_token(&noisy_token).is_none());

        let early = format!("progress {{}}\n{unlock}");
        assert!(parse_unlock_json(&early).is_some());
        let early_token = format!("progress {{}}\n{token}");
        assert_eq!(
            extract_nodequality_token(&early_token).as_deref(),
            Some("abcdefgh")
        );
    }

    #[test]
    fn ip_unlock_never_installs_dependencies_or_uploads_a_report() {
        assert_eq!(IP_UNLOCK_ARGS, ["-4", "-n", "-p"]);
        assert!(!IP_UNLOCK_ARGS.contains(&"-y"));
        assert!(!IP_UNLOCK_ARGS.contains(&"-j"));
    }

    #[test]
    fn ip_unlock_report_is_bounded_to_64_kib() {
        let text = "a".repeat(70 * 1024);
        assert_eq!(
            ip_unlock_report_text(&text).chars().count(),
            MAX_IP_UNLOCK_REPORT_CHARS
        );
        assert_eq!(ip_unlock_report_text("short").chars().count(), 5);
    }

    #[test]
    fn ip_unlock_report_strips_ad_footer() {
        let output = concat!(
            "IP质量体检报告：117.55.*.*\n",
            "五、流媒体解锁检测\n",
            "服务商： TikTok Netflix\n",
            "状态： 解锁 解锁\n",
            "========================================================================\n",
            "今日IP检测量：1；总检测量：2。感谢使用xy系列脚本！\n",
            "TERM environment variable not set.\n",
            "SPONSORSPONSORSPONSOR\n",
            "IPWOIPWOIPWO https://www.ipwo.net/\n",
        );
        let report = ip_unlock_report_text(output);
        assert!(report.contains("今日IP检测量"));
        assert!(!report.contains("SPONSOR"));
        assert!(!report.contains("TERM environment"));
        assert!(!report.contains("ipwo.net"));
    }

    #[test]
    fn ip_unlock_report_falls_back_before_unknown_ad_banner() {
        let output = concat!(
            "IP质量体检报告：117.55.*.*\n",
            "五、流媒体解锁检测\n",
            "服务商： TikTok Netflix\n",
            "状态： 解锁 解锁\n",
            "NEWSPONSORBANNER\n",
            "https://example.com/ad\n",
        );
        let report = ip_unlock_report_text(output);
        assert!(!report.contains("NEWSPONSORBANNER"));
        assert!(!report.contains("example.com/ad"));
    }

    #[test]
    fn fixed_task_timeouts_are_action_specific() {
        assert_eq!(IP_UNLOCK_TIMEOUT_SEC, 600);
        assert_eq!(NODEQUALITY_DEFAULT_TIMEOUT_SEC, 3600);
        assert_eq!(NODEQUALITY_MAX_TIMEOUT_SEC, 7200);
    }

    #[test]
    fn nodequality_tasks_get_a_bounded_local_timeout() {
        use std::ffi::OsStr;

        assert_eq!(
            nodequality_timeout_sec(None),
            NODEQUALITY_DEFAULT_TIMEOUT_SEC
        );
        assert_eq!(nodequality_timeout_sec(Some(1800)), 1800);
        assert_eq!(
            nodequality_timeout_sec(Some(999_999)),
            NODEQUALITY_MAX_TIMEOUT_SEC
        );

        let command = fixed_task_command(Some(nodequality_timeout_sec(None)));
        assert_eq!(command.get_program(), OsStr::new("timeout"));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            vec![
                OsStr::new("-k"),
                OsStr::new("5s"),
                OsStr::new("3600s"),
                OsStr::new("bash")
            ]
        );
    }

    #[test]
    fn nodequality_runner_wires_the_bounded_timeout_through() {
        let source = include_str!("tasks.rs");
        assert!(source.contains(
            "\"nodequality\" => run_nodequality(cfg, http, timeout_sec, options, cancellation)"
        ));
        assert!(source.contains("Some(nodequality_timeout_sec(timeout_sec))"));
    }

    #[test]
    fn fixed_tasks_run_directly_under_the_privileged_manager() {
        use std::ffi::OsStr;

        let direct = fixed_task_command(None);
        assert_eq!(direct.get_program(), OsStr::new("bash"));
        let timed = fixed_task_command(Some(600));
        assert_eq!(timed.get_program(), OsStr::new("timeout"));
        assert_eq!(
            timed.get_args().collect::<Vec<_>>(),
            vec![
                OsStr::new("-k"),
                OsStr::new("5s"),
                OsStr::new("600s"),
                OsStr::new("bash")
            ]
        );
    }

    #[test]
    fn fixed_task_privilege_gate_matches_the_host_context() {
        let result = ensure_privileged_fixed_task_context();
        #[cfg(target_os = "linux")]
        {
            assert_eq!(result.is_ok(), unsafe { libc::geteuid() } == 0);
        }
        #[cfg(not(target_os = "linux"))]
        assert!(result.is_err());
    }

    #[test]
    fn privileged_remote_task_entrypoints_are_checksum_pinned() {
        for (url, expected) in [
            ("https://run.NodeQuality.com", NODEQUALITY_SCRIPT_SHA256),
            ("https://IP.Check.Place", IP_UNLOCK_SCRIPT_SHA256),
        ] {
            assert_eq!(fixed_script_sha256(url).unwrap(), expected);
            assert_eq!(expected.len(), 64);
            assert!(expected.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert!(fixed_script_sha256("https://example.com/task.sh").is_err());
        assert_eq!(
            fixed_script_asset_url("https://status.example.com/", "https://run.NodeQuality.com")
                .unwrap(),
            "https://status.example.com/vendor/tasks/nodequality.sh"
        );
        assert_eq!(
            fixed_script_asset_url("https://status.example.com", "https://IP.Check.Place").unwrap(),
            "https://status.example.com/vendor/tasks/ip-check.sh"
        );
    }

    #[test]
    fn task_runtime_directory_separates_manager_and_telemetry_state() {
        let queue = Path::new("/var/lib/nie-sla-agent/samples-queue.json");
        assert_eq!(
            task_runtime_directory(queue, 1000),
            PathBuf::from("/var/lib/nie-sla-agent/tasks")
        );
        assert_eq!(
            task_runtime_directory(queue, 0),
            PathBuf::from("/var/lib/nie-sla-agent-manager/tasks")
        );
    }

    #[cfg(unix)]
    #[test]
    fn compatibility_task_directory_is_private_and_rejects_symlinks() {
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

        let base = std::env::temp_dir().join(format!(
            "nie-sla-task-sandbox-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&base).unwrap();
        let uid = fs::metadata(&base).unwrap().uid();
        let tasks = base.join("tasks");
        prepare_secure_task_directory(&tasks, uid).unwrap();
        assert_eq!(
            fs::metadata(&tasks).unwrap().permissions().mode() & 0o777,
            0o711
        );
        let child = tasks.join("child");
        fs::create_dir(&child).unwrap();
        set_private_directory_permissions(&child).unwrap();
        assert_eq!(
            fs::metadata(&child).unwrap().permissions().mode() & 0o777,
            0o700
        );

        fs::remove_dir(&child).unwrap();
        fs::remove_dir(&tasks).unwrap();
        symlink(base.parent().unwrap(), &tasks).unwrap();
        assert!(prepare_secure_task_directory(&tasks, uid).is_err());
        fs::remove_file(&tasks).unwrap();
        fs::remove_dir(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn ip_unlock_uses_ephemeral_dns_helpers() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!(
            "nie-sla-task-path-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&base).unwrap();
        let bin = base.join("bin");
        fs::create_dir(&bin).unwrap();
        let dig = bin.join("dig");
        write_private_executable(&dig, OPTIONAL_DIG_HELPER, "test dig helper").unwrap();
        assert_eq!(
            fs::metadata(&dig).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let output = Command::new(&dig)
            .env("NIE_SLA_DNS_COMPAT_EXECUTABLE", "/bin/echo")
            .arg("example.com")
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap().trim(),
            "--dns-compat dig example.com"
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn backroute_summary_uses_line_evidence_instead_of_destination_carrier() {
        let cn2 = summarize_traceroute(
            "traceroute -A\n 1 10.0.0.1 1 ms [AS4134]\n 2 59.43.1.1 2 ms [AS4809]\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(cn2.line, "CN2");
        assert_eq!(cn2.confidence, "high");
        assert!(cn2.report.contains("线路 CN2"));
        assert!(!cn2.report.contains("经由 电信"));

        let cross_carrier = summarize_traceroute(
            "traceroute -A\n 1 203.0.113.1 1 ms [AS9929]\n 2 203.0.113.2 2 ms [AS4134]\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(cross_carrier.line, "9929");

        let unknown =
            summarize_traceroute("traceroute\n 1 203.0.113.1 1 ms\n", "移动", "221.130.33.52");
        assert_eq!(unknown.line, "未识别");
        assert_eq!(unknown.confidence, "low");

        let punctuation = summarize_traceroute(
            "=== traceroute-icmp ===\n 1 10.0.0.1 (1 ms) [AS4134,]\n 2 59.43.1.1, 2 ms (AS4809)\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(punctuation.line, "CN2");
        assert_eq!(punctuation.asns, vec![4134, 4809]);
        assert!(punctuation.hops.iter().any(|hop| hop.contains("10.0.0.1")));

        let no_echo = summarize_traceroute(
            "=== traceroute-udp ===\nprobe_exit=124\n",
            "移动",
            "221.130.33.52",
        );
        assert!(no_echo.report.contains("probe_exit=124"));

        let cn2_gt = summarize_traceroute(
            "=== traceroute-tcp443 ===\n 1 59.43.1.1 2 ms\n 2 202.97.2.2 3 ms\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(cn2_gt.line, "CN2 GT");
        assert_eq!(cn2_gt.confidence, "medium");

        let cn2_gia = summarize_traceroute(
            "=== traceroute-tcp443 ===\n 1 59.43.1.1 2 ms\n 2 59.43.2.2 3 ms\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(cn2_gia.line, "CN2 GIA");
        assert_eq!(cn2_gia.confidence, "medium");

        let cuii = summarize_traceroute(
            "=== traceroute-icmp ===\n 1 210.78.1.1 2 ms\n",
            "联通",
            "202.106.50.1",
        );
        assert_eq!(cuii.line, "9929");

        let ping_ttl = summarize_traceroute(
            "=== ping-ttl ===\n 1 10.0.0.1\n 2 59.43.1.1\n 3 59.43.2.2\n",
            "电信",
            "219.141.136.12",
        );
        assert_eq!(ping_ttl.line, "CN2 GIA");
        assert_eq!(ping_ttl.confidence, "medium");
        assert!(ping_ttl.hops.iter().any(|hop| hop.contains("59.43.1.1")));

        let resolved_9929 = summarize_traceroute_with_asns(
            "=== traceroute-icmp ===\n 1 203.0.113.1 2 ms\n 2 203.0.113.2 3 ms\n",
            "联通",
            "202.106.50.1",
            &[9929],
        );
        assert_eq!(resolved_9929.line, "9929");
        assert_eq!(resolved_9929.confidence, "high");

        let resolved_cug = summarize_traceroute_with_asns(
            "=== traceroute-icmp ===\n 1 203.0.113.1 2 ms\n",
            "联通",
            "202.106.50.1",
            &[10099],
        );
        assert_eq!(resolved_cug.line, "10099");

        let resolved_cmin2 = summarize_traceroute_with_asns(
            "=== traceroute-icmp ===\n 1 203.0.113.1 2 ms\n",
            "移动",
            "221.130.33.52",
            &[58807],
        );
        assert_eq!(resolved_cmin2.line, "CMIN2");

        let resolved_cn2_gia = summarize_traceroute_with_asns(
            "=== traceroute-icmp ===\n 1 59.43.1.1 2 ms\n 2 59.43.2.2 3 ms\n",
            "电信",
            "219.141.136.12",
            &[4809],
        );
        assert_eq!(resolved_cn2_gia.line, "CN2 GIA");
        assert_eq!(resolved_cn2_gia.confidence, "high");

        let cmin2_prefix = summarize_traceroute(
            "=== traceroute-icmp ===\n 1 223.120.130.1 2 ms\n",
            "移动",
            "221.130.33.52",
        );
        assert_eq!(cmin2_prefix.line, "CMIN2");

        let cmi_prefix = summarize_traceroute(
            "=== traceroute-icmp ===\n 1 223.120.1.1 2 ms\n",
            "移动",
            "221.130.33.52",
        );
        assert_eq!(cmi_prefix.line, "CMI");

        let cuii_prefix = summarize_traceroute(
            "=== traceroute-icmp ===\n 1 218.105.1.1 2 ms\n",
            "联通",
            "202.106.50.1",
        );
        assert_eq!(cuii_prefix.line, "9929");

        let merged_fallback = summarize_traceroute_with_asns(
            "=== traceroute-tcp443 ===\n 1 5.56.17.190 2 ms\n 2 *\n 3 202.106.50.1\n=== fallback 210.22.97.1 ===\n 1 10.0.0.1\n 2 219.158.1.1 3 ms\n",
            "联通",
            "202.106.50.1",
            &[],
        );
        assert_eq!(merged_fallback.line, "4837");
        assert!(merged_fallback
            .hops
            .iter()
            .any(|hop| hop.contains("219.158.1.1")));
    }

    #[test]
    fn pending_task_result_http_errors_keep_typed_status_for_retry_policy() {
        // http_error wraps ureq errors for every Agent API call. If the typed
        // ureq::Error is flattened into text, terminal_task_status() cannot see
        // 4xx answers: a result the Worker permanently rejects is then retried
        // forever and flush_pending_task_result() returns Ok(true), so the
        // Agent never claims another task. The same chain must still expose
        // transient statuses so 408/429/5xx keep the result on disk.
        for status in [400, 401, 404, 409, 410, 422] {
            let error = http_error(
                "POST",
                "https://api.example.test/api/agent/tasks/t1",
                ureq::Error::StatusCode(status),
            );
            assert!(
                error
                    .to_string()
                    .contains("HTTP POST failed for https://api.example.test/api/agent/tasks/t1"),
                "human-readable context must be preserved"
            );
            assert!(
                error.to_string().contains(&status.to_string()),
                "the status detail must stay visible in logs"
            );
            assert_eq!(
                terminal_task_status(&error),
                Some(status),
                "status {status} must be classified as terminal"
            );
        }
        for status in [408, 429, 500, 502, 503] {
            let error = http_error(
                "POST",
                "https://api.example.test/api/agent/tasks/t1",
                ureq::Error::StatusCode(status),
            );
            assert_eq!(
                terminal_task_status(&error),
                None,
                "status {status} must remain retryable"
            );
        }
        let transport = http_error(
            "POST",
            "https://api.example.test/api/agent/tasks/t1",
            ureq::Error::Io(std::io::Error::from(std::io::ErrorKind::TimedOut)),
        );
        assert_eq!(
            terminal_task_status(&transport),
            None,
            "transport failures must remain retryable"
        );
    }

    #[test]
    fn pending_task_result_round_trips_and_rejects_broken_files() {
        let dir = std::env::temp_dir().join(format!(
            "nie-sla-pending-result-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("pending.json");
        let payload = json!({"status": "succeeded", "result": {"routes": []}});
        write_pending_task_result(&path, "task-1", &payload).unwrap();
        let loaded = read_pending_task_result(&path).unwrap().unwrap();
        assert_eq!(loaded.0, "task-1");
        assert_eq!(loaded.1, payload);
        fs::write(&path, b"{\"task_id\":\"\",\"payload\":null}").unwrap();
        assert!(read_pending_task_result(&path).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backroute_script_receives_target_through_environment() {
        let command = backroute_script_command("219.141.136.12");
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, vec!["-s"]);
        let env: Vec<(String, Option<String>)> = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.map(|item| item.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(env.iter().any(|(key, value)| {
            key == "NIE_SLA_BACKROUTE_TARGET" && value.as_deref() == Some("219.141.136.12")
        }));
        assert!(env
            .iter()
            .any(|(key, value)| key == "PATH" && value.is_some()));
    }

    #[test]
    fn backroute_script_has_a_fixed_destination_allowlist() {
        assert!(BACKROUTE_SCRIPT.contains(
            "219.141.136.12|202.106.50.1|221.130.33.52|202.96.209.133|210.22.97.1|221.5.88.88|211.136.192.6"
        ));
        assert!(BACKROUTE_SCRIPT.contains("NIE_SLA_BACKROUTE_TARGET"));
        assert!(BACKROUTE_SCRIPT.contains("traceroute-tcp443"));
        assert!(BACKROUTE_SCRIPT.contains("traceroute-icmp"));
        assert!(BACKROUTE_SCRIPT.contains("traceroute-udp"));
        assert!(BACKROUTE_SCRIPT.contains("tracepath"));
        assert!(BACKROUTE_SCRIPT.contains("ping-ttl"));
        assert!(BACKROUTE_SCRIPT.contains("system lacks traceroute, tracepath and ping"));
        assert!(BACKROUTE_SCRIPT.contains("timeout 25s"));
        assert!(!BACKROUTE_SCRIPT.contains("eval "));
    }

    #[test]
    fn pinned_jq_assets_cover_every_linux_release_architecture() {
        assert_eq!(jq_asset_for("x86_64", "").unwrap().name, "jq-linux-amd64");
        assert_eq!(jq_asset_for("aarch64", "").unwrap().name, "jq-linux-arm64");
        assert_eq!(jq_asset_for("x86", "").unwrap().name, "jq-linux-i386");
        assert_eq!(
            jq_asset_for("arm", "eabihf").unwrap().name,
            "jq-linux-armhf"
        );
        assert_eq!(jq_asset_for("arm", "eabi").unwrap().name, "jq-linux-armel");
        assert!(jq_asset_for("m68k", "").is_none());
    }

    #[test]
    fn pinned_jq_prefers_the_configured_worker_asset() {
        let asset = jq_asset_for("x86_64", "").unwrap();
        let urls = jq_download_urls("https://status.example.com/", asset);
        assert_eq!(urls[0], "https://status.example.com/bin/jq-linux-amd64");
        assert_eq!(
            urls[1],
            "https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-linux-amd64"
        );
    }
}
