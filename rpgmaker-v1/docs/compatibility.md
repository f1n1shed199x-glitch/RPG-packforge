# 格式兼容与接收方字段差异表（B03）

本文档对照以下四种格式，用于界定只读迁移（B04）、资源包发行（P08/M08/N07/T03/R02）与外部接收方适配（R03）的字段差异与未决项。

- **format 1 / packforge-resource/1**：当前原生原型 `model.js` 与 `app.js` 实际使用的单层工程与 ZIP 导出格式（已核实源码）。
- **旧 WorldPack / SkinPack**：旧仓库概念与字段，仅依据本仓库 `decoder.ts` 注释/类型导入及 `开发任务书/01_共享约定.md`、`N04`、`T01` 等文档摘录整理；当前工作区不含旧仓库 `../RPG packforge/src/schemas/types.ts` 与 `src/engine/storage.ts` 源码，缺失细节均标 **待核对旧源码**。
- **拟定工程 v2 / packforge-resource/2**：按 `开发任务书/01_共享约定.md` 建议稿 0.1 设计的中间格式（设计建议，非外部强制协议）。
- **外部目标接收方**：尚未提供目标程序、示例包与读取代码，全部标 **待提供**，在获得真实消费端并实测读回前**不宣称兼容**。

---

## 1. 外部目标接收方登记表

| 登记项 | 当前状态 | 说明 |
|---|---|---|
| 目标程序名称与版本 | **待提供** | 未指定消费程序（如特定引擎或自研加载器） |
| 可用示例包 | **待提供** | 尚无外部程序可成功加载的真实参照包 |
| 读取代码或加载命令 | **待提供** | 由用户提供后在 R03 编写独立适配器并实测 |
| 已知字段约束 / 命名规范 | **待提供** | 暂不假定与 AIRP 或旧 WorldPack 兼容 |

---

## 2. 顶层容器与元数据差异

| 维度 | format 1 / resource/1 | 旧 WorldPack / SkinPack | 拟定工程 v2 / packforge-resource/2 | 外部目标接收方 |
|---|---|---|---|---|
| 工程格式标识 | `format: 1`（单 JSON） | `WorldPack` / `SkinPack` 分离（待核对旧源码版本号） | 工程文档 `format: 2` + `objects/<sha256>`；发行包 `manifest.json` 声明 `format: "packforge-resource/2"` | **待提供** |
| 工程与发行分离 | 工程 JSON 含全部 base64 `tiles`；ZIP 仅导出 `manifest.json` / `atlas.png` / `map.json` / `characters.json` | 工程存储与导出包结构细节待核对旧源码 | 工程备份（`project.json` + `objects/`，含原件/历史/草稿）与发行包（白名单字段，排除原文/私有备注/密钥）严格分离 | **待提供** |
| 实体唯一标识 | 无稳定资产/地图 ID；NPC 写死 `npc_1` | 存在 `id` 字段（具体前缀规则待核对旧源码） | 所有实体使用工程内不可变唯一 `id`（UUID 或前缀+UUID）；文件名仅用 ID，中文仅作显示名 | **待提供** |
| 完整性校验 | 无文件列表与 SHA-256 | 无统一文件摘要（待核对旧源码） | `manifest.json` 的 `files[]` 记录除清单外全部文件的 `path`、`size`、小写 64 位 `sha256` | **待提供** |
| 未知字段处理 | `valid()` 仅校验固定字段，不保留扩展区 | 待核对旧源码 | 工程顶层与实体保留 `extensions:{}` 与原件字节，不静默丢弃 | **待提供** |

---

## 3. 像素素材与图集差异

| 维度 | format 1 / resource/1 | 旧 WorldPack / SkinPack | 拟定工程 v2 / packforge-resource/2 | 外部目标接收方 |
|---|---|---|---|---|
| 原件保真 | 导入切片时强制缩放至 32×32 并转 PNG DataURL；无原件哈希 | `SkinPack` 与 `spriteSheets` 细节待核对旧源码 | `assets[]` 必含 `id/name/kind/sourceHash/currentHash/width/height/tags`；原件与派生图分离，禁止默认缩放 | **待提供** |
| 切片与帧定义 | 固定 32×32，导出图集 8 列（256px 宽），最多 256 个自定义块 | 含多帧像素绘制与色板预设（待核对旧源码结构） | 非破坏 `frames[]`：`{id,x,y,w,h,anchorX,anchorY,durationMs,direction}`，透明格占号且保留稳定 `frameId` | **待提供** |
| 同名素材处理 | 数组下标 `8 + i`，无文件名保留 | 待核对旧源码 | 允许同名不同像素（按 `id` 区分）、同内容复用不可变 `objects/<sha256>` | **待提供** |

