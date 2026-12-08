/**
 * webServer 前缀路由适配：把同一份桥接处理器挂到 DSH webServer（浏览器半侧消费）。
 *
 * 与 loopback 桥接服务共用 ./bridge-core.js——同一状态、同一语义，只是传输面不同：
 * 浏览器半侧在 DSH 页面里同源 fetch（cookie 自动带上），桌面桌宠走 loopback。
 */

import { readBody } from './http-util.js';

/**
 * 注册前缀路由，随插件卸载自动摘除。
 * @param {object} deps - { ctx, core, path }
 */
export function registerWebRoute(deps) {
  const { ctx, core, path } = deps;
  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-cache, no-store',
    });
    res.end(body);
  };
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? '/', 'http://localhost');
            const rest = url.pathname.slice(path.length) || '/';
            const method = req.method ?? 'GET';
            const bodyText = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
            const { status, body } = await core.handle(method, rest, url.searchParams, bodyText);
            sendJson(res, status, body);
          } catch (e) {
            ctx.logger?.warn?.('[yibupet] web 路由失败：' + (e instanceof Error ? e.message : String(e)));
            if (!res.writableEnded) sendJson(res, 500, { ok: false, error: 'internal error' });
          }
        },
      }),
    'yibupet-dsh: web route',
  );
}
