# YIBUPET-DSH · 一二和布布 DSH 桌宠

把 [YIERBUBU](https://github.com/)（一二和布布桌宠）集成为 **DeepSeek Harness 桌面端插件**：
DSH 干活时桌宠头顶冒**工作动态气泡**、定期弹**余额气泡**、拖拽甩出去会**物理反弹撞屏幕边缘**；
全局键鼠实时监听原样保留（不玩轮播动画）。

## 发行形态（插件纯源码入库，桌宠 EXE 走 Releases）

| 内容 | 谁需要 | 说明 |
| --- | --- | --- |
| **Releases** 上的 `yierbubu.exe` | 所有人 | 完整桌宠（绿色单文件，下载即用，**零 DSH 依赖**）：键鼠监听、揉头捏脸、拖拽抛掷跨屏反弹、设置面板 |
| 本仓库（插件包） | DSH 用户 | DSH 联动：工作/余额/token 气泡、点气泡跳会话；启动时**自动从 Releases 下载桌宠**并拉起 |

## 安装

**DSH 用户（一键）**：安装本插件 → 首次启动自动从 Releases 下载桌宠到
`~/.dsh/yibupet-dsh/pet/yierbubu.exe` 并拉起 → 完事（一次下载终身可用，离线也能启动）。
桌宠已在运行则不会重复拉起；`YIBUPET_NO_AUTOSTART=1` 可关，`YIBUPET_PET_URL` / `YIBUPET_PET_EXE` 可定制。

**无 DSH 用户**：Releases 下载 `yierbubu.exe` → 双击运行，完事。
（桥接自动降级：气泡安静、无报错；桌宠本体功能 100% 可用。）

两者顺序无关：先装插件后装桌宠、或反过来，桥接都会自动发现接上。

## 发版流程（CI 自动）

1. `git tag v0.x.y && git push origin main --tags`
2. GitHub Actions 自动：Windows 构建桌宠（含 `--features custom-protocol` 内嵌前端）→
   生成 `yierbubu.exe.sha256` → 创建 Release 并上传附件，全程无需手动操作
3. 一次性配置：`lib/pet-launcher.js` 的 `DEFAULT_PET_RELEASE_URL` 填
   `https://github.com/<owner>/<repo>/releases/latest/download/yierbubu.exe`
   （`latest` 指向最新版，以后发版此项永不改动）

## 目录结构

```
YIBUPET-DSH/
├── package.json          # DSH bundle 清单（yibupet-dsh）
├── cordis.patch.yml      # 插件行声明
├── index.js              # 宿主入口：会话监听 + token 记账 + 余额轮询 + 桥接
├── client.js             # 浏览器半侧：消费 focusSession → uiWorkspace.openSession
├── lib/
│   ├── work-status.js    # 工作状态机（thinking/working/result/waiting/success/error）
│   ├── session-watch.js  # session/event → 状态快照（抖动压扁、终态清理、token 进账）
│   ├── tool-detail.js    # 工具调用 → 气泡一句话（不带参数值）
│   ├── token-usage.js    # assistant/message usage 累计 → 「本轮/累计」气泡
│   ├── balance.js        # 余额查询（MiMo Token Plan / 按量 / DeepSeek 官方 / DSH 账号）
│   ├── bridge-core.js    # 桥接路由（loopback 与 web 前缀共用）
│   ├── bridge-server.js  # loopback HTTP 桥 + 发现文件
│   ├── web-route.js      # webServer 前缀路由（浏览器半侧轮询）
│   └── pet-launcher.js   # 一键化：桌宠未运行时自动拉起包内 EXE
├── locale/ docs/ icon.png
├── runtime/pet-dist/     # 预编译桌宠（yierbubu.exe，插件一键化用）
└── runtime/pet/          # 桌宠本体源码（YIERBUBU 的 Tauri v2 改造副本）
    ├── src/bubble.ts     # 头顶消息气泡渲染（工作动态 + 余额 + token，大小可调）
    ├── src/throw.ts      # 拖拽甩抛接线（物理在 Rust 侧）
    └── src-tauri/src/
        ├── bridge.rs     # 桥接客户端（轮询 /state、focus-session、余额刷新）
        └── physics.rs    # 窗口级抛掷物理（光标跟手拖拽、跨屏穿越、边缘反弹、压扁反馈）
```

## 工作原理

```
DSH 宿主（插件 index.js）                        桌宠（runtime/pet，独立 Tauri 进程）
  session/event → 工作动态快照                      bridge.rs 轮询 GET /state?since=N
  30 分钟余额轮询（MiMo/DeepSeek）      ──HTTP──►   bubble.ts 头顶气泡（淡入淡出）
  loopback 桥接服务（随机端口）                     physics.rs 甩抛 + 边缘反弹 + 压扁
  发现文件 ~/.dsh/yibupet-dsh/bridge.json           全局键鼠监听（Rust Raw Input，原样保留）
```

- 桥接只绑 `127.0.0.1`；DSH 重启后桌宠自动重读发现文件重连。
- 工作动态档位：思考中 / 干活中（带工具详情）/ 整理中 / 等你确认 / 完成啦 / 出错了。
- 余额气泡 8 秒自动收起；`POST /balance` 可手动刷新。

## 使用

### 1. 安装 DSH 插件

```powershell
# 在 DSH 会话里让 agent 执行，或用插件管理页「添加插件」选中本目录
plugin_manager install_bundle target=C:\Code\hanchen\empty\YIBUPET-DSH
```

### 2. 构建并运行桌宠

```powershell
cd runtime/pet
npm install
npm run build          # tsc + vite 产出 dist/
cargo build --release  # 或 npm run tauri:build 产出安装包
.\src-tauri\target\release\yierbubu.exe
```

桌宠不依赖 DSH 存在：桥接连不上就静默待机，照常敲键盘。

## 交互（在 YIERBUBU 原有交互之上）

| 操作 | 效果 |
| --- | --- |
| 拖住身体/键盘甩出去 | 按松手速度抛出，重力飞行、**跨屏穿越**、撞屏幕工作区边缘按 0.78 恢复系数反弹、落地 Q 弹压扁 |
| 点击工作气泡 | 跳到对应 DSH 会话（`POST /focus-session` → 浏览器半侧 `uiWorkspace.openSession`）并把 DSH 窗口提到前台 |
| 头顶气泡 | DSH 干活时实时显示工作动态（档位随机句 + 工具详情副行，dsh-pet 俏皮文案）；余额更新时弹 8 秒余额气泡；回合结束弹「本轮 入/出 tokens · 累计」气泡 |
| 气泡版式 | **零遮挡**：窗口预留头顶透明带，气泡长在带内、尾尖指向头顶，任何尺寸不压额头/耳朵；**零截断**：长文案自动换行、放不下缩字，不出省略号 |
| 右键菜单「看看余额」 | 手动刷新余额并弹余额气泡 |
| 设置面板「气泡大小」滑轨 | 60%–200% 实时调气泡字号（与尺寸/透明度滑轨并列） |
| 揉头 / 捏脸 / 键帽轻敲 | 与原版一致 |
| 全局键鼠 | 与原版一致（Raw Input 监听，不影响前台应用） |

## 验证状态

- ✅ 插件安装激活（`application: applied`，行 `include:yibupet-dsh`）
- ✅ 桥接通道实测：**长轮询**（`?since=N&wait=25000`，变化即达 ~200ms，无 1s 空转；超时续挂）；`/health`、`/balance` 手动刷新；DSH 重启换端口后桌宠自动重连
- ✅ 长轮询语义实测：超时挂起 3s 返回 unchanged ✓；publish 后 411ms 内返回全量 ✓；混装旧插件自动退避为 1s 轮询 ✓
- ✅ 工作动态气泡实测：头顶气泡实时显示「干活中…」
- ✅ 余额气泡实测：MiMo Token Plan 套餐余量出数（当前服务商不支持时自动回落 MiMo）；菜单「看看余额」刷新生效
- ✅ 跨屏抛掷实测：甩出后飞越到副屏（x 穿过 0 到 -2018）、撞副屏边缘反弹、往返飞行、落地静止
- ✅ 气泡点击跳会话实测：focusSession 意图写入 + 浏览器半侧消费（webServer 前缀路由 `/yibupet-7341`）
- ✅ token 消耗实测：usage 提取（inputTokens/outputTokens 双形状）+ 每回合「本轮 入/出 · 累计」记账（单测通过）
- ✅ 气泡大小滑轨实测：60–200% 实时生效
- ✅ 气泡零遮挡实测：预留带版式，100%/200% 下尾尖指向头顶、额头耳朵无遮挡
- ✅ 气泡零截断实测：长任务文案（40+ 字）自动换 3 行完整展示，无省略号
- ✅ 气泡文案实测：档位随机句（dsh-pet 三句池）+ 工具详情俏皮文案（每工具三句随机）
- ✅ 插件图标：一二头像（YIERBUBU 应用图标）
- ✅ 键鼠监听保留实测：敲键盘角色实时跟敲
