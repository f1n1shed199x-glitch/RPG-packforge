# Preview 预览接入说明

## 为什么之前 Preview 窗口是空白的？
工作区根目录原本运行的是默认前端模板（`vite --port=3000`，入口 `src/App.tsx` 仅返回空的 `<div></div>`），而实际开发的 **RPG packforge** 前端页面与 `/projects` 本地工程接口服务位于子目录 `rpgmaker-v1/server.js`（本地单独监听 `127.0.0.1:4178`），因此之前打开右侧 Preview 看不到应用界面。

## 当前预览是如何接通的？
为避免改动 `rpgmaker-v1/` 内的既有业务代码、安全校验或测试哈希，在工作区根目录新增了预览桥接入口：

1. **根目录入口 `server.ts`**：
   - 通过根目录 `package.json` 的 `"dev": "node --experimental-strip-types server.ts"` 监听 `0.0.0.0:3000`（供平台 Preview 直接访问）。
   - 启动时在进程内调用 `rpgmaker-v1/server.js` 导出的 `serve(previewDataDir, 0)`，在回环地址 `127.0.0.1` 的随机端口拉起真正的 **RPG packforge** 服务。
   - 校验浏览器请求的同源头（`Origin` 与 `Host` / `X-Forwarded-Host` 一致），再将静态页面（`/`、`app.js`、`style.css`、`src/*`、`/xnb.js`、`/zip.js`、`/decoder.js`）以及全部工程接口（`/projects`、`/projects/<id>/objects/<sha256>`、`/projects/<id>/backup` 等）透明转发给内部服务。
   - 对 Preview 访问根路径附带的查询参数或 `/index.html` 自动归一化为 `/`，避免静态白名单误判 404。
2. **数据目录完全隔离**：
   - Preview 默认把预览期间新建/保存的工程存入系统临时目录（`<os.tmpdir()>/packforge-preview-projects`，可通过环境变量 `PACKFORGE_PREVIEW_DIR` 覆盖）。
   - **不会**在 `rpgmaker-v1/projects/` 下产生测试或预览残留文件，不影响代码仓库干净状态与自动化测试。

根目录使用 Node.js 22.13 或更高版本。运行 `npm install` 后，`npm run dev` 直接启动编辑器。`npm run build` 将预览服务和编辑器写入 `dist/`，再用 `npm run preview` 启动。两种方式都使用根目录安装的依赖。

## 与本机 Windows 直接运行的区别
- **在线 Preview**：由根目录 `server.ts` 自动在 `3000` 端口提供完整前后端预览，数据存在临时目录。
- **本机 Windows 正式运行**：仍按原方式在 `rpgmaker-v1/` 目录双击 `启动.cmd` 或执行 `node server.js`，本地监听 `http://127.0.0.1:4178`，工程数据保存在 `rpgmaker-v1/projects/`。
- **自动化测试**：仍按原方式在 `rpgmaker-v1/` 目录执行 `npm.cmd run test:task -- <编号>` 或 `npm.cmd test`，不受预览桥接影响。
