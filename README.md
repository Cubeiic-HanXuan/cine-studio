# CineStudio

CineStudio 是面向单人短剧创作的 AI 视频工作台。它将单镜生成、图片与角色参考、分镜管理、后台任务、素材入库、基础剪辑、配音字幕和整集导出连接起来。

## 启动

要求：**Node.js 24+**、**Go 1.27.1**（见 `backend/go.mod`；Go 1.21+ 默认会自动下载
工具链）以及 `ffmpeg`、`ffprobe`。开发依赖使用 pnpm 管理。
`pnpm start` 会自动启用 `GOTOOLCHAIN=auto` 并移除会禁用工具链切换的 `GOROOT`
环境变量，因此系统默认 Go 较旧（如 1.22）时也会自动下载 `go.mod` 要求的 1.27.1。

```bash
pnpm install
pnpm start
```

`pnpm start` 启动 `backend/` 中基于 go-admin 的 Go 控制面，并由它托管只监听回环的
Node 媒体引擎。浏览器访问 `http://127.0.0.1:8787`；默认仅监听本机，Node 引擎
（默认 `127.0.0.1:8788`）要求每进程随机 token，不能被浏览器或外部直接访问。
在右上角「设置」选择 AI 厂商并填入对应的 API Key（可灵还需要 Secret Key），或用
环境变量注入。未配置模型密钥时，仍可上传本地媒体、剪辑、添加字幕和导出。

- 回环本机且没有设置 `CINE_ACCESS_TOKEN` / `CINE_ADMIN_PASSWORD` 时，保持单用户
  本地模式，自动使用本地管理员。
- 设置了访问口令或管理员密码后，登录框可只填「访问口令 / 密码」（兼容旧共享口令），
  也可填写 go-admin 用户名和密码。首次启动未设置 `CINE_ADMIN_PASSWORD` 时，随机初始
  管理员密码写入 `data/.initial-admin-password`（0600），日志只提示文件路径。
- 从旧版本升级时先停止旧的 Node 进程；旧 `data/config.json` 会在首次启动时加密迁移
  并删除明文原文件（详见下文）。

紧急回退或排障仍可使用原 Node 单进程入口：

```bash
pnpm start:legacy     # 仅 Node 单进程，不经过 go-admin 控制面
pnpm dev:engine       # Node --watch 媒体引擎开发
pnpm build:backend    # 构建 backend/bin/cine-backend
```

## 支持的厂商

设置页里每个厂商**分别保存** API Key / Base URL / 默认模型；选中哪个厂商，顶栏模型下拉、生成请求和任务查询就切到哪个厂商，互不覆盖。

| 厂商 | 默认模型 | 鉴权 | 生成模式 |
| --- | --- | --- | --- |
| Agnes AI | `agnes-video-2.5` | Bearer | 文生 / 首尾帧 / 参考素材（图·音·视频）+ 文生图 |
| OpenAI Sora | `sora-2` | Bearer | 文生 / 首帧；文生图 `gpt-image-1` |
| 可灵 Kling | `kling-v2-1` | Access Key + Secret Key（HS256 JWT） | 文生 / 首尾帧 |
| Runway | `gen4_turbo` | Bearer + `X-Runway-Version` | 文生 / 首帧 |
| MiniMax 海螺 | `MiniMax-Hailuo-02` | Bearer | 文生 / 首帧 |
| Luma | `ray-2` | Bearer | 文生 / 首尾帧 |
| Vidu | `viduq1` | Bearer | 文生 / 首尾帧 |
| Google Veo | `veo-3.1-generate-preview` | `x-goog-api-key` | 文生 / 首帧 |
| 火山方舟 · 即梦 Seedance | `doubao-seedance-2-5-260628` | Bearer | 文生 / 首尾帧 / 全模态参考（2.x）；2.6 已预置，API 待开放 |
| 阿里云百炼 · 通义万相 | `wan2.7-t2v` | Bearer | 文生（t2v）/ 首尾帧（i2v，需切到对应模型） |
| 蚂蚁数科 · 大模型服务平台 | `happywan` | Bearer | DashScope 视频协议：文生 / 首尾帧 / 参考素材（HappyWan 50 图·10 音·10 视频）+ 文生图 |
| 自定义配置 | 自行添加 | Bearer | 可选 OpenAI 兼容或 DashScope 兼容协议，模型在「自定义模型」里声明 |

