/**
 * 余额拉取（host 半侧）：按当前服务商取余额，写进桥接状态。
 *
 * 支持 deepseek-official（API Key 路由）与 deepseek-account（DSH 账号服务），
 * 其余服务商回 unsupported（如实报不支持，绝不伪造 0 余额）。
 * 展示口径与 dsh-pet 的 money 形态一致：金额串原样透传，不换算不重算。
 */

/** 金额校验：十进制字符串，否则抛错。 */
function money(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`dsh-yibu: 余额字段非法（${label}）`);
  return s;
}

/** 两金额串相加（同币种）。 */
function sumMoney(a, b) {
  return (Number(a) + Number(b)).toFixed(2);
}

/** DeepSeek 档位基准（CNY 充满额 500，USD 50）。 */
function deepseekFullBalance(currency) {
  if (currency === 'CNY') return '500.00';
  if (currency === 'USD') return '50.00';
  return undefined;
}

/** 当前计价档位（北京时间 00:30–08:30 谷价）。 */
function deepseekPricingTier() {
  const hour = (new Date().getUTCHours() + 8) % 24;
  const minute = new Date().getUTCMinutes();
  const t = hour * 60 + minute;
  return t >= 30 && t < 510 ? 'idle' : 'peak';
}

/** money 结果 → 一行气泡文案，如「余额（谷）¥12.34」。 */
export function balanceText(result) {
  if (!result) return '';
  if (!result.ok) {
    const why =
      result.reason === 'unsupported'
        ? '这个服务商还不支持查余额'
        : result.reason === 'credential-missing'
          ? '还没配置余额凭证'
          : '余额查询失败';
    return why;
  }
  if (result.shape === 'money') {
    const visible = (result.data?.wallets ?? [])
      .filter((w) => Number(w.total) !== 0)
      .sort((a, b) => (a.currency === 'CNY' ? 0 : 1) - (b.currency === 'CNY' ? 0 : 1));
    const amount =
      visible.length > 0 ? visible.map((w) => (w.currency === 'USD' ? '$' : '¥') + w.total).join('/') : '¥0.00';
    const tier = result.data?.tier === 'idle' ? '（谷）' : result.data?.tier === 'peak' ? '（峰）' : '';
    return `余额${tier} ${amount}`;
  }
  if (result.shape === 'plan') {
    return `套餐余量 ${compactNumber(result.data?.remaining)}/${compactNumber(result.data?.total)}`;
  }
  if (result.shape === 'points') {
    return `余额 ${result.data?.total ?? '0'}${result.data?.unit ?? ''}`;
  }
  return '余额已更新';
}

/** 大数字紧凑显示：85000000 → 8500万。 */
function compactNumber(n) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(v);
}

/**
 * 创建余额查询器。
 * @param {object} deps - { ctx, log }
 */
