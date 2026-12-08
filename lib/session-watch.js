/**
 * 会话事件监听：把 DSH 的 session/event 折叠成工作状态快照，写进桥接状态。
 *
 * 与 dsh-pet 的 session-watch 同构（简化版）：
 *   turn/start → thinking；tool/call → working（带详情）；tool/result → result；
 *   approval/asked → waiting；turn/end → success/error/waiting 或清空；todo/write → 只换任务文案。
 * 终态展示 60s 后自动清理；working→result 抖动 5s 内压扁（工具秒回时不来回闪档）。
 * 同时把 assistant/message 的 usage 喂给 token 记账器，turn/end 时出「本轮/累计」气泡。
 */

import {
  GOAL_UPDATE_TOOL,
  currentTaskFromTodo,
  goalUpdateAction,
  reduceWorkStatus,
} from './work-status.js';
import { toolDetailFromEvent } from './tool-detail.js';

/** 在途调用记账：会话 → (调用键 → 文案)。 */
function trackToolEvent(ledger, sessionId, type, callId, detail, lastTodo) {
  const keyOf = (id) => id ?? Symbol();
  if (detail !== null && detail !== undefined) {
    let pending = ledger.get(sessionId);
    if (!pending) ledger.set(sessionId, (pending = new Map()));
    pending.set(keyOf(callId), detail);
    return { task: detail, keepWorking: true };
  }
  if (type === 'tool/result') {
    const pending = ledger.get(sessionId);
    const key = callId ?? [...(pending?.keys() ?? [])].find((id) => typeof id === 'symbol');
    if (key !== undefined) pending?.delete(key);
    const remaining = [...(pending?.values() ?? [])];
    if (pending?.size === 0) ledger.delete(sessionId);
    const active = remaining.pop();
    if (active !== undefined) return { task: active, keepWorking: true };
    return { task: lastTodo, keepWorking: false };
  }
  return undefined;
}

/** 取事件的调用标识（tool/call 在 data.callId；tool/result 在 message.source.callId）。 */
function toolCallIdOf(event) {
  const data = event?.data;
  const raw = data?.message?.source?.callId ?? data?.callId;
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

/**
 * 注册会话事件监听。
 * @param {object} deps - { ctx, state, workStatus, publish, log, tokens }
 * @returns {() => void} 清理函数
 */
export function registerSessionWatch(deps) {
  const { ctx, state, workStatus, publish, log, tokens } = deps;

  const turnFlags = new Map();
  const toolsInFlight = new Map();
  const lastTodoText = new Map();
  const terminalTimers = new Map();
  const TERMINAL_KEEP_MS = 60 * 1000;

  // working→result 抖动压扁：5s 内的快闪不换档（dsh-pet work-status-bridge 同款）
  const WORK_STATE_GAP_MS = 5000;
  let publishedKey = '\u0000';
  let publishedState = null;
  let publishedAt = 0;
  let flushTimer = null;

  const publishWorkStatus = () => {
    const snap = workStatus.snapshot();
    const key = String(snap.state) + '\u0000' + String(snap.task ?? '') + '\u0000' + String(snap.sessionId ?? '');
    if (key === publishedKey) return;
    const busyFlip = publishedState === 'working' && snap.state === 'result';
    const wait = WORK_STATE_GAP_MS - (Date.now() - publishedAt);
    if (busyFlip && wait > 0) {
      flushTimer ??= setTimeout(() => {
        flushTimer = null;
        publishWorkStatus();
      }, wait);
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    publishedKey = key;
    publishedState = snap.state;
    publishedAt = Date.now();
    state.workStatus = { state: snap.state, task: snap.task, sessionId: snap.sessionId ?? null };
    publish();
  };

  const scheduleTerminalCleanup = (sessionId) => {
    if (terminalTimers.has(sessionId)) return;
    const t = setTimeout(() => {
      terminalTimers.delete(sessionId);
      const st = workStatus.stateOf(sessionId);
      if (st === 'success' || st === 'error') {
        workStatus.clear(sessionId);
        turnFlags.delete(sessionId);
        lastTodoText.delete(sessionId);
        toolsInFlight.delete(sessionId);
        publishWorkStatus();
      }
    }, TERMINAL_KEEP_MS);
    terminalTimers.set(sessionId, t);
  };

  const cancelTerminalCleanup = (sessionId) => {
    const t = terminalTimers.get(sessionId);
    if (t === undefined) return;
    clearTimeout(t);
    terminalTimers.delete(sessionId);
  };

  const dispose = ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type;
      if (!type) return;
      const sessionId = String(session?.header?.id ?? session?.id ?? 'unknown');

      // token 用量进账（assistant/message 自带 provider usage）
      tokens.feed(sessionId, event);

      if (type === 'todo/write') {
        const text = currentTaskFromTodo(event);
        lastTodoText.set(sessionId, text);
        if ((toolsInFlight.get(sessionId)?.size ?? 0) > 0) return;
        if (workStatus.has(sessionId)) {
          workStatus.setTask(sessionId, text);
          publishWorkStatus();
        }
        return;
      }
      if (type === 'user/message') {
        const source = event?.data?.source;
        if (source?.kind === 'goal') {
          const flags = turnFlags.get(sessionId) ?? { goalRound: false, closing: null };
          flags.goalRound = true;
          turnFlags.set(sessionId, flags);
        }
        return;
      }
      if (type === 'turn/start') {
        turnFlags.set(sessionId, { goalRound: false, closing: null });
        workStatus.setTask(sessionId, null);
        lastTodoText.delete(sessionId);
        toolsInFlight.delete(sessionId);
        publishWorkStatus();
      }
      if (type === 'tool/call' && String(event?.data?.name ?? '') === GOAL_UPDATE_TOOL) {
        const action = goalUpdateAction(String(event?.data?.arguments ?? ''));
        if (action) {
          const flags = turnFlags.get(sessionId) ?? { goalRound: false, closing: null };
          flags.closing = action;
          turnFlags.set(sessionId, flags);
        }
      }
      let next = reduceWorkStatus(event, turnFlags.get(sessionId));
      if (!next) {
        if (type === 'turn/end') {
          tokens.finishTurn(sessionId);
          turnFlags.delete(sessionId);
          cancelTerminalCleanup(sessionId);
          lastTodoText.delete(sessionId);
          toolsInFlight.delete(sessionId);
          workStatus.clear(sessionId);
          publishWorkStatus();
        }
        return;
      }
      const seq = Number(event?.seq ?? 0);
      const detail = type === 'tool/call' ? toolDetailFromEvent(event?.data) : null;
      const outcome = trackToolEvent(toolsInFlight, sessionId, type, toolCallIdOf(event), detail, lastTodoText.get(sessionId) ?? null);
      if (outcome?.keepWorking) next = 'working';
      const changed = workStatus.setState(sessionId, next, seq);
      if (outcome?.task !== undefined) workStatus.setTask(sessionId, outcome.task);
      publishWorkStatus();
      if (!changed) return;
      if (next === 'success' || next === 'error') {
        tokens.finishTurn(sessionId);
        scheduleTerminalCleanup(sessionId);
      } else {
        cancelTerminalCleanup(sessionId);
      }
    } catch (e) {
      log?.warn?.('[dsh-yibu] session/event 处理失败：' + (e instanceof Error ? e.message : String(e)));
    }
  });

  return () => {
    dispose?.();
    for (const t of terminalTimers.values()) clearTimeout(t);
    terminalTimers.clear();
    if (flushTimer !== null) clearTimeout(flushTimer);
  };
}
