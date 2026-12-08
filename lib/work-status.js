/**
 * 工作状态联动（host 半侧，自包含）：把 DSH 会话事件压缩成「当前活动工作状态」。
 *
 * 档位顺序与展示优先级沿用 dsh-pet 的口径：
 *   thinking(思考) / working(工作) / result(整理) / waiting(等待确认) / success(完成) / error(出错)
 * 纯聚合与去重：状态无变化不产生新输出；不调用任何模型。
 */

/** 工作状态档位（顺序即档位）。 */
export const WORK_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error'];

/** 展示优先级：waiting > error > working > thinking > result > success；同档按最近更新优先。 */
export const WORK_PRIORITY = { waiting: 60, error: 50, working: 40, thinking: 30, result: 25, success: 20 };

/** turn/end 原因 → 档位；其余（aborted 等）→ null（清会话回空闲）。 */
function turnEndState(kind) {
  if (kind === 'completed') return 'success';
  if (kind === 'error' || kind === 'max-tokens' || kind === 'timeout') return 'error';
  if (kind === 'blocked') return 'waiting';
  return null;
}

/** ask_user_question：等用户答复，不是普通干活。 */
const USER_QUESTION_TOOL = 'ask_user_question';

/** update_goal：goal 收尾轮判定（complete/blocked）。 */
export const GOAL_UPDATE_TOOL = 'update_goal';

/** 解析 update_goal 的 arguments → 收尾动作。 */
export function goalUpdateAction(args) {
  try {
    const o = JSON.parse(args);
    const action = String(o?.action ?? '');
    if (action === 'complete' || action === 'blocked') return action;
  } catch {
    /* 非法 JSON：按未收尾处理 */
  }
  return null;
}

/** turn/end completed 的终局判定：goal 中间轮 → result，收尾轮按 complete/blocked。 */
export function completedState(turn) {
  if (!turn?.goalRound) return 'success';
  if (turn.closing === 'blocked') return 'error';
  if (turn.closing === 'complete') return 'success';
  return 'result';
}

/** 从会话事件压缩出工作状态；无变化 / 不关心返回 null。 */
export function reduceWorkStatus(event, turn) {
  switch (event?.type) {
    case 'turn/start':
      return 'thinking';
    case 'tool/call': {
      if (String(event?.data?.name ?? '') === USER_QUESTION_TOOL) return 'waiting';
      return 'working';
    }
    case 'tool/result':
      return 'result';
    case 'approval/asked':
      return 'waiting';
    case 'turn/end': {
      const reason = turnEndState(String(event?.data?.reason?.kind ?? ''));
      if (reason === 'success') return completedState(turn);
      return reason;
    }
    default:
      return null;
  }
}

/** 任务详情文案长度上限（按码点计）。 */
export const TASK_TEXT_MAX = 40;

/** 按码点截断。 */
export function clipText(text, max = TASK_TEXT_MAX) {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join('')}…` : text;
}

/**
 * todo/write 的 in_progress/pending 项文本 → 任务详情；null = 清单已全部完成。
 * 取最后一个 in_progress（agent 常忘把上一步标 completed），没有则回落第一个 pending。
 */
export function currentTaskFromTodo(event) {
  const todos = Array.isArray(event?.data?.todos) ? event.data.todos : [];
  let current;
  for (const t of todos) {
    if (t?.status === 'in_progress') current = t;
  }
  if (!current) current = todos.find((t) => t?.status === 'pending');
  const content = String(current?.content ?? '').trim();
  return content ? clipText(content) : null;
}

/**
 * 工作状态聚合：按会话维护 state / task，对外只暴露一个展示快照。
 * task 挂在会话条目上（与会话同生共死），不会残留到后续活动。
 */
export class WorkStatusStore {
  constructor() {
    this.sessions = new Map();
    this.snap = { state: null, task: null, sessionId: null, ts: 0 };
  }

  has(sessionId) {
    return this.sessions.has(sessionId);
  }

  stateOf(sessionId) {
    return this.sessions.get(sessionId)?.state;
  }

  taskOf(sessionId) {
    return this.sessions.get(sessionId)?.task ?? null;
  }

  setState(sessionId, state, seq = 0) {
    const prev = this.sessions.get(sessionId);
    if (prev?.state === state && prev.seq >= seq) return false;
    this.sessions.set(sessionId, { state, seq, task: prev?.task ?? null, sessionId });
    this.refresh();
    return true;
  }

  setTask(sessionId, task) {
    const prev = this.sessions.get(sessionId);
    if (!prev || prev.task === task) return false;
    this.sessions.set(sessionId, { ...prev, task });
    this.refresh();
    return true;
  }

  clear(sessionId) {
    if (!this.sessions.delete(sessionId)) return false;
    this.refresh();
    return true;
  }

  snapshot() {
    return this.snap;
  }

  /** 重算展示：state / task / sessionId 任一变化才更新 ts。 */
  refresh() {
    let best;
    for (const entry of this.sessions.values()) {
      if (
        !best ||
        WORK_PRIORITY[entry.state] > WORK_PRIORITY[best.state] ||
        (WORK_PRIORITY[entry.state] === WORK_PRIORITY[best.state] && entry.seq > best.seq)
      ) {
        best = entry;
      }
    }
    const nextState = best?.state ?? null;
    const nextTask = best?.task ?? null;
    const nextSession = best?.sessionId ?? null;
    if (nextState === this.snap.state && nextTask === this.snap.task && nextSession === this.snap.sessionId) return;
    this.snap.state = nextState;
    this.snap.task = nextTask;
    this.snap.sessionId = nextSession;
    this.snap.ts = Date.now();
  }
}
