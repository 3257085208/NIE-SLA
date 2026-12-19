use anyhow::{anyhow, Context, Result};
use std::collections::{BTreeMap, VecDeque};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{Disks, System};
use tungstenite::client::IntoClientRequest;
use tungstenite::Message;
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::{config::Config as UreqConfig, config::IpFamily, http::Uri, ResponseExt};

mod asn_lookup;
mod dns_compat;
mod geoip;
mod manager;
mod platform;
mod pool;
mod proxy;
mod queue;
mod supervisor;
mod tasks;
mod telemetry_proto;
mod updater;

use queue::{default_queue_file, flush_sample_queue, load_sample_queue, spawn_queue_writer};
#[cfg(target_os = "linux")]
use updater::{confirm_pending_update, rollback_stale_pending_update};
use updater::{restart_after_update, spawn_update_worker, UpdateRole};

const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

const DEFAULT_REPORT_SEC: u64 = 300;
const DEFAULT_SAMPLE_SEC: u64 = 1;
const DEFAULT_PING_SEC: u64 = 20;
const DEFAULT_PROXY_SEC: u64 = 60;
const DEFAULT_PING_TARGET_REFRESH_SEC: u64 = 1800;
const DEFAULT_UPDATE_CHECK_SEC: u64 = 3_600;
const INITIAL_UPDATE_CHECK_SEC: u64 = 60;
const REPORT_MAX_SAMPLES: usize = 900;
const REPORT_MAX_PINGS: usize = 5_000;
// Control-plane lists come from the Worker; bound them so a compromised or
// misconfigured API cannot make the Agent materialize tens of thousands of
// ping/proxy targets in one plan.
const MAX_CONTROL_PING_TARGETS: usize = 500;
const MAX_CONTROL_PROXY_TARGETS: usize = 200;
const MAX_CONTROL_RESPONSE_BYTES: usize = 2_000_000;
const REPORT_MAX_PROXY_CHECKS: usize = 100;
const MAX_PROXY_QUEUE_CAPACITY: usize = 1_000;
const UPLOAD_STALL_SEC: u64 = 180;
const UPLOAD_RETRY_BASE_SEC: u64 = 60;
const UPLOAD_RETRY_MAX_SEC: u64 = 900;
const DEFAULT_QUEUE_MAX_SAMPLES: usize = 86_400;
const QUEUE_FLUSH_SEC: u64 = 10;
const MIN_PING_QUEUE_CAPACITY: usize = 200;
const MAX_PING_QUEUE_CAPACITY: usize = 10_000;
const TCP_PING_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_PING_RESOLVED_ADDRESSES: usize = 8;
const WS_READ_TIMEOUT: Duration = Duration::from_secs(45);
const WS_SUBMIT_DEADLINE: Duration = Duration::from_secs(15);
const WS_MAX_CONTROL_FRAMES: usize = 32;
const WS_COMMAND_CHANNEL_CAPACITY: usize = 1;
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WS_RETRY_MIN_DELAY: Duration = Duration::from_secs(60);
const WS_RETRY_MAX_DELAY: Duration = Duration::from_secs(300);

#[derive(Clone, Debug)]
struct Config {
    api: String,
    token: String,
    agent_id: String,
    agent_label: String,
    sample_sec: u64,
    report_sec: u64,
    ping_sec: u64,
    ping_target_refresh_sec: u64,
    ping_targets: String,
    queue_file: PathBuf,
    queue_max_samples: usize,
    update_check_sec: u64,
    ws_enabled: bool,
    ws_encoding: WsEncoding,
    once: bool,
    task_runner_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WsEncoding {
    Json,
    Protobuf,
}

#[derive(Clone)]
struct HttpClient {
    ipv4: ureq::Agent,
    ipv6: ureq::Agent,
    public_ipv4: ureq::Agent,
    public_ipv6: ureq::Agent,
    probe_ipv4: ureq::Agent,
    probe_ipv6: ureq::Agent,
}

#[derive(Clone)]
struct WsUploader {
    tx: mpsc::SyncSender<WsCommand>,
}

enum WsCommand {
    Submit {
        body: String,
        binary: Option<Vec<u8>>,
        response: mpsc::Sender<Result<WsSubmitResponse>>,
    },
}

#[derive(Clone, Debug)]
struct WsRetryState {
    next_attempt: Option<Instant>,
    delay: Duration,
}

impl Default for WsRetryState {
    fn default() -> Self {
        Self {
            next_attempt: None,
            delay: WS_RETRY_MIN_DELAY,
        }
    }
}

impl WsRetryState {
    fn retry_delay(&self, now: Instant) -> Option<Duration> {
        self.next_attempt
            .map(|deadline| deadline.saturating_duration_since(now))
            .filter(|remaining| !remaining.is_zero())
    }

    fn record_failure(&mut self, now: Instant) {
        self.next_attempt = Some(now + self.delay);
        self.delay = self
            .delay
            .checked_mul(2)
            .unwrap_or(WS_RETRY_MAX_DELAY)
            .min(WS_RETRY_MAX_DELAY);
    }

    fn record_success(&mut self) {
        self.next_attempt = None;
        self.delay = WS_RETRY_MIN_DELAY;
    }
}

#[derive(Clone, Debug, Default)]
struct MemInfo {
    total_mb: u64,
    used_mb: u64,
    percent: f64,
    swap: Option<SwapInfo>,
}

#[derive(Clone, Debug, Default)]
struct SwapInfo {
    total_mb: u64,
    used_mb: u64,
    percent: f64,
}

#[derive(Clone, Debug, Default)]
struct LoadInfo {
    load1: f64,
    load5: f64,
    load15: f64,
}

#[derive(Clone, Debug, Default)]
struct DiskInfo {
    total_gb: f64,
    used_gb: f64,
    avail_gb: f64,
    percent: f64,
}

#[derive(Clone, Debug, Default)]
struct DiskEntry {
    device: String,
    mount: String,
    total_gb: f64,
    used_gb: f64,
}

#[derive(Clone, Debug, Default)]
struct NetInfo {
    rx_bytes_sec: f64,
    tx_bytes_sec: f64,
    rx_bytes: u64,
    tx_bytes: u64,
    tcp_conns: u64,
    udp_conns: u64,
}

#[derive(Clone, Debug, Default)]
struct DiskIoInfo {
    read_bytes_sec: f64,
    write_bytes_sec: f64,
}

#[derive(Clone, Debug, Default)]
struct Stats {
    avg: f64,
    max: f64,
    min: f64,
}

#[derive(Clone, Debug, Default)]
struct AggStats {
    cpu: Stats,
    mem: Stats,
    disk: Stats,
    load: Stats,
    net_rx: Stats,
    net_tx: Stats,
    tcp_conns: Stats,
    udp_conns: Stats,
    disk_read: Stats,
    disk_write: Stats,
}

#[derive(Clone, Debug, Default)]
struct VpsInfo {
    cpu_model: String,
    cpu_cores: usize,
    physical_cores: usize,
    arch: String,
    total_mem_mb: u64,
    total_swap_mb: u64,
    total_disk_gb: f64,
    os: String,
    kernel: String,
    virtualization: String,
    gpu_name: String,
    gpu_count: usize,
    gpu_accessible: bool,
    cpu_temp_c: Option<f64>,
    gpu_temp_c: Option<f64>,
    gpu_util: Option<f64>,
    motherboard_temp_c: Option<f64>,
    disk_temp_c: Option<f64>,
    chipset_temp_c: Option<f64>,
    temperature_sensors: Vec<platform::TemperatureSensor>,
    disk_list: Vec<DiskEntry>,
}

#[derive(Clone, Debug, Default)]
struct SamplePoint {
    ts: i64,
    cpu: f64,
    mem: f64,
    disk: f64,
    load: f64,
    load5: f64,
    load15: f64,
    process_count: u32,
    net_rx: f64,
    net_tx: f64,
    tcp_conns: u64,
    udp_conns: u64,
    disk_read: f64,
    disk_write: f64,
    cpu_temp: Option<f64>,
    gpu_temp: Option<f64>,
    gpu_util: Option<f64>,
    motherboard_temp: Option<f64>,
    disk_temp: Option<f64>,
    chipset_temp: Option<f64>,
}

#[derive(Clone, Debug, Default)]
struct Metrics {
    hostname: String,
    process_count: usize,
    thread_count: usize,
    cpu_percent: f64,
    memory: MemInfo,
    load: LoadInfo,
    disk: DiskInfo,
    net: NetInfo,
    diskio: DiskIoInfo,
    uptime_sec: u64,
    stats: Option<AggStats>,
    samples: Vec<SamplePoint>,
    vps_info: Option<VpsInfo>,
    pings: Vec<PingResult>,
    proxy_checks: Vec<proxy::ProxyCheckResult>,
}

#[derive(Debug)]
struct UploadResult {
    result: Result<WsSubmitResponse>,
    sample_count: usize,
    ping_count: usize,
    proxy_count: usize,
    generation: u64,
    // Recycled JSON body buffer: rebuilding this string every cycle used to
    // grow a fresh allocation that musl then kept for the process lifetime.
    body: Vec<u8>,
}

#[derive(Debug)]
struct UpdateCheckResult {
    result: Result<UpdateOutcome>,
    next_check_sec: u64,
}

#[derive(Debug)]
enum UpdateOutcome {
    Current(String),
    AvailableManual(String),
    Managed(String),
    PrivilegedRecovery(String),
    /// Automatic update deferred because a fixed task is running; restarting
    /// the manager now would interrupt it.
    TaskRunning(String),
    Installed {
        version: String,
        executable: PathBuf,
    },
}

#[derive(Debug)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct UpdatePolicy {
    auto_update: bool,
    latest_version: String,
    download_base: String,
    manifest_sha256: String,
    check_interval_sec: u64,
}

enum QueueCommand {
    Append(SamplePoint),
    AcknowledgeCount(usize),
    Flush(mpsc::Sender<std::result::Result<(), String>>),
}