除 Agnes 外均为**实验性适配**：接口字段按各家公开文档实现，没有在真实 Key 上长期回归。首次接入建议先用一条最短任务验证。
Seedance 2.6（旗舰 / Flash）已在模型清单中预置，但截至 2026-12-17 方舟 API 尚未开放，当前建议先用 2.5。Wan 通过阿里云百炼（DashScope）官方 API 接入 Wan 2.7；文生视频与图生视频是不同模型 ID，切换模型后界面会只开放对应模式。
**参考素材模式**（角色定妆照、参考音频/视频）目前支持 Agnes、Seedance 2.x（2.5/2.6）与蚂蚁数科 MaaS 的 HappyWan / Wan 3.0 / HappyHorse r2v 等模型；其它厂商/模型会明确报错而不是静默降级（自定义模型只能声明该厂商适配器支持的模式）。图片生成目前支持 Agnes、OpenAI、蚂蚁数科 MaaS（`qwen-image` / `wan2.x-image` / MiniMax 图片等 OpenAI 兼容图片模型）以及「自定义配置」。

各模型支持的分辨率、时长、画幅和参考素材上限由服务端能力表校验，前端下拉会自动禁用不支持的分辨率，时长滑杆会按当前模型的范围调整（例如 Seedance 最长 30 秒）。

### 自定义配置

「AI 厂商」下拉里的「自定义配置」用于接入没有内置适配的平台：

1. 选择「自定义配置」，选择**接口协议**：`OpenAI 兼容`（Sora / gpt-image 风格，`/videos` 与 `/images/generations`）或 `DashScope 兼容`（百炼 / 蚂蚁数科同款，异步视频 + 多模态图片）。
2. 填该平台的 Base URL 与 API Key 并保存（没有默认 Base URL，必须自填）。
3. 在「自定义模型」里添加模型 ID 并按文档声明能力。视频模型支持哪些生成模式由协议决定：OpenAI 兼容只支持文生 / 首尾帧，DashScope 兼容还支持参考素材；图片模型只需 ID 与显示名。
4. 添加后在「默认模型」/「默认图片模型」中选中并保存即可使用。切换接口协议会改用对应适配器；如果已有视频模型声明了新协议不支持的模式，保存协议时会拒绝并提示先调整该模型。

密钥与模型配置同样存在服务端加密配置里，不会下发到浏览器。

### 自定义模型

内置清单之外的模型可以在「设置 → 默认模型 → 自定义模型」里添加，任何厂商都可以用：

- 填模型 ID、显示名，并按厂商文档声明能力：生成模式、分辨率、时长（支持 `2-45` 区间写法）、画幅、参考素材上限、是否支持随机种子/关键帧必须首帧；可填参考单价（元/秒）让预算估算也能用。
- 能力声明会并入服务端校验和前端控件：分辨率按钮、时长滑杆、分镜分辨率下拉按当前模型动态重建，未声明的模式会被禁用并拒绝；与内置模型同名时覆盖内置能力，删除后恢复内置值。图片模型只支持已接入图片适配器的厂商（Agnes / OpenAI / 蚂蚁数科 MaaS）以及「自定义配置」，且只需 ID/名称；设置页的「默认图片模型」可为当前厂商选择图片模型。
- 顶栏模型下拉底部的输入框也能直接加：新 ID 会沿用**当前模型**的能力并立即切换（之后可在设置里改能力）。旧版本这里提交未知模型会被服务端拒绝，现在通过 `POST /api/settings/custom-models` 持久化到服务端加密配置表 `cine_runtime_configs`（`pnpm start:legacy` 单进程模式仍写 `data/config.json`）。
- `priceCents` 留空表示费用未知（预算控制会沿用「未知估价须先确认/关闭预算」的规则）。

