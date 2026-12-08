//! 抛掷物理：拖拽跟手（基于物理光标位置，跨屏/跨 DPI 无漂移）、松手按初速飞行、
//! 重力下坠、屏幕工作区边缘反弹（越界侧有邻屏则放行穿越），落地静止。
//!
//! 窗口级物理——桌宠是独立透明窗口，飞行即移动窗口本身（PhysicalPosition）。
//! 撞击经 `pet-impact` 事件发给渲染端做 Q 弹压扁；边界取各显示器工作区（任务栏挖掉），
//! 越界探测用完整面板（避免任务栏位于屏缝时把接缝当墙）。手感对齐 dsh-pet 的 throwStepRegion：
//! 重力 1400 px/s²、恢复系数 0.78、切向摩擦 2.5 /s。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, PhysicalPosition, WebviewWindow};

/// 抛掷重力（物理像素 /s²）。
const GRAVITY: f64 = 1400.0;
/// 碰边恢复系数。
const RESTITUTION: f64 = 0.78;
/// 接触面切向摩擦（/s）。
const GROUND_FRICTION: f64 = 2.5;
/// 接触面法向速度低于它就贴住（px/s）。
const REST_NORMAL: f64 = 40.0;
/// 接触面切向速度低于它认为已静止（px/s）。
const REST_TANGENT: f64 = 15.0;
/// 单步最大 dt（s）。
const MAX_STEP_DT: f64 = 0.05;
/// 飞行循环帧距（ms）。
const FLIGHT_TICK_MS: u64 = 16;
/// 松手死区（物理 px/s）：低于它温柔放下。
const DEAD_ZONE_SPEED: f64 = 500.0;
/// 甩出速度软上限（px/s）。
const MAX_THROW_SPEED: f64 = 3600.0;
/// 拖拽轨迹保留窗口（ms）。
const TRAIL_KEEP_MS: u64 = 200;
/// 初速估算窗口（ms）。
const RELEASE_WINDOW_MS: u64 = 150;

/// 是否有飞行任务在跑。
static FLYING: AtomicBool = AtomicBool::new(false);
/// 用户抓取打断飞行。
static CANCEL: AtomicBool = AtomicBool::new(false);

/// 当前飞行状态。
static FLIGHT: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None); // x, y, vx, vy

/// 拖拽状态：抓取偏移（物理 px）+ 光标轨迹。
struct DragState {
    grab_dx: f64,
    grab_dy: f64,
    trail: Vec<(f64, f64, f64)>, // (t 秒, x, y) 物理 px
}

static DRAG: Mutex<Option<DragState>> = Mutex::new(None);

fn cursor_pos(window: &WebviewWindow) -> Option<(f64, f64)> {
    window
        .cursor_position()
        .ok()
        .map(|p| (p.x, p.y))
}

/// 监视器几何：工作区（飞行边界）与完整面板（越界探测）。
struct Geometry {
    areas: Vec<(f64, f64, f64, f64)>,  // x, y, w, h（物理）
    panels: Vec<(f64, f64, f64, f64)>, // x, y, w, h（物理）
}

fn read_geometry(window: &WebviewWindow) -> Geometry {
    let mut areas = Vec::new();
    let mut panels = Vec::new();
    if let Ok(monitors) = window.available_monitors() {
        for m in monitors.iter() {
            let a = m.work_area();
            areas.push((
                f64::from(a.position.x),
                f64::from(a.position.y),
                f64::from(a.size.width),
                f64::from(a.size.height),
            ));
            let p = m.position();
            let s = m.size();
            panels.push((f64::from(p.x), f64::from(p.y), f64::from(s.width), f64::from(s.height)));
        }
    }
    Geometry { areas, panels }
}

/// 点是否落在某矩形内。
fn rect_contains(r: &(f64, f64, f64, f64), x: f64, y: f64) -> bool {
    x >= r.0 && x < r.0 + r.2 && y >= r.1 && y < r.1 + r.3
}