#[derive(Clone, Debug)]
struct PingTarget {
    id: String,
    target: String,
    enabled: bool,
    protocol: PingProtocol,
    /// Exact HTTP status codes accepted by an agent-side http(s) ping. Empty
    /// keeps the legacy "any 2xx/3xx" behaviour.
    expected_status: Vec<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum PingProtocol {
    Tcp,
    Http,
}

#[derive(Debug)]
enum HttpProbeError {
    /// Network/transport failure: historically silent, rendered as ok=false.
    Transport,
    /// Response received but the status did not match the expected codes.
    UnexpectedStatus(String),
    /// Target or redirect was rejected by the outbound probe address policy.
    Blocked(String),
}

#[derive(Clone, Debug)]
struct PingResult {
    target_id: String,
    ts: i64,
    latency_ms: Option<u128>,
    ok: bool,
}

#[derive(Debug)]
struct PingPlan {
    targets: Vec<PingTarget>,
    interval_sec: u64,
    proxy_targets: Vec<proxy::ProxyTarget>,
    proxy_targets_valid: bool,
    proxy_interval_sec: u64,
    proxy_canary_host: String,
    proxy_canary_port: u16,
}

#[derive(Debug, Default)]
struct WsSubmitResponse {
    ping_interval_sec: Option<u64>,
    report_interval_sec: Option<u64>,
    ping_plan: Option<PingPlan>,
}

static TRAFFIC_CORRECTION: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static TRAFFIC_CORRECTION_TX: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

fn traffic_correction_rx() -> i64 {
    TRAFFIC_CORRECTION.load(std::sync::atomic::Ordering::Relaxed)
}

fn traffic_correction_tx() -> i64 {
    TRAFFIC_CORRECTION_TX.load(std::sync::atomic::Ordering::Relaxed)
}

#[derive(Debug)]
struct PingBatch {
    results: Vec<PingResult>,
    proxy_results: Vec<proxy::ProxyCheckResult>,
    interval_sec: u64,
}

type DiskRowsCache = Arc<Mutex<Vec<(String, String, u64, u64, bool)>>>;

#[derive(Default)]
struct Collector {
    sys: System,
    disk_rows: DiskRowsCache,
    prev_net: Option<(Instant, u64, u64)>,
    prev_disk: Option<(Instant, u64, u64)>,
}

fn main() {
    if let Err(err) = run() {
        eprintln!(
            "{{\"ok\":false,\"error\":{}}}",
            json_string(&err.to_string())
        );
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let raw_args: Vec<String> = env::args().collect();
    if raw_args.get(1).map(String::as_str) == Some("--dns-compat") {
        return dns_compat::run(&raw_args[2..]);
    }
    if raw_args.get(1).map(String::as_str) == Some("--manager-update-watchdog") {
        let version = raw_args
            .get(2)
            .ok_or_else(|| anyhow!("watchdog Agent version is required"))?;
        if raw_args.len() != 3 {
            return Err(anyhow!("invalid watchdog arguments"));
        }
        return manager::run_update_watchdog(version);
    }
    // Rootless rollback must run before any fallible initialization below
    // (Config::parse, instance locks, collector/queue setup). If the freshly
    // installed binary fails on one of those early steps, a supervised restart
    // loop would never reach a later rollback check and the node would stay
    // dead until manual intervention.
    #[cfg(target_os = "linux")]
    match rollback_stale_pending_update() {
        Ok(true) => {
            eprintln!("{{\"ok\":true,\"update_rollback\":\"restored previous agent binary\"}}");
            restart_after_update(&std::env::current_exe().unwrap_or_default())?;
        }
        Ok(false) => {}
        Err(error) => eprintln!("stale Agent update rollback failed: {error:#}"),
    }
    let cfg = Config::parse()?;
    if cfg.token.is_empty() {
        return Err(anyhow!("NIE_SLA_AGENT_TOKEN or --token is required"));
    }
    if cfg.api.is_empty() {
        return Err(anyhow!("NIE_SLA_API_BASE or --api is required"));
    }
    // Earliest liveness marker: the privileged Manager restarts the telemetry
    // service when this file goes stale, so it must exist before any of the
    // initialization steps below can wedge.
    if let Err(error) = write_telemetry_progress(&cfg) {
        eprintln!(
            "{{\"ok\":false,\"telemetry_progress_write_error\":{}}}",
            serde_json::to_string(&error.to_string()).unwrap_or_else(|_| "\"write failed\"".into())
        );
    }

    let http = HttpClient::new();
    let telemetry_lock = if cfg.task_runner_only {
        None
    } else {
        let lock_path = cfg.queue_file.with_file_name("telemetry.lock");
        let Some(lock) = manager::acquire_instance_lock(&lock_path, "telemetry")? else {
            eprintln!("{{\"ok\":true,\"telemetry\":\"already_running\"}}");
            return Ok(());
        };
        Some(lock)
    };
    let _telemetry_lock = telemetry_lock;
    if cfg.task_runner_only {
        return manager::run(&cfg, &http);
    }
    // Rootless installs have no privileged manager service; a root-owned
    // process there is the explicit force flag path and must not try to
    // enable a manager unit that does not exist.
    let rootless_requested = matches!(
        env_compat("NIE_SLA_ROOTLESS", "NSTATUS_ROOTLESS", "")
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    );
    if !rootless_requested {
        manager::bootstrap_if_root();
    }
    let disk_rows: DiskRowsCache = Arc::new(Mutex::new(Vec::new()));
    spawn_disk_worker(disk_rows.clone());
    let mut collector = Collector::new(disk_rows);
    let hostname = hostname_string();
    let vps_info = collector.vps_info();
    let mut samples = match load_sample_queue(&cfg.queue_file) {
        Ok(samples) => samples,
        Err(err) => {
            eprintln!(
                "{{\"ok\":false,\"queue_load_error\":{}}}",
                json_string(&err.to_string())
            );
            VecDeque::new()
        }
    };
    if samples.len() > cfg.queue_max_samples {
        samples.drain(0..samples.len() - cfg.queue_max_samples);
    }
    let mut pings: Vec<PingResult> = Vec::new();
    let mut proxy_checks: Vec<proxy::ProxyCheckResult> = Vec::new();
    let mut ping_queue_capacity = MIN_PING_QUEUE_CAPACITY;
    let queue_tx = spawn_queue_writer(
        cfg.queue_file.clone(),
        samples.clone(),
        cfg.queue_max_samples,
    );
    let ping_interval_sec = Arc::new(AtomicU64::new(cfg.ping_sec));
    let probe_pool = Arc::new(pool::ProbePool::new());
    let (ping_rx, ping_plan_tx) = spawn_ping_worker(
        cfg.clone(),
        http.clone(),
        ping_interval_sec.clone(),
        Arc::clone(&probe_pool),
    );
    let update_rx = if cfg.once {
        None
    } else {
        Some(spawn_update_worker(
            cfg.clone(),
            http.clone(),
            UpdateRole::Telemetry,
        ))
    };
    let ws_uploader = if cfg.ws_enabled {
        Some(spawn_ws_uploader(cfg.clone()))
    } else {
        None
    };
    geoip::spawn_geoip_worker(cfg.clone(), http.clone());
    let mut last_report = Instant::now();
    let mut first_report = true;
    let mut uploading = false;
    let mut last_upload_failed = false;
    let mut last_successful_upload = Instant::now();
    let mut upload_started = Instant::now();
    let mut upload_generation: u64 = 0;
    let mut upload_body_buffer: Vec<u8> = Vec::new();
    let mut report_interval_sec = cfg.report_sec;
    let mut upload_failures: u32 = 0;
    let mut retry_sec = next_upload_retry_sec(1);
    let (upload_tx, upload_rx) = mpsc::channel::<UploadResult>();
    let sample_period = Duration::from_secs(cfg.sample_sec);
    let mut next_sample = Instant::now();

    loop {
        let sample = collector.sample();
        samples.push_back(sample.clone());
        if queue_tx.send(QueueCommand::Append(sample)).is_err() {
            eprintln!("{{\"ok\":false,\"queue_send_error\":\"writer thread stopped; sample not persisted\"}}");
        }
        if samples.len() > cfg.queue_max_samples {
            samples.pop_front();
        }

        while let Ok(result) = upload_rx.try_recv() {
            if result.generation != upload_generation {
                // A previous attempt was abandoned by the stall recovery
                // below; its late result must not consume samples or reset
                // the in-flight state of the newer attempt. Its recycled body
                // buffer is still safe to reuse.
                upload_body_buffer = result.body;
                continue;
            }
            uploading = false;
            upload_body_buffer = result.body;
            match result.result {
                Ok(upload) => {
                    if let Some(plan) = upload.ping_plan {
                        let _ = ping_plan_tx.send(plan);
                    }
                    if let Some(interval) = upload.ping_interval_sec {
                        apply_ping_interval(&ping_interval_sec, interval);
                    }
                    if let Some(interval) = upload.report_interval_sec {
                        report_interval_sec = normalize_report_interval(interval);
                    }
                    upload_failures = 0;
                    retry_sec = next_upload_retry_sec(1);
                    last_upload_failed = false;
                    last_successful_upload = Instant::now();
                    if let Err(error) = write_telemetry_progress(&cfg) {
                        eprintln!(
                            "{{\"ok\":false,\"telemetry_progress_write_error\":{}}}",
                            serde_json::to_string(&error.to_string())
                                .unwrap_or_else(|_| "\"write failed\"".into())
                        );
                    }
                    #[cfg(target_os = "linux")]
                    {
                        if let Err(error) = confirm_pending_update() {
                            eprintln!(
                                "{{\"ok\":false,\"update_confirmation_error\":{}}}",
                                serde_json::to_string(&error.to_string())
                                    .unwrap_or_else(|_| "\"update confirmation failed\"".into())
                            );
                        }
                    }
                    // Count-based drops stay correct across clock steps: a
                    // timestamp comparison would delete freshly sampled points
                    // after a backwards NTP correction.
                    let drop = result.sample_count.min(samples.len());
                    samples.drain(0..drop);
                    shrink_deque_capacity(&mut samples);
                    if queue_tx
                        .send(QueueCommand::AcknowledgeCount(result.sample_count))
                        .is_err()
                    {
                        eprintln!(
                            "{{\"ok\":false,\"queue_send_error\":\"writer thread stopped\"}}"
                        );
                    }
                    drop_ping_prefix(&mut pings, result.ping_count);
                    drop_proxy_prefix(&mut proxy_checks, result.proxy_count);
                    println!(
                        "{{\"ok\":true,\"submitted_at\":{},\"samples\":{},\"pings\":{},\"proxy_checks\":{}}}",
                        now_sec(),
                        result.sample_count,
                        result.ping_count,
                        result.proxy_count
                    );
                }
                Err(err) => {
                    if let Some(status) = terminal_upload_status(&err) {
                        // A permanently rejected batch (invalid payload,
                        // oversized body, ...) must not stay pinned at the
                        // head of the queue: every later upload would resend
                        // the same rejected prefix while newly sampled data
                        // never gets reported. Drop exactly the in-flight
                        // prefixes that were rejected and resume normal
                        // cadence; retryable failures below keep the backlog.
                        let rejected_samples = result.sample_count;
                        let drop = rejected_samples.min(samples.len());
                        samples.drain(0..drop);
                        shrink_deque_capacity(&mut samples);
                        if queue_tx
                            .send(QueueCommand::AcknowledgeCount(rejected_samples))
                            .is_err()
                        {
                            eprintln!(
                                "{{\"ok\":false,\"queue_send_error\":\"writer thread stopped\"}}"
                            );
                        }
                        drop_ping_prefix(&mut pings, result.ping_count);
                        drop_proxy_prefix(&mut proxy_checks, result.proxy_count);
                        upload_failures = 0;
                        retry_sec = next_upload_retry_sec(1);
                        last_upload_failed = false;
                        eprintln!(
                            "{{\"ok\":false,\"upload_rejected\":{},\"status\":{},\"dropped_samples\":{},\"dropped_pings\":{},\"dropped_proxy_checks\":{}}}",
                            json_string(&err.to_string()),
                            status,
                            drop,
                            result.ping_count,
                            result.proxy_count
                        );
                    } else {
                        upload_failures = upload_failures.saturating_add(1);
                        retry_sec = next_upload_retry_sec(upload_failures);
                        last_upload_failed = true;
                        eprintln!(
                            "{{\"ok\":false,\"error\":{},\"retry_sec\":{},\"upload_failures\":{}}}",
                            json_string(&err.to_string()),
                            retry_sec,
                            upload_failures
                        );
                    }
                }
            }
        }

        while let Ok(batch) = ping_rx.try_recv() {
            let expected_cycles = report_interval_sec
                .div_ceil(batch.interval_sec)
                .saturating_add(2) as usize;
            ping_queue_capacity = ping_queue_capacity
                .max(expected_cycles.saturating_mul(batch.results.len()))
                .min(MAX_PING_QUEUE_CAPACITY);
            pings.extend(batch.results);
            proxy_checks.extend(batch.proxy_results);
        }
        if pings.len() > ping_queue_capacity {
            let keep_from = pings.len().saturating_sub(ping_queue_capacity);
            pings.drain(0..keep_from);
            shrink_vec_capacity(&mut pings);
        }
        if proxy_checks.len() > MAX_PROXY_QUEUE_CAPACITY {
            let keep_from = proxy_checks.len().saturating_sub(MAX_PROXY_QUEUE_CAPACITY);
            proxy_checks.drain(0..keep_from);
            shrink_vec_capacity(&mut proxy_checks);
        }

        if let Some(rx) = &update_rx {
            while let Ok(check) = rx.try_recv() {
                match check.result {
                    Ok(UpdateOutcome::Current(version)) => println!(
                        "{{\"ok\":true,\"update\":\"current\",\"version\":{}}}",
                        json_string(&version)
                    ),
                    Ok(UpdateOutcome::AvailableManual(version)) => println!(
                        "{{\"ok\":true,\"update\":\"available_manual\",\"version\":{},\"command\":\"cftz update\"}}",
                        json_string(&version)
                    ),
                    Ok(UpdateOutcome::Managed(version)) => println!(
                        "{{\"ok\":true,\"update\":\"managed\",\"version\":{}}}",
                        json_string(&version)
                    ),
                    Ok(UpdateOutcome::PrivilegedRecovery(version)) => println!(
                        "{{\"ok\":true,\"update\":\"awaiting_privileged_recovery\",\"version\":{}}}",
                        json_string(&version)
                    ),
                    Ok(UpdateOutcome::TaskRunning(version)) => println!(
                        "{{\"ok\":true,\"update\":\"deferred\",\"reason\":\"task_running\",\"version\":{}}}",
                        json_string(&version)
                    ),
                    Ok(UpdateOutcome::Installed {
                        version,
                        executable,
                    }) => {
                        flush_sample_queue(&queue_tx)?;
                        println!(
                            "{{\"ok\":true,\"update\":\"installed\",\"version\":{},\"restarting\":true}}",
                            json_string(&version)
                        );
                        restart_after_update(&executable)?;
                        return Ok(());
                    }
                    Err(err) => eprintln!(
                        "{{\"ok\":false,\"update_error\":{},\"retry_sec\":{}}}",
                        json_string(&err.to_string()),
                        check.next_check_sec
                    ),
                }
            }
        }

        // A wedged upload thread used to block every later report forever on
        // nodes without a service manager to restart the process. Abandon it
        // after the transport timeouts have long passed; its late result is
        // ignored via the generation counter.
        if uploading && upload_started.elapsed() >= Duration::from_secs(UPLOAD_STALL_SEC) {
            eprintln!(
                "{{\"ok\":false,\"upload_stalled_sec\":{},\"recovering\":true}}",
                upload_started.elapsed().as_secs()
            );
            uploading = false;
        }

        let report_due = upload_report_due(
            first_report,
            cfg.once,
            samples.len(),
            last_upload_failed,
            last_report.elapsed(),
            Duration::from_secs(report_interval_sec),
            Duration::from_secs(retry_sec),
        );
        if !uploading && report_due {
            let upload_samples: Vec<_> = samples.iter().take(REPORT_MAX_SAMPLES).cloned().collect();
            let upload_pings = ping_upload_batch(&pings);
            let upload_proxy_checks = proxy_upload_batch(&proxy_checks);
            let mut metrics = collector.metrics(
                &hostname,
                Some(vps_info.clone()),
                &upload_samples,
                &upload_pings,
                &upload_proxy_checks,
            );
            metrics.samples = upload_samples.clone();
            metrics.stats = Some(aggregate(&upload_samples));
            let sample_count = upload_samples.len();
            let ping_count = upload_pings.len();
            let proxy_count = upload_proxy_checks.len();
            let cfg_for_upload = cfg.clone();
            let http_for_upload = http.clone();
            let ws_for_upload = ws_uploader.clone();
            let tx = upload_tx.clone();
            uploading = true;
            upload_started = Instant::now();
            upload_generation = upload_generation.wrapping_add(1);
            let generation = upload_generation;
            first_report = false;
            last_report = Instant::now();
            let body_buffer = std::mem::take(&mut upload_body_buffer);
            thread::spawn(move || {
                // A panic here must still resolve the in-flight upload state,
                // otherwise the loop would wait forever for a result that can
                // never arrive.
                let (result, body) = match catch_unwind(AssertUnwindSafe(|| {
                    submit(
                        &cfg_for_upload,
                        &http_for_upload,
                        ws_for_upload.as_ref(),
                        metrics,
                        body_buffer,
                    )
                })) {
                    Ok(Ok((upload, body))) => (Ok(upload), body),
                    Ok(Err(error)) => (Err(error), Vec::new()),
                    Err(_) => (Err(anyhow!("upload thread panicked")), Vec::new()),
                };
                let _ = tx.send(UploadResult {
                    result,
                    sample_count,
                    ping_count,
                    proxy_count,
                    generation,
                    body,
                });
            });
            if cfg.once {
                if let Ok(result) = upload_rx.recv() {
                    let upload = result.result?;
                    if let Some(plan) = upload.ping_plan {
                        let _ = ping_plan_tx.send(plan);
                    }
                    if let Some(interval) = upload.ping_interval_sec {
                        apply_ping_interval(&ping_interval_sec, interval);
                    }
                    if queue_tx
                        .send(QueueCommand::AcknowledgeCount(result.sample_count))
                        .is_err()
                    {
                        eprintln!(
                            "{{\"ok\":false,\"queue_send_error\":\"writer thread stopped\"}}"
                        );
                    }
                    drop_ping_prefix(&mut pings, result.ping_count);
                    drop_proxy_prefix(&mut proxy_checks, result.proxy_count);
                    flush_sample_queue(&queue_tx)?;
                    println!(
                        "{{\"ok\":true,\"submitted_at\":{},\"samples\":{},\"pings\":{},\"proxy_checks\":{}}}",
                        now_sec(),
                        result.sample_count,
                        result.ping_count,
                        result.proxy_count
                    );
                }
                break;
            }
        }

        // Self-healing watchdog: if uploads have failed for several report
        // periods the process is probably wedged on a dead connection. Exiting
        // non-zero hands the restart to systemd/OpenRC (or the privileged
        // manager health check), which is far more reliable than staying
        // silently offline while the manager keeps working.
        let stalled = last_successful_upload.elapsed();
        let stall_limit =
            Duration::from_secs(report_interval_sec.max(300).saturating_mul(3).min(3600));
        if !cfg.once && stalled >= stall_limit && telemetry_restart_available() {
            eprintln!(
                "{{\"ok\":false,\"telemetry_stalled_sec\":{},\"restarting\":true}}",
                stalled.as_secs()
            );
            std::process::exit(1);
        }

        let now = Instant::now();
        next_sample = advance_sample_deadline(next_sample, now, sample_period);
        thread::sleep(next_sample.saturating_duration_since(now));
    }
    Ok(())
}

fn telemetry_restart_available() -> bool {
    cfg!(target_os = "linux")
        && (Path::new("/run/systemd/system").is_dir()
            || Path::new("/sbin/rc-service").is_file()
            || Path::new("/usr/sbin/rc-service").is_file())
}

// The privileged Manager watches this file's mtime to notice a telemetry
// process that is still "active" from systemd's point of view but has wedged
// before its next successful upload.
fn spawn_disk_worker(disk_rows: DiskRowsCache) {
    supervisor::respawn_loop("disk-worker", move || run_disk_worker(&disk_rows));
}

fn run_disk_worker(disk_rows: &DiskRowsCache) -> bool {
    // Enumerating and refreshing mounts can block on a dead device; it
    // must never stall the sampling/upload loop.
    let mut disks = Disks::new_with_refreshed_list();
    loop {
        disks.refresh_list();
        disks.refresh();
        let rows = disks
            .list()
            .iter()
            .map(|disk| {
                (
                    disk.name().to_string_lossy().to_string(),
                    disk.mount_point().to_string_lossy().to_string(),
                    disk.total_space(),
                    disk.available_space(),
                    disk.is_removable(),
                )
            })
            .collect();
        if let Ok(mut guard) = disk_rows.lock() {
            *guard = rows;
        }
        thread::sleep(Duration::from_secs(60));
    }
}

/// The privileged manager watches the fixed system path; rootless installs have
/// no manager and keep the marker inside their writable state directory (or
/// skip it when there is no managed queue) so the report loop stops logging a
/// permission error on every successful upload.
fn telemetry_progress_path() -> Option<std::path::PathBuf> {
    let privileged = std::env::var("NIE_SLA_PRIVILEGED_UPDATER")
        .or_else(|_| std::env::var("NSTATUS_PRIVILEGED_UPDATER"))
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if privileged {
        return Some(std::path::PathBuf::from(crate::manager::TELEMETRY_PROGRESS));
    }
    for key in ["NIE_SLA_QUEUE_FILE", "NSTATUS_QUEUE_FILE"] {
        if let Ok(queue_file) = std::env::var(key) {
            let queue_path = std::path::PathBuf::from(queue_file);
            if let Some(parent) = queue_path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                return Some(parent.join("telemetry-progress"));
            }
        }
    }
    None
}

fn write_telemetry_progress(_cfg: &Config) -> Result<()> {
    let Some(path) = telemetry_progress_path() else {
        return Ok(());
    };
    let path = path.as_path();
    let temp = path.with_extension(format!("tmp-{}", std::process::id()));
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&temp)
        .with_context(|| format!("create {}", temp.display()))?;
    file.write_all(format!("{now}\n").as_bytes())
        .with_context(|| format!("write {}", temp.display()))?;
    file.sync_all()
        .with_context(|| format!("sync {}", temp.display()))?;
    drop(file);
    fs::rename(&temp, path).with_context(|| format!("install {}", path.display()))?;
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(directory) = fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
    Ok(())
}

impl Config {
    fn parse() -> Result<Self> {
        let mut cfg = Config {
            api: env_compat("NIE_SLA_API_BASE", "NSTATUS_API_BASE", ""),
            token: env_compat("NIE_SLA_AGENT_TOKEN", "NSTATUS_AGENT_TOKEN", ""),
            agent_id: env_compat("NIE_SLA_AGENT_ID", "NSTATUS_AGENT_ID", &hostname_string()),
            agent_label: env_compat(
                "NIE_SLA_AGENT_LABEL",
                "NSTATUS_AGENT_LABEL",
                &hostname_string(),
            ),
            sample_sec: env_u64_compat(
                "NIE_SLA_SAMPLE_SEC",
                "NSTATUS_SAMPLE_SEC",
                DEFAULT_SAMPLE_SEC,
            ),
            report_sec: env_u64_compat(
                "NIE_SLA_INTERVAL_SEC",
                "NSTATUS_INTERVAL_SEC",
                DEFAULT_REPORT_SEC,
            ),
            ping_sec: env_u64_compat("NIE_SLA_PING_SEC", "NSTATUS_PING_SEC", DEFAULT_PING_SEC),
            ping_target_refresh_sec: env_u64_compat(
                "NIE_SLA_PING_TARGET_REFRESH_SEC",
                "NSTATUS_PING_TARGET_REFRESH_SEC",
                DEFAULT_PING_TARGET_REFRESH_SEC,
            ),
            ping_targets: env_compat("NIE_SLA_PING_TARGETS", "NSTATUS_PING_TARGETS", "*"),
            queue_file: PathBuf::from(env_compat(
                "NIE_SLA_QUEUE_FILE",
                "NSTATUS_QUEUE_FILE",
                &default_queue_file(),
            )),
            queue_max_samples: env_u64_compat(
                "NIE_SLA_QUEUE_MAX_SAMPLES",
                "NSTATUS_QUEUE_MAX_SAMPLES",
                DEFAULT_QUEUE_MAX_SAMPLES as u64,
            ) as usize,
            update_check_sec: env_u64_compat(
                "NIE_SLA_UPDATE_CHECK_SEC",
                "NSTATUS_UPDATE_CHECK_SEC",
                DEFAULT_UPDATE_CHECK_SEC,
            ),
            ws_enabled: env_bool_compat("NIE_SLA_WS_ENABLED", "NSTATUS_WS_ENABLED", true),
            ws_encoding: parse_ws_encoding(&env_compat(
                "NIE_SLA_WS_ENCODING",
                "NSTATUS_WS_ENCODING",
                "json",
            ))?,
            once: false,
            task_runner_only: env_compat(
                "NIE_SLA_TASK_RUNNER_ONLY",
                "NSTATUS_TASK_RUNNER_ONLY",
                "",
            ) == "1",
        };

        let mut args = env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--api" => cfg.api = args.next().unwrap_or_default(),
                "--token" => cfg.token = args.next().unwrap_or_default(),
                "--agent-id" => cfg.agent_id = args.next().unwrap_or_default(),
                "--agent-label" => cfg.agent_label = args.next().unwrap_or_default(),
                "--sample-sec" => cfg.sample_sec = parse_u64(args.next(), cfg.sample_sec),
                "--report-sec" | "--interval" => {
                    cfg.report_sec = parse_u64(args.next(), cfg.report_sec)
                }
                "--ping-sec" => cfg.ping_sec = parse_u64(args.next(), cfg.ping_sec),
                "--ping-target-refresh-sec" => {
                    cfg.ping_target_refresh_sec =
                        parse_u64(args.next(), cfg.ping_target_refresh_sec)
                }
                "--ping-targets" => {
                    cfg.ping_targets = args.next().unwrap_or_else(|| "*".to_string())
                }
                "--queue-file" => cfg.queue_file = PathBuf::from(args.next().unwrap_or_default()),
                "--queue-max-samples" => {
                    cfg.queue_max_samples =
                        parse_u64(args.next(), cfg.queue_max_samples as u64) as usize
                }
                "--once" => cfg.once = true,
                "--no-ws" => cfg.ws_enabled = false,
                "--ws-encoding" => {
                    cfg.ws_encoding = parse_ws_encoding(&args.next().unwrap_or_default())?
                }
                "--task-runner-only" => cfg.task_runner_only = true,
                "--version" | "-V" => {
                    println!("v{}", AGENT_VERSION);
                    std::process::exit(0);
                }
                "--help" | "-h" => {
                    print_help();
                    std::process::exit(0);
                }
                _ => {}
            }
        }

        cfg.sample_sec = cfg.sample_sec.clamp(1, 3600);
        cfg.report_sec = cfg.report_sec.clamp(30, 3600);
        cfg.ping_sec = cfg.ping_sec.clamp(5, 300);
        cfg.ping_target_refresh_sec =
            normalize_ping_target_refresh_sec(cfg.ping_target_refresh_sec);
        cfg.queue_max_samples = cfg.queue_max_samples.clamp(REPORT_MAX_SAMPLES, 604_800);
        cfg.update_check_sec = cfg.update_check_sec.clamp(900, 86_400);
        if cfg.agent_id.is_empty() {
            cfg.agent_id = hostname_string();
        }
        if cfg.agent_label.is_empty() {
            cfg.agent_label = cfg.agent_id.clone();
        }
        cfg.api = normalize_api_base(
            &cfg.api,
            env_compat(
                "NIE_SLA_ALLOW_INSECURE_HTTP",
                "NSTATUS_ALLOW_INSECURE_HTTP",
                "",
            ) == "1",
        )?;
        cfg.agent_id = normalize_agent_id(&cfg.agent_id)?;
        cfg.agent_label = cfg.agent_label.chars().take(128).collect();
        Ok(cfg)
    }
}

