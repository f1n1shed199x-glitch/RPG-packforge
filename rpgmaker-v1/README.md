# PackForge Studio（本地发布候选 · R04 交接手册）

PackForge Studio 是一个基于原生浏览器 ESM、Node.js HTTP、Canvas、JSZip 与 `xnb` 的本地像素素材、多图层地图、XNB/tBIN 转换、文本人物卡与大事年表工作台，支持导出独立的中间发行包格式 `packforge-resource/2`。

> **重要边界声明**
> 本目录交付的仅为**本地发布候选与交接材料**，不会擅自发布、推送或替换原项目目录，也不会写入日常 `projects/` 目录。外部目标接收程序、可用示例包与读取代码目前**尚未提供**；在取得真实目标程序运行日志前，本工程**仅宣称符合本地中间规范 `packforge-resource/2`，不假定与 AIRP、旧版 WorldPack 或任何未提供加载器兼容**。

---

## 1. 环境要求、安装与启动

### 1.1 运行环境
- **Node.js**：基线建议 `24.21.0`（本次本地候选验证环境：`Node v22.24.0`，`npm 10.9.9`，Linux x64；依赖 `jszip 3.10.2`、`xnb 1.3.0a`、`playwright-core`）。
- **浏览器**：本机需安装 Chromium / Chrome 以支持浏览器自动化验收（测试运行时优先使用 `playwright-core`）。

### 1.2 安装依赖
在当前目录（`rpgmaker-v1`）执行：

```bash
# Windows
npm.cmd install

# Linux / macOS
npm install
```

### 1.3 启动工作台
- **Windows 直接启动**：双击 `启动.cmd`（内部运行 `node server.js --open`），或执行 `npm.cmd start`。默认监听 `http://127.0.0.1:4178`，工程数据保存在当前目录 `projects/`。
- **Linux / macOS 启动**：执行 `npm start` 或 `node server.js`，默认监听 `http://127.0.0.1:4178`。
- **在线 Preview 桥接**：详见 [`docs/preview.md`](docs/preview.md)（工作区根目录 `3000` 端口桥接，Preview 数据隔离写入系统临时目录，不污染本目录 `projects/`）。

### 1.4 测试与验收命令
所有测试均使用独立临时目录和随机回环端口，绝不写入或破坏日常 `projects/`：

```bash
# 单卡验收（Windows 用 npm.cmd，Linux/macOS 用 npm）
npm.cmd run test:task -- R04
npm run test:task -- R04

# 全量阶段回归（覆盖 unit/storage/convert/browser 及 B01–R04 全部工单）
npm.cmd test
npm test

# 原型基础回归（checks.js）
node checks.js

# 任务书文档结构与链接一致性校验
node 开发任务书/检查任务书.cjs
```

---

## 2. 从素材到发行包的端到端演练

### 2.1 工作台界面操作路径
1. **新建或打开 v2 工程**：在顶部工程栏新建/切换工程，所有保存通过条件修订号（`rev`）与 `objects/<sha256>` 原子写入完成；旧版 `format: 1` 工程采用只读迁移保留原件。
2. **像素素材入库与切片（P01–P06）**：在像素工坊左侧素材库导入 PNG（保留原件字节与 SHA-256，不强制缩放到 32×32），使用非破坏图集切片器定义独立格宽高/边距/间隔与稳定 `frameId`；按需进入像素精修画布进行非预乘 RGBA8 绘改、四连通填充、选区变换、边界去底与多帧行走动画编辑。
3. **多图层地图与外部导入（M01–M09 / X01–X05）**：在地图工坊创建多张自定义尺寸与多图层地图，使用画笔、图章、邻接规则、碰撞与遮挡层、出生点/锚点/热点/双向门完成场景搭建，并支持基准快照局部恢复、Tiled TMJ/TSJ 预检导入导出，以及 XNB/tBIN 文件夹扫描、纹理解码、图集重绑与批量修图。
4. **文本来源、人物卡与大事年表（N01–N07 / T01–T03）**：导入 UTF-8 原文（保留 CRLF 与 UTF-16 偏移回查），默认离线/模拟分段提取人物与事件候选（无需 API 密钥即可完成 N01–N05 全部流程；可选模型接入仅通过服务端环境变量配置密钥），审阅冲突与合并实体、编排人物卡/头像/行走图/日程，并在年表中管理史实（`history`）与计划剧情（`planned`，声明式规则，不执行用户脚本）。
5. **依赖计算与正式包导出（R01–R02）**：打开「正式发行向导」，按任意素材、地图、人物或事件选择计算强引用闭包（双向门成环只遍历一次），预览自动带入项与排除项（默认排除原文、密钥、工程历史与私有备注）；确认无阻塞缺件后触发四段式自检打包（先自检 → 写入 → 原始 ZIP 中央目录读回核验 → 允许下载）。
6. **独立无编辑器消费验证（R03）**：将 `tools/read-pack.js` 复制到不含任何编辑器源码的独立目录（仅需通用 `jszip`），执行解包、清单与摘要校验、两层地图与角色渲染，以及按事件定位人物与地图。

