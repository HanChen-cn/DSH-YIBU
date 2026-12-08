/**
 * yibupet-dsh 插件入口：Cordis 宿主插件。
 *
 * 职责（宿主半侧）：
 *   1. 监听 session/event → 工作动态快照（thinking/working/result/waiting/success/error + 任务文案）
 *   2. token 用量累计（assistant/message 的 provider usage）→ 「本轮/累计」气泡
 *   3. 周期余额查询（默认 30 分钟）+ 手动触发
 *   4. loopback 桥接服务（桌宠轮询）+ webServer 前缀路由（浏览器半侧轮询/跳会话），共享同一状态
 *
 * 桌面渲染由 runtime/pet（YIERBUBU Tauri 桌宠）承担：
 *   - 头顶消息气泡（工作动态 + 余额 + token），大小可调（设置面板滑轨）
 *   - 拖拽抛掷 + 跨屏飞行 + 屏幕边缘物理反弹
 *   - 点工作气泡跳 DSH 会话（POST /focus-session → 浏览器半侧 uiWorkspace.openSession）
 *   - 全局键鼠实时监听（原样保留，不做轮播动画）
 */

import { WorkStatusStore } from './lib/work-status.js';
import { registerSessionWatch } from './lib/session-watch.js';
import { createBalancePoll, balanceText } from './lib/balance.js';
import { createTokenMeter } from './lib/token-usage.js';
import { createBridgeCore } from './lib/bridge-core.js';
import { createBridgeServer } from './lib/bridge-server.js';
import { registerWebRoute } from './lib/web-route.js';
import { ensurePetRunning } from './lib/pet-launcher.js';

/** 插件行 id（与 cordis.patch.yml 一致）。 */
export const name = 'yibupet-dsh';

/** 需要注入的服务：webServer（浏览器半侧前缀路由）+ agentDefaultModel（当前服务商）+ credentials（凭证）。 */
export const inject = ['webServer', 'agentDefaultModel', 'credentials'];

/** 余额周期刷新默认间隔（ms）。 */
const BALANCE_PERIOD_MS = 30 * 60 * 1000;

/** webServer 前缀路由段（浏览器半侧 fetch 用）。 */
const WEB_ROUTE_SEGMENT = '/yibupet-7341';

/** 宿主插件主体。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- DSH 注入的 ctx 无静态类型
export function apply(ctx) {
  const log = {
    info: (m) => ctx.logger?.info?.(m),
    warn: (m) => ctx.logger?.warn?.(m),
    error: (m) => ctx.logger?.error?.(m),
  };

  // ---------- 状态 ----------
  const workStatus = new WorkStatusStore();
  const state = {
    counter: 0,
    workStatus: { state: null, task: null, sessionId: null },
    balance: null,
    tokens: null,
    focusSession: null,
    updatedAt: Date.now(),
  };

  /** 任意段变化 → 推进 counter（消费方按 counter 判断要不要渲染）。 */
  let coreRef = null; // bridge-core 引用（创建于桥接段；publish 可能在其前触发）
  function publish() {
    state.counter += 1;
    state.updatedAt = Date.now();
    // 唤醒挂起中的长轮询：变化即达（优于旧 1s 轮询的 ≤1s 延迟）
    coreRef?.notifyChange();
  }

  // ---------- token 用量 ----------
  const tokens = createTokenMeter({ log, state, publish });

  // ---------- 会话事件 ----------
  const disposeWatch = registerSessionWatch({ ctx, state, workStatus, publish, log, tokens });
  ctx.effect(() => disposeWatch, 'yibupet-dsh: session watch');

  // ---------- 余额 ----------
  const balancePoll = createBalancePoll({ ctx, log });

  async function refreshBalance(manual = false) {
    const result = await balancePoll.refreshBalance(manual);
    state.balance = { ...result, text: balanceText(result), ts: Date.now() };
    publish();
    return result;
  }

  // 启动先查一次（桌宠上线即有余额气泡），之后周期刷新
  void refreshBalance(false);
  const balanceTimer = setInterval(() => void refreshBalance(false), BALANCE_PERIOD_MS);
  balanceTimer.unref?.();
  ctx.effect(() => () => clearInterval(balanceTimer), 'yibupet-dsh: balance timer');

  // ---------- 桥接核心（loopback 与 web 前缀路由共用） ----------
  const core = createBridgeCore({
    getState: () => state,
    onManualBalance: () => refreshBalance(true),
    onFocusSession: (sessionId) => {
      // 「切到某条会话」意图：写进状态，浏览器半侧轮询到后调 uiWorkspace.openSession
      state.focusSession = { sessionId, ts: Date.now() };
      publish();
      log.info(`[yibupet] 焦点会话意图：${sessionId}`);
    },
  });
  coreRef = core;

  // ---------- loopback 桥接服务（桌宠） ----------
  const bridge = createBridgeServer({ log, core });
  void bridge
    .start()
    .then(() => log.info('[yibupet-dsh] 已就绪：桌宠可从发现文件接入'))
    .catch((e) => log.warn('[yibupet-dsh] 桥接服务启动失败：' + (e instanceof Error ? e.message : String(e))));
  ctx.effect(() => () => bridge.stop(), 'yibupet-dsh: bridge server');

  // ---------- webServer 前缀路由（浏览器半侧） ----------
  if (typeof ctx.webServer?.register === 'function') {
    registerWebRoute({ ctx, core, path: WEB_ROUTE_SEGMENT });
  }

  // ---------- 桌宠一键化：未运行则从包内拉起（独立运行用户不受影响） ----------
  void ensurePetRunning({ log })
    .then((r) => {
      if (r.launched) log.info('[yibupet-dsh] 桌宠自动拉起完成');
    })
    .catch(() => {});
}