/// 身体中心所在屏（工作区）；不在任何区内时取最近的一块。
fn screen_of_box(areas: &[(f64, f64, f64, f64)], x: f64, y: f64, w: f64, h: f64) -> Option<usize> {
    if areas.is_empty() {
        return None;
    }
    let cx = x + w / 2.0;
    let cy = y + h / 2.0;
    let mut best = 0;
    let mut best_d = f64::MAX;
    for (i, a) in areas.iter().enumerate() {
        if rect_contains(a, cx, cy) {
            return Some(i);
        }
        let dx = cx - (a.0 + a.2 / 2.0);
        let dy = cy - (a.1 + a.3 / 2.0);
        let d = dx * dx + dy * dy;
        if d < best_d {
            best_d = d;
            best = i;
        }
    }
    Some(best)
}

/// 软钳速：cap × (1 − e^(−s/cap))。
fn soft_clamp_speed(s: f64) -> f64 {
    MAX_THROW_SPEED * (1.0 - (-s / MAX_THROW_SPEED).exp())
}

/// 由拖拽轨迹估算松手初速（物理 px/s）；None = 温柔放下。
fn estimate_release_velocity(trail: &[(f64, f64, f64)]) -> Option<(f64, f64)> {
    let last = trail.last()?;
    let t1 = last.0;
    let win: Vec<_> = trail
        .iter()
        .filter(|s| (t1 - s.0) * 1000.0 <= RELEASE_WINDOW_MS as f64)
        .collect();
    if win.len() < 2 {
        return None;
    }
    let (t0, x0, y0) = *win[0];
    let (t1, x1, y1) = *win[win.len() - 1];
    let span = t1 - t0;
    if span * 1000.0 < 20.0 {
        return None;
    }
    let base_vx = (x1 - x0) / span;
    let base_vy = (y1 - y0) / span;
    let base_speed = (base_vx * base_vx + base_vy * base_vy).sqrt();
    if base_speed < 1e-6 {
        return None;
    }
    // 峰值速度（分段，dt 下限 8ms 防抖动放大）
    let mut peak = base_speed;
    let (mut px, mut py, mut pt) = (x0, y0, t0);
    for s in win.iter().skip(1) {
        let dt = s.0 - pt;
        if dt >= 0.008 {
            let sp = ((s.1 - px).powi(2) + (s.2 - py).powi(2)).sqrt() / dt;
            peak = peak.max(sp);
            px = s.1;
            py = s.2;
            pt = s.0;
        }
    }
    let speed = soft_clamp_speed(0.5 * base_speed + 0.5 * peak);
    if speed < DEAD_ZONE_SPEED {
        return None;
    }
    Some((base_vx / base_speed * speed, base_vy / base_speed * speed))
}

/// 开始拖拽：记录抓取偏移（窗口左上角相对光标），清轨迹。打断飞行。
#[tauri::command]
pub fn begin_drag(app: AppHandle) -> bool {
    cancel_flight();
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let (Some((cx, cy)), Ok(pos)) = (cursor_pos(&window), window.outer_position()) else {
        return false;
    };
    let mut d = DRAG.lock().unwrap();
    *d = Some(DragState {
        grab_dx: f64::from(pos.x) - cx,
        grab_dy: f64::from(pos.y) - cy,
        trail: vec![(now_secs(), cx, cy)],
    });
    true
}

fn now_secs() -> f64 {
    static START: Mutex<Option<Instant>> = Mutex::new(None);
    let mut s = START.lock().unwrap();
    let start = s.get_or_insert_with(Instant::now);
    start.elapsed().as_secs_f64()
}

