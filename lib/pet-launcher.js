/**
 * 桌宠自动安装 + 自动拉起：插件启动时确保桌宠存在且在运行。
 *
 * EXE/APP 定位顺序：
 *   1. `DSH_YIBU_PET_EXE` 环境变量指定的路径
 *   2. 包内预置 `runtime/pet-dist/`（可选，打了包才有；仅 Windows）
 *   3. 本地缓存 `~/.dsh/dsh-yibu/pet/`（首次自动下载的落点）
 *   4. 都没有 → 从 Releases 下载到缓存（地址取 `DSH_YIBU_PET_URL` 环境变量，
 *      其次下方 DEFAULT_RELEASE_BASE + 平台产物名），下载后自动拉起。
 *
 * 平台产物：
 *   Windows：yierbubu.exe（绿色单文件）
 *   macOS：  yierbubu-macos.zip（内含 .app；解包后运行 .app/Contents/MacOS/*）
 *
 * 其它约定：
 *   - 只在插件 enable 时拉起一次；用户退出后不复活、不看门狗（尊重用户意愿）。
 *   - 检测失败时保守跳过，避免重复实例。
 *   - `DSH_YIBU_NO_AUTOSTART=1` 关闭自动拉起/自动下载。
 *   - 下载有基本完整性保护：体积下限 + 可选 sha256 校验（同名 .sha256 附件存在时校验）。
 *   - 任何失败都只降级不报错：插件照常服务，桌宠留待下次或手动安装。
 */

import { spawn, execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

/** 进程名：pgrep 匹配可执行名，tasklist 匹配映像名。 */
const PET_PROCESS = IS_WIN ? 'yierbubu.exe' : 'yierbubu';
/** 平台产物名（Releases 附件）。 */
const PET_ASSET = IS_MAC ? 'yierbubu-macos.zip' : 'yierbubu.exe';

/** Releases 直链基址（可被 DSH_YIBU_PET_URL 环境变量整体覆盖）。latest/download 永远指向最新 Release。 */
const DEFAULT_RELEASE_BASE = 'https://github.com/HanChen-cn/YIBU-DSH/releases/latest/download';

/** 下载超时（ms）。 */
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

/** 缓存的桌宠目录：~/.dsh/dsh-yibu/pet/ */
function cachedPetDir() {
  return path.join(dataDir(), 'pet');
}

/** Releases 直链：环境变量优先，其次按平台拼默认。 */
function releaseUrl() {
  return process.env.DSH_YIBU_PET_URL || `${DEFAULT_RELEASE_BASE}/${PET_ASSET}`;
}

/**
 * macOS：在目录里找解包后的 .app 可执行（YIERBUBU.app/Contents/MacOS/*）。
 * @returns {string|null}
 */
function findMacAppExe(dir) {
  try {
    const app = readdirSync(dir).find((name) => name.endsWith('.app'));
    if (!app) return null;
    const macosDir = path.join(dir, app, 'Contents', 'MacOS');
    const bin = readdirSync(macosDir).find((name) => !name.startsWith('.'));
    return bin ? path.join(macosDir, bin) : null;
  } catch {
    return null;
  }
}

/**
 * 解析桌宠路径（不触发下载）：环境变量 > 包内预置(Windows) > 本地缓存。
 * @returns {string|null}
 */
export function resolvePetExe() {
  const override = process.env.DSH_YIBU_PET_EXE;
  if (override && existsSync(override)) return override;
  if (IS_WIN && existsSync(BUNDLED_EXE)) return BUNDLED_EXE;
  const cached = cachedPetDir();
  return IS_MAC ? findMacAppExe(cached) : (existsSync(path.join(cached, PET_PROCESS)) ? path.join(cached, PET_PROCESS) : null);
}

/** 从 Releases 下载桌宠到本地缓存。@returns {Promise<string|null>} 下载后的可执行路径 */
async function downloadPetExe(log) {
  const url = releaseUrl();
  if (!url) {
    log.warn?.('[dsh-yibu] 桌宠不在本地，且未配置 Releases 地址（DSH_YIBU_PET_URL 或 pet-launcher.js 的 DEFAULT_RELEASE_BASE），跳过');
    return null;
  }
  const dir = cachedPetDir();
  const target = IS_MAC ? path.join(dir, PET_ASSET) : path.join(dir, PET_PROCESS);
  const tmp = `${target}.${process.pid}.download`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    mkdirSync(dir, { recursive: true });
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
    if (!IS_MAC) return target;
    // macOS：zip 解包出 .app，返回其可执行
    await new Promise((resolve, reject) => {
      execFile('ditto', ['-x', '-k', target, dir], (error) => (error ? reject(error) : resolve()));
    });
    rmSync(target, { force: true });
    const exe = findMacAppExe(dir);
    if (!exe) log.warn?.('[dsh-yibu] 解包后未找到 .app 可执行');
    return exe;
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

/** 桌宠是否已在运行（Windows tasklist / macOS pgrep；失败返回 null 表示未知）。 */
function isPetRunning() {
  return new Promise((resolve) => {
    if (IS_WIN) {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${PET_PROCESS}`, '/NH'], { windowsHide: true }, (error, stdout) => {
        if (error) return resolve(null);
        resolve(String(stdout).toLowerCase().includes(PET_PROCESS));
      });
      return;
    }
    if (IS_MAC) {
      execFile('pgrep', ['-x', PET_PROCESS], (error, stdout) => {
        // pgrep：0 = 有匹配，1 = 无匹配，其它 = 出错
        if (error && error.code === 1) return resolve(false);
        if (error) return resolve(null);
        resolve(String(stdout).trim().length > 0);
      });
      return;
    }
    resolve(null);
  });
}

/**
 * 确保桌宠在运行：已运行→不动；缺产物→从 Releases 下载；未运行→拉起。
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