例如接入蚂蚁数科 MaaS 上未预置的视频模型：设置里选「蚂蚁数科 · 大模型服务平台」，填 API Key（默认 Base URL `https://maas-api.antdigital.com/api/v1`），点「添加自定义模型」填平台文档里的模型 ID 与能力即可。该平台视频接口是 DashScope 兼容协议（不是 OpenAI `/v1/videos`）：预置了 `happywan` / `happywan-prime` / `wan3.0-video` / `happyhorse-1.1-*` / `wan2.7-*`。其它不兼容 DashScope 视频协议的模型需要先在 `server/providers.js` 增加对应适配器。

macOS 可使用已有的 Homebrew FFmpeg；Linux 需要安装 FFmpeg 和中文字体。字幕使用 `@napi-rs/canvas` 渲染为透明图层，不依赖 FFmpeg 编译时是否启用 `libass`。可用 `CINE_SUBTITLE_FONT_PATH` 指定已授权的中文字体文件。

Node 的内置 SQLite 在部分版本会打印实验性 API 提示，这是运行时提示；数据库采用 WAL 和事务写入。

## 一集视频的制作步骤

1. **准备分镜**：在「分镜脚本」新建项目、添加镜头，或在「制作台 → 工程与设置」批量导入 JSON / 解析当前分镜表格式的 DOCX。DOCX 先预览集数和镜头数量，经确认后导入，不会自动开始生成。
2. **在画布上组织分镜**：「分镜画布」把镜头变成可拖拽的卡片，可以按场次框成彩色容器、自动排成时间线/网格，镜头之间按镜号顺序自动画出箭头表示叙事先后，并在右侧检查器里直接改镜头语言和画面描述。详见下一节。
3. **准备角色**：在「角色库」建档、上传或生成参考图；「造型阶段」可为不同服装和时期选择不同参考图。分镜卡可选择造型。图生视频的首帧模式与多图参考模式不同，不能同时使用。
4. **生成素材**：支持单镜文生、图生、参考图/音频/视频和首尾帧，以及文生图/参考图生图。分镜可以先「生成分镜图」，再将其作为首帧生成视频。
5. **查看后台**：「一键批量生成」将整批任务交给服务端。关闭浏览器不影响继续提交、查询和归档；服务进程需保持运行。制作台后台任务可暂停/取消未提交任务、恢复查询、处理待对账任务和下载结果。
6. **选片**：每次生成保留独立后台记录。「选为当前镜头」决定分镜使用哪个版本，旧输出仍保留在素材库。
7. **剪辑**：在「制作台 → 剪辑与导出」加入视频素材或已选分镜，设置入点/出点、排序、画幅与帧率。可保存版本、重新打开和导出工程 JSON。
8. **配音与字幕**：上传音轨或配置 Azure Speech 生成配音，再设置音轨起始时间和音量。字幕支持逐条编辑、SRT 导入/导出和烧录。此版不自动伪造语音词级时标，字幕仍需校对。
9. **导出**：后台统一分辨率、帧率和音轨，裁剪、拼接、混音与字幕合成后生成 MP4，并提供 SRT。混合有声/无声视频可直接使用；结果经过媒体格式与时长校验。

剪辑页目前预览选中片段的裁切范围；整集混音、字幕与拼接效果以导出文件为准。它是基础剪辑台，尚未实现专业多轨实时预览、复杂转场或自动口型。

## 分镜画布

「分镜画布」是组织分镜的主视图，和「分镜脚本」共用同一份项目数据，改哪边另一侧都会同步。

