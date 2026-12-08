/**
 * token 用量累计：从 `assistant/message` 事件里提取 provider 上报的 usage 并按回合累计。
 *
 * 字段名随服务商漂移（uncachedInputTokens/inputTokens/prompt_tokens…），这里做防御式提取，
 * 并把首次见到的 usage 形状写一行日志（便于核对）。
 * 语义与 dsh-token-meter 的 tokenUsage 投影同口径：以 provider 上报为准，不做启发式估算。
 */

/** 宽松取数字。 */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** 从一条 assistant/message 事件提取用量；无 usage 返回 null。 */
export function usageFromEvent(event, log) {
  if (event?.type !== 'assistant/message') return null;
  const data = event?.data;
  const u = data?.message?.usage ?? data?.usage ?? data?.message?.source?.usage ?? null;
  if (!u || typeof u !== 'object') return null;
  if (log && !usageFromEvent.logged) {
    usageFromEvent.logged = true;
    log.info?.('[dsh-yibu] usage 形状：' + JSON.stringify(Object.keys(u)));
  }
  const input = num(u.uncachedInputTokens ?? u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens);
  const output = num(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens);
  const cacheRead = num(u.cacheReadTokens ?? u.cache_read_tokens);
  const cacheWrite = num(u.cacheWriteTokens ?? u.cache_write_tokens);
  const total = num(u.totalTokens ?? u.total_tokens) || input + output + cacheRead + cacheWrite;
  if (input + output + cacheRead + cacheWrite + total === 0) return null;
  return { input, output, cacheRead, cacheWrite, total };
}

/** 大数字紧凑显示（与余额文案同口径）：85000000 → 8500万。 */
function compact(n) {
  const v = Math.round(Number(n) || 0);
  if (v >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(v);
}

/**
 * 创建 token 记账器。
 * @param {object} deps - { log, state, publish }
 */
export function createTokenMeter(deps) {
  const { log, state, publish } = deps;
  /** 会话 → 本轮累计 */
  const turn = new Map();
  /** 会话 → 历史累计 */
  const total = new Map();

  /** 事件进账（仅 assistant/message 有效）。 */
  function feed(sessionId, event) {
    const u = usageFromEvent(event, log);
    if (!u) return;
    const t = turn.get(sessionId) ?? { input: 0, output: 0, total: 0 };
    t.input += u.input;
    t.output += u.output;
    // 累计按入+出（uncached 计费口径）；cacheRead 走缓存价不重复计
    t.total += u.input + u.output;
    turn.set(sessionId, t);
  }

  /** 回合收尾：把本轮并入累计，写气泡文本（每个会话独立）。 */
  function finishTurn(sessionId) {
    const t = turn.get(sessionId);
    turn.delete(sessionId);
    if (!t || t.total <= 0) return;
    const acc = total.get(sessionId) ?? 0;
    const next = acc + t.total;
    total.set(sessionId, next);
    const text = `本轮 入${compact(t.input)}/出${compact(t.output)} · 累计 ${compact(next)}`;
    state.tokens = { text, ts: Date.now() };
    publish();
    log?.info?.(`[dsh-yibu] token 用量 sessionId=${sessionId} ${text}`);
  }

  return { feed, finishTurn };
}
