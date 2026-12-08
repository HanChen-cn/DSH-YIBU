//! 桥接客户端：长轮询 yibupet-dsh 插件的 loopback `/state`，把工作动态与余额推给渲染端。
//!
//! 发现文件 `~/.dsh/yibupet-dsh/bridge.json`（由插件写出）给出服务地址；DSH 重启后端口会变，
//! 连接失败时重新读发现文件重连。传输用极简 HTTP/1.1（loopback + content-length，读到 EOF），
//! 零新增依赖。状态变化经 `pet-bridge-state` 事件发给 main 窗口，连接状态经 `pet-bridge-status`。
//!
//! 长轮询：请求带 `&wait=25000`，服务端挂住连接直到状态变化（即时推送，无 1s 轮询空转）；
//! 超时返回 unchanged 后立刻续挂。旧版插件（不支持 wait）会立即短路返回，
//! 此时按旧行为退避 POLL_MS 再问，兼容混装。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget};

const POLL_MS: u64 = 1_000;
const FAIL_BACKOFF_MS: u64 = 3_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// 长轮询挂起时长（ms）：服务端上限 30s，留 5s 网络余量。
const LONGPOLL_WAIT_MS: u64 = 25_000;

/// 发现文件路径：`$DSH_HOME/yibupet-dsh/bridge.json`，否则用户主目录下的 `.dsh/...`。
fn discovery_path() -> PathBuf {
    if let Ok(home) = std::env::var("DSH_HOME") {
        if !home.is_empty() {
            return PathBuf::from(home).join("yibupet-dsh").join("bridge.json");
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(home)
        .join(".dsh")
        .join("yibupet-dsh")
        .join("bridge.json")
}

/// 解析桥接地址：环境变量 `YIBUPET_BRIDGE_URL` 优先，其次发现文件。
fn bridge_url() -> Option<String> {
    if let Ok(url) = std::env::var("YIBUPET_BRIDGE_URL") {
        if !url.is_empty() {
            return Some(url.trim_end_matches('/').to_string());
        }
    }
    let raw = std::fs::read_to_string(discovery_path()).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let url = value.get("url")?.as_str()?;
    Some(url.trim_end_matches('/').to_string())
}

/// 极简 HTTP/1.1 请求（loopback 专用）：返回 (状态码, 响应体)。超时按请求指定。
fn http_request(url: &str, method: &str, body: Option<&str>, timeout: Duration) -> Option<(u16, String)> {
    let rest = url.strip_prefix("http://")?;
    let (host_port, path) = rest
        .split_once('/')
        .map(|(h, p)| (h, format!("/{p}")))
        .unwrap_or((rest, "/".to_string()));
    let stream = TcpStream::connect(host_port).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    let mut stream = stream;
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n");
    if let Some(b) = body {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", b.len()));
    }
    request.push_str("\r\n");
    if let Some(b) = body {
        request.push_str(b);
    }
    stream.write_all(request.as_bytes()).ok()?;
    let mut buffer = String::new();
    stream.read_to_string(&mut buffer).ok()?;
    let (head, body) = buffer.split_once("\r\n\r\n")?;
    let status = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse::<u16>()
        .ok()?;
    Some((status, body.to_string()))
}

/// 全局连接状态（供 `get_bridge_status` 查询）。
static CONNECTED: AtomicBool = AtomicBool::new(false);
/// 最近一次收到的状态 counter（供排障）。
static LAST_COUNTER: Mutex<Option<i64>> = Mutex::new(None);

/// 启动桥接轮询线程（幂等：重复调用只保留一个轮询者）。
pub fn start(app: AppHandle) {
    let mut running = RUNNING.lock().unwrap();
    if running.is_some() {
        return;
    }
    *running = Some(Arc::new(AtomicBool::new(true)));
    let keep = running.as_ref().unwrap().clone();
    drop(running);

    thread::spawn(move || {
        let mut since: Option<i64> = None;
        let mut last_emit: Option<Value> = None;
        // keep = true 表示继续轮询（进程生命周期内常驻）
        while keep.load(Ordering::Relaxed) {
            let Some(url) = bridge_url() else {
                set_connected(&app, false);
                thread::sleep(Duration::from_millis(FAIL_BACKOFF_MS));
                continue;
            };
            let query = match since {
                Some(n) => format!("{url}/state?since={n}&wait={LONGPOLL_WAIT_MS}"),
                None => format!("{url}/state"),
            };
            let started = Instant::now();
            let timeout = REQUEST_TIMEOUT + Duration::from_millis(LONGPOLL_WAIT_MS);
            match http_request(&query, "GET", None, timeout) {
                Some((200, body)) => {
                    let Ok(value) = serde_json::from_str::<Value>(&body) else {
                        thread::sleep(Duration::from_millis(FAIL_BACKOFF_MS));
                        continue;
                    };
                    set_connected(&app, true);
                    let counter = value.get("counter").and_then(Value::as_i64);
                    let unchanged = value.get("unchanged").and_then(Value::as_bool).unwrap_or(false);
                    if unchanged {
                        // 旧插件短路返回（<1.5s 即回）按旧行为退避，防止空转；
                        // 长轮询挂满 wait 后的 unchanged 直接续挂，保持变化即达
                        if started.elapsed() < Duration::from_millis(1_500) {
                            thread::sleep(Duration::from_millis(POLL_MS));
                        }
                        continue;
                    }
                    if let Some(c) = counter {
                        since = Some(c);
                        if let Ok(mut last) = LAST_COUNTER.lock() {
                            *last = Some(c);
                        }
                    }
                    // 内容没变不重发（state 里 counter 不变时上游已短路；这里再比一层防漏）
                    if last_emit.as_ref() != Some(&value) {
                        last_emit = Some(value.clone());
                        let _ = app.emit_to(EventTarget::window("main"), "pet-bridge-state", value);
                    }
                    // 变化密集时的小让步（正常节奏下等价于立刻续挂）
                    thread::sleep(Duration::from_millis(50));
                }
                _ => {
                    set_connected(&app, false);
                    since = None; // 服务重启后 counter 归零，下次拉全量
                    last_emit = None;
                    thread::sleep(Duration::from_millis(FAIL_BACKOFF_MS));
                }
            }
        }
        set_connected(&app, false);
    });
}

fn set_connected(app: &AppHandle, connected: bool) {
    let previous = CONNECTED.swap(connected, Ordering::Relaxed);
    if previous != connected {
        let _ = app.emit_to(
            EventTarget::window("main"),
            "pet-bridge-status",
            serde_json::json!({ "connected": connected }),
        );
    }
}

static RUNNING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// 桥接状态（菜单/排障用）。
#[tauri::command]
pub fn get_bridge_status() -> Value {
    serde_json::json!({
        "connected": CONNECTED.load(Ordering::Relaxed),
        "lastCounter": LAST_COUNTER.lock().ok().and_then(|g| *g),
        "url": bridge_url(),
    })
}

/// 手动触发余额刷新（POST /balance）；失败返回错误文案，不抛。
#[tauri::command]
pub fn refresh_balance() -> Result<String, String> {
    let url = bridge_url().ok_or_else(|| "桥接未连接".to_string())?;
    match http_request(&format!("{url}/balance"), "POST", Some("{}"), REQUEST_TIMEOUT) {
        Some((200, body)) => Ok(body),
        Some((status, body)) => Err(format!("余额刷新失败 HTTP {status}: {body}")),
        None => Err("桥接请求失败".to_string()),
    }
}

/// 点工作气泡 → 跳到对应 DSH 会话。
/// 两步：POST /focus-session（浏览器半侧消费后调 uiWorkspace.openSession 切会话）
/// + 唤起 DSH 主窗口（dsh://open 协议，单实例锁会聚焦）。
#[tauri::command]
pub fn open_work_session(session_id: String) -> Result<(), String> {
    let sid = session_id.trim().to_string();
    if sid.is_empty() {
        return Err("sessionId 为空".into());
    }
    let url = bridge_url().ok_or_else(|| "桥接未连接".to_string())?;
    let body = format!("{{\"sessionId\":{}}}", serde_json::to_string(&sid).unwrap());
    match http_request(&format!("{url}/focus-session"), "POST", Some(&body), REQUEST_TIMEOUT) {
        Some((200, _)) => {}
        Some((status, body)) => return Err(format!("跳会话失败 HTTP {status}: {body}")),
        None => return Err("桥接请求失败".into()),
    }
    // 把 DSH 主窗口提到前台；协议未注册（web 形态）时静默失败，不影响切会话。
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd")
            .args(["/c", "start", "", "dsh://open"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg("dsh://open").spawn();
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg("dsh://open").spawn();
    }
    Ok(())
}