- **无限画布**：拖拽空白平移、Ctrl/⌘ + 滚轮以光标为中心缩放、`F` 适应全部、右下角小地图点击跳转。视图的缩放和平移保存在项目里，刷新后回到原位。
- **镜头卡片**：显示镜号、场景、景别/机位/运镜、时长和生成状态；有结果时用视频首帧做缩略图，悬停播放。右上角按钮生成/重拍。
- **场次容器**：彩色虚框把同一场的镜头框在一起，拖标题移动整场、双击改名、`✕` 删除（镜头保留）。场次也可以在「分镜脚本」的「＋ 场次」里先建好。
- **多选与批量**：框选、Shift 点选、方向键微调；多选后可以批量生成、统一归入场次、左/顶对齐、水平/垂直均分。
- **自动布局**：时间线（按镜号从左到右、按场次分行）、网格布局、按场次，用于把散乱的卡片重新排整齐。
- **检查器**：选中镜头后右侧展开，编辑场次、场景、景别、机位、运镜、焦段、光线、色调、转场、叙事节拍、时长、生成模式、画面描述、台词、备注、参考图、角色绑定和造型；底部列出历史版本，可一键「设为当前」。**未选中镜头时整块收起**，画布占满宽度。操作说明与快捷键收在画布右上角的「?」浮层里。
- **顺序箭头**：镜头之间会按当前镜号顺序自动连出箭头，只表示「上一镜 → 下一镜」的叙事先后，不参与生成。调整顺序（拖胶片条、按画布重排、删除镜头）后箭头自动跟着变；工具栏的「箭头」开关可以整体隐藏。
- **最大化**：画布右上角的展开按钮会把顶部导航、工具栏、胶片条和检查器都收起，画布铺满窗口；再次点击或按 `Esc` 退出。
- **预演**：按镜号连续播放每个镜头（有视频播视频，没有就播首帧图），带台词字幕、分段进度条和上一镜/下一镜，用来检查节奏。
- **导出**：`CSV` 导出分镜表（Excel 可直接打开）；`分镜册` 打开可打印的横向分镜页，浏览器直接打印成 PDF。
- **撤销**：`Ctrl/⌘+Z` / `Shift+Ctrl/⌘+Z`，最多 60 步；删除、拖动、批量操作都可以回退。

快捷键：`Delete` 删除、`Ctrl/⌘+D` 复制、`Ctrl/⌘+A` 全选、`Esc` 取消选择、`+`/`-` 缩放、`0` 回到 100%。

### 镜头语言与提示词

分镜的「景别 / 机位 / 运镜 / 焦段 / 光线 / 色调 / 叙事节拍」是结构化字段，提交前由同一份 `composeShotPrompt()` 合成为最终 prompt，画布、分镜列表、批量生成和「预览最终 prompt」看到的是同一份内容：

```text
【画面】雨夜街头，女主撑伞回头
【镜头】特写，强调细节 · 仰拍 · 环绕主体 · 长焦压缩空间
【光线】霓虹环境光 · 赛博朋克色调
【叙事】反转
```

「转场」是剪辑阶段的镜头间属性，模型无法在单镜里表现，所以只进分镜表和分镜册，不写进 prompt。画布工具栏的「镜头」开关可以按项目整体关闭注入（`cameraInject`），只发原始画面描述。

「画面描述」下方可以「存为片段」，片段保存在本剧的片段库里，点一下插入到当前描述，适合复用常用的空镜、光线和风格描述。

检查器里还可以给单镜填「随机种子」，便于复现某一镜；留空则由服务端随机。分镜的种子会随分镜表和 JSON 一起导出。

## 性能（页面空转与合成开销）

界面里曾经有几处「一直开着就在烧 CPU/GPU」的写法，现已改掉：