/// 拖拽跟手：窗口 = 光标 + 抓取偏移（物理坐标，跨屏/跨 DPI 无漂移）。
#[tauri::command]
pub fn move_drag(app: AppHandle) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let (Some((cx, cy)), Ok(pos)) = (cursor_pos(&window), window.outer_position()) else {
        return false;
    };
    let mut d = DRAG.lock().unwrap();
    let Some(state) = d.as_mut() else {
        return false;
    };
    let t = now_secs();
    state.trail.push((t, cx, cy));
    let cutoff = t - TRAIL_KEEP_MS as f64 / 1000.0;
    state.trail.retain(|s| s.0 >= cutoff);
    let target = PhysicalPosition::new((cx + state.grab_dx).round() as i32, (cy + state.grab_dy).round() as i32);
    if target.x != pos.x || target.y != pos.y {
        let _ = window.set_position(target);
    }
    true
}

/// 松手：估算初速并起飞；速度不足温柔放下。返回是否抛出。
#[tauri::command]
pub fn end_drag(app: AppHandle) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let mut d = DRAG.lock().unwrap();
    let Some(state) = d.take() else {
        return false;
    };
    let Some((vx, vy)) = estimate_release_velocity(&state.trail) else {
        return false;
    };
    let Ok(pos) = window.outer_position() else {
        return false;
    };
    start_flight(&app, f64::from(pos.x), f64::from(pos.y), vx, vy);
    true
}

/// 直接抛出（测试/外部指令用）：初速 (vx, vy) 物理像素/s。
#[tauri::command]
pub fn throw_pet(app: AppHandle, vx: f64, vy: f64) {
    if !vx.is_finite() || !vy.is_finite() {
        return;
    }
    cancel_flight();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    start_flight(&app, f64::from(position.x), f64::from(position.y), vx, vy);
}

fn start_flight(app: &AppHandle, x: f64, y: f64, vx: f64, vy: f64) {
    *FLIGHT.lock().unwrap() = Some((x, y, vx, vy));
    CANCEL.store(false, Ordering::Relaxed);
    if FLYING.swap(true, Ordering::Relaxed) {
        return; // 已有循环在跑，直接更新状态即可
    }
    let app = app.clone();
    std::thread::spawn(move || flight_loop(app));
}

/// 打断飞行（用户抓取/菜单操作时调用）。
#[tauri::command]
pub fn cancel_throw() {
    cancel_flight();
}

fn cancel_flight() {
    CANCEL.store(true, Ordering::Relaxed);
}

/// 按增量移动窗口（物理像素）：兼容保留。返回是否成功。
#[tauri::command]
pub fn move_pet_by(app: AppHandle, dx: i32, dy: i32) -> bool {
    cancel_flight();
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let Ok(position) = window.outer_position() else {
        return false;
    };
    window
        .set_position(PhysicalPosition::new(position.x + dx, position.y + dy))
        .is_ok()
}

/// 读取窗口与屏幕几何（物理像素）。
#[tauri::command]
pub fn get_pet_geometry(app: AppHandle) -> Value {
    let empty = serde_json::json!({ "window": null, "areas": [] });
    let Some(window) = app.get_webview_window("main") else {
        return empty;
    };
    let Ok(position) = window.outer_position() else {
        return empty;
    };
    let Ok(size) = window.outer_size() else {
        return empty;
    };
    let g = read_geometry(&window);
    let areas: Vec<Value> = g
        .areas
        .iter()
        .map(|(x, y, w, h)| serde_json::json!({ "x": x, "y": y, "width": w, "height": h }))
        .collect();
    serde_json::json!({
        "window": { "x": position.x, "y": position.y, "width": size.width, "height": size.height },
        "areas": areas,
    })
}