impl Collector {
    fn new(disk_rows: DiskRowsCache) -> Self {
        let mut sys = System::new_all();
        sys.refresh_all();
        thread::sleep(Duration::from_millis(200));
        sys.refresh_cpu();
        Collector {
            sys,
            disk_rows,
            prev_net: None,
            prev_disk: None,
        }
    }

    fn sample(&mut self) -> SamplePoint {
        self.sys.refresh_cpu();
        self.sys.refresh_memory();

        let now = Instant::now();
        let (rx_raw, tx_raw) = platform::net_bytes();
        let (net_rx, net_tx) = rate_pair(&mut self.prev_net, now, rx_raw, tx_raw);
        let (read_raw, write_raw) = platform::disk_io_bytes();
        let (disk_read, disk_write) = rate_pair(&mut self.prev_disk, now, read_raw, write_raw);
        let (tcp_conns, udp_conns) = platform::connection_counts();
        let process_count = platform::process_count();
        let memory = self.memory();
        let disk = self.disk();
        let load = load_info();
        let thermal = platform::thermal_snapshot();

        SamplePoint {
            ts: now_sec(),
            cpu: round2(self.sys.global_cpu_info().cpu_usage() as f64),
            mem: memory.percent,
            disk: disk.percent,
            load: load.load1,
            load5: load.load5,
            load15: load.load15,
            net_rx,
            net_tx,
            tcp_conns,
            udp_conns,
            process_count,
            disk_read,
            disk_write,
            cpu_temp: thermal.cpu_temp_c,
            gpu_temp: thermal.gpu_temp_c,
            gpu_util: thermal.gpu_util,
            motherboard_temp: thermal.motherboard_temp_c,
            disk_temp: thermal.disk_temp_c,
            chipset_temp: thermal.chipset_temp_c,
        }
    }

    fn metrics(
        &mut self,
        hostname: &str,
        mut vps_info: Option<VpsInfo>,
        samples: &[SamplePoint],
        pings: &[PingResult],
        proxy_checks: &[proxy::ProxyCheckResult],
    ) -> Metrics {
        let latest = samples.last().cloned().unwrap_or_else(|| self.sample());
        // Disk totals and per-mount usage change while the Agent runs, but the
        // VpsInfo struct is only built once at startup. Refresh the dynamic
        // disk fields from the 60s disk worker on every report; static fields
        // (CPU model, memory size, OS, kernel) stay cached.
        let live_disk = self.disk();
        let live_disk_list = self.disk_list();
        if let Some(info) = vps_info.as_mut() {
            refresh_vps_disk_fields(info, &live_disk, &live_disk_list);
            let thermal = platform::thermal_snapshot();
            info.cpu_temp_c = thermal.cpu_temp_c;
            info.gpu_temp_c = thermal.gpu_temp_c;
            info.gpu_util = thermal.gpu_util;
            info.gpu_name = thermal.gpu_name;
            info.gpu_count = thermal.gpu_count;
            info.gpu_accessible = thermal.gpu_accessible;
            info.motherboard_temp_c = thermal.motherboard_temp_c;
            info.disk_temp_c = thermal.disk_temp_c;
            info.chipset_temp_c = thermal.chipset_temp_c;
            info.temperature_sensors = thermal.sensors;
        }
        self.sys.refresh_processes();
        let process_count = self.sys.processes().len();
        let thread_count = self
            .sys
            .processes()
            .values()
            .map(|process| process.tasks().map(|tasks| tasks.len()).unwrap_or(1))
            .sum();
        Metrics {
            hostname: hostname.to_string(),
            process_count,
            thread_count,
            cpu_percent: latest.cpu,
            memory: self.memory(),
            load: load_info(),
            disk: live_disk,
            net: NetInfo {
                rx_bytes_sec: latest.net_rx,
                tx_bytes_sec: latest.net_tx,
                rx_bytes: (platform::net_bytes().0 as i64 + traffic_correction_rx()).max(0) as u64,
                tx_bytes: (platform::net_bytes().1 as i64 + traffic_correction_tx()).max(0) as u64,
                tcp_conns: latest.tcp_conns,
                udp_conns: latest.udp_conns,
            },
            diskio: DiskIoInfo {
                read_bytes_sec: latest.disk_read,
                write_bytes_sec: latest.disk_write,
            },
            uptime_sec: System::uptime(),
            stats: None,
            samples: Vec::new(),
            vps_info,
            pings: pings.to_vec(),
            proxy_checks: proxy_checks.to_vec(),
        }
    }

    fn memory(&self) -> MemInfo {
        let total = bytes_to_mb(self.sys.total_memory());
        let used = bytes_to_mb(self.sys.used_memory());
        let swap_total = bytes_to_mb(self.sys.total_swap());
        let swap_used = bytes_to_mb(self.sys.used_swap());
        MemInfo {
            total_mb: total,
            used_mb: used,
            percent: pct(used as f64, total as f64),
            swap: if swap_total > 0 {
                Some(SwapInfo {
                    total_mb: swap_total,
                    used_mb: swap_used,
                    percent: pct(swap_used as f64, swap_total as f64),
                })
            } else {
                None
            },
        }
    }

    fn disk(&self) -> DiskInfo {
        let (summed, _) = consolidate_disk_rows(self.disk_rows());
        if summed.total_gb > 0.0 {
            return summed;
        }
        DiskInfo::default()
    }

