/**
 * 桥接服务：插件自建 loopback HTTP 服务（桌宠轮询用）。
 *
 * 为什么不走 DSH webServer：DSH Desktop 2.0.3+ 对插件自拉进程的裸 HTTP 请求有令牌闸门，
 * 桌宠是独立 Tauri 进程，走自建 loopback 服务最稳（端口随机、发现文件告知地址）。
 * 浏览器半侧走 webServer 前缀路由（见 ./web-route.js），两者共用 ./bridge-core.js。
 *
 * 发现文件：~/.dsh/yibupet-dsh/bridge.json = { url, pid, startedAt }
 */

import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 极简 CORS + JSON 应答。 */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'cache-control': 'no-cache, no-store',
  });
  res.end(body);
}

/**
 * 创建 loopback 桥接服务。
 * @param {object} deps - { log, core }（core = createBridgeCore 的返回值）
 */
export function createBridgeServer(deps) {
  const { log, core } = deps;

  const homeDir = process.env.DSH_HOME || join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh');
  const dataDir = join(homeDir, 'yibupet-dsh');
  const discoveryFile = join(dataDir, 'bridge.json');

  let server = null;
  let discoveryWritten = false;

  function writeDiscovery(port) {
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        discoveryFile,
        JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, startedAt: Date.now() }, null, 2),
        'utf8',
      );
      discoveryWritten = true;
      log?.info?.(`[yibupet] 桥接发现文件：${discoveryFile}`);
    } catch (e) {
      log?.warn?.('[yibupet] 写发现文件失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  function removeDiscovery() {
    if (!discoveryWritten) return;
    try {
      rmSync(discoveryFile, { force: true });
    } catch {
      /* 清理失败不影响退出 */
    }
    discoveryWritten = false;
  }

  /** 启动服务。@returns {Promise<number>} 实际监听端口 */
  function start() {
    return new Promise((resolve, reject) => {
      server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
          });
          res.end();
          return;
        }
        let bodyText = '';
        req.on('data', (chunk) => {
          bodyText += chunk;
        });
        req.on('end', () => {
          // 长轮询支持：客户端断开时中止挂起，避免等待者悬空
          const ac = new AbortController();
          res.on('close', () => {
            if (!res.writableEnded) ac.abort();
          });
          void core
            .handle(req.method ?? 'GET', url.pathname, url.searchParams, bodyText, ac.signal)
            .then(({ status, body }) => {
              if (res.writableEnded || res.destroyed) return;
              sendJson(res, status, body);
            })
            .catch((e) => {
              if (res.writableEnded || res.destroyed) return;
              sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
            });
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address()?.port ?? 0;
        writeDiscovery(port);
        log?.info?.(`[yibupet] 桥接服务已启动 http://127.0.0.1:${port}`);
        resolve(port);
      });
    });
  }

  function stop() {
    removeDiscovery();
    // 放行挂起中的长轮询，避免插件停用后连接悬挂
    core.closeWaiters?.();
    if (server) {
      try {
        server.close();
      } catch {
        /* 已关闭 */
      }
      server = null;
    }
  }

  return { start, stop, discoveryFile };
}
