// 拖拽抛掷：拖拽跟手交给 Rust（物理光标位置 + 抓取偏移，跨屏/跨 DPI 无漂移），
// 松手由 Rust 按轨迹估算初速并起飞（重力/跨屏穿越/边缘反弹都在 Rust 侧 physics.rs）。
// 本文件只做 JS 侧接线与纯函数测试面（速度估算已迁至 Rust，保留轻量包装便于调用）。

import { tauri } from './desktopApi';

/** 开始拖拽（打断飞行中的窗口）。 */
export function beginWindowDrag(): void {
  if (!tauri) return;
  void tauri.core.invoke('begin_drag');
}

/** 拖拽跟手：每帧/每次指针移动调用，窗口跟随光标。 */
export function moveWindowDrag(): void {
  if (!tauri) return;
  void tauri.core.invoke('move_drag');
}

/** 松手：Rust 估算初速并抛出。@returns 是否抛出（异步） */
export async function endWindowDrag(): Promise<boolean> {
  if (!tauri) return false;
  try {
    return await tauri.core.invoke<boolean>('end_drag');
  } catch {
    return false;
  }
}

/** 打断飞行（抓取时调用）。 */
export function cancelThrow(): void {
  if (!tauri) return;
  void tauri.core.invoke('cancel_throw');
}

/** 点工作气泡 → 跳到对应 DSH 会话。 */
export function openWorkSession(sessionId: string): void {
  if (!tauri || !sessionId) return;
  void tauri.core.invoke('open_work_session', { sessionId }).catch(() => {
    /* 桥接未连接等：静默 */
  });
}