### 2.2 一键复现本地发布候选产物
执行以下命令可在纯隔离临时仓库中完整演练「建库（v1→v2）→ 导出工程备份 ZIP → 异地空仓库恢复校验 → 计算依赖并写出正式发行 ZIP → 无编辑器目录独立读回与渲染」全链路：

```bash
# 重新生成 examples/release-candidate/ 下的全部本地候选产物
node examples/build-candidate.mjs

# 也可输出到任意临时目录以对比内容一致性
node examples/build-candidate.mjs --out /tmp/pf-candidate-check
```

---

## 3. 格式定义总览

本工程严格分离**工程工作区存储**、**工程完整备份包**与**对外发行资源包**三类格式：

| 格式标识 | 用途 | 关键结构与安全约束 | 详细规范 |
|---|---|---|---|
| `format: 2`（工程存储） | 本机多版本工作区 | `projects/<uuid>/<rev>.json` + `objects/<sha256>` 不可变二进制；支持条件写（409 冲突保护）、损坏版本跳过与保留扫描 | [`开发任务书/01_共享约定.md`](开发任务书/01_共享约定.md) |
| `packforge-backup/1`（工程备份） | 跨机器/异地副本迁移与存档 | `backup.json` + `project.json` + `objects/<sha256>` + 可选 `history/<rev>.json`；包含原文、历史、草稿与原件字节；恢复时必先隔离校验并分配新工程 UUID | [`docs/format.md`](docs/format.md) 第 6 节 |
| `packforge-resource/2`（正式发行包） | 面向外部消费器的中间交付格式 | 根 `manifest.json`（声明 `entries` 与全量 `files[].size/sha256`）+ `assets/` + `maps/` + `characters/` + `events/`；**仅经字段白名单输出**，实体文件名仅用不可变 ASCII ID，中文仅作显示名；强制排除原文、密钥、私有备注与本机绝对路径 | [`docs/format.md`](docs/format.md) |
| Tiled TMJ/TSJ 与 XNB/tBIN | 地图与素材互通 | 正交有限数字数组、无符号 32 位 GID 翻转位、相对路径 TSJ/PNG；XNB/tBIN 仅做单向解析转入，不反向编译 XNB | [`docs/tiled-import.md`](docs/tiled-import.md) |
| 外部目标接收方适配 | 未来对接真实加载器 | 独立适配器 `tools/adapters/<target>.js`，读取已校验的 `packforge-resource/2` 目录并输出显式差异报告 | [`docs/compatibility.md`](docs/compatibility.md) |

---

## 4. 本地发布候选产物与读取示例

本目录 [`examples/release-candidate/`](examples/release-candidate/) 随仓库附带一套完整的纯合成小型候选产物（基于 F4 双层渡口/室内双向门地图、F2/F3 四角方向与透明像素素材、F7 两位同名「林舟」及三起史实事件、F8 防泄露金丝雀，零真实私人原稿与零本机路径）：

