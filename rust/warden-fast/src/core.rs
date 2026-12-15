use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::CString;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_MESSAGE_FILE_BYTES: u64 = 2 * 1024 * 1024;
const CORRUPT_DIR_NAME: &str = ".corrupt";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BusReply {
    pub from: String,
    pub body: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusMessage {
    pub id: String,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    pub subject: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub replies: Vec<BusReply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BusBrief {
    pub id: String,
    pub from: String,
    pub to: Option<String>,
    pub subject: String,
    pub created_at: Option<i64>,
    pub replies: usize,
    pub last_reply_at: Option<i64>,
    pub integrity_ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusScanResult {
    pub total: usize,
    pub scanned_files: usize,
    pub corrupt_files: Vec<String>,
    pub skipped_symlinks: usize,
    pub signature: String,
    pub messages: Vec<BusBrief>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusCompactResult {
    pub scanned_files: usize,
    pub valid_messages: usize,
    pub corrupt_files: Vec<String>,
    pub quarantined: usize,
    pub integrity_mismatches: Vec<String>,
    pub pruned_messages: usize,
    pub reclaimed_bytes: u64,
    pub remaining_bytes: u64,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcEntry {
    pub pid: u32,
    pub rss_kb: u64,
    pub comm: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VmTelemetry {
    pub mem_total_kb: u64,
    pub mem_available_kb: u64,
    pub mem_used_pct: f64,
    pub swap_total_kb: u64,
    pub swap_used_kb: u64,
    pub load_avg: [f64; 3],
    pub uptime_secs: f64,
    pub disk_mount: String,
    pub disk_total_bytes: u64,
    pub disk_avail_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_used_pct: f64,
    pub process_count: usize,
    pub top_rss: Vec<ProcEntry>,
}

/// Validates a bus message ID: alphanumeric start, 2..=64 chars of [A-Za-z0-9_-].
pub fn is_valid_message_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Computes lowercase hex SHA-256 digest of a byte slice.
pub fn sha256_hex_bytes(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Deterministic content digest over canonical message fields (matching JS implementation).
pub fn message_content_hash(msg: &BusMessage) -> String {
    let mut hasher = Sha256::new();
    let feed = |h: &mut Sha256, s: &str| {
        h.update((s.len() as u64).to_le_bytes());
        h.update(s.as_bytes());
    };
    feed(&mut hasher, &msg.id);
    feed(&mut hasher, &msg.from);
    feed(&mut hasher, msg.to.as_deref().unwrap_or(""));
    feed(&mut hasher, &msg.subject);
    feed(&mut hasher, &msg.body);
    hasher.update(msg.created_at.to_le_bytes());
    hasher.update((msg.replies.len() as u64).to_le_bytes());
    for r in &msg.replies {
        feed(&mut hasher, &r.from);
        feed(&mut hasher, &r.body);
        hasher.update(r.at.to_le_bytes());
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn verify_message_integrity(msg: &BusMessage) -> bool {
    match &msg.sha256 {
        Some(expected) if !expected.is_empty() => {
            expected.eq_ignore_ascii_case(&message_content_hash(msg))
        }
        // Legacy messages written before integrity envelopes are treated as valid.
        _ => true,
    }
}

enum LoadedItem {
    Valid {
        path: PathBuf,
        size: u64,
        msg: BusMessage,
        integrity_ok: bool,
    },
    Corrupt {
        file_name: String,
        path: PathBuf,
    },
    SkippedSymlink,
}

fn load_single_message(path: PathBuf, expected_stem: &str) -> LoadedItem {
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(_) => {
            return LoadedItem::Corrupt {
                file_name: path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_string(),
                path,
            };
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return LoadedItem::SkippedSymlink;
    }
    let size = meta.len();
    if size == 0 || size > MAX_MESSAGE_FILE_BYTES {
        return LoadedItem::Corrupt {
            file_name: path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string(),
            path,
        };
    }

    let mut buf = Vec::with_capacity(size as usize);
    match fs::File::open(&path).and_then(|mut f| f.read_to_end(&mut buf)) {
        Ok(_) => {}
        Err(_) => {
            return LoadedItem::Corrupt {
                file_name: path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_string(),
                path,
            };
        }
    }

    let parsed: Result<BusMessage, _> = serde_json::from_slice(&buf);
    match parsed {
        Ok(msg) if is_valid_message_id(&msg.id) && msg.id == expected_stem => {
            let integrity_ok = verify_message_integrity(&msg);
            LoadedItem::Valid {
                path,
                size,
                msg,
                integrity_ok,
            }
        }
        _ => LoadedItem::Corrupt {
            file_name: path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string(),
            path,
        },
    }
}

fn collect_bus_files(bus_dir: &Path) -> Vec<(PathBuf, String)> {
    let rd = match fs::read_dir(bus_dir) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let mut files = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.ends_with(".json") || name_str.starts_with('.') {
            continue;
        }
        let stem = &name_str[..name_str.len() - 5];
        if !is_valid_message_id(stem) {
            continue;
        }
        files.push((entry.path(), stem.to_string()));
    }
    files
}

fn load_all_parallel(bus_dir: &Path) -> Vec<LoadedItem> {
    let files = collect_bus_files(bus_dir);
    let total = files.len();
    if total == 0 {
        return Vec::new();
    }
    let worker_count = if total < 64 {
        1
    } else {
        thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8)
    };
    if worker_count == 1 {
        return files
            .into_iter()
            .map(|(p, stem)| load_single_message(p, &stem))
            .collect();
    }

    let chunk_size = total.div_ceil(worker_count);
    let mut results = Vec::with_capacity(total);
    thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for chunk in files.chunks(chunk_size) {
            handles.push(s.spawn(move || {
                chunk
                    .iter()
                    .map(|(p, stem)| load_single_message(p.clone(), stem))
                    .collect::<Vec<_>>()
            }));
        }
        for h in handles {
            if let Ok(mut part) = h.join() {
                results.append(&mut part);
            }
        }
    });
    results
}

fn build_signature(items: &[&BusMessage]) -> String {
    let mut out = String::with_capacity(items.len() * 20);
    for (idx, m) in items.iter().enumerate() {
        if idx > 0 {
            out.push('|');
        }
        out.push_str(&m.id);
        out.push(':');
        out.push_str(&m.replies.len().to_string());
    }
    out
}

pub fn bus_scan_summary(
    bus_dir: &str,
    since_ms: Option<i64>,
    limit: usize,
    recipient: Option<&str>,
) -> BusScanResult {
    let dir = Path::new(bus_dir);
    let loaded = load_all_parallel(dir);
    let scanned_files = loaded.len();

    let mut valid: Vec<(BusMessage, bool)> = Vec::with_capacity(scanned_files);
    let mut corrupt_files = Vec::new();
    let mut skipped_symlinks = 0usize;

    for item in loaded {
        match item {
            LoadedItem::Valid {
                msg, integrity_ok, ..
            } => valid.push((msg, integrity_ok)),
            LoadedItem::Corrupt { file_name, .. } => corrupt_files.push(file_name),
            LoadedItem::SkippedSymlink => skipped_symlinks += 1,
        }
    }
    corrupt_files.sort();
    valid.sort_by(|(a, _), (b, _)| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));

    let all_refs: Vec<&BusMessage> = valid.iter().map(|(m, _)| m).collect();
    let signature = build_signature(&all_refs);

    let filtered: Vec<&(BusMessage, bool)> = valid
        .iter()
        .filter(|(m, _)| {
            if let Some(rcpt) = recipient {
                if !rcpt.is_empty() && m.to.as_deref() != Some(rcpt) {
                    return false;
                }
            }
            if let Some(cut) = since_ms {
                let last_reply = m.replies.last().map(|r| r.at).unwrap_or(0);
                if m.created_at < cut && last_reply < cut {
                    return false;
                }
            }
            true
        })
        .collect();

    let total = filtered.len();
    let clamped_limit = limit.clamp(1, 200);
    let start = total.saturating_sub(clamped_limit);

    let messages = filtered[start..]
        .iter()
        .map(|(m, integrity_ok)| BusBrief {
            id: m.id.clone(),
            from: m.from.clone(),
            to: m.to.clone(),
            subject: m.subject.clone(),
            created_at: if m.created_at > 0 {
                Some(m.created_at)
            } else {
                None
            },
            replies: m.replies.len(),
            last_reply_at: m.replies.last().map(|r| r.at),
            integrity_ok: *integrity_ok,
        })
        .collect();

    BusScanResult {
        total,
        scanned_files,
        corrupt_files,
        skipped_symlinks,
        signature,
        messages,
    }
}

pub fn bus_verify_and_compact(
    bus_dir: &str,
    max_messages: usize,
    max_bytes: u64,
    dry_run: bool,
) -> BusCompactResult {
    let dir = Path::new(bus_dir);
    let loaded = load_all_parallel(dir);
    let scanned_files = loaded.len();

    let mut valid: Vec<(PathBuf, u64, BusMessage, bool)> = Vec::with_capacity(scanned_files);
    let mut corrupt: Vec<(String, PathBuf)> = Vec::new();

    for item in loaded {
        match item {
            LoadedItem::Valid {
                path,
                size,
                msg,
                integrity_ok,
            } => valid.push((path, size, msg, integrity_ok)),
            LoadedItem::Corrupt { file_name, path } => corrupt.push((file_name, path)),
            LoadedItem::SkippedSymlink => {}
        }
    }

    corrupt.sort_by(|a, b| a.0.cmp(&b.0));
    let corrupt_files: Vec<String> = corrupt.iter().map(|(n, _)| n.clone()).collect();

    let mut quarantined = 0usize;
    if !dry_run && !corrupt.is_empty() {
        let qdir = dir.join(CORRUPT_DIR_NAME);
        if fs::create_dir_all(&qdir).is_ok() {
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            for (name, path) in &corrupt {
                let dest = qdir.join(format!("{ts}-{name}"));
                if fs::rename(path, &dest).is_ok() {
                    quarantined += 1;
                }
            }
        }
    }

    valid.sort_by(|a, b| {
        a.2.created_at
            .cmp(&b.2.created_at)
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    let integrity_mismatches: Vec<String> = valid
        .iter()
        .filter(|(_, _, _, ok)| !*ok)
        .map(|(_, _, m, _)| m.id.clone())
        .collect();

    let valid_messages = valid.len();
    let mut total_bytes: u64 = valid.iter().map(|(_, sz, _, _)| *sz).sum();
    let mut keep_count = valid_messages;
    let mut pruned_messages = 0usize;
    let mut reclaimed_bytes = 0u64;
    let mut to_remove: HashSet<usize> = HashSet::new();

    for (idx, (_, sz, _, _)) in valid.iter().enumerate() {
        let over_count = max_messages > 0 && keep_count > max_messages;
        let over_bytes = max_bytes > 0 && total_bytes > max_bytes && keep_count > 1;
        if over_count || over_bytes {
            to_remove.insert(idx);
            keep_count = keep_count.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(*sz);
            pruned_messages += 1;
            reclaimed_bytes += *sz;
        } else {
            break;
        }
    }

    if !dry_run {
        for idx in to_remove {
            let _ = fs::remove_file(&valid[idx].0);
        }
    }

    BusCompactResult {
        scanned_files,
        valid_messages,
        corrupt_files,
        quarantined,
        integrity_mismatches,
        pruned_messages,
        reclaimed_bytes,
        remaining_bytes: total_bytes,
        dry_run,
    }
}

fn parse_meminfo(raw: &str) -> (u64, u64, u64, u64) {
    let mut mem_total = 0u64;
    let mut mem_avail = 0u64;
    let mut swap_total = 0u64;
    let mut swap_free = 0u64;
    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val_str) = parts.next() else {
            continue;
        };
        let Ok(val) = val_str.parse::<u64>() else {
            continue;
        };
        match key {
            "MemTotal:" => mem_total = val,
            "MemAvailable:" => mem_avail = val,
            "SwapTotal:" => swap_total = val,
            "SwapFree:" => swap_free = val,
            _ => {}
        }
    }
    (mem_total, mem_avail, swap_total, swap_free)
}

fn parse_proc_stat_rss(stat_str: &str, page_size_kb: u64) -> Option<(String, String, u64)> {
    let open = stat_str.find('(')?;
    let close = stat_str.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = stat_str[open + 1..close].to_string();
    let rest = stat_str.get(close + 2..)?;
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.to_string();
    // After ')' and state (field 3), rss is field 24 -> 21st token after state (0-indexed: 20)
    let rss_pages = fields.nth(20)?.parse::<u64>().ok()?;
    Some((comm, state, rss_pages.saturating_mul(page_size_kb)))
}

fn read_statvfs_bytes(mount_path: &str) -> (u64, u64, u64, f64) {
    let Ok(cpath) = CString::new(mount_path) else {
        return (0, 0, 0, 0.0);
    };
    let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut vfs) };
    if rc != 0 {
        return (0, 0, 0, 0.0);
    }
    let frsize = if vfs.f_frsize > 0 {
        vfs.f_frsize as u64
    } else {
        vfs.f_bsize as u64
    };
    let total = (vfs.f_blocks as u64).saturating_mul(frsize);
    let avail = (vfs.f_bavail as u64).saturating_mul(frsize);
    let free = (vfs.f_bfree as u64).saturating_mul(frsize);
    let used = total.saturating_sub(free);
    let denom = used.saturating_add(avail);
    let pct = if denom > 0 {
        ((used as f64) * 1000.0 / (denom as f64)).round() / 10.0
    } else {
        0.0
    };
    (total, avail, used, pct)
}

/// Zero-fork native Linux /proc + statvfs telemetry reader.
pub fn read_vm_telemetry(top_n: usize, mount_path: Option<&str>) -> VmTelemetry {
    let mount = mount_path
        .filter(|s| !s.is_empty() && s.starts_with('/'))
        .unwrap_or("/");

    let mem_raw = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let (mem_total_kb, mem_available_kb, swap_total_kb, swap_free_kb) = parse_meminfo(&mem_raw);
    let mem_used_pct = if mem_total_kb > 0 {
        let used = mem_total_kb.saturating_sub(mem_available_kb);
        ((used as f64) * 1000.0 / (mem_total_kb as f64)).round() / 10.0
    } else {
        0.0
    };
    let swap_used_kb = swap_total_kb.saturating_sub(swap_free_kb);

    let load_raw = fs::read_to_string("/proc/loadavg").unwrap_or_default();
    let mut load_iter = load_raw.split_whitespace();
    let load_avg = [
        load_iter
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
        load_iter
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
        load_iter
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
    ];

    let uptime_secs = fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|s| s.split_whitespace().next().and_then(|v| v.parse().ok()))
        .unwrap_or(0.0);

    let (disk_total_bytes, disk_avail_bytes, disk_used_bytes, disk_used_pct) =
        read_statvfs_bytes(mount);

    let page_size_bytes = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    let page_size_kb = if page_size_bytes > 0 {
        (page_size_bytes as u64 / 1024).max(1)
    } else {
        4
    };

    let mut procs = Vec::with_capacity(256);
    if let Ok(entries) = fs::read_dir("/proc") {
        let mut buf = String::with_capacity(512);
        for entry in entries.flatten() {
            let fname = entry.file_name();
            let Some(name_str) = fname.to_str() else {
                continue;
            };
            if !name_str.as_bytes().iter().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(pid) = name_str.parse::<u32>() else {
                continue;
            };
            buf.clear();
            let stat_path = entry.path().join("stat");
            if let Ok(mut f) = fs::File::open(stat_path) {
                if f.read_to_string(&mut buf).is_ok() {
                    if let Some((comm, state, rss_kb)) = parse_proc_stat_rss(&buf, page_size_kb) {
                        procs.push(ProcEntry {
                            pid,
                            rss_kb,
                            comm,
                            state,
                        });
                    }
                }
            }
        }
    }

    let process_count = procs.len();
    let keep = top_n.clamp(1, 50);
    if procs.len() > keep {
        procs.select_nth_unstable_by(keep, |a, b| {
            b.rss_kb.cmp(&a.rss_kb).then_with(|| a.pid.cmp(&b.pid))
        });
        procs.truncate(keep);
    }
    procs.sort_by(|a, b| b.rss_kb.cmp(&a.rss_kb).then_with(|| a.pid.cmp(&b.pid)));

    VmTelemetry {
        mem_total_kb,
        mem_available_kb,
        mem_used_pct,
        swap_total_kb,
        swap_used_kb,
        load_avg,
        uptime_secs,
        disk_mount: mount.to_string(),
        disk_total_bytes,
        disk_avail_bytes,
        disk_used_bytes,
        disk_used_pct,
        process_count,
        top_rss: procs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn temp_dir(tag: &str) -> PathBuf {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("warden-fast-test-{tag}-{ts}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_message_ids_strictly() {
        assert!(is_valid_message_id("m1-abc123"));
        assert!(is_valid_message_id("a_12"));
        assert!(!is_valid_message_id(""));
        assert!(!is_valid_message_id("a"));
        assert!(!is_valid_message_id("../etc/passwd"));
        assert!(!is_valid_message_id("abc/def"));
        assert!(!is_valid_message_id(".hidden"));
        assert!(!is_valid_message_id("id with space"));
    }

    #[test]
    fn sha256_matches_standard_vector() {
        assert_eq!(
            sha256_hex_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn parses_proc_stat_with_spaces_and_parens_in_comm() {
        let stat = "1234 (node (worker)) S 1 1 1 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 4 0 100 100000 500 18446744073709551615";
        let (comm, state, rss_kb) = parse_proc_stat_rss(stat, 4).unwrap();
        assert_eq!(comm, "node (worker)");
        assert_eq!(state, "S");
        assert_eq!(rss_kb, 2000);
    }

    #[test]
    fn scans_filters_rejects_symlinks_and_compacts_corrupt() {
        let dir = temp_dir("scan");
        let outside = dir.join("outside.txt");
        fs::write(&outside, "{\"id\":\"sym1\"}").unwrap();
        symlink(&outside, dir.join("sym1.json")).unwrap();

        fs::write(dir.join("bad1.json"), "{not json").unwrap();

        for i in 0..80 {
            let mut m = BusMessage {
                id: format!("msg-{i:03}"),
                from: "tester".into(),
                to: if i % 2 == 0 {
                    Some("manager".into())
                } else {
                    None
                },
                subject: format!("subject {i}"),
                body: format!("body payload {i}"),
                created_at: 1_700_000_000_000 + i * 1000,
                replies: vec![],
                sha256: None,
            };
            m.sha256 = Some(message_content_hash(&m));
            let path = dir.join(format!("{}.json", m.id));
            fs::write(path, serde_json::to_string(&m).unwrap()).unwrap();
        }

        let scan = bus_scan_summary(dir.to_str().unwrap(), None, 10, Some("manager"));
        assert_eq!(scan.total, 40);
        assert_eq!(scan.messages.len(), 10);
        assert_eq!(scan.skipped_symlinks, 1);
        assert_eq!(scan.corrupt_files, vec!["bad1.json".to_string()]);
        assert!(scan.messages.iter().all(|m| m.integrity_ok));

        let compact = bus_verify_and_compact(dir.to_str().unwrap(), 20, 0, false);
        assert_eq!(compact.quarantined, 1);
        assert_eq!(compact.pruned_messages, 60);
        assert!(compact.integrity_mismatches.is_empty());

        let after = bus_scan_summary(dir.to_str().unwrap(), None, 50, None);
        assert_eq!(after.total, 20);
        assert!(after.corrupt_files.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_live_linux_proc_telemetry() {
        let t = read_vm_telemetry(5, Some("/"));
        assert!(t.mem_total_kb > 0);
        assert!(t.disk_total_bytes > 0);
        assert!(t.process_count > 0);
        assert!(!t.top_rss.is_empty());
        assert!(t.top_rss.len() <= 5);
    }
}
