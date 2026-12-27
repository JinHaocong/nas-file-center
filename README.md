# NAS File Center

面向自托管 NAS 的中文 Web 文件工具。可以从一个目录开始整理照片和视频，跨目录查找重复文件，或把反复执行的归档流程保存成工作流。扫描和媒体整理在后台运行，关闭页面后可以回到任务中心查看结果。

<a href="https://jinhaocong.github.io/nas-file-center/"><img src="README.assets/demo-button.svg" alt="在线体验" width="104" height="37" align="absmiddle"></a>&nbsp;&nbsp; 免登录 · 可点击操作 · 使用示例文件

**版本镜像 `kerwinjhc/nas-file-center:3.0.0`** · `linux/amd64`

[Docker Hub](https://hub.docker.com/r/kerwinjhc/nas-file-center/tags) · [镜像构建](https://github.com/JinHaocong/nas-file-center/actions/workflows/dockerhub-publish.yml) · [发布验证](https://github.com/JinHaocong/nas-file-center/actions/workflows/release-validation.yml)

[界面预览](#界面预览) · [功能一览](#功能一览) · [快速开始](#快速开始) · [常用操作](#常用操作) · [本地开发](#本地开发)

## 界面预览

3.0.0「纸船」将文件浏览、选片和任务核对放到同一套桌面与手机界面中。下方截图来自 3.0.0 演示构建，使用内置示例文件。

### 文件空间

桌面端将目录导航、文件列表和详情铺在同一个窗口里。路径、目录搜索、刷新、视图切换和缩略图开关集中在顶部。列表按目录与文件分组，类型、大小和修改时间逐列对齐。选中目录后，可在右侧看封面、复制路径或发起整理预览。

![文件空间浅色桌面实拍，展示顶部工具栏、分组文件列表及右侧目录详情](README.assets/file-space.webp)

<details>
<summary>查看深色、网格、缩略图关闭和手机界面</summary>

#### 深色列表

![深色文件空间，展示当前目录、选中行和固定在右下角的预览整理入口](README.assets/file-space-dark.webp)

#### 网格和关闭缩略图后的列表

网格适合快速识别素材。关闭缩略图后，列表用类型图标标记目录和文件。

![文件空间网格视图，以封面区分摄影素材目录](README.assets/file-space-grid.webp)

![关闭缩略图后的文件空间，目录和文件使用类型图标](README.assets/file-space-thumbnails-off.webp)

#### 手机文件列表和详情

<p>
  <img src="README.assets/file-space-mobile.webp" alt="手机文件空间的目录导航、文件列表与底部工具栏" width="310">
  <img src="README.assets/file-space-mobile-detail.webp" alt="手机目录详情抽屉，展示封面、路径和预览整理入口" width="310">
</p>

</details>

### 搜索与选片

按 `⌘K` 或 `Ctrl+K` 搜索工具、目录和索引文件。手机从「更多」打开全局搜索。切换到「文件」后可按图片、视频和文档筛选，点选文件会定位到所在目录。

![全局搜索按文件类型筛选海岸素材](README.assets/file-search.webp)

<details>
<summary>查看多选、参考图与手机快览</summary>

桌面可框选并拖动工具栏换边停靠。手机沿复选框滑动即可连续挑选。快览可在本页的已选媒体与全部媒体间切换，固定参考图后，两张照片同步缩放。

![桌面选片与浮动操作栏](README.assets/multi-desktop.webp)

<p>
  <img src="README.assets/multi-mobile.webp" alt="手机选片和可拖动操作栏" width="310">
  <img src="README.assets/compare-mobile.webp" alt="手机固定参考图并对照主图" width="310">
</p>

</details>

### 智能媒体整理

按目录查看可整理项和冲突。选择一项即可核对原路径、目标路径和分桶结果。

![智能媒体整理预览，展示目录状态及选中目录整理前后的路径](README.assets/media-organizer.webp)

<details>
<summary>查看手机整理详情、工作流、任务中心和系统设置</summary>

### 手机整理详情

在手机上选中整理单元，可从详情抽屉查看路径变化和分桶结果。

<img src="README.assets/media-organizer-mobile.webp" alt="手机整理详情，显示源路径、目标路径及图片和视频桶" width="310">

### 工作流中心

从扫描范围、文件筛选到重命名与移动，逐步核对归档规则并保存修订。

![工作流中心，列出已保存的工作流、启用状态和版本号](README.assets/workflow.webp)

### 任务中心

查看 Worker 状态、实时进度和历史任务。桌面与移动端共用同一套操作入口。

![任务中心深色桌面界面](README.assets/tasks-dark.webp)

<p>
  <img src="README.assets/tasks-mobile.webp" alt="手机任务中心与底部导航" width="310">
  <img src="README.assets/logs-mobile.webp" alt="展开任务告警，核对源路径与目标路径" width="310">
</p>

### 系统设置

「场景与动效」可以跟随本地时间切换晨曦、白昼、黄昏与星夜，也可调整列表密度、动效强度和任务提醒。

![场景与动效设置，展示时段、动效和显示偏好](README.assets/settings-appearance.webp)

</details>

## 功能一览

| 功能 | 能做什么 |
| --- | --- |
| **文件空间与索引** | 浏览允许访问的目录，搜索当前目录，查看收藏与最近使用，并在列表和网格之间切换。文件索引页面可查看索引状态和更新进度。 |
| **智能媒体整理** | 递归预览整理单元，识别可归并的图片、视频与包装层，生成编号、分桶和路径映射。已整理目录、冲突和待确认项在预览中可见。 |
| **精确去重** | 通过 fclones 扫描重复组，支持多根目录与跨目录比较。可按目录优先级、时间或均衡保留策略生成计划。高级去重也可在受支持的文件系统上选择硬链接或 Reflink。 |
| **智能媒体去重** | 按画面和音频查找相似照片与视频，支持图片滑动和差异对比、视频同步播放、实况照片成对复核。 |
| **目录比较与文件巡检** | 双目录差异按文件夹汇总，可展开核对文件、执行单项 SHA256 校验或导出当前筛选的完整 CSV。文件名巡检可排查命名问题。 |
| **媒体与下载完整性** | 记录媒体探测和基线校验状态。通过 WebDAV 对比远端与 NAS 的相对路径和 SHA256，逐项定位缺失或内容差异。 |
| **批量重命名与目录整理方案** | 按正则、前后缀、补零或模板预览改名。可保存、克隆及导入导出整理方案，用于不同的目录统计和命名方式。 |
| **工作流与计划任务** | 组合扫描、筛选、改名、移动等步骤，保存修订并预览。计划任务支持索引更新、重复扫描、媒体校验和指定的工作流版本。 |
| **隔离区与压缩包恢复** | 检查隔离记录并恢复可恢复的文件。压缩包恢复可对支持的格式尝试提取，并区分已验证文件和未验证结果。 |
| **任务与安全设置** | 查看 Worker 心跳、任务状态、审计日志和会话。设置保留策略与资源限制，并切换浅色、深色及跟随系统主题。 |

### 智能媒体去重

管理员进入「查找与核对 → 智能媒体去重 → 新建扫描」，选择「目录内查重」或「新旧资源对比」。对比模式只检查待整理目录与已有库之间的重复项，保护已有库，并将未匹配的文件列为「新资源」。扫描只读，暂停后可继续。复扫会复用未变化文件的指纹和有效的逐对比对结果，点击「扫描详情」可查看复用量与跳过原因。

目录内查重会在同一组里列出直接匹配的版本。若 A 和 B、B 和 C 分别相似，仍须单独核对 A 和 C。只有与保留版本直接匹配的文件才可加入回收计划。相似项需要手动勾选，切换保留版本后重新核对。处理后仍可在本次扫描里继续复核剩余的匹配项。

只有完整 SHA-256 一致才标记为「完全重复」。图片可识别缩放、轻微裁切、旋转和镜像等变体。长视频最多抽取 120 帧，结合有效音频估计约 ±2 秒以内的时间偏移，播放取决于浏览器对源编码的支持。实况照片按同一目录中的配对标识绑定，标识缺失且疑似成对、配对不明确或无法解码的文件会跳过。

视频对比优先从扫描样本选择清晰且曝光合适的画面。点击播放或拖动进度条才请求视频，首帧就绪前保留封面。封面加载遇到临时错误会自动重试，仍失败时可点「重新加载封面」。切换分组、切换版本或退到后台时会停止两路加载。若 NAS 仅变更了文件状态时间，首次预览会重新校验文件内容，校验一致即可继续使用已有的扫描和复核记录。

逐组核对后加入计划，生成草稿并冻结校验，最后确认回收去向。每组至少保留一个版本。极空间不可用时可手动选择文件隔离区，或恢复授权后点「重新校验」，保留所有选择并重新确认。执行需要开启 `ALLOW_MUTATION`，不会永久删除文件。源码运行需安装项目 Python 依赖和 FFmpeg（含 ffprobe），建议同时安装 ExifTool。Dockerfile 已包含这些工具。

选择极空间回收站时，文件、文件夹和实况照片均按原路径提交，实况照片的两个路径放在同一次请求里。应用会在提交前核对文件，请避免同时替换同名文件。若请求超时或仅部分成功，先核对原目录和回收站，避免重复操作。

### 媒体整理的默认布局

同一整理单元内，图片每桶最多 **200 张**，视频每桶最多 **50 个**。图片、视频混合时分别归入 `P`、`V` 桶，每个桶独立从 `001` 编号。符合条件的小型单类单元可直接在当前层编号。

例如，5 个文件在同一个作品目录时，混合整理的预览可以是：

```text
海岸线随拍/
├── P [3 12MiB]/
│   ├── 001.jpg
│   ├── 002.jpg
│   └── 003.jpg
└── V [2 96MiB]/
    ├── 001.mp4
    └── 002.mp4
```

桶名中的数量和大小取自实际文件。整理器会根据目录结构识别可去掉的包装层，并保留识别出的独立作品、分册或版本边界。目标重名和归属无法确认的情况可在预览中检查。

桌面支持浅色、深色和跟随系统主题。文件空间在打开存储根目录时按需加载白色机身的 3D 预览，鼠标在整张卡片内移动时可转动机身。触屏、启用减少动态效果或 WebGL 不可用时显示同一机身的静态渲染。

## 快速开始

### 1. 准备配置

准备一个允许应用管理的数据目录和一个独立的配置目录。下面以 Docker Compose 为例。

```bash
git clone https://github.com/JinHaocong/nas-file-center.git
cd nas-file-center
cp config.example.env .env
```

编辑 `.env`，把宿主机路径换成自己的路径，并设置首次登录使用的独立密码。可以先用一份小型演示目录体验只读预览。

| 配置项 | 用途 |
| --- | --- |
| `HOST_DATA_DIR` | 要管理的宿主机目录，容器内显示为 `/data`。 |
| `HOST_CONFIG_DIR` | SQLite 数据库、报告和迁移备份的持久化位置，挂载为 `/config`。API 与 Worker 共享此目录。 |
| `INITIAL_ADMIN_USERNAME`、`INITIAL_ADMIN_PASSWORD` | 首次初始化管理员。数据库已有用户后，重部署不会用环境变量覆盖账号密码。 |
| `DATA_MODE`、`ALLOW_MUTATION`、`ALLOW_DELETE` | 示例默认以 `ro`、`false`、`false` 启动。文件实际变更还需要相应的读写挂载和服务端权限。 |
| `ALLOWED_ROOTS` | 容器内允许访问的目录。可把范围缩小到需要管理的共享目录。 |
| `QUARANTINE_ROOT`、`PROTECT_LAST_FILE` | 隔离区位置和最后一份文件的保护策略。 |
| `SESSION_COOKIE_SECURE` | HTTPS 部署使用 `SESSION_COOKIE_SECURE=true`。仅在本地 HTTP 测试时设为 `false`，否则浏览器可能不会发送登录 Cookie。 |

### 2. 启动 API 和 Worker

使用仓库自带的 Compose 在本机构建。

```bash
docker compose up -d --build
docker compose ps
```

也可以使用已发布的镜像。新建本地 `compose.image.yaml`，为两个服务指定相同版本。

```yaml
services:
  api:
    image: kerwinjhc/nas-file-center:3.0.0
    platform: linux/amd64
  worker:
    image: kerwinjhc/nas-file-center:3.0.0
    platform: linux/amd64
```

```bash
docker compose -f compose.yaml -f compose.image.yaml up -d --no-build --pull always
```

默认 Web 端口为 `8080`，可用 `WEB_PORT` 调整。打开 `http://localhost:8080` 登录。容器的 HTTP 探活路径为 `/health`，页面上的 Worker 状态则反映后台进程能否处理任务。

### 3. 在 NAS 或 Komodo 上升级

1. 保留原 `/config` 挂载。数据库增量迁移在需要变更结构之前写入 `/config/backups/`。
2. 把 API 和 Worker 的镜像标签同时更新为目标版本，拉取镜像并重新部署。
3. 登录确认页面版本和 Worker 在线状态。整理规则更新后，从目标目录生成一份新预览。

在 Komodo 中配置 API 和 Worker 两个服务，共用 `/config` 和 `/data` 挂载。API 使用镜像默认启动命令，Worker 的启动命令为 `python -m app.worker`。以 Zoraxy 为例，可将反向代理和 API 接入同一外部 Docker 网络（例如 `nginx_network`），将自己的 HTTPS 域名（示例 `https://files.example.com`）转发到 `nas-file-center-api:8080`。Worker 无需对外暴露端口。

## 常用操作

### 浏览文件空间

在「选择目录 → 粘贴路径」可以粘贴容器绝对路径，或相对允许根目录的路径。在 API 服务环境变量中设置 `DIRECTORY_MOUNT_ALIASES='{"SATA":"/data"}'` 后，也可以输入 NAS 上显示的 `SATA/Else/2611`。如有多个挂载，可在同一 JSON 对象中继续添加实际挂载名称和路径。选择器只列出当前允许范围内确实存在的目录；有多个匹配时可先选位置，点「定位」浏览内容，再确认使用。

| 想做什么 | 怎么操作 |
| --- | --- |
| **进入目录** | 从左侧「位置」或顶部路径进入指定目录。桌面单击选中，双击目录或选中后按 Enter 进入。手机点目录直接进入。 |
| **返回刚才的目录** | 点击「返回上一级」或使用浏览器后退。文件清单恢复原先的筛选、分页和滚动位置，并定位刚打开过的目录。 |
| **批量处理所选文件** | 点「多选」勾选文件，浮动工具栏显示数量和总大小。可全选本页、按 Shift 连选或跨页累加，再复制路径或进入「批量重命名」核对预览。 |
| **边看图边挑选** | 在快览中按 `M` 或点「选中此项」。缩略图上的勾标记已选文件，关闭快览后可直接在浮动工具栏批量操作。 |
| **核对已选文件** | 点浮动工具栏中的已选数量，查看跨页勾选的文件。移出一项后，可点清单底部的「撤销」将它放回原位。 |
| **找当前目录里的文件** | 在顶部输入关键词，按 Enter 或点击「搜索」。可通过清除按钮返回完整列表。 |
| **目录刷新失败** | 页面保留上次读取的文件、当前详情和已有勾选。点击列表上方的「重试」，刷新成功后可继续批量操作。 |
| **核对文件或目录** | 在详情栏点「复制路径」可复制容器路径，展开旁边的箭头可选已配置的 NAS 路径格式。手机可从工具栏或文件打开详情。 |
| **看封面或切换密度** | 在顶部切换列表与网格，或直接用图片图标开关缩略图。 |
| **跨目录找文件** | 按 `Ctrl+K` / `⌘K` 可同时搜索工具、收藏、最近访问和已索引的目录及文件。找不到时先确认允许访问范围，再到「文件索引」更新对应目录。 |

### 整理一个目录

1. 在文件空间选中目录，点击右侧「预览整理」，进入整理页后点击「预览」。也可以直接打开「智能媒体整理」，在目录选择器中选定目录后自动开始预览。
2. 按「待整理」「已整理」「冲突」等状态筛选。点目标桶可核对分桶依据和各来源的数量；旧报告显示其中可核对的数量。
3. 完成核对后，在允许执行的部署中点击预览底部的「确认整理全部」。清单较长时，可在清单内滚动，底部操作栏仍然可见。系统按当前预览中的可执行单元处理。
4. 在结果页或任务中心查看成功、跳过、冲突和失败。图片对照窗口顶部可切换上一处和下一处冲突。两张图片均已载入时，可按住对照按钮在同一缩放位置查看另一张图，松开即返回。遇到文件或目录被改动时，重新扫描对应范围。

启用正式整理需要数据目录允许写入，并按执行入口开启 `ALLOW_MUTATION` 与 `ALLOW_DELETE`。只读部署也可以生成预览。

### 从云端复制到 NAS

在主导航打开「云端文件」，选择 OpenList、rclone 或 PikPak，选中文件或目录后点「复制到 NAS」。在确认弹窗核对最终路径，可展开所选目录查看源文件。例如，选中 `海岸素材/` 并将目的地设为 `/data/Download`，文件会进入 `/data/Download/海岸素材/`。

启用 [PikPak 官方 CLI](docs/webdav-download-verification.md#pikpak-只读授权) 后，管理员可在「云端文件 → PikPak」扫码或在手机上复制短码，前往官网授权读取文件。确认后会自动显示目录。连接和传输记录与已有的 rclone 远程存储相互独立。

PikPak 默认同时运行 2 个任务，共享 4 个文件下载名额，每个文件最多 2 条连接。只有一个任务时也可以同时下载 4 个文件。可在「系统设置 → PikPak 下载」调整并发和自动调节策略。传输面板支持查看排队顺序、文件分配、下载速度和限流恢复进度。

复制回执随任务状态更新，可直接打开已确认的目标目录或失败明细。展开复制中的任务，可以查看最近 30 秒的总速度曲线和逐文件进度。图底灰条表示该时段缺少采样，估算速度带有标记。可以取消传输、删除已结束的记录，或打开对应服务的任务页。[部署配置](docs/webdav-download-verification.md#云端文件)

### 整理时回收下载附带文件

为 API 和 Worker 配置极空间官方 CLI、授权 profile 和目录映射后，智能媒体整理会在所选范围内单列待回收文件。适用于 Luolcy 和非 Luolcy 目录。 [配置示例](config.example.env)

管理员可在「系统设置 → 安全状态 → 极空间授权」绑定或重新授权。打开极空间授权页，选定设备并授权，再把一次性授权码填回设置页。使用网页授权时，API 与 Worker 需要挂载同一份只读 CLI 和私有授权卷。回收使用部署中配置的目录映射，极空间路径应对应容器的 `DATA_MOUNT`。

- 所选目录内，以 `.txt` 或 `.url` 结尾的普通文件都会列入回收预览，扩展名匹配不区分大小写。
- 在预览中查看文件名和回收原因，点「确认整理与回收」后由 Worker 送入极空间系统回收站。

### 扫描重复并生成去重计划

1. 从「精确去重」选择扫描目录，等待 fclones 生成重复组。
2. 查看候选文件、保留策略和预计可释放空间，按需修改待处理项。
3. 生成执行计划，依次完成冻结和校验。计划校验会重新核对实际文件，适用的去重操作会核验完整内容哈希。
4. 执行后查看审计记录与隔离区。支持恢复的隔离记录可以从隔离区操作。

### 调整缩略图和主题

- 在文件空间的工具栏使用缩略图开关，也可在「系统设置 → 场景与动效」里切换「显示媒体缩略图」。偏好记在当前浏览器，适用于使用媒体缩略图的页面。
- 在顶部主题菜单切换浅色、深色或跟随系统。手机上的主题选项位于底部「更多」菜单。

### 查看后台任务和报告

- 从「任务中心」进入「实时日志」。回看时新日志会累积计数，点击「回到最新」继续跟随。可以加载更早的记录，或从告警中复制脱敏详情。分享前请检查其中的文件名和路径。
- 任务动态优先显示需要处理的结果。在文件空间收起卡片后，点击胶囊可再次展开。「系统设置 → 场景与动效 → 任务提醒」可以切换全部、仅需处理或静音。
- 在「任务中心」查看智能整理报告盘点。删除任务时，满足安全条件的报告可由 Worker 回收。失败或中断任务的恢复资料会保留。
- 管理员清理智能媒体去重任务时，整次扫描的关联任务、分组、复核选择、计划和日志会一起清理，默认保留指纹、比对缓存和忽略记录。可单独勾选「清理扫描缓存」或「清理忽略记录」。批量选择全部终态时，勾选的清理范围还包括以前保留且已无扫描引用的数据。其他扫描仍引用的数据、执行中或等待核对的任务、回收站与隔离区文件、恢复凭据和审计记录会保留。
- 遇到任务长时间停在运行中时，检查 Worker 心跳、任务日志以及 SQLite 锁等待。[Worker 与 NAS 排障](docs/worker-restart-diagnosis.md)

### 维护数据库

管理员可以在 **设置 → 保留策略 → 数据库维护** 查看主库、WAL、空闲页和可归档记录数，也可以手动归档一批。归档写入配置目录下的 `history-archives/`，以带校验的 gzip 文件保存。备份时请同时保留这个目录。已归档的智能整理结果仍可分页查看。隔离区清除流水只有在对应的恢复证据已保存到独立存储并通过完整性条件时，才会移出主流水表。

首次归档前请保留一份数据库备份。需要回滚应用镜像时，使用与旧版匹配的归档前数据库备份。

删除任务时会一并清理普通日志和仅属于该任务的操作流水。仍被计划、撤销或恢复引用的流水会保留，依赖消失后再清理。智能整理的普通日志由 Worker 在报告收尾后分批永久清理，保留任务结果摘要和恢复证据。

Worker 空闲时，在主库可回收空闲页达到 8 MiB 后分批将空间还给磁盘。旧库首次达到阈值时会切换到增量回收模式。WAL 重置时最多保留 64 MiB，运行中的大事务可能暂时超过该值。

手动归档仍可按保留期使用。整理明细和操作流水的默认归档保留期分别为 30 天和 90 天，可用 `TASK_EVENT_RETENTION_DAYS` 和 `OPERATION_JOURNAL_RETENTION_DAYS` 配置。在 API 和 Worker 使用相同的保留期。在两者设置 `HISTORY_ARCHIVE_AUTO_ENABLED=true` 可额外开启操作流水的定期归档。

如需立即回收空间，可在 Compose 目录停止服务后执行离线压缩。命令会取得 SQLite 独占锁，校验临时备份，压缩主库并截断 WAL。完整性校验成功时自动删除本次临时备份，校验失败时保留回退文件。

```bash
docker compose stop worker api
docker compose run --rm --no-deps --entrypoint python api -m app.maintenance compact --apply
docker compose up -d api worker
```

在 Komodo 中使用栈内实际服务名。将最后一条启动命令用于恢复服务，即使压缩命令报错。压缩前后占用会写到命令输出。临时空间不足时，可用 `--backup-dir` 将备份写到容器内挂载的另一块盘。临时维护容器应使用与部署相同的镜像和配置卷。

## 架构与安全

```text
浏览器（React + TypeScript）
             │
        FastAPI 服务 ── SQLite 任务、计划与审计
             │                     │
        文件访问白名单         后台 Worker
                                   │
                    fclones 扫描 · ffprobe 探测 · 文件执行
```

- **扫描与执行分离。** fclones 负责发现重复，文件处置由应用的计划和 Worker 执行。
- **确认范围可追溯。** 写入计划和媒体整理使用冻结清单及文件身份校验。执行时检测路径越界、目标占用和源数据变化。
- **带边界的恢复。** 隔离、文件执行和后台任务分别记录恢复所需的信息。文件系统能力不足或校验冲突时，保留相关记录供核对。
- **配置由部署端控制。** `/data` 挂载选项、允许根目录和变更权限由宿主机配置。Web 界面可查看安全状态，并管理会话和审计保留策略。

## 本地开发

开发环境使用 **Python 3.12+**、**Node.js 22** 和 npm。需要实际运行重复扫描或媒体探测时，本机还应提供 `fclones` 和 `ffmpeg` / `ffprobe`。Docker 镜像已包含这些工具。

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[test]'

mkdir -p config sample-data
export CONFIG_DIR="$PWD/config"
export DATA_MOUNT="$PWD/sample-data"
export ALLOWED_ROOTS="$DATA_MOUNT"
export QUARANTINE_ROOT="$DATA_MOUNT/.nas-file-center-trash"
export SESSION_COOKIE_SECURE=false
# 首次运行时，在当前 shell 另外设置 INITIAL_ADMIN_USERNAME 和 INITIAL_ADMIN_PASSWORD。
uvicorn app.main:app --host 127.0.0.1 --port 8080
```

在另一个终端使用相同的虚拟环境与环境变量运行 `python -m app.worker`。然后启动 Vite，在 `http://localhost:3000` 打开界面。Vite 会把 API 请求转发到本机的 FastAPI 服务。

```bash
cd frontend
npm ci
npm run dev
```

开发验证命令如下。后端测试使用独立配置和测试数据目录。

```bash
test_root=$(mktemp -d)
mkdir -p "$test_root/config" "$test_root/data"
CONFIG_DIR="$test_root/config" DATA_MOUNT="$test_root/data" \
  ALLOWED_ROOTS="$test_root/data" QUARANTINE_ROOT="$test_root/data/.trash" \
  python -m pytest

cd frontend
npm test
npm run typecheck
npm run build
```

## 进一步阅读

- [媒体整理报告、安全检查与恢复](docs/media-package-report-safety.md)
- [ZOS / FUSE 挂载兼容与能力验证](docs/media-package-zfuse-compat.md)
- [双目录差异](docs/directory-diff-v1.md) · [文件名巡检](docs/filename-quality-audit-v3.md)
- [OpenList / WebDAV 下载完整性校验](docs/webdav-download-verification.md)
- [压缩包恢复的支持格式、配置与限制](docs/archive-recovery.md)
- [第三方组件及许可声明](THIRD_PARTY_NOTICES.md)