---

## 4. 地图、图层、碰撞与对象差异

| 维度 | format 1 / resource/1 | 旧 WorldPack / SkinPack | 拟定工程 v2 / packforge-resource/2 | 外部目标接收方 |
|---|---|---|---|---|
| 地图数量与尺寸 | 仅单图，固定 `20×14`（280 格），固定 `tileSize: 32` | `UniversalMap`（旧转换曾有限制 128 格，细节待核对旧源码） | `maps[]` 多图，任意正整数 `width/height/tileWidth/tileHeight`（已备 `5×6` 与 `129×6` 样本） | **待提供** |
| 图层与格子值 | 单层 `cells[]` 整数：`0–5` 内置地形，`8+i` 自定义块（无空格） | `MapLayer[]`（待核对旧源码） | `layers[]` 从下往上，`{id,name,visible,locked,cells}`；空格 `null`，实际格 `{assetId,frameId,h,v,d}` | **待提供** |
| 翻转/旋转位 | 不支持 | 待核对旧源码 | 支持正交 Tiled 无符号 32 位 `h/v/d` 翻转标志（样本含 `2147483649` 及全部 8 组合） | **待提供** |
| 碰撞模型 | 隐式规则：`2`（水）和 `3`（树）阻挡，其余及 `8+` 可走；导出解析为 `0/1` | `solidGrid`（`decoder.ts` 中 `Uint8Array`，`1` 阻挡 / `0` 可走） | 编辑态 `collision[]` 为 `null`（继承）/ `0`（放行）/ `1`（阻挡）；发行态输出解析后 `0/1` | **待提供** |
| 对象、门与热点 | 仅一维格号 `start` 与 `npc`（无门、无热点） | `Warp`、`Hotspot`（见 `decoder.ts` 引用，完整 schema 待核对旧源码） | `objects[]` 用格坐标，支持 `spawn`、锚点、`hotspot`、双向 `door`（含 `targetMapId/targetX/targetY/facing`） | **待提供** |

---

## 5. 人物、文本来源与大事年表差异

| 维度 | format 1 / resource/1 | 旧 WorldPack / SkinPack | 拟定工程 v2 / packforge-resource/2 | 外部目标接收方 |
|---|---|---|---|---|
| 人物卡结构 | 仅单角色 `actor` + `line` + 格号 `npc` | `CharacterCardSchema` 含基础资料、口吻、隐秘、关系、礼物、心理轴、个人世界书、日程（字段细节待核对旧源码） | `characters[]` 必填 `id/name`，其余字段可选；关系按目标 `id`；日程按当地分钟半开区间；私密字段单独选入 | **待提供** |
| 原文与证据 | 不支持 | 无 UTF-16 偏移回查（旧链路可能服务端截断） | `sources[]` 保留原字节/修订/CRLF；证据 `{sourceId,revision,start,end}` 按 UTF-16 左闭右开；发行包默认排除原文 | **待提供** |
| 大事年表与剧情 | 不支持 | `TimelineEventSchema` 曾以 `triggerDay` 强制填天数（待核对旧源码） | `events[]` 区分 `history`（史实）与 `planned`（剧情）；`time` 支持 `exact/range/relative/unknown` 并保留 `raw`，不伪造年份或天数 | **待提供** |

---

## 6. 迁移与适配边界原则

1. **format 1 → 工程 v2（B04）**：只读迁移，保留原始 format 1 JSON；内置 0–5 地形映射固定图集帧，原 `6/7` 仅转为对象坐标而不写入地形层。
2. **旧 WorldPack / SkinPack**：不套用 format 1 迁移；如后续接入旧仓库，须单独编写只读导入器并将不支持的能力（规则生态、物品、天气、粒子等）保留在 `extensions` 并报告。
3. **外部目标接收方（R03）**：待用户提供目标程序、示例包与读取代码后，再新增独立适配器；在未取得实测证据前，所有对外交付仅声明符合本地中间规范 `packforge-resource/2`。
