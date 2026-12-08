# runtime/pet-dist — 桌宠 EXE 的可选预置位

默认**空目录**（exe 不入 git）。桌宠的分发与安装：

- **发布**：`yierbubu.exe` 挂到仓库 **Releases**（附件名保持 `yierbubu.exe`；
  建议同时附 `yierbubu.exe.sha256` 校验文件，插件下载时会自动校验）。
- **DSH 用户**：装插件即可——启动时自动从 Releases 下载桌宠到
  `~/.dsh/dsh-yibu/pet/yierbubu.exe` 并拉起，一次下载终身可用。
- **无 DSH 用户**：直接从 Releases 下载运行。

## 高级：预置 EXE（可选）

如果你希望插件包自带桌宠（离线环境/不想走网络），把 `yierbubu.exe` 放进本目录
再打包插件即可——查找顺序：`DSH_YIBU_PET_EXE` 环境变量 → 本目录预置 → 本地缓存 → Releases 下载。

相关环境变量：`DSH_YIBU_PET_URL`（指定下载地址）、`DSH_YIBU_PET_EXE`（指定 EXE 路径）、
`DSH_YIBU_NO_AUTOSTART=1`（关闭自动拉起/下载）。下载地址默认值见 `lib/pet-launcher.js`
的 `DEFAULT_PET_RELEASE_URL`（发布后填入仓库 Releases 直链）。
