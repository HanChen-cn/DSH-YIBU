/**
 * 桥接请求处理（纯函数层）：loopback 桥接服务与 webServer 前缀路由共用同一份实现。
 *
 * 路由：
 *   GET  /state              → 全量状态（counter / workStatus / balance / tokens / focusSession）
 *   GET  /state?since=N      → counter 未变时 { counter, unchanged: true }（短路，兼容旧客户端）
 *   GET  /state?since=N&wait=ms
 *                          → 长轮询：counter 未变时挂起至多 ms（上限 30000），
 *                            状态一变立刻返回全量；超时返回 { counter, unchanged: true }
 *   POST /balance            → 手动触发余额刷新
 *   POST /focus-session      → 「切到某条会话」意图（浏览器半侧消费后调 uiWorkspace.openSession）
 *   GET  /health             → 存活探针
 *
 * 即时性：publish() → notifyChange() 立刻唤醒所有挂起中的长轮询，变化即达（优于旧 1s 轮询）。
 */

/** 长轮询挂起上限（ms）：避免连接长期悬挂。 */
const MAX_WAIT_MS = 30_000;

/** 创建请求处理器。 */
export function createBridgeCore(deps) {
  const { getState, onManualBalance, onFocusSession } = deps;

  /** 挂起中的长轮询：{ since, resolve, timer, detach } */
  const waiters = new Set();

  /** 状态变化唤醒：counter 与挂起时不同的等待者立刻放行。 */
  function notifyChange() {
    const counter = getState().counter;
    for (const w of [...waiters]) {
      if (w.since !== counter) {
        w.detach();
        waiters.delete(w);
        w.resolve();
      }
    }
  }

  /** 强制放行全部挂起（插件停用时收尾，避免连接悬挂）。 */
  function closeWaiters() {
    for (const w of [...waiters]) {
      w.detach();
      waiters.delete(w);
      w.resolve();
    }
  }

  /**
   * 挂起一次长轮询，直到 counter 变化 / 超时 / 信号中止。
   * @returns {Promise<'changed'|'timeout'|'aborted'>}
   */
  function waitForChange(since, waitMs, signal) {
    return new Promise((resolve) => {
      const w = {
        since,
        resolve: (kind) => resolve(kind),
        timer: null,
        detach: () => {},
      };
      w.timer = setTimeout(() => {
        w.detach();
        waiters.delete(w);
        w.resolve('timeout');
      }, waitMs);
      const onAbort = () => {
        w.detach();
        waiters.delete(w);
        w.resolve('aborted');
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(w.timer);
          w.resolve('aborted');
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        w.detach = () => {
          clearTimeout(w.timer);
          signal.removeEventListener('abort', onAbort);
        };
      } else {
        w.detach = () => clearTimeout(w.timer);
      }
      waiters.add(w);
    });
  }

  /**
   * 处理一次请求。
   * @param {AbortSignal} [signal] - 连接断开中止信号（长轮询用）。
   * @returns {Promise<{ status: number, body: object }>}
   */
  async function handle(method, path, query, bodyText, signal) {
    if (method === 'GET' && path === '/health') {
      return { status: 200, body: { ok: true, name: 'yibupet-dsh' } };
    }
    if (method === 'GET' && path === '/state') {
      const sinceRaw = query.get('since');
      const waitRaw = query.get('wait');
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, Number(waitRaw) || 0));
      // counter 未变：短路（wait=0，兼容旧客户端）或长轮询挂起
      // 注意：getState() 返回的是活对象，必须取快照值比较，不能比对象引用字段
      const beforeCounter = getState().counter;
      if (sinceRaw !== null && Number(sinceRaw) === beforeCounter) {
        if (waitMs <= 0) {
          return { status: 200, body: { counter: beforeCounter, unchanged: true } };
        }
        await waitForChange(beforeCounter, waitMs, signal);
        const after = getState();
        if (after.counter === beforeCounter) {
          return { status: 200, body: { counter: after.counter, unchanged: true } };
        }
        return { status: 200, body: after };
      }
      return { status: 200, body: getState() };
    }
    if (method === 'POST' && path === '/balance') {
      await onManualBalance?.();
      return { status: 200, body: { ok: true } };
    }
    if (method === 'POST' && path === '/focus-session') {
      let parsed;
      try {
        parsed = JSON.parse(bodyText ?? '{}');
      } catch {
        return { status: 400, body: { ok: false, error: 'invalid json' } };
      }
      const sessionId = String(parsed?.sessionId ?? '').trim();
      if (!sessionId) return { status: 400, body: { ok: false, error: 'sessionId required' } };
      onFocusSession?.(sessionId);
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { ok: false, error: 'not found' } };
  }

  return { handle, notifyChange, closeWaiters };
}
