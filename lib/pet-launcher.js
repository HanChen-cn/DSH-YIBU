/**
 * 桌宠自动安装 + 自动拉起：插件启动时确保 yierbubu.exe 存在且在运行。
 *
 * EXE 定位顺序：
 *   1. `DSH_YIBU_PET_EXE` 环境变量指定的路径
 *   2. 包内预置 `runtime/pet-dist/yierbubu.exe`（可选，打了包才有）
 *   3. 本地缓存 `~/.dsh/dsh-yibu/pet/yierbubu.exe`（首次自动下载的落点）
 *   4. 都没有 → 从 Releases 下载到缓存（地址取 `DSH_YIBU_PET_URL` 环境变量，
 *      其次下方 DEFAULT_PET_RELEASE_URL 常量），下载后自动拉起。
 *
 * 其它约定：
 *   - 只在插件 enable 时拉起一次；用户从托盘「退出」后不复活、不看门狗（尊重用户意愿）。
 *   - 检测失败（如 tasklist 不可用）时保守跳过，避免重复实例。
 *   - `DSH_YIBU_NO_AUTOSTART=1` 关闭自动拉起/自动下载。
 *   - 下载有基本完整性保护：体积下限 + 可选 sha256 校验（同名 .sha256 附件存在时校验）。
 *   - 任何失败都只降级不报错：插件照常服务，桌宠留待下次或手动安装。
 */

import { spawn, execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 桌宠进程名（任务列表匹配用）。 */
const PET_PROCESS = 'yierbubu.exe';

/**
 * Releases 直链（可被 DSH_YIBU_PET_URL 环境变量覆盖）。
 * latest/download 永远指向最新 Release，发版零改动。
 */
const DEFAULT_PET_RELEASE_URL = 'https://github.com/HanChen-cn/YIBU-DSH/releases/latest/download/yierbubu.exe';

/** 下载超时（ms）：7.8MB 本地/宽带秒级，给慢网留足余量。 */
const DOWNLOAD_TIMEOUT_MS = 180_000;
/** 体积下限（字节）：明显小于此值视为下载残缺。 */
const MIN_EXE_BYTES = 1_000_000;

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_EXE = path.join(LIB_DIR, '..', 'runtime', 'pet-dist', PET_PROCESS);

/** 插件数据目录（与 bridge.json 同级）：`$DSH_HOME/dsh-yibu`，否则 `~/.dsh/dsh-yibu`。 */
function dataDir() {
  const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh');
  return path.join(home, 'dsh-yibu');
}

/** 缓存的桌宠路径：~/.dsh/dsh-yibu/pet/yierbubu.exe */
function cachedExe() {
  return path.join(dataDir(), 'pet', PET_PROCESS);
}

/** Releases 直链：环境变量优先，其次内置常量。 */
function releaseUrl() {
  return process.env.DSH_YIBU_PET_URL || DEFAULT_PET_RELEASE_URL;
}

/**
 * 解析桌宠 EXE 路径（不触发下载）：环境变量 > 包内预置 > 本地缓存。
 * @returns {string|null}
 */
export function resolvePetExe() {
  const override = process.env.DSH_YIBU_PET_EXE;
  if (override && existsSync(override)) return override;
  if (existsSync(BUNDLED_EXE)) return BUNDLED_EXE;
  const cached = cachedExe();
  return existsSync(cached) ? cached : null;
}

/** 从 Releases 下载桌宠到本地缓存。@returns {Promise<string|null>} 下载后的路径 */
async function downloadPetExe(log) {
  const url = releaseUrl();
  if (!url) {
    log.warn?.('[dsh-yibu] 桌宠 EXE 不在本地，且未配置 Releases 地址（DSH_YIBU_PET_URL 或 pet-launcher.js 的 DEFAULT_PET_RELEASE_URL），跳过');
    return null;
  }
  const target = cachedExe();
  const tmp = `${target}.${process.pid}.download`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    log.info?.(`[dsh-yibu] 正在从 Releases 下载桌宠：${url}`);
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok || !res.body) {
      log.warn?.(`[dsh-yibu] 下载失败 HTTP ${res.status}`);
      return null;
    }
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
    const size = statSync(tmp).size;
    if (size < MIN_EXE_BYTES) {
      log.warn?.(`[dsh-yibu] 下载内容过小（${size}B），疑似残缺，已丢弃`);
      rmSync(tmp, { force: true });
      return null;
    }
    if (!(await verifySha256(tmp, url, log))) {
      rmSync(tmp, { force: true });
      return null;
    }
    renameSync(tmp, target);
    log.info?.(`[dsh-yibu] 桌宠下载完成：${target}（${(size / 1024 / 1024).toFixed(1)}MB）`);
    return target;
  } catch (e) {
    log.warn?.(`[dsh-yibu] 下载桌宠失败：${e?.message ?? e}`);
    rmSync(tmp, { force: true });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 可选 sha256 校验：同名 .sha256 附件存在则校验，不存在则跳过（发布时带上即启用）。
 * @returns {Promise<boolean>} 通过/跳过为 true
 */
async function verifySha256(file, url, log) {
  try {
    const res = await fetch(`${url}.sha256`, { redirect: 'follow' });
    if (!res.ok) return true; // 没有校验附件 → 跳过
    const text = await res.text();
    const expected = text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(expected)) return true; // 内容格式不认识 → 跳过
    const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (actual !== expected) {
      log.warn?.('[dsh-yibu] 桌宠 sha256 校验失败，已丢弃下载');
      return false;
    }
    log.info?.('[dsh-yibu] 桌宠 sha256 校验通过');
    return true;
  } catch {
    return true; // 校验附件不可达 → 跳过
  }
}

/** 桌宠是否已在运行（Windows 任务列表查询；失败返回 null 表示未知）。 */
function isPetRunning() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('tasklist', ['/FI', `IMAGENAME eq ${PET_PROCESS}`, '/NH'], { windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(String(stdout).toLowerCase().includes(PET_PROCESS));
    });
  });
}

/**
 * 确保桌宠在运行：已运行→不动；缺 EXE→从 Releases 下载；未运行→拉起。
 * @param {{ log?: { info?: Function, warn?: Function, error?: Function } }} [opts]
 * @returns {Promise<{ launched: boolean, reason: string }>}
 */
export async function ensurePetRunning(opts = {}) {
  const log = opts.log ?? {};
  if (process.env.DSH_YIBU_NO_AUTOSTART === '1') {
    return { launched: false, reason: 'disabled-by-env' };
  }
  const running = await isPetRunning();
  if (running === true) {
    return { launched: false, reason: 'already-running' };
  }
  if (running === null) {
    // 检测不可用时保守跳过，避免用户已有实例时弹出第二个
    log.warn?.('[dsh-yibu] 无法检测桌宠进程状态，跳过自动拉起');
    return { launched: false, reason: 'detect-failed' };
  }
  let exe = resolvePetExe();
  if (!exe) {
    exe = await downloadPetExe(log);
    if (!exe) return { launched: false, reason: 'exe-unavailable' };
  }
  try {
    const child = spawn(exe, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false, // 桌宠是可见窗口应用
    });
    child.unref();
    log.info?.(`[dsh-yibu] 桌宠已拉起 pid=${child.pid} exe=${exe}`);
    return { launched: true, reason: 'spawned' };
  } catch (error) {
    log.error?.(`[dsh-yibu] 桌宠拉起失败: ${error?.message ?? error}`);
    return { launched: false, reason: 'spawn-failed' };
  }
}