/// 飞行主循环：重力积分 + 边缘反弹（越界侧有邻屏则穿越）+ 摩擦减速，静止或取消即退出。
fn flight_loop(app: AppHandle) {
    let mut idle_ticks = 0u32;
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            break;
        }
        let Some(window) = app.get_webview_window("main") else {
            break;
        };
        let Some((mut x, mut y, mut vx, mut vy)) = *FLIGHT.lock().unwrap() else {
            break;
        };
        let Ok(size) = window.outer_size() else {
            break;
        };
        let w = f64::from(size.width);
        let h = f64::from(size.height);
        let g = read_geometry(&window);
        let Some(cur) = screen_of_box(&g.areas, x, y, w, h) else {
            break;
        };
        let a = g.areas[cur];
        let p = g.panels.get(cur).copied().unwrap_or(a);

        let dt = MAX_STEP_DT.min(FLIGHT_TICK_MS as f64 / 1000.0);
        vy += GRAVITY * dt;
        x += vx * dt;
        y += vy * dt;

        let mut bounced = false;
        let mut impact_speed = 0.0f64;
        let cx = x + w / 2.0;
        let cy = y + h / 2.0;

        // 横向：越界侧面板上有别的屏 → 放行穿越；什么都没有才反弹（dsh-pet throwStepRegion 语义）
        if x < a.0 {
            if !g.panels.iter().any(|r| rect_contains(r, p.0 - 1.0, cy)) {
                impact_speed = impact_speed.max((-vx) as f64);
                x = a.0;
                if vx < 0.0 {
                    vx = -vx * RESTITUTION;
                    bounced = true;
                }
            }
        } else if x + w > a.0 + a.2 {
            if !g.panels.iter().any(|r| rect_contains(r, p.0 + p.2, cy)) {
                impact_speed = impact_speed.max(vx);
                x = a.0 + a.2 - w;
                if vx > 0.0 {
                    vx = -vx * RESTITUTION;
                    bounced = true;
                }
            }
        }

        // 纵向：顶部同理；底部有邻屏（上下排布）继续下落，否则当地面
        let mut on_floor = false;
        if y < a.1 {
            if !g.panels.iter().any(|r| rect_contains(r, cx, p.1 - 1.0)) {
                impact_speed = impact_speed.max((-vy) as f64);
                y = a.1;
                if vy < 0.0 {
                    vy = -vy * RESTITUTION;
                    bounced = true;
                }
            }
        } else if y + h > a.1 + a.3 {
            if !g.panels.iter().any(|r| rect_contains(r, cx, p.1 + p.3)) {
                impact_speed = impact_speed.max(vy);
                y = a.1 + a.3 - h;
                if vy > 0.0 {
                    vy = -vy * RESTITUTION;
                    bounced = true;
                }
                on_floor = true;
            }
        }

        // 接触面切向摩擦
        if on_floor {
            vx *= (-GROUND_FRICTION * dt).exp();
        }
        if x <= a.0 || x + w >= a.0 + a.2 {
            vy *= (-GROUND_FRICTION * dt).exp();
        }

        if bounced {
            let _ = app.emit_to(
                EventTarget::window("main"),
                "pet-impact",
                serde_json::json!({ "speed": impact_speed }),
            );
        }

        // 静止判定：法向贴住 + 切向低速（只在真接触时）
        let wall_contact = x <= a.0 + 1.0 || x + w >= a.0 + a.2 - 1.0;
        let resting = (on_floor && vy.abs() < REST_NORMAL && vx.abs() < REST_TANGENT)
            || (wall_contact && vx.abs() < REST_NORMAL && vy.abs() < REST_TANGENT);
        if resting {
            vx = 0.0;
            vy = 0.0;
            idle_ticks += 1;
            if idle_ticks >= 3 {
                let _ = window.set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32));
                break;
            }
        } else {
            idle_ticks = 0;
        }

        if let Ok(mut flight) = FLIGHT.lock() {
            *flight = Some((x, y, vx, vy));
        }
        let _ = window.set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32));
        std::thread::sleep(Duration::from_millis(FLIGHT_TICK_MS));
    }
    FLYING.store(false, Ordering::Relaxed);
    CANCEL.store(false, Ordering::Relaxed);
    *FLIGHT.lock().unwrap() = None;
}
