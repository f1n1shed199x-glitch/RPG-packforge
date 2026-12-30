# 在线 Preview 与本机启动说明

## 1. 在线 Preview（工作区根目录 3000 端口）
在线环境的 Preview 窗口默认访问工作区根目录的 `3000` 端口。根目录通过 `server.ts` 桥接当前工程的 `server.js`：
- 进程内以回环地址 `127.0.0.1` 的随机端口启动 `serve(previewDataDir, 0)`，不改动当前目录内的业务代码与 `server.js` 本地同源校验。
- 代理层校验外部请求同源性后，转发页面与 `/projects`、`/projects/<id>/objects/<sha256>`、`/projects/<id>/backup` 等全部接口。
- Preview 产生的工程数据默认写入系统临时目录 `packforge-preview-projects`（可通过 `PACKFORGE_PREVIEW_DIR` 指定），不会写入或污染当前目录的 `projects/`。

## 2. 本机直接运行（4178 端口）
在本机 Windows 环境直接使用时，无需经过根目录桥接：
- 双击 `启动.cmd` 或运行 `node server.js`，服务监听 `http://127.0.0.1:4178`。
- 本机工程文件持久化在当前目录的 `projects/` 下。

## 3. 自动化测试
在当前目录运行：
- 单卡测试：`npm.cmd run test:task -- <工单编号>`（Linux/macOS 使用 `npm run test:task -- <工单编号>`）
- 全量测试：`npm.cmd test`（Linux/macOS 使用 `npm test`）
- 原型回归：`node checks.js`

所有测试均使用独立临时目录和随机端口，与在线 Preview 及本机 `projects/` 互相隔离。