- [`examples/release-candidate/ferry-demo-backup.zip`](examples/release-candidate/ferry-demo-backup.zip)：合成工程完整备份包（`packforge-backup/1`，含 `v1`/`v2` 修订历史与全部不可变二进制对象，可直接在工作台「恢复工程备份」作为新工程导入）。
- [`examples/release-candidate/ferry-demo-pack.zip`](examples/release-candidate/ferry-demo-pack.zip)：合成正式发行包（`packforge-resource/2`，共 9 个声明文件，包含 3 份素材、2 张双层地图、2 位人物与 3 起事件，已验证零原文/密钥/私有备注泄露）。
- [`examples/release-candidate/readback-report.json`](examples/release-candidate/readback-report.json)：在不含编辑器的独立目录中运行 `tools/read-pack.js` 生成的结构化读回报告（含清单摘要、四角 RGBA、透明度统计、场景角色渲染清单及 `evt_first_meeting` 事件→人物→地图定位结果）。
- [`examples/release-candidate/rendered/`](examples/release-candidate/rendered/)：独立消费器直接解码 PNG 并合成渲染的输出图：
  - `rendered/0.png`（`map_ferry` 6×5 两层地图与场景角色合成图，`96×80`）
  - `rendered/1.png`（`map_indoor` 4×4 两层地图与场景角色合成图，`64×64`）
  - `rendered/characters/char_linzhou_ferryman.png`（摆渡人林舟右向行走帧预览，`16×16`，保留 `alpha=0` 与 `alpha=128`）
  - `rendered/characters/char_linzhou_apothecary.png`（药师林舟立绘预览，`16×16`，保留左上角透明像素）
- [`examples/release-candidate/versions.json`](examples/release-candidate/versions.json)：生成环境、依赖版本、各产物精确字节数与 SHA-256 指纹以及可重复命令清单。

### 4.1 独立消费器完整校验与渲染命令
`tools/read-pack.js` 零编辑器导入，仅依赖 Node.js 内置模块与 `jszip`，可直接复制到任意空目录运行：

```bash
# 完整校验、解包并渲染两层地图与角色，同时定位指定事件
node tools/read-pack.js examples/release-candidate/ferry-demo-pack.zip \
  --out /tmp/pack-unpacked \
  --render \
  --event evt_first_meeting \
  --json
```

### 4.2 最小读取示例代码
[`examples/read-example.mjs`](examples/read-example.mjs) 展示了外部开发者如何在 ~150 行纯 JS（仅依赖 `jszip`）内完成 `manifest.json` 校验、全量文件 SHA-256 核验及「按事件查参与人物再定位地图」：

```bash
node examples/read-example.mjs examples/release-candidate/ferry-demo-pack.zip --event evt_first_meeting
```

> 提示：比对两次导出的发行 ZIP 是否内容一致时，由于 ZIP 头部包含条目修改时间戳，须使用解包后的路径集合与 SHA-256 比对（`compareUnpackedPacks`），不要直接对比 ZIP 原始字节。

---

## 5. 恢复、迁移与安全回收说明

1. **工程备份导出与隔离恢复（B07）**：
   - 通过 `POST /projects/<id>/backup` 导出 `packforge-backup/1` ZIP（可选含历史版本）；通过 `POST /projects/restore` 恢复。
   - 恢复前会在原始 ZIP 中央目录层面拦截路径穿越、重复条目、大小写/NFC 冲突、符号链接与超限解压，并逐一核验 `project.json`、`history/*.json` 与所有引用对象的 SHA-256；校验全部通过后才在隔离暂存目录落盘并原子重命名为**全新的工程 UUID**，不会覆盖原工程。
   - 备份接口会明确以 `422` 拒绝将 `packforge-resource/2` 发行包误当作工程备份恢复。
2. **损坏版本容错与历史恢复（B05 / M06）**：
   - 若最新版本 `<rev>.json` 损坏，工程列表会标记并跳过坏版本，允许回读上一个有效版本成为脏草稿后再保存为新版本。
   - 地图工坊基准快照（M06）支持单层与整图局部恢复，恢复前校验入站门与独占图集对象完整性。
