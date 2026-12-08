# 一二布布桌宠桥接（yibupet-dsh）

把「一二和布布」桌宠（YIERBUBU）接进 DeepSeek Harness 的桥接插件。

## 它做什么

- **工作动态气泡**：DSH 跑任务时，桌宠头顶冒实时工作动态气泡——思考、干活（带工具详情，如「改改 main.ts」）、整理、等你确认、完成、出错，六个档位随会话事件实时切换。
- **余额气泡**：按当前服务商查询余额——小米 MiMo（Token Plan 套餐余量 / 按量账户余额，按 Key 前缀自动路由）、DeepSeek 官方 API Key / DSH 账号两种路由；桌宠头顶展示「套餐余量 72.31亿/110亿」或「余额（谷）¥x.xx」。
- **拖拽边缘物理反弹**：拖住桌宠甩出去，重力飞行、碰屏幕工作区边缘按恢复系数反弹，落地 Q 弹压扁。
- **键鼠实时监听保留**：桌宠全局跟敲按键、滑动鼠标的演出原样保留，不做轮播动画替换。

## 架构

```
DSH 宿主（本插件 index.js）                 桌宠（runtime/pet，Tauri 独立进程）
  session/event → 工作动态快照                 轮询 GET /state（counter 增量）
  周期余额查询 → 余额快照          ──HTTP──►   头顶消息气泡渲染
  loopback 桥接服务（随机端口）                拖拽抛掷 + 边缘物理反弹
  发现文件 ~/.dsh/yibupet-dsh/bridge.json      全局键鼠监听（Rust Raw Input）
```

- 桥接地址写在 `~/.dsh/yibupet-dsh/bridge.json`，桌宠启动时读取并持续轮询（`?since=counter` 增量）。
- DSH 重启后端口会变，桌宠重新读发现文件即可重连。
- 桥接只绑 `127.0.0.1`，外部网卡不可见。

## 桌宠端

桌宠源码在 `runtime/pet/`（YIERBUBU 的改造副本，Tauri v2 + TypeScript Canvas）：

```bash
cd runtime/pet
npm install
npm run tauri:dev     # 开发模式
npm run tauri:build   # 打包（Windows 产出 NSIS 安装包）
```

桌宠不依赖 DSH 存在：桥接连不上时静默待机，照常敲键盘。

## 限制

- 余额查询目前支持小米 MiMo（Token Plan 套餐余量 / 按量余额）与 DeepSeek（官方 API Key 与 DSH 账号路由）；其他服务商返回「暂不支持」提示。
- 工作动态气泡文案为中文；工具详情折叠不展示参数值（防止凭证/内网地址上屏）。
- 桥接服务在 DSH 插件进程内，DSH 退出后桌宠气泡停止更新（桌宠本体继续运行）。