- **背景光晕和噪点**：原来是两个 55vw、`blur(100px)` 的元素做 26s/32s 无限漂移，加一个 200%×200% 的噪点层每 0.9s 位移一次。合成器永远无法空闲。现在是一次性绘制的静态径向渐变和静态噪点，页面空闲时不再有持续动画。
- **毛玻璃**：`backdrop-filter` 从 100 多个常驻表面（顶栏、卡片、按钮、工具条、画布浮层等）移除，只保留弹窗、toast、预演这类临时浮层。常驻表面改用接近底色的渐变，观感基本一致，但不再每帧重算背后内容。
- **画布缩略图**：不再给每个镜头挂一个 `<video>`（每个都是解码器 + 视频纹理），改用缓存的视频首帧 JPEG；只有鼠标悬停的那一张才临时播放。小地图重画合并到 rAF，生成过程中只局部刷新有任务的卡片。
- **保存频率**：画布缩放/平移的视图状态持久化做 250ms 防抖；任务轮询只在状态变化或进度跨 5% 时落盘，批量生成时不会每秒几十次写 localStorage。
- 系统开启「减少动态效果」时，入场/过渡动画自动关闭。

注意：首帧提取需要在浏览器里解码一次视频，镜头很多时会在后台排队（同时最多 2 个），只做一次。

## 数据、身份与恢复

### 控制面与领域数据

- 主数据库仍是 `data/studio.sqlite`，Go 控制面与 Node 媒体引擎共享同一文件。项目、
  角色、素材索引、任务和剪辑工程继续由 Node 的版本化实体表
  `meta / entities / revisions / jobs` 持久化，浏览器缓存只保留可恢复草稿。
- Go 控制面新增 go-admin 的表：`sys_user`、`sys_role`、`sys_api`、`casbin_rule`、
  `sys_login_log`、`sys_operation_log`，以及加密配置表 `cine_runtime_configs`。
  不重复创建项目/镜头表，避免与 Node 的实体版本同步产生双写冲突。
- 厂商 API Key、Secret、Azure Speech Key、旧版 `imgurlToken` 等全部只存在服务端。
  配置以 AES-256-GCM 加密后写入 `cine_runtime_configs`，浏览器只会收到掩码；加密
  密钥来自 `CINE_MASTER_KEY` 或权限为 0600 的 `data/.master-key`。
- 首次启动时，如果数据库还没有配置记录而 `data/config.json` 存在，会解析校验后加密
  入库，生成 `data/backups/pre-go-admin-<时间>/config.json.enc`，再删除明文
  `config.json`。原文件损坏会停止启动且不改动原文件。旧 `data/store.json` 与
  `data/characters.json` 仍由 Node 的既有迁移逻辑先备份到 `data/backups/before-sqlite-*`。
- `data/.master-key`、`data/.jwt-secret` 和 `data/.initial-admin-password` 都是
  敏感运维材料：备份数据库时必须同时把前两者备份到受控位置。数据库副本没有
  master key 时无法解密厂商配置，也没有 JWT 密钥；不要把密钥文件和数据库一起放在
  可公开下载的目录。
- 同一数据目录只允许一个调度器进程，`data/studio.lock` 防止重复调度。异常退出后，
  下次启动会检查原进程是否仍在运行。
- 浏览器按单个实体更新并携带版本号；旧标签页覆盖新数据时返回冲突。横幅可导出未保存
  修改；「工程与设置 → 查找未保存草稿」可以找回其他页面遗留的草稿。
- 删除项目、图片记录和视频库记录采用软删除，可从回收站恢复；媒体文件不会自动删除。
- 「备份数据库」创建一致的 SQLite 副本。**它不包含媒体**，需同时备份
  `data/assets/`、`images/` 和 `videos/`，以及上述 master key/JWT secret。若自定义
  媒体目录，也需备份对应目录。
- 恢复数据库时停止服务，将当前数据库及 WAL/SHM 文件一并移至备份目录，放入已验证的
  数据库备份和匹配的密钥文件，然后启动并检查媒体清单。不要在服务运行中直接替换数据库。
- 旧版 `/api/state` 整表写入已关闭，升级后请刷新所有浏览器页面。保留其只读接口用于
  兼容引导，修改通过 `/api/state/:collection` 增量提交。

媒体采用内部 ID 命名，不再使用用户输入镜号作为磁盘路径。历史媒体可在「素材库 →
扫描历史媒体」校验后入库，扫描不会删除原文件。