    fn disk_rows(&self) -> Vec<(String, String, u64, u64, bool)> {
        self.disk_rows
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn disk_list(&self) -> Vec<DiskEntry> {
        consolidate_disk_rows(self.disk_rows()).1
    }

    fn vps_info(&mut self) -> VpsInfo {
        let memory = self.memory();
        let disk = self.disk();
        let disk_list = self.disk_list();
        let cpu_model = self
            .sys
            .cpus()
            .first()
            .map(|c| c.brand().to_string())
            .unwrap_or_default();
        let thermal = platform::thermal_snapshot();
        VpsInfo {
            cpu_model,
            cpu_cores: self.sys.cpus().len(),
            physical_cores: self
                .sys
                .physical_core_count()
                .unwrap_or_else(|| self.sys.cpus().len()),
            arch: env::consts::ARCH.to_string(),
            total_mem_mb: memory.total_mb,
            total_swap_mb: memory.swap.as_ref().map(|s| s.total_mb).unwrap_or(0),
            total_disk_gb: disk.total_gb,
            os: os_label(),
            kernel: System::kernel_version().unwrap_or_default(),
            virtualization: platform::virtualization(),
            gpu_name: thermal.gpu_name,
            gpu_count: thermal.gpu_count,
            gpu_accessible: thermal.gpu_accessible,
            cpu_temp_c: thermal.cpu_temp_c,
            gpu_temp_c: thermal.gpu_temp_c,
            gpu_util: thermal.gpu_util,
            motherboard_temp_c: thermal.motherboard_temp_c,
            disk_temp_c: thermal.disk_temp_c,
            chipset_temp_c: thermal.chipset_temp_c,
            temperature_sensors: thermal.sensors,
            disk_list,
        }
    }
}

#[cfg(test)]
fn select_mount_index(mount_points: &[&Path], preferred_paths: &[&Path]) -> Option<usize> {
    preferred_paths.iter().find_map(|preferred| {
        mount_points
            .iter()
            .enumerate()
            .filter(|(_, mount)| preferred.starts_with(mount))
            .max_by_key(|(_, mount)| mount.components().count())
            .map(|(index, _)| index)
    })
}

// Multi-disk reporting: dedupe mounts by backing device (bind mounts share the
// device), skip removable and pseudo devices, and sum the rest so multi-disk
// machines report real total capacity. Disk entries stay bounded for payload.
fn consolidate_disk_rows<I>(rows: I) -> (DiskInfo, Vec<DiskEntry>)
where
    I: IntoIterator<Item = (String, String, u64, u64, bool)>,
{
    let mut by_device: std::collections::HashMap<String, (String, u64, u64)> =
        std::collections::HashMap::new();
    for (device, mount, total, avail, removable) in rows {
        let name = device.trim_start_matches("/dev/");
        if removable
            || name.is_empty()
            || name.starts_with("loop")
            || name.starts_with("ram")
            || name.starts_with("zram")
            || name.starts_with("fuse")
            || name.starts_with("overlay")
        {
            continue;
        }
        if total == 0 {
            continue;
        }
        let entry = by_device
            .entry(device.clone())
            .or_insert((mount.clone(), total, avail));
        if total > entry.1 {
            *entry = (mount, total, avail);
        }
    }
    let mut rows: Vec<(String, String, u64, u64)> = by_device
        .into_iter()
        .map(|(device, (mount, total, avail))| (device, mount, total, avail))
        .collect();
    rows.sort_by(|a, b| b.2.cmp(&a.2).then(a.0.cmp(&b.0)));
    let mut entries: Vec<DiskEntry> = rows
        .iter()
        .map(|(device, mount, total, avail)| DiskEntry::from_parts(device, mount, *total, *avail))
        .collect();
    entries.truncate(16);
    let sum_total: u64 = rows.iter().map(|row| row.2).sum();
    let sum_avail: u64 = rows.iter().map(|row| row.3).sum();
    (disk_info(sum_total, sum_avail), entries)
}

/// Copies the live disk numbers into a cached `VpsInfo` so the dashboard shows
/// current usage instead of the snapshot taken when the Agent started.
fn refresh_vps_disk_fields(info: &mut VpsInfo, disk: &DiskInfo, disk_list: &[DiskEntry]) {
    if disk.total_gb > 0.0 {
        info.total_disk_gb = disk.total_gb;
    }
    if !disk_list.is_empty() {
        info.disk_list = disk_list.to_vec();
    }
}

impl DiskEntry {
    fn from_parts(device: &str, mount: &str, total: u64, avail: u64) -> Self {
        let info = disk_info(total, avail);
        DiskEntry {
            device: device.chars().take(32).collect(),
            mount: mount.chars().take(64).collect(),
            total_gb: info.total_gb,
            used_gb: info.used_gb,
        }
    }
}

fn disk_info(total: u64, avail: u64) -> DiskInfo {
    let avail = avail.min(total);
    let used = total.saturating_sub(avail);
    DiskInfo {
        total_gb: bytes_to_gb(total),
        used_gb: bytes_to_gb(used),
        avail_gb: bytes_to_gb(avail),
        percent: pct(used as f64, total as f64),
    }
}

fn spawn_ws_uploader(cfg: Config) -> WsUploader {
    let (tx, rx) = mpsc::sync_channel::<WsCommand>(WS_COMMAND_CHANNEL_CAPACITY);
    let rx = Arc::new(Mutex::new(rx));
    supervisor::respawn_loop("ws-uploader", move || run_ws_uploader(&cfg, &rx));
    WsUploader { tx }
}

fn run_ws_uploader(cfg: &Config, rx: &Mutex<mpsc::Receiver<WsCommand>>) -> bool {
    let mut socket = None;
    let mut retry = WsRetryState::default();
    loop {
        let received = match rx.lock() {
            Ok(guard) => guard.recv_timeout(Duration::from_secs(30)),
            Err(poisoned) => poisoned.into_inner().recv_timeout(Duration::from_secs(30)),
        };
        match received {
            Ok(WsCommand::Submit {
                body,
                binary,
                response,
            }) => {
                let result = if let Some(delay) = retry.retry_delay(Instant::now()) {
                    Err(anyhow!("WSS retry delayed for {}s", delay.as_secs().max(1)))
                } else {
                    let result = submit_ws_payload(cfg, &mut socket, body, binary);
                    if result.is_err() {
                        socket = None;
                        retry.record_failure(Instant::now());
                    } else {
                        retry.record_success();
                    }
                    result
                };
                let _ = response.send(result);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(ws) = socket.as_mut() {
                    if ws.send(Message::Ping(Vec::new().into())).is_err() {
                        socket = None;
                        retry.record_failure(Instant::now());
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return false,
        }
    }
}

fn submit_ws_payload(
    cfg: &Config,
    socket: &mut Option<
        tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    >,
    body: String,
    binary: Option<Vec<u8>>,
) -> Result<WsSubmitResponse> {
    if socket.is_none() {
        let ws_base = cfg
            .api
            .trim_end_matches('/')
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let url = format!(
            "{}/api/agent/metrics/ws?agent_id={}",
            ws_base,
            percent_encode_query(&cfg.agent_id)
        );
        let mut request = url
            .into_client_request()
            .context("build metrics WebSocket request")?;
        request.headers_mut().insert(
            "Authorization",
            tungstenite::http::HeaderValue::from_str(&auth_header(&cfg.token))
                .context("build metrics WebSocket authorization")?,
        );
        let (mut connected, _) =
            connect_ws_with_timeout(request).context("connect metrics WebSocket")?;
        set_ws_io_timeout(&mut connected)?;
        *socket = Some(connected);
    }
    let ws = socket.as_mut().expect("metrics WebSocket initialized");
    match binary {
        Some(payload) => ws
            .send(Message::Binary(payload.into()))
            .context("send binary metrics WebSocket frame")?,
        None => ws
            .send(Message::Text(body.into()))
            .context("send metrics WebSocket frame")?,
    }
    let deadline = Instant::now() + WS_SUBMIT_DEADLINE;
    let mut control_frames = 0usize;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(anyhow!("metrics WebSocket response deadline exceeded"));
        }
        let remaining = deadline
            .saturating_duration_since(now)
            .max(Duration::from_millis(100));
        set_ws_read_timeout(ws, Some(remaining))?;
        let message = ws.read().context("read metrics WebSocket response")?;
        match message {
            Message::Text(text) => {
                let value: serde_json::Value = serde_json::from_str(text.as_ref())
                    .context("parse metrics WebSocket response")?;
                if value.get("type").and_then(serde_json::Value::as_str) == Some("ready") {
                    control_frames += 1;
                    if control_frames > WS_MAX_CONTROL_FRAMES {
                        return Err(anyhow!("too many metrics WebSocket control frames"));
                    }
                    continue;
                }
                let parsed = parse_submit_response(text.as_ref());
                let _ = set_ws_read_timeout(ws, Some(WS_READ_TIMEOUT));
                return parsed;
            }
            Message::Ping(payload) => {
                control_frames += 1;
                if control_frames > WS_MAX_CONTROL_FRAMES {
                    return Err(anyhow!("too many metrics WebSocket control frames"));
                }
                ws.send(Message::Pong(payload))
                    .context("send metrics WebSocket pong")?;
            }
            Message::Close(frame) => {
                return Err(anyhow!("metrics WebSocket closed: {:?}", frame));
            }
            Message::Binary(_) | Message::Pong(_) | Message::Frame(_) => {
                control_frames += 1;
                if control_frames > WS_MAX_CONTROL_FRAMES {
                    return Err(anyhow!("too many metrics WebSocket control frames"));
                }
            }
        }
    }
}

fn ws_config() -> tungstenite::protocol::WebSocketConfig {
    // tungstenite eagerly allocates 128 KiB for reads and 128 KiB for writes on
    // every connection; submit responses are a few hundred bytes, so the
    // default would hold a quarter of a megabyte for nothing. Writes over 4 KiB
    // still go straight to the socket.
    let mut config = tungstenite::protocol::WebSocketConfig::default();
    config.read_buffer_size = 16 * 1024;
    config.write_buffer_size = 4 * 1024;
    config
}

fn connect_ws_with_timeout<Req: IntoClientRequest>(
    request: Req,
) -> Result<(
    tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    tungstenite::handshake::client::Response,
)> {
    let request = request
        .into_client_request()
        .context("build metrics WebSocket request")?;
    let host = request
        .uri()
        .host()
        .ok_or_else(|| anyhow!("metrics WebSocket URL has no host"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let scheme = request
        .uri()
        .scheme_str()
        .ok_or_else(|| anyhow!("metrics WebSocket URL has no scheme"))?;
    let port = request
        .uri()
        .port_u16()
        .unwrap_or(if scheme.eq_ignore_ascii_case("wss") {
            443
        } else {
            80
        });
    let addresses = (host.as_str(), port)
        .to_socket_addrs()
        .with_context(|| format!("resolve metrics WebSocket host {host}"))?;
    let mut last_error = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, WS_CONNECT_TIMEOUT) {
            Ok(stream) => {
                stream
                    .set_read_timeout(Some(WS_CONNECT_TIMEOUT))
                    .context("set WebSocket handshake read timeout")?;
                stream
                    .set_write_timeout(Some(WS_CONNECT_TIMEOUT))
                    .context("set WebSocket handshake write timeout")?;
                return tungstenite::client_tls_with_config(
                    request,
                    stream,
                    Some(ws_config()),
                    None,
                )
                .map_err(|error| anyhow!("WebSocket handshake failed: {error}"));
            }
            Err(error) => last_error = Some(error),
        }
    }
    Err(anyhow!(
        "could not connect to metrics WebSocket {host}:{port}: {}",
        last_error
            .map(|error| error.to_string())
            .unwrap_or_else(|| "no addresses resolved".into())
    ))
}

fn set_ws_read_timeout(
    ws: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    timeout: Option<Duration>,
) -> Result<()> {
    match ws.get_mut() {
        tungstenite::stream::MaybeTlsStream::Plain(stream) => {
            stream
                .set_read_timeout(timeout)
                .context("set metrics WebSocket read timeout")?;
        }
        tungstenite::stream::MaybeTlsStream::Rustls(stream) => {
            stream
                .sock
                .set_read_timeout(timeout)
                .context("set metrics WebSocket TLS read timeout")?;
        }
        _ => {}
    }
    Ok(())
}

fn set_ws_io_timeout(
    ws: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
) -> Result<()> {
    let read_timeout = Some(WS_READ_TIMEOUT);
    let write_timeout = Some(WS_READ_TIMEOUT);
    set_ws_read_timeout(ws, read_timeout)?;
    match ws.get_mut() {
        tungstenite::stream::MaybeTlsStream::Plain(stream) => {
            stream
                .set_write_timeout(write_timeout)
                .context("set metrics WebSocket write timeout")?;
        }
        tungstenite::stream::MaybeTlsStream::Rustls(stream) => {
            stream
                .sock
                .set_write_timeout(write_timeout)
                .context("set metrics WebSocket TLS write timeout")?;
        }
        _ => {}
    }
    Ok(())
}

fn submit(
    cfg: &Config,
    http: &HttpClient,
    ws: Option<&WsUploader>,
    metrics: Metrics,
    body_buffer: Vec<u8>,
) -> Result<(WsSubmitResponse, Vec<u8>)> {
    let agent_process_rss = platform::self_process_rss_bytes();
    let payload = serde_json::json!({
        "agent_id": cfg.agent_id,
        "agent_label": cfg.agent_label,
        "agent_version": format!("v{}", AGENT_VERSION),
        "capabilities": manager::reported_capabilities(cfg),
        "agent_process": { "rss_bytes": agent_process_rss },
        "metrics": metrics_json(&metrics),
    });
    let url = format!("{}/api/agent/metrics", cfg.api.trim_end_matches('/'));
    let mut body = body_buffer;
    body.clear();
    serde_json::to_writer(&mut body, &payload)
        .map_err(|err| anyhow!("serialize metrics payload: {}", err))?;
    let binary = (cfg.ws_encoding == WsEncoding::Protobuf).then(|| {
        telemetry_proto::encode_payload(
            &cfg.agent_id,
            &cfg.agent_label,
            &format!("v{}", AGENT_VERSION),
            &payload["capabilities"],
            &metrics,
            agent_process_rss,
        )
    });
    if let Some(uploader) = ws {
        let ws_body = String::from_utf8(body.clone())
            .map_err(|err| anyhow!("metrics payload is not utf8: {}", err))?;
        let (response_tx, response_rx) = mpsc::channel();
        if uploader
            .tx
            .try_send(WsCommand::Submit {
                body: ws_body,
                binary,
                response: response_tx,
            })
            .is_ok()
        {
            match response_rx.recv_timeout(Duration::from_secs(45)) {
                Ok(Ok(upload)) => {
                    println!(
                        "{{\"ok\":true,\"submitted_at\":{},\"transport\":\"ws\"}}",
                        now_sec()
                    );
                    return Ok((upload, body));
                }
                Ok(Err(err)) => {
                    eprintln!("WS metrics upload failed, falling back to HTTP: {}", err)
                }
                Err(err) => eprintln!("WS metrics upload timed out, falling back to HTTP: {}", err),
            }
        }
    }
    let response = http
        .post_json(
            &url,
            &cfg.token,
            std::str::from_utf8(&body)
                .map_err(|err| anyhow!("metrics payload is not utf8: {}", err))?,
        )
        .map_err(|err| anyhow!("submit failed for {}: {}", url, err))?;
    let upload = parse_submit_response(&response)?;
    println!(
        "{{\"ok\":true,\"submitted_at\":{},\"transport\":\"http\"}}",
        now_sec()
    );
    Ok((upload, body))
}

fn parse_submit_response(response: &str) -> Result<WsSubmitResponse> {
    let value: serde_json::Value =
        serde_json::from_str(response).context("parse metrics response JSON")?;
    if value.get("dropped").and_then(serde_json::Value::as_bool) == Some(true) {
        return Err(anyhow!(
            "Worker dropped only part of the metrics batch; retaining local samples"
        ));
    }
    if value.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        let message = value
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Worker rejected the metrics batch")
            .chars()
            .take(200)
            .collect::<String>();
        return Err(anyhow!(message));
    }
    let ping_interval_sec = value
        .get("ping_interval_sec")
        .and_then(serde_json::Value::as_u64)
        .filter(|value| (5..=300).contains(value));
    let report_interval_sec = value
        .get("report_interval_sec")
        .and_then(serde_json::Value::as_u64)
        .filter(|value| (10..=3600).contains(value))
        .or_else(|| {
            value
                .get("control")
                .and_then(|control| control.get("report_interval_sec"))
                .and_then(serde_json::Value::as_u64)
                .filter(|value| (10..=3600).contains(value))
        });
    if let Some(server_time) = value.get("server_time").and_then(serde_json::Value::as_i64) {
        learn_clock_offset(server_time);
    }
    if let Some(control) = value.get("control") {
        learn_traffic_correction(control);
    }
    if value.get("traffic_correction").is_some() {
        learn_traffic_correction(&value);
    }
    let ping_plan = value.get("control").and_then(parse_control_ping_plan);
    Ok(WsSubmitResponse {
        ping_interval_sec,
        report_interval_sec,
        ping_plan,
    })
}

fn learn_traffic_correction(value: &serde_json::Value) {
    let Some(correction) = value.get("traffic_correction") else {
        return;
    };
    let rx = correction
        .get("rx_bytes")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let tx = correction
        .get("tx_bytes")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    TRAFFIC_CORRECTION.store(rx, std::sync::atomic::Ordering::Relaxed);
    TRAFFIC_CORRECTION_TX.store(tx, std::sync::atomic::Ordering::Relaxed);
}

fn parse_control_ping_plan(value: &serde_json::Value) -> Option<PingPlan> {
    let targets = value
        .get("ping_targets")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let proxy_values = value
        .get("proxy_targets")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    if targets.is_empty() && proxy_values.is_empty() && value.get("ping_interval_sec").is_none() {
        return None;
    }
    let parsed = targets
        .iter()
        .take(MAX_CONTROL_PING_TARGETS)
        .filter_map(|item| {
            let id: String = item.get("id")?.as_str()?.chars().take(64).collect();
            if id.is_empty() {
                return None;
            }
            let target: String = item.get("target")?.as_str()?.chars().take(255).collect();
            let enabled = item
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let protocol = ping_protocol(item.get("protocol").and_then(|v| v.as_str()), &target)?;
            Some(PingTarget {
                id,
                target,
                enabled,
                protocol,
                expected_status: parse_expected_status(item.get("expected_status")),
            })
        })
        .filter(|target| target.enabled)
        .collect();
    let interval_sec = value
        .get("ping_interval_sec")
        .and_then(serde_json::Value::as_u64)
        .filter(|interval| (5..=300).contains(interval))
        .unwrap_or(DEFAULT_PING_SEC);
    let proxy_targets = proxy_values
        .iter()
        .take(MAX_CONTROL_PROXY_TARGETS)
        .filter_map(|item| match proxy::ProxyTarget::from_json(item) {
            Ok(target) if target.is_enabled() => Some(target),
            _ => None,
        })
        .collect();
    let proxy_interval_sec = value
        .get("proxy_interval_sec")
        .and_then(serde_json::Value::as_u64)
        .filter(|interval| (30..=900).contains(interval))
        .unwrap_or(DEFAULT_PROXY_SEC);
    let proxy_canary_host = value
        .get("proxy_canary_host")
        .and_then(serde_json::Value::as_str)
        .filter(|host| !host.trim().is_empty())
        .unwrap_or("example.com")
        .trim()
        .chars()
        .take(255)
        .collect();
    let proxy_canary_port = value
        .get("proxy_canary_port")
        .and_then(serde_json::Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
        .unwrap_or(443);
    let proxy_targets_valid = value.get("proxy_targets").is_some();
    Some(PingPlan {
        targets: parsed,
        interval_sec,
        proxy_targets,
        proxy_targets_valid,
        proxy_interval_sec,
        proxy_canary_host,
        proxy_canary_port,
    })
}

fn fetch_ping_targets(cfg: &Config, http: &HttpClient) -> Result<PingPlan> {
    let url = format!(
        "{}/api/agent/ping-targets?agent_id={}&probe_protocols=tcp%2Chttp",
        cfg.api.trim_end_matches('/'),
        percent_encode_query(&cfg.agent_id)
    );
    let text = http.get(&url, &cfg.token)?;
    if text.len() > MAX_CONTROL_RESPONSE_BYTES {
        return Err(anyhow!(
            "ping target response exceeds {MAX_CONTROL_RESPONSE_BYTES} bytes"
        ));
    }
    let value: serde_json::Value = serde_json::from_str(&text)?;
    if !value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let error = value
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Worker rejected ping target configuration");
        return Err(anyhow!("ping target API rejected request: {}", error));
    }
    let targets: Vec<PingTarget> = value
        .get("targets")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .take(MAX_CONTROL_PING_TARGETS)
        .filter_map(|item| {
            let id: String = item.get("id")?.as_str()?.chars().take(64).collect();
            if id.is_empty() {
                return None;
            }
            let target: String = item.get("target")?.as_str()?.chars().take(255).collect();
            let enabled = item
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let protocol = ping_protocol(item.get("protocol").and_then(|v| v.as_str()), &target)?;
            Some(PingTarget {
                id,
                target,
                enabled,
                protocol,
                expected_status: parse_expected_status(item.get("expected_status")),
            })
        })
        .filter(|t| t.enabled)
        .collect();
    let interval_sec = value
        .get("ping_interval_sec")
        .and_then(|item| item.as_u64())
        .filter(|interval| (5..=300).contains(interval))
        .unwrap_or(cfg.ping_sec);
    let (proxy_targets, proxy_canary_host, proxy_canary_port, proxy_targets_valid) =
        match fetch_proxy_targets(cfg, http) {
            Ok((targets, host, port)) => (targets, host, port, true),
            Err(error) => {
                eprintln!(
                    "proxy target refresh unavailable; keeping previous proxy targets: {error}"
                );
                (Vec::new(), "example.com".into(), 443, false)
            }
        };
    Ok(PingPlan {
        targets,
        interval_sec,
        proxy_targets,
        proxy_targets_valid,
        proxy_interval_sec: DEFAULT_PROXY_SEC,
        proxy_canary_host,
        proxy_canary_port,
    })
}

fn fetch_proxy_targets(
    cfg: &Config,
    http: &HttpClient,
) -> Result<(Vec<proxy::ProxyTarget>, String, u16)> {
    let url = format!(
        "{}/api/agent/proxy-targets?agent_id={}",
        cfg.api.trim_end_matches('/'),
        percent_encode_query(&cfg.agent_id)
    );
    let text = http.get(&url, &cfg.token)?;
    if text.len() > MAX_CONTROL_RESPONSE_BYTES {
        return Err(anyhow!(
            "proxy target response exceeds {MAX_CONTROL_RESPONSE_BYTES} bytes"
        ));
    }
    let value: serde_json::Value = serde_json::from_str(&text)?;
    if !value
        .get("ok")
        .and_then(|item| item.as_bool())
        .unwrap_or(false)
    {
        let error = value
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Worker rejected proxy target configuration");
        return Err(anyhow!("proxy target API rejected request: {error}"));
    }
    let targets = value
        .get("proxy_targets")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_CONTROL_PROXY_TARGETS)
        .filter_map(|item| match proxy::ProxyTarget::from_json(item) {
            Ok(target) if target.is_enabled() => Some(target),
            _ => None,
        })
        .collect();
    let host = value
        .get("proxy_canary_host")
        .and_then(serde_json::Value::as_str)
        .filter(|host| !host.trim().is_empty())
        .unwrap_or("example.com")
        .trim()
        .chars()
        .take(255)
        .collect();
    let port = value
        .get("proxy_canary_port")
        .and_then(serde_json::Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
        .unwrap_or(443);
    Ok((targets, host, port))
}

fn percent_encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

fn metrics_json(m: &Metrics) -> serde_json::Value {
    let mut value = serde_json::json!({
        "hostname": m.hostname,
        "process_count": m.process_count,
        "thread_count": m.thread_count,
        "cpu_percent": m.cpu_percent,
        "memory": mem_json(&m.memory),
        "load": { "load1": m.load.load1, "load5": m.load.load5, "load15": m.load.load15 },
        "disk": { "total_gb": m.disk.total_gb, "used_gb": m.disk.used_gb, "avail_gb": m.disk.avail_gb, "percent": m.disk.percent },
        "net": {
            "rx_bytes_sec": m.net.rx_bytes_sec,
            "tx_bytes_sec": m.net.tx_bytes_sec,
            "rx_bytes": m.net.rx_bytes,
            "tx_bytes": m.net.tx_bytes,
            "tcp_conns": m.net.tcp_conns,
            "udp_conns": m.net.udp_conns
        },
        "diskio": { "read_bytes_sec": m.diskio.read_bytes_sec, "write_bytes_sec": m.diskio.write_bytes_sec },
        "uptime_sec": m.uptime_sec
    });
    let obj = value.as_object_mut().expect("metrics json object");
    if let Some(stats) = &m.stats {
        obj.insert("stats".to_string(), agg_stats_json(stats));
    }
    if !m.samples.is_empty() {
        obj.insert(
            "samples".to_string(),
            serde_json::Value::Array(m.samples.iter().map(sample_json).collect()),
        );
    }
    if let Some(info) = &m.vps_info {
        obj.insert("vps_info".to_string(), vps_info_json(info));
    }
    if !m.pings.is_empty() {
        obj.insert("ping_series".to_string(), ping_series_json(&m.pings));
    }
    if !m.proxy_checks.is_empty() {
        obj.insert(
            "proxy_checks".to_string(),
            serde_json::Value::Array(m.proxy_checks.iter().map(proxy_check_json).collect()),
        );
    }
    value
}

fn mem_json(m: &MemInfo) -> serde_json::Value {
    let mut value =
        serde_json::json!({ "total_mb": m.total_mb, "used_mb": m.used_mb, "percent": m.percent });
    if let Some(swap) = &m.swap {
        value.as_object_mut().unwrap().insert(
            "swap".to_string(),
            serde_json::json!({
                "total_mb": swap.total_mb,
                "used_mb": swap.used_mb,
                "percent": swap.percent
            }),
        );
    }
    value
}

fn agg_stats_json(s: &AggStats) -> serde_json::Value {
    serde_json::json!({
        "cpu": stat_json(&s.cpu), "mem": stat_json(&s.mem), "disk": stat_json(&s.disk), "load": stat_json(&s.load),
        "net_rx": stat_json(&s.net_rx), "net_tx": stat_json(&s.net_tx), "tcp_conns": stat_json(&s.tcp_conns),
        "udp_conns": stat_json(&s.udp_conns), "disk_read": stat_json(&s.disk_read), "disk_write": stat_json(&s.disk_write)
    })
}

fn stat_json(s: &Stats) -> serde_json::Value {
    serde_json::json!({ "avg": s.avg, "max": s.max, "min": s.min })
}

fn sample_json(s: &SamplePoint) -> serde_json::Value {
    let mut value = serde_json::json!({
        "ts": s.ts, "cpu": s.cpu, "mem": s.mem, "disk": s.disk, "load": s.load,
        "load5": s.load5, "load15": s.load15, "process_count": s.process_count,
        "net_rx": s.net_rx, "net_tx": s.net_tx, "tcp_conns": s.tcp_conns, "udp_conns": s.udp_conns,
        "disk_read": s.disk_read, "disk_write": s.disk_write
    });
    let obj = value.as_object_mut().expect("sample json object");
    if let Some(v) = s.cpu_temp {
        obj.insert("cpu_temp".to_string(), serde_json::json!(v));
    }
    if let Some(v) = s.gpu_temp {
        obj.insert("gpu_temp".to_string(), serde_json::json!(v));
    }
    if let Some(v) = s.gpu_util {
        obj.insert("gpu_util".to_string(), serde_json::json!(v));
    }
    if let Some(v) = s.motherboard_temp {
        obj.insert("motherboard_temp".to_string(), serde_json::json!(v));
    }
    if let Some(v) = s.disk_temp {
        obj.insert("disk_temp".to_string(), serde_json::json!(v));
    }
    if let Some(v) = s.chipset_temp {
        obj.insert("chipset_temp".to_string(), serde_json::json!(v));
    }
    value
}

fn vps_info_json(v: &VpsInfo) -> serde_json::Value {
    let mut value = serde_json::json!({
        "cpu_model": v.cpu_model,
        "cpu_cores": v.cpu_cores,
        "physical_cores": v.physical_cores,
        "arch": v.arch,
        "total_mem_mb": v.total_mem_mb,
        "total_swap_mb": v.total_swap_mb,
        "total_disk_gb": v.total_disk_gb,
        "os": v.os,
        "kernel": v.kernel,
        "virtualization": v.virtualization
    });
    let obj = value.as_object_mut().expect("vps info json object");
    if !v.gpu_name.is_empty() {
        obj.insert("gpu_name".to_string(), serde_json::json!(v.gpu_name));
    }
    if v.gpu_count > 0 {
        obj.insert("gpu_count".to_string(), serde_json::json!(v.gpu_count));
    }
    if v.gpu_accessible {
        obj.insert("gpu_accessible".to_string(), serde_json::json!(true));
    }
    if !v.disk_list.is_empty() {
        let list: Vec<serde_json::Value> = v
            .disk_list
            .iter()
            .map(|entry| {
                serde_json::json!({
                    "device": entry.device,
                    "mount": entry.mount,
                    "total_gb": entry.total_gb,
                    "used_gb": entry.used_gb,
                })
            })
            .collect();
        obj.insert("disk_list".to_string(), serde_json::json!(list));
    }
    if let Some(t) = v.cpu_temp_c {
        obj.insert("cpu_temp_c".to_string(), serde_json::json!(t));
    }
    if let Some(t) = v.gpu_temp_c {
        obj.insert("gpu_temp_c".to_string(), serde_json::json!(t));
    }
    if let Some(u) = v.gpu_util {
        obj.insert("gpu_util".to_string(), serde_json::json!(u));
    }
    if let Some(t) = v.motherboard_temp_c {
        obj.insert("motherboard_temp_c".to_string(), serde_json::json!(t));
    }
    if let Some(t) = v.disk_temp_c {
        obj.insert("disk_temp_c".to_string(), serde_json::json!(t));
    }
    if let Some(t) = v.chipset_temp_c {
        obj.insert("chipset_temp_c".to_string(), serde_json::json!(t));
    }
    if !v.temperature_sensors.is_empty() {
        obj.insert(
            "temperature_sensors".to_string(),
            serde_json::Value::Array(
                v.temperature_sensors
                    .iter()
                    .map(|sensor| {
                        serde_json::json!({
                            "id": sensor.id,
                            "label": sensor.label,
                            "kind": sensor.kind,
                            "temp_c": sensor.temp_c
                        })
                    })
                    .collect(),
            ),
        );
    }
    value
}

fn ping_series_json(pings: &[PingResult]) -> serde_json::Value {
    let mut grouped: BTreeMap<&str, Vec<&PingResult>> = BTreeMap::new();
    for ping in pings {
        grouped.entry(&ping.target_id).or_default().push(ping);
    }
    serde_json::Value::Array(
        grouped
            .into_iter()
            .map(|(target_id, mut points)| {
                points.sort_by_key(|point| point.ts);
                let t0 = points.first().map(|point| point.ts).unwrap_or(0);
                serde_json::json!({
                    "target_id": target_id,
                    "t0": t0,
                    "dt": points.iter().map(|point| point.ts - t0).collect::<Vec<_>>(),
                    "latency_ms": points.iter().map(|point| point.latency_ms).collect::<Vec<_>>(),
                    "ok": points.iter().map(|point| u8::from(point.ok)).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

fn proxy_check_json(check: &proxy::ProxyCheckResult) -> serde_json::Value {
    let mut value = serde_json::json!({
        "target_id": check.target_id,
        "name": check.name,
        "protocol": check.protocol,
        "ts": check.ts,
        "ok": check.ok,
        "stage": check.stage,
    });
    let object = value.as_object_mut().expect("proxy check json object");
    if let Some(latency) = check.latency_ms {
        object.insert("latency_ms".into(), serde_json::json!(latency));
    }
    if let Some(handshake) = check.handshake_ms {
        object.insert("handshake_ms".into(), serde_json::json!(handshake));
    }
    if let Some(first_byte) = check.first_byte_ms {
        object.insert("first_byte_ms".into(), serde_json::json!(first_byte));
    }
    if let Some(total) = check.total_ms {
        object.insert("total_ms".into(), serde_json::json!(total));
    }
    if let Some(error) = &check.error {
        object.insert("error".into(), serde_json::json!(error));
    }
    value
}

impl HttpClient {
    fn new() -> Self {
        Self {
            ipv4: build_http_agent(IpFamily::Ipv4Only),
            ipv6: build_http_agent(IpFamily::Ipv6Only),
            public_ipv4: build_public_http_agent(IpFamily::Ipv4Only),
            public_ipv6: build_public_http_agent(IpFamily::Ipv6Only),
            probe_ipv4: build_probe_http_agent(IpFamily::Ipv4Only),
            probe_ipv6: build_probe_http_agent(IpFamily::Ipv6Only),
        }
    }

    fn request_with_ip_fallback<T>(
        &self,
        request: impl Fn(&ureq::Agent) -> std::result::Result<T, ureq::Error>,
    ) -> std::result::Result<T, ureq::Error> {
        match request(&self.ipv4) {
            Err(err) if should_try_other_ip_family(&err) => request(&self.ipv6),
            result => result,
        }
    }

    fn get(&self, url: &str, token: &str) -> Result<String> {
        let mut res = self
            .request_with_ip_fallback(|agent| {
                agent
                    .get(url)
                    .header("Authorization", auth_header(token))
                    .call()
            })
            .map_err(|err| http_error("GET", url, err))?;
        read_api_response(res.body_mut(), "GET", url)
    }

    fn post_json(&self, url: &str, token: &str, body: &str) -> Result<String> {
        let mut res = self
            .request_with_ip_fallback(|agent| {
                agent
                    .post(url)
                    .header("Authorization", auth_header(token))
                    .header("Content-Type", "application/json")
                    .send(body)
            })
            .map_err(|err| http_error("POST", url, err))?;
        read_api_response(res.body_mut(), "POST", url)
    }

    fn get_public(&self, url: &str) -> Result<String> {
        let bytes = self.get_public_bytes_limited(url, 1024 * 1024)?;
        String::from_utf8(bytes).with_context(|| format!("HTTP GET from {} was not UTF-8", url))
    }

    #[cfg(target_os = "linux")]
    fn get_public_bytes(&self, url: &str) -> Result<Vec<u8>> {
        self.get_public_bytes_limited(url, 32 * 1024 * 1024)
    }

    fn get_public_bytes_limited(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let mut current = validate_public_download_url(url)?;
        for redirect_count in 0..=4 {
            let mut res = self
                .request_with_public_ip_fallback(|agent| agent.get(&current).call())
                .map_err(|err| http_error("GET", &current, err))?;
            if res.status().is_redirection() {
                let location = res
                    .headers()
                    .get("location")
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(|| anyhow!("public download redirect has no valid Location"))?;
                if redirect_count >= 4 {
                    return Err(anyhow!("too many public download redirects"));
                }
                current = resolve_public_redirect(&current, location)?;
                continue;
            }
            if res.get_uri().scheme_str() != Some("https") {
                return Err(anyhow!("public download redirected away from HTTPS"));
            }
            let mut bytes = Vec::with_capacity(max_bytes.min(64 * 1024));
            res.body_mut()
                .as_reader()
                .take(max_bytes.saturating_add(1) as u64)
                .read_to_end(&mut bytes)
                .with_context(|| format!("HTTP GET failed while reading {}", current))?;
            if bytes.len() > max_bytes {
                return Err(anyhow!("HTTP response from {} exceeds size limit", current));
            }
            return Ok(bytes);
        }
        Err(anyhow!("too many public download redirects"))
    }

    fn request_with_public_ip_fallback<T>(
        &self,
        request: impl Fn(&ureq::Agent) -> std::result::Result<T, ureq::Error>,
    ) -> std::result::Result<T, ureq::Error> {
        match request(&self.public_ipv4) {
            Err(err) if should_try_other_ip_family(&err) => request(&self.public_ipv6),
            result => result,
        }
    }

    fn probe(&self, url: &str, expected: &[u16]) -> std::result::Result<u128, HttpProbeError> {
        let started = Instant::now();
        let response = match self.probe_ipv4.get(url).call() {
            Err(err) if should_try_other_ip_family(&err) => self.probe_ipv6.get(url).call(),
            result => result,
        };
        // Transport failures keep their historical silent-failure shape. A
        // policy denial is surfaced so operators can see why a target is
        // skipped and how to opt in to private probes on this host.
        let value = response.map_err(|err| match err {
            ureq::Error::Io(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                HttpProbeError::Blocked(error.to_string())
            }
            _ => HttpProbeError::Transport,
        })?;
        let status = value.status().as_u16();
        if http_status_matches(status, expected) {
            Ok(started.elapsed().as_millis())
        } else {
            Err(HttpProbeError::UnexpectedStatus(unexpected_status_message(
                status, expected,
            )))
        }
    }
}

fn validate_public_download_url(value: &str) -> Result<String> {
    let uri: Uri = value
        .parse()
        .map_err(|_| anyhow!("public download URL is invalid"))?;
    if uri.scheme_str() != Some("https")
        || uri.host().is_none()
        || uri
            .authority()
            .is_some_and(|value| value.as_str().contains('@'))
    {
        return Err(anyhow!(
            "public download URL must use HTTPS without credentials"
        ));
    }
    let host = uri.host().unwrap_or_default().trim_matches(['[', ']']);
    if host.is_empty() || is_restricted_hostname(host) {
        return Err(anyhow!(
            "public download URL cannot target a private or reserved host"
        ));
    }
    let port = uri.port_u16().unwrap_or(443);
    let addresses = (host, port)
        .to_socket_addrs()
        .with_context(|| format!("could not resolve public download host {}", host))?
        .collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| is_restricted_ip(address.ip()))
    {
        return Err(anyhow!(
            "public download URL resolves to a private or reserved address"
        ));
    }
    Ok(uri.to_string())
}

fn resolve_public_redirect(current: &str, location: &str) -> Result<String> {
    let location = location.trim();
    if location.starts_with("https://") {
        return validate_public_download_url(location);
    }
    let base: Uri = current
        .parse()
        .map_err(|_| anyhow!("current public download URL is invalid"))?;
    let authority = base
        .authority()
        .ok_or_else(|| anyhow!("public download redirect has no authority"))?;
    let path = if location.starts_with('/') {
        location.to_string()
    } else if location.starts_with('?') {
        format!("{}{}", base.path(), location)
    } else {
        return Err(anyhow!(
            "public download redirect must remain an absolute HTTPS URL or root-relative path"
        ));
    };
    validate_public_download_url(&format!("https://{}{}", authority, path))
}

pub(crate) fn is_restricted_hostname(host: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized == "metadata.google.internal"
}

/// Local opt-in for operators who intentionally monitor private, loopback or
/// link-local infrastructure. This is read from the Agent host environment
/// only; the control plane cannot enable it.
pub(crate) const ALLOW_PRIVATE_PING_ENV: &str = "NIE_SLA_ALLOW_PRIVATE_PING";

pub(crate) fn allow_private_ping_enabled() -> bool {
    matches!(
        env_compat(ALLOW_PRIVATE_PING_ENV, "NSTATUS_ALLOW_PRIVATE_PING", "",)
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes" | "on"
    )
}

pub(crate) fn private_target_block_message(target: &str) -> String {
    format!(
        "blocked non-public probe target {}: only global unicast addresses are allowed by default; set {}=1 on this Agent host to explicitly allow private, loopback or link-local probes",
        target, ALLOW_PRIVATE_PING_ENV
    )
}

/// Resolve a control-plane supplied host and reject it unless every resolved
/// address is global unicast (or the local private-probe opt-in is enabled).
/// The default-deny check covers special-purpose IPv4 and IPv6 ranges as well
/// as IPv4-mapped, NAT64 and 6to4 addresses that embed a restricted IPv4.
pub(crate) fn validate_probe_host(
    host: &str,
    port: u16,
    allow_private: bool,
) -> std::result::Result<Vec<SocketAddr>, String> {
    let trimmed = host.trim();
    let host = trimmed
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(trimmed);
    if host.is_empty() {
        return Err("probe target host is empty".to_string());
    }
    if !allow_private && is_restricted_hostname(host) {
        return Err(private_target_block_message(host));
    }
    let addresses = (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("could not resolve probe target {}: {}", host, error))?
        .collect::<Vec<_>>();
    if addresses.is_empty() {
        return Err(format!("probe target {} resolved to no addresses", host));
    }
    if !allow_private
        && addresses
            .iter()
            .any(|address| is_restricted_ip(address.ip()))
    {
        return Err(private_target_block_message(host));
    }
    Ok(addresses)
}

pub(crate) fn is_restricted_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => {
            let octets = value.octets();
            value.is_private()
                || value.is_loopback()
                || value.is_link_local()
                || value.is_unspecified()
                || value.is_multicast()
                || value.is_broadcast()
                || octets[0] == 0
                || octets[0] >= 240
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
                || (octets[0] == 169 && octets[1] == 254)
                || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
                || (octets[0] == 192 && octets[1] == 0 && octets[2] == 2)
                || (octets[0] == 192 && octets[1] == 88 && octets[2] == 99)
                || (octets[0] == 198 && (18..=19).contains(&octets[1]))
                || (octets[0] == 198 && octets[1] == 51 && octets[2] == 100)
                || (octets[0] == 203 && octets[1] == 0 && octets[2] == 113)
        }
        IpAddr::V6(value) => {
            let segments = value.segments();
            if value.is_loopback()
                || value.is_unspecified()
                || value.is_multicast()
                || value.is_unique_local()
                || value.is_unicast_link_local()
                || (segments[0] & 0xffc0) == 0xfec0
            {
                return true;
            }
            if let Some(mapped) = value.to_ipv4_mapped() {
                return is_restricted_ip(IpAddr::V4(mapped));
            }
            if let Some(compatible) = value.to_ipv4() {
                return is_restricted_ip(IpAddr::V4(compatible));
            }
            // 6to4 (2002::/16) embeds the IPv4 endpoint in the next 32 bits.
            if segments[0] == 0x2002 {
                let embedded = Ipv4Addr::new(
                    (segments[1] >> 8) as u8,
                    segments[1] as u8,
                    (segments[2] >> 8) as u8,
                    segments[2] as u8,
                );
                return is_restricted_ip(IpAddr::V4(embedded));
            }
            // NAT64 well-known prefix (64:ff9b::/96) embeds IPv4 in the last
            // 32 bits; local-use NAT64 (64:ff9b:1::/48) is not globally routed.
            if segments[0] == 0x0064 && segments[1] == 0xff9b {
                if segments[2] == 0x0001 {
                    return true;
                }
                if segments[2] == 0 && segments[3] == 0 && segments[4] == 0 && segments[5] == 0 {
                    let embedded = Ipv4Addr::new(
                        (segments[6] >> 8) as u8,
                        segments[6] as u8,
                        (segments[7] >> 8) as u8,
                        segments[7] as u8,
                    );
                    return is_restricted_ip(IpAddr::V4(embedded));
                }
            }
            // 100::/64 discard-only, Teredo, benchmarking, ORCHID, documentation,
            // 6bone and the remaining ::/8 special-purpose forms.
            segments[0] == 0
                || (segments[0] == 0x0100
                    && segments[1] == 0
                    && segments[2] == 0
                    && segments[3] == 0)
                || (segments[0] == 0x2001
                    && (segments[1] == 0x0000
                        || (segments[1] == 0x0002 && segments[2] == 0)
                        || ((segments[1] & 0xfff0) == 0x0010)
                        || ((segments[1] & 0xfff0) == 0x0020)
                        || segments[1] == 0x0db8))
                || (segments[0] == 0x3fff && (segments[1] & 0xf000) == 0)
                || segments[0] == 0x3ffe
        }
    }
}

fn build_http_agent(ip_family: IpFamily) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .user_agent(format!("NIE-SLA-Agent/{}", AGENT_VERSION))
        .ip_family(ip_family)
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_send_request(Some(Duration::from_secs(10)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_recv_body(Some(Duration::from_secs(30)))
        .build();
    ureq::Agent::new_with_config(config)
}

fn build_public_http_agent(ip_family: IpFamily) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .user_agent(format!("NIE-SLA-Agent/{}", AGENT_VERSION))
        .ip_family(ip_family)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_send_request(Some(Duration::from_secs(10)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_recv_body(Some(Duration::from_secs(30)))
        .build();
    ureq::Agent::with_parts(config, DefaultConnector::default(), PublicDownloadResolver)
}

/// Public downloads must connect to the exact address that was checked to be
/// public. The default resolver would resolve the hostname a second time at
/// connection time, leaving a DNS-rebinding window between the URL check in
/// [`validate_public_download_url`] and the actual connection. This resolver
/// filters every resolved address and hands the surviving addresses straight
/// to the connector, so a swapped-in private address can never be dialed.
#[derive(Debug)]
struct PublicDownloadResolver;

impl Resolver for PublicDownloadResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &UreqConfig,
        _timeout: NextTimeout,
    ) -> std::result::Result<ResolvedSocketAddrs, ureq::Error> {
        let host = uri
            .host()
            .ok_or(ureq::Error::HostNotFound)?
            .trim_matches(['[', ']']);
        let port = uri.port_u16().unwrap_or(443);
        let mut resolved = self.empty();
        for address in public_download_addresses(host, port, config.ip_family())? {
            if resolved.len() >= 16 {
                break;
            }
            resolved.push(address);
        }
        if resolved.is_empty() {
            Err(ureq::Error::HostNotFound)
        } else {
            Ok(resolved)
        }
    }
}

fn public_download_addresses(
    host: &str,
    port: u16,
    family: IpFamily,
) -> std::result::Result<Vec<SocketAddr>, ureq::Error> {
    let addresses = (host, port)
        .to_socket_addrs()
        .map_err(|_| ureq::Error::HostNotFound)?;
    Ok(family
        .keep_wanted(addresses)
        .filter(|address| !is_restricted_ip(address.ip()))
        .collect())
}

/// Resolver used by HTTP(S) ping probes. Every DNS answer is validated before
/// a socket is opened (including redirect hops, which ureq resolves through
/// this resolver again), and the connector receives only the validated
/// addresses so it cannot perform a second lookup for a rebinding domain.
/// The Agent's environment proxy is deliberately disabled for probes: probes
/// are direct measurements and a proxy would bypass both the address check
/// and the target's real latency/status semantics.
#[derive(Debug)]
struct ProbeTargetResolver {
    allow_private: bool,
}

impl Resolver for ProbeTargetResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &UreqConfig,
        _timeout: NextTimeout,
    ) -> std::result::Result<ResolvedSocketAddrs, ureq::Error> {
        let host = uri
            .host()
            .ok_or(ureq::Error::HostNotFound)?
            .trim_matches(['[', ']']);
        if host.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        let port = uri.port_u16().unwrap_or_else(|| {
            if uri.scheme_str() == Some("http") {
                80
            } else {
                443
            }
        });
        if !self.allow_private && is_restricted_hostname(host) {
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                private_target_block_message(host),
            )));
        }
        let addresses = (host, port)
            .to_socket_addrs()
            .map_err(|_| ureq::Error::HostNotFound)?
            .collect::<Vec<_>>();
        if addresses.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        if !self.allow_private
            && addresses
                .iter()
                .any(|address| is_restricted_ip(address.ip()))
        {
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                private_target_block_message(&format!("{}:{}", host, port)),
            )));
        }
        let mut resolved = self.empty();
        for address in config.ip_family().keep_wanted(addresses.into_iter()) {
            if resolved.len() >= 16 {
                break;
            }
            resolved.push(address);
        }
        if resolved.is_empty() {
            Err(ureq::Error::HostNotFound)
        } else {
            Ok(resolved)
        }
    }
}