export function createBalancePoll(deps) {
  const { ctx, log } = deps;

  /** 账号服务要求的调用方身份。 */
  const accountClientMetadata = () => ({
    version: '0.1.0',
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  });

  /** deepseek-official：GET /user/balance。 */
  async function fetchDeepseekOfficial(key) {
    const res = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error('deepseek balance HTTP ' + res.status);
    const body = await res.json();
    const infos = body?.balance_infos;
    if (!Array.isArray(infos) || infos.length === 0) throw new Error('余额响应缺少 balance_infos');
    const wallets = infos.map((w) => {
      const currency = String(w?.currency ?? 'CNY');
      const fullBalance = deepseekFullBalance(currency);
      return {
        currency,
        total: money(w?.total_balance, 'total_balance'),
        granted: money(w?.granted_balance, 'granted_balance'),
        toppedUp: money(w?.topped_up_balance, 'topped_up_balance'),
        ...(fullBalance === undefined ? {} : { fullBalance }),
      };
    });
    return { ok: true, provider: 'deepseek-official', shape: 'money', data: { wallets, tier: deepseekPricingTier() } };
  }

  /** xiaomi-mimo：按 Key 前缀选路由（两种密钥不可混用）。
   *  tp-/ttp-（Token Plan）→ GET /v1/platform/token_plan 套餐余量；
   *  sk-（按量）→ GET /v1/platform/balance 账户余额。 */
  async function fetchXiaomiMimo(key, provider) {
    const trimmed = key.trim();
    if (/^(tp|ttp)-/.test(trimmed)) {
      const res = await fetch('https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan', {
        headers: { Authorization: `Bearer ${trimmed}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error('mimo token_plan HTTP ' + res.status);
      const body = await res.json();
      const quota = body?.quota;
      if (!quota) throw new Error('套餐余量响应缺少 quota');
      return {
        ok: true,
        provider,
        shape: 'plan',
        data: {
          planCode: String(body?.plan_code ?? ''),
          total: Number(quota?.total_credits ?? 0),
          used: Number(quota?.used_credits ?? 0),
          remaining: Number(quota?.remaining_credits ?? 0),
          autoRenew: Boolean(body?.auto_renew),
        },
      };
    }
    const res = await fetch('https://api.xiaomimimo.com/v1/platform/balance', {
      headers: { Authorization: `Bearer ${trimmed}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error('mimo balance HTTP ' + res.status);
    const body = await res.json();
    const infos = body?.balance_infos;
    if (!Array.isArray(infos) || infos.length === 0) throw new Error('余额响应缺少 balance_infos');
    const wallets = infos.map((w) => {
      const currency = String(w?.currency ?? 'CNY');
      return {
        currency,
        total: money(w?.total_available, 'total_available'),
        granted: money(w?.gift_balance ?? '0.00', 'gift_balance'),
        toppedUp: money(w?.cash_balance ?? '0.00', 'cash_balance'),
      };
    });
    return { ok: true, provider, shape: 'money', data: { wallets } };
  }

  /** deepseek-account：DSH 账号服务快照。 */
  function parseAccountBalance(snapshot, provider) {
    if (!snapshot) throw new Error('账号未登录');
    if (snapshot.status !== 'ready') throw new Error('账号余额查询失败');
    const candidates = (Array.isArray(snapshot.value) ? snapshot.value : [])
      .map((w) => (w && typeof w === 'object' ? w : undefined))
      .filter(Boolean);
    if (candidates.length === 0) throw new Error('账号没有充值钱包余额');
    const toppedUpBy = new Map();
    for (const w of candidates) {
      const currency = typeof w.currency === 'string' && w.currency ? w.currency : 'CNY';
      const amount = money(w.balance, 'balance');
      const prev = toppedUpBy.get(currency);
      toppedUpBy.set(currency, prev === undefined ? amount : sumMoney(prev, amount));
    }
    const grantedBy = new Map();
    for (const raw of Array.isArray(snapshot.bonusWallets) ? snapshot.bonusWallets : []) {
      const w = raw && typeof raw === 'object' ? raw : null;
      if (!w || typeof w.currency !== 'string' || !w.currency) continue;
      const amount = money(w.bonusBalance ?? w.balance, 'bonus balance');
      const prev = grantedBy.get(w.currency);
      grantedBy.set(w.currency, prev === undefined ? amount : sumMoney(prev, amount));
    }
    for (const currency of grantedBy.keys()) {
      if (!toppedUpBy.has(currency)) toppedUpBy.set(currency, '0.00');
    }
    const walletsOut = [...toppedUpBy.entries()].map(([currency, toppedUp]) => {
      const granted = grantedBy.get(currency) ?? '0.00';
      const fullBalance = deepseekFullBalance(currency);
      return {
        currency,
        total: sumMoney(granted, toppedUp),
        granted,
        toppedUp,
        ...(fullBalance === undefined ? {} : { fullBalance }),
      };
    });
    return { ok: true, provider, shape: 'money', data: { wallets: walletsOut, tier: deepseekPricingTier() } };
  }

  /**
   * 刷新余额。
   * 当前服务商不支持时回落查 xiaomi-mimo（账号钱包与对话模型可以不是同一家）。
   * @param {boolean} manual - 用户手动触发（桌宠菜单「看看余额」）。
   * @returns {Promise<object>} BalanceResult
   */
  async function refreshBalance(manual = false) {
    const provider = ctx.agentDefaultModel?.currentSelection?.()?.provider ?? 'unknown';
    const result = await refreshFor(provider);
    if (!result.ok && result.reason === 'unsupported' && provider !== 'xiaomi-mimo') {
      const fallback = await refreshFor('xiaomi-mimo');
      if (fallback.ok) {
        log?.info?.(`[dsh-yibu] 余额回落 xiaomi-mimo（${provider} 不支持）`);
        return manual ? { ...fallback, manual: true, viaFallback: true } : { ...fallback, viaFallback: true };
      }
    }
    log?.info?.(`[dsh-yibu] 余额刷新${result.ok ? '成功' : '失败'} provider=${result.provider}`);
    return manual ? { ...result, manual: true } : result;
  }

  /** 按指定服务商查一次余额（不带 manual 标记）。 */
  async function refreshFor(provider) {
    try {
      if (provider === 'deepseek-account') {
        const account = ctx.get?.('deepseekAccount', false);
        if (!account) {
          return { ok: false, provider, reason: 'credential-missing', message: '缺少账号服务' };
        }
        return parseAccountBalance(await account.getBalance(accountClientMetadata()), provider);
      }
      if (provider === 'xiaomi-mimo') {
        const rc = await ctx.credentials.resolve('MIMO_API_KEY');
        const key = rc?.value;
        if (!key) return { ok: false, provider, reason: 'credential-missing', message: '缺少凭证 MIMO_API_KEY' };
        return await fetchXiaomiMimo(key, provider);
      }
      if (provider === 'deepseek-official') {
        const rc = await ctx.credentials.resolve('DEEPSEEK_API_KEY');
        const key = rc?.value;
        if (!key) return { ok: false, provider, reason: 'credential-missing', message: '缺少凭证 DEEPSEEK_API_KEY' };
        return await fetchDeepseekOfficial(key);
      }
      return { ok: false, provider, reason: 'unsupported' };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log?.warn?.(`[dsh-yibu] 余额刷新失败 provider=${provider} ${message}`);
      return { ok: false, provider, reason: 'fetch-error', message };
    }
  }

  return { refreshBalance };
}