### 身份、权限与审计

- 角色：`admin`（全部权限）、`editor`（业务读写，不能修改安全设置/备份/恢复）、
  `viewer`（仅 GET/HEAD）。权限由 Casbin 按「角色 + 路径正则 + HTTP 方法」执行。
  非管理员对 `/api/settings*`、`/api/backups`、`/api/trash/restore`、
  `/api/production/settings` 的写操作会被拒绝。
- `POST /api/session` 接受 `{token}`（旧共享口令，换取 JWT）或
  `{username,password}`（go-admin 用户）；`POST /api/v1/login` 是 go-admin 风格的
  登录接口。JWT 写入 HttpOnly + SameSite=Strict 的 `cine_jwt` Cookie，也接受
  `Authorization: Bearer <JWT>`。
- 管理接口（仅 admin，除登录/退出/当前用户信息外）：
  `GET/POST /api/v1/sys-user`、`PUT/DELETE /api/v1/sys-user/:id`、
  `GET /api/v1/sys-role`、`GET /api/v1/sys-operation-log`、
  `GET /api/v1/sys-login-log`、`GET /api/v1/config-status`。
  `GET /api/v1/getInfo` 返回当前用户与权限提示。
- 登录按 IP 限流（每分钟 10 次）；密码使用 bcrypt cost 12；最后一个有效管理员不能被
  停用、降级或删除。操作审计只记录用户、方法、路径、状态码、耗时和 IP，不记录请求体、
  query 或密钥；登录成功/失败写入登录日志。
- 所有非安全方法校验 `Origin` / `Sec-Fetch-Site`；回环监听校验 Host；响应设置 CSP、
  X-Content-Type-Options、X-Frame-Options、Referrer-Policy 等安全头。
- 这是**单工作区**的团队角色模型，不实现逐项目所有权或租户隔离；获得 `viewer`
  权限的用户可以读取工作区内的项目。公开互联网多用户部署仍应配置 HTTPS、反向代理
  的 `CINE_PUBLIC_ORIGIN`/`CINE_COOKIE_SECURE`、对象存储和独立备份。

## 任务状态与费用

任务的完成标准是输出已下载并通过校验。上游生成完成但素材下载失败时显示「入库待重试」，恢复会复用原输出，不会重新付费生成。

- 临时查询失败：保留运行状态并退避重试。
- 付费提交超时、响应丢失或提交中服务崩溃：进入「待对账」，不盲目重新创建任务。视频可在供应商确认后关联任务 ID；同步图片或语音接口如果没有可查询 ID，需要人工核对。
- 暂停/取消只作用于尚未提交的本地任务；不宣称能取消供应商已受理任务或自动退款。
- 开启每日预算后，按服务端当前刊例估价限制新任务。未知报价的模型、图片、语音和带参考视频的请求可能被拒绝，避免把未知费用当成免费。
- 预算是估算，不是供应商实际账单。失败与待对账任务的估算额度不会自动释放。实际用量对账、充值支付和财务账本尚未实现。

## 参考素材的公开访问

素材先落盘并校验，服务端提交生成前会取得供应商可访问地址。默认保留公共临时图床兼容路径，并记录有效期、按需重新发布；图床不保证长期可用，参考素材会发送给对应托管服务。

「受控素材公开地址」适用于已经部署好的素材镜像/网关，需要该地址能按 `/images/...`、`/videos/...`、`/assets/...` 访问同一素材。填写地址不会自动创建对象存储、上传镜像或开放网络。启用认证的工作台不能直接当作无需认证的公共图床，请使用独立存储/网关。

本版还未包含 S3/OSS 私有桶与签名访问租约适配器。不要把临时图床或本地文件地址当作长期供应商输入地址。

## 配置