3. **旧版工程只读迁移（B04）**：
   - 读取 `format: 1` 原型工程时执行只读迁移至 `format: 2`，保留原件并在新版本中保存；`0–5` 内置地形映射至固定内置图集帧，原 `6/7` 仅转换为对象坐标而不写入地形层。
   - 旧版 `WorldPack` / `SkinPack` **不套用** `format: 1` 迁移逻辑；遇到未知版本或未支持字段时只读保留 `extensions` 原数据，禁止静默丢弃。
4. **不可变对象垃圾回收保护（P07）**：
   - 移入回收站的素材仍保留原件字节，可还原；历史版本、地图基准、回收站、草稿与进行中的导出任务引用的对象永不清理。
   - 永久清理前强制重查修订令牌（`scanToken`），扫描不全或存在损坏版本时自动关闭物理删除。

---

## 6. 已知限制与逐项未验证清单

以下项目因缺少外部目标程序、真实压缩样本、外部模型服务或 Windows 实机环境，**尚未完成外部/实机验证**，特逐项如实注明：

| 类别 | 未验证项 | 当前状态与说明 |
|---|---|---|
| 外部目标接收程序 | 真实目标游戏引擎/加载器读回与兼容对照（含 AIRP 等未提供目标） | **外部待验**（B03 / R03）：尚无目标程序名称与版本、可用示例包及读取代码；**不假定与 AIRP 或旧 WorldPack 兼容**，待提供后按 `docs/compatibility.md` 第 7.1 节新增独立适配器 `tools/adapters/<target>.js` 并实测 |
| 真实 XNB / tBIN 样本 | 真实游戏压缩纹理（LZX/LZ4/DXT 等真实压缩样本）、真实压缩 tBIN 地图与整批真实游戏目录导入 | **未验**（X02 / X03 / X05）：当前仅验证合成 `Texture2D`、原始/包装合成 tBIN 及故障负例；未对真实第三方游戏压缩文件执行转换 |
| 真实外部模型提取 | 真实外部 LLM 端点联调与长篇真实文稿提取质量 | **未验**（N06 / N07）：当前仅验证离线模板与服务端模拟提供方（无密钥即可完成 N01–N05）；真实外部模型密钥须通过服务端环境变量配置并遵守白名单 HTTPS 主机约束 |
| 外部 Tiled 软件复验 | 使用桌面版 Tiled Map Editor 打开本工具导出的 TMJ/TSJ 地图文件 | **未验**（M08）：当前通过本地转换往返、像素读回及独立消费器校验，尚未在外部桌面版 Tiled 客户端实测打开 |
| Windows 实机环境 | Windows 本机 `npm.cmd start`、`npm.cmd run test:task`、`npm.cmd test`、`启动.cmd` 与实机 Chrome 交互复验 | **待复验**（B02–R04）：B01/M03–M09 曾有 Windows Chrome 记录，R01–R04 及本轮全量回归在 Linux 容器使用 `npm` 等价执行 |
| 旧仓库源码对照 | 旧版 `../RPG packforge` 完整 `types.ts` / `storage.ts` 字段对照 | **未验**（B03）：当前工作区不含旧仓库源码，旧 WorldPack/SkinPack 字段细节仅依据文档摘录整理 |
| 实机性能数据 | 真实大规模用户工程长期编辑、超大像素图集（>4096）与不同硬件下的帧率/内存基准 | **未验**（M09 之外）：目前仅有 M09 合成基准数据（30 图 128×128 三层，预热后各 5 轮：拖笔中位数 `6023.7→1367.3 ms`，20 次预览同页交替对照 `847.7→199.6 ms`，缓存命中稳定为 64），无真实大型工程实机压测数据 |
| 需求储备边界 | 旧版规则生态、物品系统、状态地块、粒子、天气、AI 改图/精灵生成、反向 XNB 编译 | 明确不在本阶段实现范围内；迁移遇到未知扩展字段时保留原件与 `extensions` 数据 |