fn build_probe_http_agent(ip_family: IpFamily) -> ureq::Agent {
    build_probe_http_agent_with_policy(ip_family, allow_private_ping_enabled())
}

fn build_probe_http_agent_with_policy(ip_family: IpFamily, allow_private: bool) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .user_agent(format!("NIE-SLA-Agent/{}", AGENT_VERSION))
        .ip_family(ip_family)
        .proxy(None)
        .timeout_connect(Some(TCP_PING_TIMEOUT))
        .timeout_send_request(Some(TCP_PING_TIMEOUT))
        .timeout_recv_response(Some(TCP_PING_TIMEOUT))
        .timeout_recv_body(Some(TCP_PING_TIMEOUT))
        .build();
    ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        ProbeTargetResolver { allow_private },
    )
}

fn should_try_other_ip_family(err: &ureq::Error) -> bool {
    matches!(
        err,
        ureq::Error::HostNotFound
            | ureq::Error::ConnectionFailed
            | ureq::Error::Timeout(_)
            | ureq::Error::Io(_)
    )
}

fn auth_header(token: &str) -> String {
    format!("Bearer {}", token)
}

fn http_error(method: &str, url: &str, err: ureq::Error) -> anyhow::Error {
    // Keep the typed ureq::Error in the anyhow chain. Callers such as the
    // pending task result flush need to distinguish terminal HTTP statuses
    // from transient transport/5xx failures; formatting the error into a
    // plain string dropped that type and made every 4xx look retryable.
    let message = format!("HTTP {} failed for {}: {}", method, url, err);
    anyhow::Error::new(err).context(message)
}

