// 消息气泡：工作动态 / 余额 / token。
// 窗口 = 气泡预留带（头上方 200 scene px 透明区）+ 场景 600×500（贴底绘制）。
// 气泡整体长在预留带里：尾尖指向头顶（≤42），盒底固定、向上生长——**任何尺寸都不遮挡角色**。
// 文案多行自动换行 + 放不下自动缩字，**永不截断**。
// 工作动态文案 = dsh-pet 风格档位随机句（每档多句随机抽一）+ 工具详情副行。
// 纯前端无 IO：内容由桥接状态推入（applyBridge），自计时（draw 内部用 performance.now）。
// 基准尺寸按 scene 像素设计，再乘 bubbleScale（设置面板滑轨，60–200%）。

import { HEADROOM, fullScene } from './bearScene';

/** 档位随机句池（对齐 dsh-pet workStatusTexts 默认文案；档位切换时随机抽一句）。 */
const WORK_LINES: Record<string, string[]> = {
  thinking: ['正在认真想下一步呢', '让我整理一下思路~', '正在梳理接下来要做什么'],
  working: ['正在处理任务呢', '这一步正在进行中哦', '正在继续干活呢，别打扰我~'],
  result: ['这一步处理好啦，接着看下一步', '搞定一步，继续看看哦~'],
  waiting: ['需要你确认一下呢', '这里要等你看一下哦', '轮到你来决定啦，等你~'],
  success: ['这一轮搞定啦，真棒！', '任务完成咯，可以摸鱼啦~'],
  error: ['这一步好像没跑通呢', '刚才的操作遇到点问题哦', '这里卡了一下，再等等你呢'],
};

/** 短标签（状态栏等复用；气泡正文用上面的随机句池）。 */
const WORK_LABELS: Record<string, string> = {
  thinking: '思考中…',
  working: '干活中…',
  result: '整理中…',
  waiting: '等你确认',
  success: '完成啦！',
  error: '出错了…',
};

/** 气泡配色：白底 + 墨线（与角色勾线同色系）。 */
const BUBBLE_FILL = '#fffdf6';
const BUBBLE_INK = '#58342c';
const BUBBLE_TEXT = '#463a2e';
const BUBBLE_SUB_TEXT = '#8a7466';

const FADE_SPEED = 6; // alpha 每秒趋近量（指数趋近）
const BALANCE_SHOW_MS = 8_000;
const TOKEN_SHOW_MS = 6_000;

/** 基准几何（scene 像素）。尾巴恒指向头顶锚点，盒底固定在锚点上方——
 *  尾尖 ≤42 保证不压头（静态头顶尖 ≈65、揉头/抬头最高 ≈45）。 */
const BASE_FONT = 30;
const TAIL_LEN = 12;
const BASE_MAX_W = 500;
const BASE_PAD_X = 24;
/** 预留带内气泡顶的最高位置（fullScene y，带顶 = 0）。 */
const TOP_LIMIT = 8;

interface Shown {
  /** 主文案（档位随机句 / 余额 / token） */
  text: string;
  /** 副行（工具详情，随主文案一起换行） */
  sub?: string | null;
  /** 点击气泡要跳的会话（工作气泡才有） */
  sessionId?: string | null;
}

const FADE_EPS = 0.01;