| 环境变量 | 用途 |
| --- | --- |
| `PORT` | 默认 8787 |
| `HOST` | 默认 `127.0.0.1`；非回环监听必须启用认证 |
| `CINE_AUTH_MODE` | `auto`（默认）/ `required` / `local`；非回环监听不能用 `local` |
| `CINE_ACCESS_TOKEN` | 可选旧版共享访问口令，登录后换取 go-admin JWT；可与用户名密码并存 |
| `CINE_ADMIN_USER` / `CINE_ADMIN_PASSWORD` | 首次创建的管理员账号；密码留空则随机生成并写入 `data/.initial-admin-password` |
| `CINE_JWT_SECRET` | JWT HS256 密钥（至少 32 字符）；未设置时生成 `data/.jwt-secret` |
| `CINE_MASTER_KEY` | 配置加密密钥（32 字节 base64 或 64 位 hex）；未设置时生成 `data/.master-key` |
| `CINE_SESSION_TTL` | JWT 有效秒数，默认 43200（12 小时） |
| `CINE_COOKIE_SECURE=1` | HTTPS 部署时启用 Secure Cookie；`CINE_PUBLIC_ORIGIN=https://…` 会自动启用 |
| `CINE_PUBLIC_ORIGIN` | 反向代理后的公开 Origin，用于同源校验与 Secure Cookie |
| `CINE_TRUST_PROXY=loopback` | 仅在本机受信任反向代理终止 TLS 时启用 |
| `CINE_ALLOWED_HOSTS` | 代理/非回环部署的 Host 白名单，逗号分隔 |
| `CINE_WORKER_PORT` | Node 媒体引擎回环端口，默认 8788 |
| `CINE_WORKER_URL` / `CINE_WORKER_TOKEN` | 使用外部 worker 时的地址与 token，必须同时设置；默认由 Go 启动内部 worker |
| `CINE_NODE_PATH` | Node 可执行文件，默认 `node` |
| `CINE_DATA_DIR` | 数据库、配置、参考素材与临时文件根目录 |
| `VIDEO_DIR` / `IMAGE_DIR` | 运维指定的媒体目录 |
| `CINE_MEDIA_ROOT` | 页面可设置的视频目录的批准根目录，默认项目 `videos/` |
| `CINE_PROVIDER` | 默认厂商 id：`agnes` / `openai` / `kling` / `runway` / `minimax` / `luma` / `vidu` / `google` / `ark` / `wan` / `antmaas` |
| `AGNES_API_KEY` / `AGNES_BASE_URL` / `AGNES_MODEL` | Agnes 连接；也可用通用形式 `<ID>_API_KEY` / `<ID>_BASE_URL` / `<ID>_MODEL` |
| `OPENAI_API_KEY` / `RUNWAY_API_KEY` / `LUMA_API_KEY` … | 各厂商 API Key，优先级高于页面设置 |
| `WAN_API_KEY` / `DASHSCOPE_API_KEY` / `WAN_BASE_URL` / `WAN_MODEL` | 阿里云百炼 · 通义万相连接；`DASHSCOPE_API_KEY` 为兼容别名 |
| `ANTMAAS_API_KEY` / `ANTMAAS_BASE_URL` / `ANTMAAS_MODEL` | 蚂蚁数科 · 大模型服务平台连接（视频接口为 DashScope 兼容协议，Base URL 到 `/api/v1`） |
| `KLING_ACCESS_KEY` / `KLING_SECRET_KEY` | 可灵的 Access Key 与 Secret Key（服务端现签 JWT） |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | 可选语音服务凭据，也可从制作台配置 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 媒体工具可执行文件位置 |
| `CINE_SUBTITLE_FONT_PATH` | 可选中文字幕字体路径 |
| `PYTHON_PATH` | DOCX 解析工具 Python 3 位置，默认 `python3` |

已有外部视频目录若不在默认批准根目录内，请通过 `VIDEO_DIR` 或 `CINE_MEDIA_ROOT` 显式指定。更换媒体目录不会自动迁移文件，需要先移动/恢复文件并验证索引。