// API responses are normally small JSON documents. Bound the read so a
// misbehaving endpoint (or a compromised API host) cannot stream an
// arbitrarily large body into memory before parsing.
const API_RESPONSE_MAX_BYTES: u64 = 4 * 1024 * 1024;

fn read_api_response(body: &mut ureq::Body, method: &str, url: &str) -> Result<String> {
    body.with_config()
        .limit(API_RESPONSE_MAX_BYTES)
        .read_to_string()
        .with_context(|| format!("HTTP {method} failed while reading {url}"))
}

fn spawn_ping_worker(
    cfg: Config,
    http: HttpClient,
    ping_interval_sec: Arc<AtomicU64>,
    probe_pool: Arc<pool::ProbePool>,
) -> (mpsc::Receiver<PingBatch>, mpsc::Sender<PingPlan>) {
    let (tx, rx) = mpsc::channel();
    let (plan_tx, plan_rx) = mpsc::channel::<PingPlan>();
    let plan_rx = Arc::new(Mutex::new(plan_rx));
    supervisor::respawn_loop("ping-worker", move || {
        run_ping_worker(&cfg, &http, &ping_interval_sec, &tx, &plan_rx, &probe_pool)
    });
    (rx, plan_tx)
}

fn run_ping_worker(
    cfg: &Config,
    http: &HttpClient,
    ping_interval_sec: &AtomicU64,
    tx: &mpsc::Sender<PingBatch>,
    plan_rx: &Mutex<mpsc::Receiver<PingPlan>>,
    probe_pool: &pool::ProbePool,
) -> bool {
    let mut targets = Vec::new();
    let mut proxy_targets = Vec::new();
    let mut proxy_interval_sec = DEFAULT_PROXY_SEC;
    let mut proxy_canary_host = "example.com".to_string();
    let mut proxy_canary_port = 443_u16;
    let refresh_period = Duration::from_secs(cfg.ping_target_refresh_sec);
    let mut last_refresh = Instant::now() - refresh_period;
    let mut last_ping = Instant::now() - Duration::from_secs(cfg.ping_sec);
    let mut last_proxy = Instant::now() - Duration::from_secs(DEFAULT_PROXY_SEC);
    loop {
        loop {
            let plan = match plan_rx.lock() {
                Ok(guard) => guard.try_recv(),
                Err(poisoned) => poisoned.into_inner().try_recv(),
            };
            let plan = match plan {
                Ok(plan) => plan,
                Err(_) => break,
            };
            apply_ping_interval(ping_interval_sec, plan.interval_sec);
            targets = plan.targets;
            if plan.proxy_targets_valid {
                proxy_targets = plan.proxy_targets;
                proxy_interval_sec = plan.proxy_interval_sec.clamp(30, 900);
                proxy_canary_host = plan.proxy_canary_host;
                proxy_canary_port = plan.proxy_canary_port;
                last_proxy = Instant::now() - Duration::from_secs(proxy_interval_sec);
            }
            last_refresh = Instant::now();
        }
        if last_refresh.elapsed() >= refresh_period {
            match fetch_ping_targets(cfg, http) {
                Ok(plan) => {
                    apply_ping_interval(ping_interval_sec, plan.interval_sec);
                    targets = plan.targets;
                    if plan.proxy_targets_valid {
                        proxy_targets = plan.proxy_targets;
                        proxy_interval_sec = plan.proxy_interval_sec.clamp(30, 900);
                        proxy_canary_host = plan.proxy_canary_host;
                        proxy_canary_port = plan.proxy_canary_port;
                        last_proxy = Instant::now() - Duration::from_secs(proxy_interval_sec);
                    }
                    last_refresh = Instant::now();
                }
                Err(error) => {
                    let retry_after = ping_target_refresh_retry_after(refresh_period);
                    eprintln!(
                        "ping target refresh failed; retrying in {}s: {}",
                        retry_after.as_secs(),
                        error
                    );
                    last_refresh = Instant::now() - refresh_period.saturating_sub(retry_after);
                }
            }
        }
        let interval = current_ping_interval(ping_interval_sec);
        let ping_due = last_ping.elapsed() >= Duration::from_secs(interval);
        let proxy_period = Duration::from_secs(proxy_interval_sec.clamp(30, 900));
        let proxy_due = last_proxy.elapsed() >= proxy_period;
        if ping_due || proxy_due {
            if tx
                .send(PingBatch {
                    results: if ping_due {
                        run_pings(probe_pool, &targets, &cfg.ping_targets, http)
                    } else {
                        Vec::new()
                    },
                    proxy_results: if proxy_due {
                        proxy::run_proxy_checks(
                            probe_pool,
                            &proxy_targets,
                            &proxy_canary_host,
                            proxy_canary_port,
                        )
                    } else {
                        Vec::new()
                    },
                    interval_sec: interval,
                })
                .is_err()
            {
                return false;
            }
            if ping_due {
                last_ping = Instant::now();
            }
            if proxy_due {
                last_proxy = Instant::now();
            }
        }
        thread::sleep(next_ping_worker_sleep(
            last_refresh.elapsed(),
            refresh_period,
            last_ping.elapsed(),
            Duration::from_secs(current_ping_interval(ping_interval_sec)),
            last_proxy.elapsed(),
            proxy_period,
        ));
    }
}

fn current_ping_interval(interval: &AtomicU64) -> u64 {
    interval.load(Ordering::Relaxed).clamp(5, 300)
}

fn apply_ping_interval(interval: &AtomicU64, value: u64) {
    if (5..=300).contains(&value) {
        interval.store(value, Ordering::Relaxed);
    }
}

fn normalize_report_interval(value: u64) -> u64 {
    value.clamp(10, 3600)
}

fn next_ping_worker_sleep(
    refresh_elapsed: Duration,
    refresh_period: Duration,
    ping_elapsed: Duration,
    ping_period: Duration,
    proxy_elapsed: Duration,
    proxy_period: Duration,
) -> Duration {
    refresh_period
        .saturating_sub(refresh_elapsed)
        .min(ping_period.saturating_sub(ping_elapsed))
        .min(proxy_period.saturating_sub(proxy_elapsed))
        .max(Duration::from_millis(50))
}

fn ping_target_refresh_retry_after(refresh_period: Duration) -> Duration {
    refresh_period
        .min(Duration::from_secs(60))
        .max(Duration::from_secs(1))
}

fn run_pings(
    probe_pool: &pool::ProbePool,
    targets: &[PingTarget],
    selector: &str,
    http: &HttpClient,
) -> Vec<PingResult> {
    let jobs: Vec<_> = targets
        .iter()
        .filter(|target| ping_target_selected(&target.id, selector))
        .cloned()
        .map(|target| {
            let http = http.clone();
            move || ping_target(&target, &http)
        })
        .collect();
    // The pool caps probe concurrency (see pool::POOL_WORKERS) while removing
    // the per-cycle thread churn of the previous chunked fan-out.
    probe_pool.run(jobs)
}

fn ping_target_selected(id: &str, selector: &str) -> bool {
    let selector = selector.trim();
    selector.is_empty()
        || selector == "*"
        || selector
            .split(',')
            .map(str::trim)
            .any(|candidate| !candidate.is_empty() && candidate == id)
}

fn ping_target(target: &PingTarget, http: &HttpClient) -> PingResult {
    let ts = now_sec();
    // TCP failures keep their historical shape (no error text, no log line).
    // Agent-side HTTP status mismatches carry the observed status code so an
    // operator can see "unexpected HTTP 404 (expected 200)" in the Agent log.
    let (latency_ms, error) = match target.protocol {
        PingProtocol::Tcp => match tcp_ping_target(&target.target) {
            Ok(latency) => (latency, None),
            Err(error) => (None, Some(error)),
        },
        PingProtocol::Http => match http.probe(&target.target, &target.expected_status) {
            Ok(latency) => (Some(latency), None),
            Err(HttpProbeError::UnexpectedStatus(error)) => (None, Some(error)),
            Err(HttpProbeError::Blocked(error)) => (None, Some(error)),
            Err(HttpProbeError::Transport) => (None, None),
        },
    };
    if let Some(error) = &error {
        eprintln!(
            "{{\"ok\":false,\"ping_error\":{},\"target_id\":{}}}",
            json_string(error),
            json_string(&target.id)
        );
    }
    PingResult {
        target_id: target.id.clone(),
        ts,
        latency_ms,
        ok: latency_ms.is_some(),
    }
}

/// Accepts the Worker's comma-separated string ("200,301") or an array of
/// numbers, keeps only valid 100..599 codes, and deduplicates. An empty result
/// means "no expectation" and preserves the legacy any-2xx/3xx rule.
fn parse_expected_status(value: Option<&serde_json::Value>) -> Vec<u16> {
    fn push(statuses: &mut Vec<u16>, code: u64) {
        if !(100..=599).contains(&code) {
            return;
        }
        if let Ok(code) = u16::try_from(code) {
            if !statuses.contains(&code) {
                statuses.push(code);
            }
        }
    }
    let mut statuses: Vec<u16> = Vec::new();
    match value {
        Some(serde_json::Value::String(text)) => {
            for part in text.split(',') {
                if let Ok(code) = part.trim().parse::<u64>() {
                    push(&mut statuses, code);
                }
            }
        }
        Some(serde_json::Value::Array(items)) => {
            for item in items {
                if let Some(code) = item.as_u64() {
                    push(&mut statuses, code);
                }
            }
        }
        _ => {}
    }
    statuses
}

fn http_status_matches(status: u16, expected: &[u16]) -> bool {
    if expected.is_empty() {
        (200..400).contains(&status)
    } else {
        expected.contains(&status)
    }
}

fn unexpected_status_message(status: u16, expected: &[u16]) -> String {
    if expected.is_empty() {
        format!("unexpected HTTP {status} (expected 2xx/3xx)")
    } else {
        format!(
            "unexpected HTTP {status} (expected {})",
            expected
                .iter()
                .map(u16::to_string)
                .collect::<Vec<_>>()
                .join(",")
        )
    }
}

fn ping_protocol(value: Option<&str>, target: &str) -> Option<PingProtocol> {
    let normalized_target = target.to_ascii_lowercase();
    match value
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "http" => Some(PingProtocol::Http),
        "icmp" => None,
        "tcp" => Some(PingProtocol::Tcp),
        _ if normalized_target.starts_with("http://")
            || normalized_target.starts_with("https://") =>
        {
            Some(PingProtocol::Http)
        }
        _ if normalized_target.starts_with("icmp://") => None,
        _ => Some(PingProtocol::Tcp),
    }
}

fn tcp_ping_target(target: &str) -> std::result::Result<Option<u128>, String> {
    let authority = strip_ascii_case_prefix(target, "tcp://").unwrap_or(target);
    let addresses = resolve_socket_addresses_with_policy(authority, allow_private_ping_enabled())?;
    // Dial only the already validated socket addresses; no hostname is passed
    // to the connector, so a second DNS lookup cannot swap in a private IP.
    Ok(ping_resolved_addresses(
        &addresses,
        TCP_PING_TIMEOUT,
        |address, timeout| {
            let started = Instant::now();
            TcpStream::connect_timeout(&address, timeout)
                .ok()
                .map(|_| started.elapsed().as_millis())
        },
    ))
}

fn resolve_socket_addresses_with_policy(
    authority: &str,
    allow_private: bool,
) -> std::result::Result<Vec<SocketAddr>, String> {
    // The system resolver can block for seconds or minutes; resolve on a helper
    // thread with a bounded wait so one slow lookup cannot stall the whole ping
    // batch.
    let authority = authority.to_string();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = match authority.to_socket_addrs() {
            Ok(resolved) => {
                let mut unique = Vec::new();
                let mut blocked = false;
                for address in resolved {
                    // Inspect every DNS answer, including ones beyond the
                    // per-probe connection cap, before any socket is dialed.
                    if !allow_private && is_restricted_ip(address.ip()) {
                        blocked = true;
                        break;
                    }
                    if unique.len() < MAX_PING_RESOLVED_ADDRESSES && !unique.contains(&address) {
                        unique.push(address);
                    }
                }
                if blocked {
                    Err(private_target_block_message(&authority))
                } else {
                    Ok(unique)
                }
            }
            // Resolution failures keep the historical silent-failure shape.
            Err(_) => Ok(Vec::new()),
        };
        let _ = tx.send(result);
    });
    rx.recv_timeout(Duration::from_secs(5))
        .unwrap_or(Ok(Vec::new()))
}

fn strip_ascii_case_prefix<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

fn ping_resolved_addresses<F>(
    addresses: &[std::net::SocketAddr],
    timeout: Duration,
    connect: F,
) -> Option<u128>
where
    F: Fn(std::net::SocketAddr, Duration) -> Option<u128> + Sync,
{
    if addresses.is_empty() {
        return None;
    }
    thread::scope(|scope| {
        let (tx, rx) = mpsc::channel();
        for &address in addresses {
            let tx = tx.clone();
            let connect = &connect;
            scope.spawn(move || {
                let _ = tx.send(connect(address, timeout));
            });
        }
        drop(tx);
        rx.into_iter().flatten().min()
    })
}

fn aggregate(samples: &[SamplePoint]) -> AggStats {
    AggStats {
        cpu: stats(samples.iter().map(|s| s.cpu)),
        mem: stats(samples.iter().map(|s| s.mem)),
        disk: stats(samples.iter().map(|s| s.disk)),
        load: stats(samples.iter().map(|s| s.load)),
        net_rx: stats(samples.iter().map(|s| s.net_rx)),
        net_tx: stats(samples.iter().map(|s| s.net_tx)),
        tcp_conns: stats(samples.iter().map(|s| s.tcp_conns as f64)),
        udp_conns: stats(samples.iter().map(|s| s.udp_conns as f64)),
        disk_read: stats(samples.iter().map(|s| s.disk_read)),
        disk_write: stats(samples.iter().map(|s| s.disk_write)),
    }
}

fn drop_ping_prefix(pings: &mut Vec<PingResult>, count: usize) {
    pings.drain(0..count.min(pings.len()));
    shrink_vec_capacity(pings);
}

fn ping_upload_batch(pings: &[PingResult]) -> Vec<PingResult> {
    pings.iter().take(REPORT_MAX_PINGS).cloned().collect()
}

fn drop_proxy_prefix(checks: &mut Vec<proxy::ProxyCheckResult>, count: usize) {
    checks.drain(0..count.min(checks.len()));
    shrink_vec_capacity(checks);
}

fn shrink_vec_capacity<T>(items: &mut Vec<T>) {
    // Queues can balloon during upload outages; release the surplus pages once
    // the backlog is delivered again instead of keeping them resident.
    if items.capacity() > items.len().saturating_add(1024) {
        items.shrink_to_fit();
    }
}

fn shrink_deque_capacity<T>(items: &mut VecDeque<T>) {
    if items.capacity() > items.len().saturating_add(1024) {
        items.shrink_to_fit();
    }
}

fn proxy_upload_batch(checks: &[proxy::ProxyCheckResult]) -> Vec<proxy::ProxyCheckResult> {
    checks
        .iter()
        .take(REPORT_MAX_PROXY_CHECKS)
        .cloned()
        .collect()
}

fn advance_sample_deadline(previous_deadline: Instant, now: Instant, period: Duration) -> Instant {
    let mut next = previous_deadline + period;
    while next <= now {
        next += period;
    }
    next
}

fn upload_report_due(
    first_report: bool,
    once: bool,
    sample_count: usize,
    last_upload_failed: bool,
    elapsed: Duration,
    report_period: Duration,
    retry_period: Duration,
) -> bool {
    if last_upload_failed {
        sample_count > 0 && elapsed >= retry_period
    } else {
        first_report || once || sample_count > REPORT_MAX_SAMPLES || elapsed >= report_period
    }
}

