// yibupet-dsh 浏览器半侧：轮询宿主前缀路由，消费「切到某条会话」意图。
// 桌宠点工作气泡 → 宿主写 focusSession → 这里调 uiWorkspace.openSession 把 DSH 页面切过去。
// 纯副作用脚本（模块加载器契约：不能有顶层 import/export）。
window.__ModuleLoader__.load({
  id: 'yibupet-dsh',
  factory() {
    return {
      inject: [],
      apply(ctx) {
        const SEG = '/yibupet-7341';
        // 文档基准地址（<base href="./"> 注入）→ 拼出前缀路由绝对地址，兼容反代子路径
        let base = '';
        try {
          const u = new URL(document.baseURI);
          base = u.pathname.replace(/\/+$/, '');
        } catch {
          base = '';
        }
        const url = base + SEG;

        let since = 0;
        let lastFocusTs = 0;
        let stopped = false;
        let timer;

        /** 把 DSH 主窗口提到前台（Electron 宿主走 dsh://open 协议，单实例锁会聚焦）。 */
        function raiseWindow() {
          try {
            window.focus();
          } catch {
            /* 尽力而为 */
          }
          if (!/electron/i.test(navigator.userAgent)) return;
          try {
            const frame = document.createElement('iframe');
            frame.style.display = 'none';
            frame.src = 'dsh://open';
            document.body.append(frame);
            setTimeout(() => frame.remove(), 1000);
          } catch {
            /* 协议未注册时忽略 */
          }
        }

        function jump(sessionId) {
          // 跳转失败（会话已删 / 旧版没有该服务）绝不能连累「把窗口叫回来」。
          try {
            ctx.get?.('uiWorkspace')?.openSession?.(sessionId);
          } catch {
            /* 不跳会话而已 */
          }
          raiseWindow();
        }

        async function tick() {
          if (stopped) return;
          try {
            const res = await fetch(`${url}/state?since=${since}`, { cache: 'no-store' });
            if (res.ok) {
              const data = await res.json();
              if (typeof data.counter === 'number' && data.unchanged !== true) {
                since = data.counter;
                // 只在 focusSession 是新的一条时跳（ts 变化），避免后续状态变更反复触发
                const focus = data.focusSession;
                if (focus && typeof focus.sessionId === 'string' && focus.sessionId
                    && Number(focus.ts ?? 0) !== lastFocusTs) {
                  lastFocusTs = Number(focus.ts ?? 0);
                  jump(focus.sessionId);
                }
              }
            }
          } catch {
            /* 宿主还没就绪 / 网络抖动：下一拍再试 */
          }
          if (!stopped) timer = setTimeout(tick, 1500);
        }
        tick();

        // 资源清理走 ctx.effect（模块加载器契约不保证调用返回的 disposer）
        ctx.effect(() => {
          return () => {
            stopped = true;
            clearTimeout(timer);
          };
        }, 'yibupet-dsh: focus watcher');
      },
    };
  },
});