供应商环境变量（如 `OPENAI_API_KEY`）仍由 Node worker 读取，优先级高于页面设置；
它们不会写入数据库。公开互联网部署请使用 HTTPS、设置 `CINE_PUBLIC_ORIGIN` 与
`CINE_COOKIE_SECURE=1`，并按需配置 `CINE_ALLOWED_HOSTS`。当前仍是单工作区角色模型，
不提供逐项目所有权/租户隔离。

## 测试

```bash
pnpm test
pnpm test:backend
pnpm run verify:cast
pnpm exec playwright install chromium
pnpm run test:browser
```

`pnpm test:backend` 运行 Go 单元测试与 `tests/backend.integration.mjs`：后者会启动真实
Go 控制面与 Node worker，验证厂商密钥加密跨重启保留、旧 `config.json` 迁移、共享口令
与用户名密码登录、viewer/editor 权限、CSRF、操作审计、最后一个管理员保护、worker
直连拒绝，以及磁盘上不出现明文密钥。`pnpm test` 仍只运行不依赖 Go 的 Node 回归测试。

浏览器测试也支持 `PLAYWRIGHT_EXECUTABLE_PATH` 指向本机兼容 Chromium。测试使用隔离临时数据目录和虚拟供应商，不读取真实 Key、不调用付费模型。渲染测试会实际调用 FFmpeg 生成短素材并验证成片。浏览器冒烟验证桌面/移动布局、上传、剪辑、字幕、导出、保存恢复、分镜画布（新建、检查器、镜头语言 prompt、预演、CSV、坐标持久化与移动端不溢出）、标签页冲突及丢失响应后的幂等提交。

多厂商适配的接口映射与取舍见 `docs/plans/2026-12-17-multi-provider.md`。
自定义模型（能力声明、覆盖、合并）与蚂蚁数科 MaaS 接入的接口映射与取舍见 `docs/plans/2026-12-19-custom-models.md`。
go-admin 控制面、加密配置、RBAC 与迁移方案见
`docs/plans/2026-12-20-go-admin-backend-design.md`，后端模块说明见
`backend/README.md`。

原可行性报告的 `verify-findings.mjs` 是**旧代码缺陷基线复现工具**，修复后不作为验收测试使用。

## 主要代码

```text
backend/main.go           go-admin 控制面入口：密钥、迁移、优雅退出
backend/auth.go           JWT、bcrypt、Casbin RBAC、登录限流、审计
backend/admin.go          /api/v1 用户/角色/日志管理接口
backend/config_store.go   AES-256-GCM 配置、旧 config.json 迁移与备份
backend/server.go         安全头、Host/Origin 校验、反代、静态页面
backend/worker.go         Node worker 启动、token 注入与环境隔离
scripts/backend.mjs       pnpm start / build:backend / test:backend
server.js                 Node 媒体引擎入口；worker 模式由 Go 启动
server/database.js        SQLite、迁移、实体版本、历史与备份
server/jobs.js            后台任务、批次、恢复、预算约束
server/providers.js       模型能力、请求校验、供应商适配
server/network.js         固定 DNS 解析的下载、重定向检查、访问边界
server/media.js           上传/下载、媒体探测、素材入库与重新发布
server/render.js          时间线、FFmpeg 渲染与 Azure 语音
server/subtitles.js       中文字幕透明图层渲染
server/platform.js        制作工作台 API
server/lock.js            单进程工作区锁
public/store.js           增量同步、草稿与冲突反馈
public/background.js      前端提交幂等与后台等待
public/production.js      素材、任务、配音、基础剪辑、工程管理
public/board.js           分镜画布：卡片、场次、顺序箭头、检查器、预演、导出
public/{app,images,characters,storyboard,videos}.js
                          原有视图，已接入后台与持久化
```

画布与镜头语言的设计取舍、市面平台对比见 `docs/plans/2026-12-16-canvas-and-production-parity.md`。详细实施范围、验收和后续缺口见 `doc/reports/2026-12-01-implementation/实施与验收说明.md`；原技术可行性报告保留在 `doc/reports/2026-12-01-cine-studio-feasibility/`。