fn next_upload_retry_sec(failure_count: u32) -> u64 {
    let exponent = failure_count.saturating_sub(1).min(4);
    UPLOAD_RETRY_BASE_SEC
        .saturating_mul(1_u64 << exponent)
        .min(UPLOAD_RETRY_MAX_SEC)
}

fn terminal_upload_status(error: &anyhow::Error) -> Option<u16> {
    // Only statuses that say "this payload will never be accepted" are
    // terminal. 401/403/404 are configuration problems that the next report
    // can still deliver once fixed; 408/425/429 and 5xx are transient.
    error.chain().find_map(|cause| {
        cause
            .downcast_ref::<ureq::Error>()
            .and_then(|inner| match inner {
                ureq::Error::StatusCode(code)
                    if matches!(*code, 400 | 413 | 415 | 422) =>
                {
                    Some(*code)
                }
                _ => None,
            })
    })
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;

    #[test]
    fn public_download_addresses_keep_only_public_literals() {
        let keep = public_download_addresses("1.1.1.1", 443, IpFamily::Any).unwrap();
        assert_eq!(keep, vec!["1.1.1.1:443".parse::<SocketAddr>().unwrap()]);
        assert!(public_download_addresses("127.0.0.1", 443, IpFamily::Any)
            .unwrap()
            .is_empty());
        assert!(
            public_download_addresses("169.254.169.254", 80, IpFamily::Any)
                .unwrap()
                .is_empty()
        );
        assert!(public_download_addresses("::1", 443, IpFamily::Any)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn public_download_addresses_honor_the_ip_family() {
        assert!(
            public_download_addresses("1.1.1.1", 443, IpFamily::Ipv6Only)
                .unwrap()
                .is_empty()
        );
        assert!(
            public_download_addresses("2606:4700:4700::1111", 443, IpFamily::Ipv4Only)
                .unwrap()
                .is_empty()
        );
        let v6 =
            public_download_addresses("2606:4700:4700::1111", 443, IpFamily::Ipv6Only).unwrap();
        assert_eq!(v6.len(), 1);
        assert!(v6[0].is_ipv6());
    }

    #[test]
    fn public_download_resolver_refuses_private_literals() {
        let config = ureq::Agent::config_builder().build();
        let timeout = NextTimeout {
            after: ureq::unversioned::transport::time::Duration::from_secs(30),
            reason: ureq::Timeout::Resolve,
        };
        let resolver = PublicDownloadResolver;
        let private: Uri = "https://127.0.0.1/".parse().unwrap();
        assert!(resolver.resolve(&private, &config, timeout).is_err());
        let public: Uri = "https://1.1.1.1/".parse().unwrap();
        let resolved = resolver.resolve(&public, &config, timeout).unwrap();
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].ip().to_string(), "1.1.1.1");
    }

    #[test]
    fn disk_rows_dedupe_bind_mounts_and_exclude_pseudo_devices() {
        let rows = vec![
            (
                "/dev/vda1".to_string(),
                "/".to_string(),
                40_000_000_000,
                10_000_000_000,
                false,
            ),
            (
                "/dev/vda1".to_string(),
                "/etc/hosts".to_string(),
                40_000_000_000,
                10_000_000_000,
                false,
            ),
            (
                "loop0".to_string(),
                "/snap/core".to_string(),
                100_000_000,
                0,
                false,
            ),
            (
                "/dev/sdb".to_string(),
                "/mnt/data".to_string(),
                100_000_000_000,
                50_000_000_000,
                false,
            ),
            (
                "/dev/fuse".to_string(),
                "/etc/pve".to_string(),
                134_217_728,
                134_148_096,
                false,
            ),
            (
                "overlay".to_string(),
                "/var/lib/docker/rootfs/overlayfs/abc".to_string(),
                20_939_620_352,
                1_579_102_208,
                false,
            ),
            (
                "/dev/sdc".to_string(),
                "/media/usb".to_string(),
                8_000_000_000,
                1_000_000_000,
                true,
            ),
        ];
        let (info, entries) = consolidate_disk_rows(rows);
        assert!(
            (info.total_gb - bytes_to_gb(140_000_000_000)).abs() < 0.01,
            "bind mounts and pseudo devices must not double count"
        );
        assert_eq!(
            entries.len(),
            2,
            "removable and pseudo devices are excluded"
        );
        assert_eq!(entries[0].device, "/dev/sdb");
        assert_eq!(entries[1].device, "/dev/vda1");
        assert_eq!(entries[1].mount, "/");
    }

    #[test]
    fn disk_entries_are_bounded_and_sorted_by_size() {
        let rows: Vec<(String, String, u64, u64, bool)> = (0..24)
            .map(|i| {
                (
                    format!("/dev/sd{i}"),
                    format!("/mnt/d{i}"),
                    1_000_000_000 * (i as u64 + 1),
                    0,
                    false,
                )
            })
            .collect();
        let (_, entries) = consolidate_disk_rows(rows);
        assert_eq!(entries.len(), 16);
        assert_eq!(entries[0].device, "/dev/sd23");
        assert_eq!(entries[15].device, "/dev/sd8");
    }

    #[test]
    fn empty_disk_rows_fall_back_to_zero_info() {
        let (info, entries) = consolidate_disk_rows(Vec::new());
        assert_eq!(info.total_gb, 0.0);
        assert!(entries.is_empty());
    }

    #[test]
    fn vps_disk_fields_refresh_from_live_disk_cache() {
        let mut info = VpsInfo {
            total_disk_gb: 7231.97,
            disk_list: vec![DiskEntry {
                device: "data/zd0".to_string(),
                mount: "/var/lib/vz".to_string(),
                total_gb: 7231.97,
                used_gb: 99.82,
            }],
            ..VpsInfo::default()
        };
        let disk = DiskInfo {
            total_gb: 7255.9,
            used_gb: 263.26,
            avail_gb: 6992.64,
            percent: 3.63,
        };
        let disk_list = vec![DiskEntry {
            device: "data/zd0".to_string(),
            mount: "/var/lib/vz".to_string(),
            total_gb: 7231.97,
            used_gb: 244.9,
        }];
        refresh_vps_disk_fields(&mut info, &disk, &disk_list);
        assert_eq!(info.total_disk_gb, 7255.9);
        assert_eq!(info.disk_list.len(), 1);
        assert_eq!(info.disk_list[0].used_gb, 244.9);
    }

    #[test]
    fn public_download_guard_rejects_private_and_reserved_addresses() {
        for value in [
            IpAddr::V4("127.0.0.1".parse().unwrap()),
            IpAddr::V4("169.254.169.254".parse().unwrap()),
            IpAddr::V4("203.0.113.8".parse().unwrap()),
            IpAddr::V6("::1".parse().unwrap()),
            IpAddr::V6("2001:db8::8".parse().unwrap()),
        ] {
            assert!(is_restricted_ip(value));
        }
        assert!(validate_public_download_url("https://127.0.0.1/").is_err());
        assert!(validate_public_download_url("https://[::1]/").is_err());
    }

    #[test]
    fn probe_address_policy_blocks_non_global_ipv4_and_ipv6_ranges() {
        for value in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "203.0.113.9",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "2001:db8::1",
            "2001::1",
            "2001:2::1",
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b:1::1",
            "2002:7f00:1::",
            "2002:a9fe:a9fe::",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "3fff::1",
        ] {
            assert!(
                is_restricted_ip(value.parse().unwrap()),
                "{} must be blocked",
                value
            );
        }
        for value in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "192.0.1.1",
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
            "2002:808:808::",
        ] {
            assert!(
                !is_restricted_ip(value.parse().unwrap()),
                "{} must stay reachable",
                value
            );
        }
    }

    #[test]
    fn probe_target_resolver_blocks_non_public_targets_unless_explicitly_allowed() {
        let config = ureq::Agent::config_builder().build();
        let timeout = NextTimeout {
            after: ureq::unversioned::transport::time::Duration::from_secs(30),
            reason: ureq::Timeout::Resolve,
        };
        let resolver = ProbeTargetResolver {
            allow_private: false,
        };
        for url in [
            "http://127.0.0.1/",
            "http://169.254.169.254/latest/meta-data",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://localhost/",
            "http://metadata.google.internal/",
            "https://10.0.0.1/",
        ] {
            let uri: Uri = url.parse().unwrap();
            let error = resolver.resolve(&uri, &config, timeout).unwrap_err();
            match error {
                ureq::Error::Io(error) => assert_eq!(
                    error.kind(),
                    std::io::ErrorKind::PermissionDenied,
                    "unexpected error for {}",
                    url
                ),
                other => panic!("unexpected error variant for {}: {}", url, other),
            }
        }

        let public_v4: Uri = "http://1.1.1.1/health".parse().unwrap();
        let resolved = resolver.resolve(&public_v4, &config, timeout).unwrap();
        assert_eq!(resolved[0], "1.1.1.1:80".parse::<SocketAddr>().unwrap());
        let public_v6: Uri = "https://[2606:4700:4700::1111]/".parse().unwrap();
        let resolved = resolver.resolve(&public_v6, &config, timeout).unwrap();
        assert_eq!(
            resolved[0],
            "[2606:4700:4700::1111]:443".parse::<SocketAddr>().unwrap()
        );

        let opt_in = ProbeTargetResolver {
            allow_private: true,
        };
        let local: Uri = "http://127.0.0.1:8080/health".parse().unwrap();
        let resolved = opt_in.resolve(&local, &config, timeout).unwrap();
        assert_eq!(resolved[0], "127.0.0.1:8080".parse::<SocketAddr>().unwrap());
    }

    #[test]
    fn http_probe_agent_refuses_private_targets_before_connect_and_honors_opt_in() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let url = format!("http://127.0.0.1:{}/health", port);
        let blocked_agent = build_probe_http_agent_with_policy(IpFamily::Ipv4Only, false);
        let error = blocked_agent.get(&url).call().unwrap_err();
        match &error {
            ureq::Error::Io(error) => {
                assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied)
            }
            other => panic!("unexpected probe error: {}", other),
        }
        assert!(
            error.to_string().contains("NIE_SLA_ALLOW_PRIVATE_PING=1"),
            "policy error must explain the local opt-in: {}",
            error
        );
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "a blocked probe must not open a socket"
        );
        drop(listener);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let url = format!("http://127.0.0.1:{}/health", port);
        let server = thread::spawn(move || {
            use std::io::{Read as _, Write as _};
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 512];
            let _ = stream.read(&mut request);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let opted_in_agent = build_probe_http_agent_with_policy(IpFamily::Ipv4Only, true);
        let response = opted_in_agent.get(&url).call().unwrap();
        assert_eq!(response.status().as_u16(), 200);
        server.join().unwrap();
    }

    #[test]
    fn probe_host_validation_blocks_private_names_and_keeps_public_targets() {
        assert!(validate_probe_host("localhost", 80, false).is_err());
        assert!(validate_probe_host("metadata.google.internal", 80, false).is_err());
        assert!(validate_probe_host("127.0.0.1", 80, false).is_err());
        assert!(validate_probe_host("169.254.169.254", 80, false).is_err());
        assert!(validate_probe_host("[::1]", 80, false).is_err());
        assert!(validate_probe_host("::ffff:127.0.0.1", 80, false).is_err());

        assert_eq!(
            validate_probe_host("1.1.1.1", 443, false).unwrap(),
            vec!["1.1.1.1:443".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            validate_probe_host("[2606:4700:4700::1111]", 443, false).unwrap(),
            vec!["[2606:4700:4700::1111]:443".parse::<SocketAddr>().unwrap()]
        );

        assert_eq!(
            validate_probe_host("127.0.0.1", 8080, true).unwrap(),
            vec!["127.0.0.1:8080".parse::<SocketAddr>().unwrap()]
        );
    }

    #[test]
    fn tcp_ping_validates_resolved_addresses_before_dialing() {
        for authority in [
            "127.0.0.1:80",
            "10.0.0.1:80",
            "169.254.169.254:80",
            "[::1]:80",
            "[::ffff:127.0.0.1]:80",
        ] {
            let error = resolve_socket_addresses_with_policy(authority, false).unwrap_err();
            assert!(
                error.contains("NIE_SLA_ALLOW_PRIVATE_PING=1"),
                "unexpected error for {}: {}",
                authority,
                error
            );
        }
        assert_eq!(
            resolve_socket_addresses_with_policy("1.1.1.1:443", false).unwrap(),
            vec!["1.1.1.1:443".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            resolve_socket_addresses_with_policy("[2606:4700:4700::1111]:443", false).unwrap(),
            vec!["[2606:4700:4700::1111]:443".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            resolve_socket_addresses_with_policy("127.0.0.1:80", true).unwrap(),
            vec!["127.0.0.1:80".parse::<SocketAddr>().unwrap()]
        );
    }

    #[test]
    fn disk_uses_the_root_filesystem_instead_of_summing_bind_mounts() {
        let mount_points = [
            Path::new("/"),
            Path::new("/etc/hostname"),
            Path::new("/etc/hosts"),
            Path::new("/etc/resolv.conf"),
        ];
        let index = select_mount_index(&mount_points, &[Path::new("/")]).unwrap();
        let fourteen_gib = 14 * 1024 * 1024 * 1024;
        let info = disk_info(fourteen_gib, 4 * 1024 * 1024 * 1024);

        assert_eq!(index, 0);
        assert_eq!(info.total_gb, 14.0);
        assert_eq!(info.used_gb, 10.0);
        assert_eq!(info.avail_gb, 4.0);
        assert_eq!(info.percent, 71.43);
    }

    #[test]
    fn disk_selects_the_longest_mount_containing_the_preferred_path() {
        let mount_points = [Path::new("/"), Path::new("/srv"), Path::new("/srv/agent")];

        assert_eq!(
            select_mount_index(&mount_points, &[Path::new("/srv/agent/bin/nie-sla-agent")]),
            Some(2)
        );
    }

    #[test]
    fn sample_deadline_does_not_add_work_time_to_the_period() {
        let start = Instant::now();
        let next = advance_sample_deadline(
            start,
            start + Duration::from_millis(3_500),
            Duration::from_secs(1),
        );
        assert_eq!(next.duration_since(start), Duration::from_secs(4));
    }

    #[test]
    fn api_base_rejects_cleartext_remote_credentials() {
        assert_eq!(
            normalize_api_base("https://sla.example.com/", false).unwrap(),
            "https://sla.example.com"
        );
        assert!(normalize_api_base("http://sla.example.com", false).is_err());
        assert!(normalize_api_base("http://sla.example.com", true).is_ok());
        assert!(normalize_api_base("http://127.0.0.1:8787", false).is_ok());
        assert!(normalize_api_base("https://user:pass@sla.example.com", false).is_err());
    }

    #[test]
    fn agent_id_matches_worker_normalization() {
        assert_eq!(normalize_agent_id(" VPS HK / 01 ").unwrap(), "vps-hk-01");
        assert_eq!(normalize_agent_id("NODE_A:01").unwrap(), "node_a:01");
        assert!(normalize_agent_id("中文").is_err());
    }

    #[test]
    fn ping_target_refresh_defaults_to_thirty_minutes_and_is_bounded() {
        assert_eq!(DEFAULT_PING_TARGET_REFRESH_SEC, 1800);
        assert_eq!(normalize_ping_target_refresh_sec(1), 60);
        assert_eq!(normalize_ping_target_refresh_sec(600), 600);
        assert_eq!(normalize_ping_target_refresh_sec(86_400), 3_600);
        assert_eq!(DEFAULT_PING_SEC, 20);
    }

    #[test]
    fn worker_ping_interval_updates_are_hot_and_strictly_bounded() {
        let interval = AtomicU64::new(20);
        apply_ping_interval(&interval, 1);
        assert_eq!(current_ping_interval(&interval), 20);
        apply_ping_interval(&interval, 5);
        assert_eq!(current_ping_interval(&interval), 5);
        apply_ping_interval(&interval, 300);
        assert_eq!(current_ping_interval(&interval), 300);
        apply_ping_interval(&interval, 0);
        assert_eq!(current_ping_interval(&interval), 300);
        apply_ping_interval(&interval, 301);
        assert_eq!(current_ping_interval(&interval), 300);
    }

    #[test]
    fn server_report_interval_and_traffic_correction_controls_apply_to_http_responses() {
        assert_eq!(normalize_report_interval(1), 10);
        assert_eq!(normalize_report_interval(600), 600);
        assert_eq!(normalize_report_interval(7200), 3600);
        assert_eq!(
            parse_submit_response(r#"{"ok":true,"report_interval_sec":900}"#)
                .unwrap()
                .report_interval_sec,
            Some(900)
        );
        assert_eq!(
            parse_submit_response(r#"{"ok":true,"control":{"report_interval_sec":600}}"#)
                .unwrap()
                .report_interval_sec,
            Some(600)
        );

        TRAFFIC_CORRECTION.store(123, Ordering::Relaxed);
        TRAFFIC_CORRECTION_TX.store(456, Ordering::Relaxed);
        parse_submit_response(r#"{"ok":true,"traffic_correction":null}"#).unwrap();
        assert_eq!(traffic_correction_rx(), 0);
        assert_eq!(traffic_correction_tx(), 0);
        parse_submit_response(
            r#"{"ok":true,"traffic_correction":{"rx_bytes":789,"tx_bytes":987}}"#,
        )
        .unwrap();
        assert_eq!(traffic_correction_rx(), 789);
        assert_eq!(traffic_correction_tx(), 987);
    }

    #[test]
    fn metrics_ack_requires_an_explicit_success_contract() {
        assert_eq!(
            parse_submit_response(r#"{"ok":true,"ping_interval_sec":20}"#)
                .unwrap()
                .ping_interval_sec,
            Some(20)
        );
        assert!(parse_submit_response(r#"{"ok":true}"#)
            .unwrap()
            .ping_plan
            .is_none());
        let response = parse_submit_response(r#"{"ok":true,"control":{"ping_interval_sec":30,"ping_targets":[{"id":"dns","target":"1.1.1.1:53","protocol":"tcp"}]}}"#).unwrap();
        assert_eq!(response.ping_plan.unwrap().interval_sec, 30);
        assert!(
            parse_submit_response(r#"{"ok":false,"error":"D1 unavailable"}"#)
                .unwrap_err()
                .to_string()
                .contains("D1 unavailable")
        );
        assert!(
            parse_submit_response(r#"{"ok":true,"dropped":true}"#).is_err(),
            "a dropped report must never be acknowledged as locally consumed"
        );
        assert!(parse_submit_response("not-json").is_err());
    }

    #[test]
    fn ws_retry_backoff_is_bounded_and_resets_after_success() {
        let start = Instant::now();
        let mut retry = WsRetryState::default();

        assert!(retry.retry_delay(start).is_none());

        retry.record_failure(start);
        assert_eq!(retry.delay, Duration::from_secs(120));
        assert!(retry.retry_delay(start).unwrap() >= Duration::from_secs(60));
        assert!(retry.retry_delay(start + Duration::from_secs(60)).is_none());

        retry.record_failure(start + Duration::from_secs(60));
        assert_eq!(retry.delay, Duration::from_secs(240));
        retry.record_failure(start + Duration::from_secs(180));
        assert_eq!(retry.delay, WS_RETRY_MAX_DELAY);
        retry.record_failure(start + Duration::from_secs(420));
        assert_eq!(retry.delay, WS_RETRY_MAX_DELAY);

        retry.record_success();
        assert!(retry.retry_delay(start).is_none());
        assert_eq!(retry.delay, WS_RETRY_MIN_DELAY);
    }

    #[test]
    fn ping_upload_is_compact_loss_aware_and_bounded_to_worker_limit() {
        let pings: Vec<_> = (0..=REPORT_MAX_PINGS)
            .map(|index| PingResult {
                target_id: if index % 2 == 0 { "a" } else { "b" }.to_string(),
                ts: 1_700_000_000 + index as i64,
                latency_ms: (index % 17 != 0).then_some(20 + (index % 10) as u128),
                ok: index % 17 != 0,
            })
            .collect();
        let batch = ping_upload_batch(&pings);
        assert_eq!(batch.len(), REPORT_MAX_PINGS);
        assert_eq!(batch.last().unwrap().ts, pings[REPORT_MAX_PINGS - 1].ts);

        let series = ping_series_json(&batch);
        let groups = series.as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert!(groups.iter().all(|group| {
            let len = group["dt"].as_array().unwrap().len();
            group["latency_ms"].as_array().unwrap().len() == len
                && group["ok"].as_array().unwrap().len() == len
        }));
        assert!(groups.iter().any(|group| group["latency_ms"]
            .as_array()
            .unwrap()
            .iter()
            .any(serde_json::Value::is_null)));
        assert!(series.to_string().len() < 200_000);

        let same_second = PingResult {
            target_id: "same-second".to_string(),
            ts: batch.last().unwrap().ts,
            latency_ms: Some(25),
            ok: true,
        };
        let mut queued = batch.clone();
        queued.push(same_second);
        drop_ping_prefix(&mut queued, REPORT_MAX_PINGS);
        assert_eq!(
            queued.len(),
            1,
            "acknowledgement must not drop unsent points sharing a timestamp"
        );
    }

    #[test]
    fn ping_worker_sleeps_until_the_next_real_deadline() {
        assert_eq!(
            next_ping_worker_sleep(
                Duration::from_secs(100),
                Duration::from_secs(600),
                Duration::from_secs(5),
                Duration::from_secs(20),
                Duration::from_secs(5),
                Duration::from_secs(60),
            ),
            Duration::from_secs(15),
        );
        assert_eq!(
            next_ping_worker_sleep(
                Duration::from_secs(600),
                Duration::from_secs(600),
                Duration::from_secs(20),
                Duration::from_secs(20),
                Duration::from_secs(60),
                Duration::from_secs(60),
            ),
            Duration::from_millis(50),
        );
    }

    #[test]
    fn ping_target_selector_supports_all_and_explicit_ids() {
        assert!(ping_target_selected("alpha", "*"));
        assert!(ping_target_selected("alpha", ""));
        assert!(ping_target_selected("alpha", "beta, alpha, gamma"));
        assert!(!ping_target_selected("alpha", "beta,gamma"));
        assert!(!ping_target_selected("alpha", "alphabet"));
    }

    #[test]
    fn ping_protocols_are_backward_compatible_and_scheme_aware() {
        assert_eq!(
            ping_protocol(Some("tcp"), "example.com:443"),
            Some(PingProtocol::Tcp)
        );
        assert_eq!(
            ping_protocol(Some("http"), "https://example.com/health"),
            Some(PingProtocol::Http)
        );
        assert_eq!(ping_protocol(Some("icmp"), "icmp://example.com"), None);
        assert_eq!(
            ping_protocol(None, "https://example.com/health"),
            Some(PingProtocol::Http)
        );
        assert_eq!(ping_protocol(None, "icmp://example.com"), None);
        assert_eq!(
            ping_protocol(None, "example.com:443"),
            Some(PingProtocol::Tcp)
        );
        assert_eq!(
            ping_protocol(None, "HTTPS://example.com"),
            Some(PingProtocol::Http)
        );
        assert_eq!(
            strip_ascii_case_prefix("TCP://example.com:443", "tcp://"),
            Some("example.com:443")
        );
    }

    #[test]
    fn agent_http_ping_honours_expected_status_with_a_2xx_3xx_default() {
        assert!(http_status_matches(200, &[]));
        assert!(http_status_matches(301, &[]));
        assert!(http_status_matches(399, &[]));
        assert!(!http_status_matches(199, &[]));
        assert!(!http_status_matches(400, &[]));
        assert!(!http_status_matches(404, &[]));

        assert!(http_status_matches(404, &[200, 404]));
        assert!(!http_status_matches(200, &[404]));
        assert!(!http_status_matches(500, &[200, 301]));

        assert_eq!(
            parse_expected_status(Some(&serde_json::json!("200, 301,301"))),
            vec![200, 301]
        );
        assert_eq!(
            parse_expected_status(Some(&serde_json::json!([200, 999, "x", 201]))),
            vec![200, 201]
        );
        assert!(parse_expected_status(Some(&serde_json::json!(""))).is_empty());
        assert!(parse_expected_status(Some(&serde_json::json!("abc"))).is_empty());
        assert!(parse_expected_status(None).is_empty());

        assert_eq!(
            unexpected_status_message(404, &[]),
            "unexpected HTTP 404 (expected 2xx/3xx)"
        );
        assert_eq!(
            unexpected_status_message(404, &[200, 301]),
            "unexpected HTTP 404 (expected 200,301)"
        );

        let plan = parse_control_ping_plan(&serde_json::json!({
            "ping_interval_sec": 20,
            "ping_targets": [
                {"id": "web", "target": "https://example.com/health", "protocol": "http", "expected_status": "404"},
                {"id": "dns", "target": "1.1.1.1:53", "protocol": "tcp"}
            ]
        }))
        .expect("control plan");
        assert_eq!(plan.targets[0].expected_status, vec![404]);
        assert!(plan.targets[1].expected_status.is_empty());
    }

    #[test]
    fn tcp_ping_uses_a_strict_one_second_connect_timeout() {
        assert_eq!(TCP_PING_TIMEOUT, Duration::from_secs(1));
    }

    #[test]
    fn tcp_ping_races_resolved_addresses_without_accumulating_failed_attempts() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        let failed = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 1);
        let successful = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 2);
        let latency =
            ping_resolved_addresses(&[failed, successful], TCP_PING_TIMEOUT, |address, _| {
                (address == successful).then_some(37)
            });

        assert_eq!(latency, Some(37));
    }

    #[test]
    fn failed_upload_backlog_obeys_retry_period() {
        assert!(!upload_report_due(
            false,
            false,
            REPORT_MAX_SAMPLES + 1,
            true,
            Duration::from_secs(5),
            Duration::from_secs(300),
            Duration::from_secs(60),
        ));
        assert!(upload_report_due(
            false,
            false,
            REPORT_MAX_SAMPLES + 1,
            true,
            Duration::from_secs(60),
            Duration::from_secs(300),
            Duration::from_secs(60),
        ));
        assert!(upload_report_due(
            false,
            false,
            REPORT_MAX_SAMPLES + 1,
            false,
            Duration::from_secs(5),
            Duration::from_secs(300),
            Duration::from_secs(60),
        ));
    }

    #[test]
    fn upload_failure_retry_grows_exponentially_and_caps() {
        assert_eq!(next_upload_retry_sec(1), 60);
        assert_eq!(next_upload_retry_sec(2), 120);
        assert_eq!(next_upload_retry_sec(3), 240);
        assert_eq!(next_upload_retry_sec(4), 480);
        assert_eq!(next_upload_retry_sec(5), 900);
        assert_eq!(next_upload_retry_sec(u32::MAX), 900);
    }

    #[test]
    fn terminal_upload_rejections_are_classified_without_dropping_retryable_errors() {
        // 400/413/415/422 mean the Worker rejected this payload shape. Keeping
        // such a batch at the head of the local queue pins every later report
        // behind it forever (poison batch). Auth/configuration errors
        // (401/403/404), throttling (408/425/429), server errors and transport
        // failures must stay retryable so no queued samples are discarded.
        for status in [400, 413, 415, 422] {
            let error = http_error(
                "POST",
                "https://api.example.test/api/agent/metrics",
                ureq::Error::StatusCode(status),
            );
            assert_eq!(
                terminal_upload_status(&error),
                Some(status),
                "status {status} permanently rejects the uploaded batch"
            );
        }
        for status in [401, 403, 404, 408, 425, 429, 500, 502, 503] {
            let error = http_error(
                "POST",
                "https://api.example.test/api/agent/metrics",
                ureq::Error::StatusCode(status),
            );
            assert_eq!(
                terminal_upload_status(&error),
                None,
                "status {status} must keep the local backlog for retry"
            );
        }
        let transport = http_error(
            "POST",
            "https://api.example.test/api/agent/metrics",
            ureq::Error::Io(std::io::Error::from(std::io::ErrorKind::TimedOut)),
        );
        assert_eq!(terminal_upload_status(&transport), None);
        assert_eq!(
            terminal_upload_status(&anyhow!("parse metrics response JSON")),
            None
        );
    }

    #[test]
    fn ip_family_fallback_is_limited_to_transport_failures() {
        assert!(should_try_other_ip_family(&ureq::Error::HostNotFound));
        assert!(should_try_other_ip_family(&ureq::Error::Io(
            std::io::Error::from(std::io::ErrorKind::HostUnreachable),
        )));
        assert!(!should_try_other_ip_family(&ureq::Error::StatusCode(401)));
    }
}

fn normalize_ping_target_refresh_sec(value: u64) -> u64 {
    value.clamp(60, 3_600)
}

fn trim_ascii(value: impl AsRef<str>) -> String {
    value.as_ref().trim().to_string()
}

fn normalize_api_base(value: &str, allow_insecure_http: bool) -> Result<String> {
    let base = value.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(anyhow!("NIE_SLA_API_BASE or --api is required"));
    }
    if base.chars().any(char::is_whitespace) || base.contains('?') || base.contains('#') {
        return Err(anyhow!(
            "Agent API base must be an origin without query or fragment"
        ));
    }
    let (scheme, authority) = base
        .split_once("://")
        .ok_or_else(|| anyhow!("Agent API base must include http:// or https://"))?;
    let authority = authority.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return Err(anyhow!("Agent API base has an invalid authority"));
    }
    if scheme.eq_ignore_ascii_case("https") {
        // Normalise the scheme: the WebSocket URL builder replaces the
        // literal "https://" prefix, which silently failed for "HTTPS://".
        return Ok(format!("https://{}", &base[scheme.len() + 3..]));
    }
    if !scheme.eq_ignore_ascii_case("http") {
        return Err(anyhow!("Agent API base must use HTTPS"));
    }
    let authority = authority.to_ascii_lowercase();
    let local = authority == "localhost"
        || authority.starts_with("localhost:")
        || authority == "127.0.0.1"
        || authority.starts_with("127.0.0.1:")
        || authority == "[::1]"
        || authority.starts_with("[::1]:");
    if allow_insecure_http || local {
        return Ok(format!("http://{}", &base[scheme.len() + 3..]));
    }
    Err(anyhow!(
        "Agent API base must use HTTPS; set NIE_SLA_ALLOW_INSECURE_HTTP=1 only for trusted private networks"
    ))
}

fn normalize_agent_id(value: &str) -> Result<String> {
    let mut normalized = String::with_capacity(value.len().min(64));
    let mut previous_dash = false;
    for ch in value.trim().to_ascii_lowercase().chars() {
        if normalized.len() >= 64 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-') {
            normalized.push(ch);
            previous_dash = ch == '-';
        } else if !previous_dash && !normalized.is_empty() {
            normalized.push('-');
            previous_dash = true;
        }
    }
    let normalized = normalized.trim_matches('-').to_string();
    if normalized.is_empty() {
        return Err(anyhow!(
            "NIE_SLA_AGENT_ID must contain an ASCII letter or number"
        ));
    }
    Ok(normalized)
}

fn stats<I>(values: I) -> Stats
where
    I: Iterator<Item = f64>,
{
    let mut count = 0_f64;
    let mut sum = 0_f64;
    let mut min = f64::INFINITY;
    let mut max = f64::NEG_INFINITY;
    for value in values {
        if !value.is_finite() {
            continue;
        }
        count += 1.0;
        sum += value;
        min = min.min(value);
        max = max.max(value);
    }
    if count == 0.0 {
        return Stats::default();
    }
    Stats {
        avg: round2(sum / count),
        max: round2(max),
        min: round2(min),
    }
}

fn load_info() -> LoadInfo {
    let load = System::load_average();
    LoadInfo {
        load1: round2(load.one),
        load5: round2(load.five),
        load15: round2(load.fifteen),
    }
}

fn rate_pair(
    prev: &mut Option<(Instant, u64, u64)>,
    now: Instant,
    current_a: u64,
    current_b: u64,
) -> (f64, f64) {
    let out = if let Some((prev_at, prev_a, prev_b)) = prev.as_ref() {
        let dt = now.duration_since(*prev_at).as_secs_f64().max(0.001);
        let a = current_a.saturating_sub(*prev_a) as f64 / dt;
        let b = current_b.saturating_sub(*prev_b) as f64 / dt;
        (round2(a), round2(b))
    } else {
        (0.0, 0.0)
    };
    *prev = Some((now, current_a, current_b));
    out
}

fn os_label() -> String {
    let name = System::name().unwrap_or_default();
    let version = System::os_version().unwrap_or_default();
    let label = format!("{} {}", name, version).trim().to_string();
    if label.is_empty() {
        env::consts::OS.to_string()
    } else {
        label
    }
}

fn hostname_string() -> String {
    for key in [
        "NIE_SLA_HOSTNAME",
        "NSTATUS_HOSTNAME",
        "HOSTNAME",
        "COMPUTERNAME",
    ] {
        if let Ok(value) = env::var(key) {
            let value = trim_ascii(value);
            if !value.is_empty() {
                return value;
            }
        }
    }
    if let Ok(value) = fs::read_to_string("/etc/hostname") {
        let value = trim_ascii(value);
        if !value.is_empty() {
            return value;
        }
    }
    if let Ok(out) = Command::new("hostname").output() {
        if out.status.success() {
            let value = trim_ascii(String::from_utf8_lossy(&out.stdout));
            if !value.is_empty() {
                return value;
            }
        }
    }
    "nie-sla-agent".to_string()
}

fn env_compat(primary: &str, legacy: &str, default: &str) -> String {
    env::var(primary)
        .or_else(|_| env::var(legacy))
        .unwrap_or_else(|_| default.to_string())
}

fn env_u64_compat(primary: &str, legacy: &str, default: u64) -> u64 {
    env::var(primary)
        .or_else(|_| env::var(legacy))
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
}

fn env_bool_compat(primary: &str, legacy: &str, default: bool) -> bool {
    match env_compat(primary, legacy, if default { "1" } else { "0" })
        .to_ascii_lowercase()
        .as_str()
    {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => default,
    }
}

fn parse_u64(value: Option<String>, default: u64) -> u64 {
    value.and_then(|s| s.parse().ok()).unwrap_or(default)
}

static CLOCK_OFFSET_SEC: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

fn now_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
        + CLOCK_OFFSET_SEC.load(Ordering::Relaxed)
}

fn learn_clock_offset(server_time: i64) {
    let local = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let offset = (server_time - local).clamp(-600, 600);
    CLOCK_OFFSET_SEC.store(offset, Ordering::Relaxed);
}

fn pct(used: f64, total: f64) -> f64 {
    if total <= 0.0 {
        0.0
    } else {
        round2((used / total) * 100.0)
    }
}

fn bytes_to_mb(bytes: u64) -> u64 {
    bytes / 1024 / 1024
}

fn bytes_to_gb(bytes: u64) -> f64 {
    round2(bytes as f64 / 1024.0 / 1024.0 / 1024.0)
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"error\"".to_string())
}

fn print_help() {
    println!("NIE-SLA Agent v{}", AGENT_VERSION);
    println!("Usage: nie-sla-agent --api URL --token TOKEN [--once|--task-runner-only]");
    println!("  --task-runner-only  Run the privileged fixed-action Manager service");
    println!(
        "Environment: NIE_SLA_API_BASE, NIE_SLA_AGENT_TOKEN, NIE_SLA_AGENT_ID, NIE_SLA_AGENT_LABEL, NIE_SLA_PING_TARGET_REFRESH_SEC, NIE_SLA_WS_ENABLED, NIE_SLA_WS_ENCODING=json|protobuf (legacy NSTATUS_* aliases remain supported)"
    );
    println!(
        "  NIE_SLA_ALLOW_PRIVATE_PING=1  Allow TCP/HTTP ping and proxy-check targets to resolve to private, loopback, link-local or reserved addresses (disabled by default; public-only otherwise)"
    );
    println!(
        "  NIE_SLA_OFFICIAL_UPDATE_BASE=https://host  Explicitly enable the official Agent update fallback source (disabled by default)"
    );
}

fn parse_ws_encoding(value: &str) -> Result<WsEncoding> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" | "json" | "text" => Ok(WsEncoding::Json),
        "protobuf" | "proto" => Ok(WsEncoding::Protobuf),
        other => Err(anyhow!(
            "NIE_SLA_WS_ENCODING must be json or protobuf, got {}",
            other
        )),
    }
}