/** 从句池随机抽一句。 */
function pickLine(pool: string[] | undefined, fallback: string): string {
  if (!pool || pool.length === 0) return fallback;
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 多行换行（CJK 逐字断行、西文按词断行；单 token 超宽硬切）。不截断、不省略。 */
function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    const tokens = para.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]|[A-Za-z0-9@._\-+]+|\S|\s+/g) ?? [para];
    for (const tok of tokens) {
      const test = line + tok;
      if (line !== '' && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = tok.trimStart();
      } else {
        line = test;
      }
      // 单个超宽 token 硬切（长路径 / 长 URL）
      while (line.length > 1 && ctx.measureText(line).width > maxWidth) {
        let cut = line.length - 1;
        while (cut > 1 && ctx.measureText(line.slice(0, cut)).width > maxWidth) cut -= 1;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  return lines.length > 0 ? lines : [''];
}

/** 消息气泡控制器：桥接状态进、气泡渲染出。 */
export class MessageBubble {
  private work: Shown | null = null;
  private workState: string | null = null;
  private workSentence: string | null = null;
  private balance: (Shown & { expiresAt: number }) | null = null;
  private token: (Shown & { expiresAt: number }) | null = null;
  private lastBalanceTs = 0;
  private lastTokenTs = 0;
  private alpha = 0;
  private lastNow = 0;
  private dirty = false;
  /** 气泡大小（%），设置面板滑轨控制 */
  private scalePct = 100;

  setScale(pct: number): void {
    const v = Number.isFinite(pct) ? Math.min(200, Math.max(60, pct)) : 100;
    if (v === this.scalePct) return;
    this.scalePct = v;
    this.dirty = true;
  }

  /** 桥接 /state 快照 → 更新气泡内容。balance/token 仅在其 ts 变化时弹瞬时气泡。 */
  applyBridge(payload: unknown, now: number): void {
    const data = payload as {
      workStatus?: { state?: string | null; task?: string | null; sessionId?: string | null } | null;
      balance?: { text?: string; ts?: number } | null;
      tokens?: { text?: string; ts?: number } | null;
    } | null;
    const ws = data?.workStatus;
    const state = ws?.state;
    if (state && state !== 'null') {
      // 档位切换时重新抽句；同档位内保持稳定（不每帧跳句）
      if (this.workState !== state) {
        this.workState = state;
        this.workSentence = pickLine(WORK_LINES[state], WORK_LABELS[state] ?? state);
      }
      const task = ws?.task ?? null;
      const text = this.workSentence ?? (WORK_LABELS[state] ?? state);
      if (this.work?.text !== text || this.work?.sub !== task || this.work?.sessionId !== (ws?.sessionId ?? null)) {
        this.work = { text, sub: task, sessionId: ws?.sessionId ?? null };
        this.dirty = true;
      }
    } else if (this.work) {
      this.work = null;
      this.workState = null;
      this.workSentence = null;
      this.dirty = true;
    }
    const bal = data?.balance;
    const balTs = Number(bal?.ts ?? 0);
    if (bal?.text && balTs !== this.lastBalanceTs) {
      this.lastBalanceTs = balTs;
      this.balance = { text: bal.text, expiresAt: now + BALANCE_SHOW_MS };
      this.dirty = true;
    }
    const tok = data?.tokens;
    const tokTs = Number(tok?.ts ?? 0);
    if (tok?.text && tokTs !== this.lastTokenTs) {
      this.lastTokenTs = tokTs;
      this.token = { text: tok.text, expiresAt: now + TOKEN_SHOW_MS };
      this.dirty = true;
    }
    this.lastNow = now;
  }

  /** 当前该显示的文案：token 瞬时 > 余额瞬时 > 工作常驻。 */
  private current(now: number): Shown | null {
    if (this.token) {
      if (now < this.token.expiresAt) return this.token;
      this.token = null;
      this.dirty = true;
    }
    if (this.balance) {
      if (now < this.balance.expiresAt) return this.balance;
      this.balance = null;
      this.dirty = true;
    }
    return this.work;
  }

  /** 瞬时气泡（余额/token）中最早过期还剩多久（ms）；无瞬时气泡返回 null。调用方据此排唤醒帧。 */
  transientExpiresIn(now: number): number | null {
    const until: number[] = [];
    if (this.balance) until.push(this.balance.expiresAt - now);
    if (this.token) until.push(this.token.expiresAt - now);
    if (until.length === 0) return null;
    return Math.max(0, Math.min(...until));
  }

  /** 是否还需要帧（脏标记 / 淡入淡出中）。 */
  needsFrame(now: number): boolean {
    if (this.dirty) return true;
    const target = this.current(now) ? 1 : 0;
    return Math.abs(this.alpha - target) > FADE_EPS;
  }

  /** 上一次绘制的气泡命中框（scene 坐标）；供点击跳会话判定。 */
  private hitRect: { left: number; top: number; right: number; bottom: number } | null = null;
  private hitSessionId: string | null = null;

  /** 点（scene 坐标）是否落在气泡上；命中且气泡带会话时返回 sessionId。 */
  hitTest(x: number, y: number): string | null {
    const r = this.hitRect;
    if (!r || this.alpha < 0.5) return null;
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    return this.hitSessionId;
  }

  /**
   * 绘制气泡。绘制空间 = fullScene（预留带在上、场景贴底），renderScene 之后调用，自带 setTransform 复位。
   * anchorX/anchorY（scene 坐标）为小尾巴尖端，指向头顶；盒底固定在尾尖上方，向上长进预留带。
   * 文字换行、太高自动缩字：永不截断、永不遮挡。
   */
  draw(
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    anchorX: number,
    anchorY: number,
  ): void {
    const now = performance.now();
    const seconds = this.lastNow === 0 ? 1 / 60 : Math.min((now - this.lastNow) / 1_000, 0.05);
    this.lastNow = now;
    const shown = this.current(now);
    // alpha 趋近
    const target = shown ? 1 : 0;
    const blend = 1 - Math.exp(-FADE_SPEED * seconds);
    this.alpha += (target - this.alpha) * blend;
    if (Math.abs(this.alpha - target) < FADE_EPS) this.alpha = target;
    this.dirty = false;
    if (this.alpha <= FADE_EPS || !shown) {
      this.hitRect = null;
      this.hitSessionId = null;
      return;
    }

    // 复位到 fullScene 空间（renderScene 内部可能带挤压变换）
    ctx.setTransform(canvas.width / fullScene.width, 0, 0, canvas.height / fullScene.height, 0, 0);
    const ay = anchorY + HEADROOM; // 尾尖（fullScene y）
    const bottomY = ay - TAIL_LEN; // 盒底固定

    const s = this.scalePct / 100;
    const padX = BASE_PAD_X * s;
    const maxWidth = Math.min(BASE_MAX_W * s, fullScene.width * 0.88);

    // 自适应布局：换行 → 放不下缩字再来，直到盒顶进预留带
    let font = BASE_FONT * s;
    const minFont = Math.min(font * 0.45, 14);
    let mainLines: string[] = [];
    let subLines: string[] = [];
    let lineH = 0;
    let subLineH = 0;
    let gap = 0;
    let padY = 0;
    let boxH = 0;
    let textWidth = 0;
    for (;;) {
      const mainFont = `600 ${font}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      const subSize = font * 0.82;
      const subFont = `400 ${subSize}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      lineH = font * 1.32;
      subLineH = subSize * 1.35;
      gap = shown.sub ? font * 0.34 : 0;
      padY = font * 0.46 + 4 * s;

      ctx.font = mainFont;
      mainLines = wrapLines(ctx, shown.text, maxWidth);
      ctx.font = subFont;
      subLines = shown.sub ? wrapLines(ctx, shown.sub, maxWidth) : [];

      let w = 0;
      ctx.font = mainFont;
      for (const l of mainLines) w = Math.max(w, ctx.measureText(l).width);
      ctx.font = subFont;
      for (const l of subLines) w = Math.max(w, ctx.measureText(l).width);
      textWidth = w;
      boxH = padY * 2 + mainLines.length * lineH + gap + subLines.length * subLineH;

      if (bottomY - boxH >= TOP_LIMIT || font <= minFont) break;
      font = Math.max(minFont, font * 0.88);
    }

    const boxW = Math.min(maxWidth + padX * 2, textWidth + padX * 2);
    const top = bottomY - boxH;
    const cx = anchorX;
    const left = cx - boxW / 2;

    ctx.save();
    ctx.globalAlpha = this.alpha;
    // 淡入时轻微上滑
    const slide = (1 - this.alpha) * -6;
    ctx.translate(0, slide);

    // 小尾巴（恒指向头顶锚点）
    const tw = 11 * s;
    ctx.beginPath();
    ctx.moveTo(cx - tw, bottomY - 1);
    ctx.lineTo(cx + tw, bottomY - 1);
    ctx.lineTo(cx, ay);
    ctx.closePath();
    ctx.fillStyle = BUBBLE_FILL;
    ctx.fill();
    ctx.strokeStyle = BUBBLE_INK;
    ctx.lineWidth = 2.8 * s;
    ctx.stroke();

    // 圆角矩形
    ctx.beginPath();
    ctx.roundRect(left, top, boxW, boxH, 14 * s);
    ctx.fillStyle = BUBBLE_FILL;
    ctx.fill();
    ctx.stroke();

    // 主文案行
    ctx.fillStyle = BUBBLE_TEXT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `600 ${font}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    let y = top + padY + lineH / 2;
    for (const l of mainLines) {
      ctx.fillText(l, cx, y);
      y += lineH;
    }
    // 副行（工具详情）
    if (subLines.length > 0) {
      ctx.fillStyle = BUBBLE_SUB_TEXT;
      ctx.font = `400 ${font * 0.82}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      y = top + padY + mainLines.length * lineH + gap + subLineH / 2;
      for (const l of subLines) {
        ctx.fillText(l, cx, y);
        y += subLineH;
      }
    }

    ctx.restore();
    // 避免样式泄漏到后续场景绘制
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
    ctx.globalAlpha = 1;

    // 命中框（scene 坐标，不含 slide 抖动，够用）
    this.hitRect = { left, top: top - HEADROOM, right: left + boxW, bottom: anchorY };
    this.hitSessionId = shown.sessionId ?? null;
  }
}

/** 桥接工作状态 → 短档位标签（供状态栏等复用；气泡正文用随机句池）。 */
export function workLabel(state: string | null | undefined): string {
  if (!state) return '';
  return WORK_LABELS[state] ?? state;
}
