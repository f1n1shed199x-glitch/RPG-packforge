# PackForge 正式发行包格式契约 · `packforge-resource/2`

本文档定义 PackForge v2 正式发行包（`packforge-resource/2`）的目录布局、命名规则、清单校验、自检错误报告与内容比对约定。该格式是独立的中间交付协议，不冒充旧版原型 `/1` 格式，也不假定外部接收程序的私有原生格式。

## 1. 编码与固定目录结构

所有 JSON 文件均使用 **UTF-8（无 BOM）** 编码，末尾以单个 `\n` 结束。ZIP 内路径一律使用正斜线 `/`，禁止反斜线 `\`、盘符（如 `C:`）、绝对路径（前导 `/`）、空路径段、`.`、`..`、符号链接以及大小写或 Unicode NFC 规范化后冲突的路径。

发行包按固定目录与稳定 ASCII 路径顺序组织：

```text
manifest.json                         # 根目录清单（不写入 manifest.files）
assets/
  index.json                          # 仅当包含素材时存在
  <assetId>.png                       # 由不可变 asset.id 派生的 ASCII 文件名
  frames/<assetId>/<frameId>.png      # 仅当勾选「导出独立单帧」时存在
maps/
  index.json                          # 仅当包含地图时存在
  <mapId>.json                        # 由不可变 map.id 派生的 ASCII 文件名
characters/
  index.json                          # 仅当包含人物时存在
events/
  index.json                          # 仅当包含事件时存在
```

### 1.1 ID 文件名与中文显示名分离

- 包内所有资源文件名均由实体不可变 `id` 经小写 ASCII 安全化派生（仅允许 `[a-z0-9_-]`），**绝不使用中文或显示名拼路径**。
- 实体的中文名称与标题仅保留在 JSON 公开字段 `name` / `title` 中。
- 因此，在工程内修改素材、地图、人物或事件的显示名不会改变实体 `id` 与包内文件路径。

## 2. `manifest.json` 结构

```json
{
  "format": "packforge-resource/2",
  "name": "渡口发行包",
  "entries": {
    "assets": "assets/index.json",
    "maps": "maps/index.json",
    "characters": "characters/index.json",
    "events": "events/index.json"
  },
  "files": [
    {
      "path": "assets/asset_tileset_ferry.png",
      "size": 148,
      "sha256": "<64位小写十六进制>"
    }
  ]
}
```

- `format`：固定为 `"packforge-resource/2"`。独立消费者遇到未知未来主版本必须明确报错。
- `name`：非空字符串，表示本次发行包的显示名称。
- `entries`：按固定键序 `assets` → `maps` → `characters` → `events` 仅声明本次实际包含的类别入口，未包含类别不伪造空目录或假地图。
- `files`：列出除 `manifest.json` 外包内每一个文件，按 `path` 做严格 ASCII 升序排列。每项包含：
  - `path`：相对包根的正斜线路径；
  - `size`：最终 UTF-8 或 PNG 原字节的精确字节长度；
  - `sha256`：最终字节的 64 位小写十六进制 SHA-256 摘要。

## 3. 各类索引公开白名单

正式包只通过显式白名单投影公开字段，严禁序列化整个工程文档后再剔除字段：

- `assets/index.json`：数组，每项 `{ id, name, kind, file, width, height, frames, animation? }`。
- `maps/index.json`：数组，每项 `{ id, name, file }`；对应 `maps/<id>.json` 输出 `{ id, name, width, height, tileWidth, tileHeight, layers, collision, objects }`（`collision` 为已解析的 `0/1` 整数数组）。
- `characters/index.json`：数组，仅输出公开人物字段；`hiddenSecret` 默认排除，仅在用户显式勾选时包含；绝不含 `lockedFields`、`fieldEvidence`、`characterNotes`。
- 人物的 `spriteDirection` 仅在输出对应方向帧时保留。日程保留时间与条件，活动以 `activityId` 和 `activityName` 随条目提供。仅在对应地图入包时保留 `mapId` 和 `anchorId`。
- `events/index.json`：数组，输出公开事件与关系字段；`history` 事件严禁携带 `trigger` 或计划剧情规则字段；绝不含 `evidence` 或 `sources`。

### 3.1 严禁泄露的内容

以下内容默认且强制排除，自检命中任何一项均直接阻断下载：

1. 原文库与原稿片段（`sources`、`evidence`）。
2. 本机绝对路径（Windows `C:\...`、UNC `\\...`、POSIX `/Users/...`、`/home/...`、`/app/...`、`file://...`）。
3. 密钥与环境变量（API keys / tokens）。
4. 工程历史版本、基准快照、回收站与编辑器私有工作流数据（`history`、`baselines`、`trash`、`candidates`、`extractionJobs`）。

## 4. 写入前自检与结构化错误报告

正式包写入流程（`src/export/write.js`）采用**先自检、再打包、再读回校验、最后才允许下载**的四段式保护：

| 错误码 | 触发场景 |
|---|---|
| `STALE_RELEASE_PLAN` | 锁定计划后工程发生编辑或切换，旧计划失效 |
| `MISSING_TILE_ASSET` | 地图图层或对象引用的图集素材缺失 |
| `MISSING_TILE_FRAME` | 地图图层或对象引用的图集帧 ID 不存在 |
| `INVALID_PNG_DIMENSIONS` | PNG 头尺寸与素材元数据声明的 `width`/`height` 不符，或帧矩形越界 |
| `INVALID_MAP_DIMENSIONS` / `INVALID_CELL_LENGTH` | 地图宽高非法，或 `cells`/`collision` 长度不等于 `width * height` |
| `DUPLICATE_PATH` / `PATH_CASE_COLLISION` | 包内出现重复路径或大小写/NFC 规范化冲突路径 |
| `UNSAFE_PACK_PATH` | 路径含盘符、反斜线、绝对路径、`..` 或非 ASCII 文件名 |
| `PARTIAL_WRITE` / `SIZE_MISMATCH` / `HASH_MISMATCH` | ZIP 截断、声明文件缺失、未声明残留文件，或字节长度/SHA-256 与清单不符 |
| `ABSOLUTE_PATH_LEAK` / `SOURCE_MANUSCRIPT_LEAK` | 导出 JSON 中检测到本机绝对路径或原文/私密字段泄露 |

任一错误均输出包含 `code`、`category`、`path`、`entityId`、`message` 的结构化错误报告，同时清空待下载包并禁用下载按钮。

## 5. 可重复导出与时间戳比对规则

由于 ZIP 容器头部默认包含条目修改时间戳（mtime），同一份工程在不同秒导出的两个 ZIP 文件原始字节可能不同。

**比对两次导出的一致性时，必须解包后比较所有文件的相对路径集合与内容 SHA-256 摘要，绝不能把 ZIP 时间戳差异当作内容错误。**

## 6. 与工程备份格式（`packforge-backup/1`）的分离及读取入口

- **工程备份（`packforge-backup/1`）**：根目录使用 `backup.json` + `project.json` + `objects/<sha256>` + 可选 `history/<rev>.json`，完整保留原文来源、不可变原件、修订历史与编辑器私有字段；仅用于跨设备恢复与存档，恢复时必须先在原始 ZIP 中央目录校验并通过隔离暂存分配新工程 UUID。
- **正式发行包（`packforge-resource/2`）**：根目录使用 `manifest.json` + 分类白名单目录，面向独立消费器与外部适配器；备份恢复接口明确以 `422` 拒绝发行包，独立消费器亦拒绝非 `packforge-resource/2` 格式。
- **零编辑器依赖读取入口**：
  - 完整校验与渲染器：`tools/read-pack.js`（支持 `--out`、`--render`、`--event`、`--json`）
  - 最小读取示例：`examples/read-example.mjs`
  - 本地合成候选产物与版本清单：`examples/release-candidate/`（由 `node examples/build-candidate.mjs` 可重复生成）

