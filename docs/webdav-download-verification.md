# 下载清单核对：可配置 AList / OpenList 来源

## 云端文件

在主导航打开「云端文件」。选择 OpenList、rclone 或 PikPak，勾选同一目录内的文件和子文件夹，再选择 NAS 存放位置。rclone 和 PikPak 会复用同名目录，只复制缺失文件，已有同名文件保留原样。文件与目录类型冲突时会给出提示。OpenList 使用原有的同名冲突提示。

传输列表直接读取两个服务的原生任务。OpenList 复制文件夹时，原生子任务会随文件枚举逐项出现。rclone 通过原生传输统计提供单文件速度，近期记录受 rclone 服务实例和统计保留范围限制。OpenList 单文件速度由页面根据相邻两次进度更新估算，任务历史受 OpenList 的复制任务持久化设置控制。取消和记录清除调用对应服务。删除传输记录会保留文件。

### PikPak 只读授权

1. 使用包含 [PikPak 官方 CLI](https://mypikpak.com/en-US/cli) 的新镜像。为 **API** 设置 `PIKPAK_CLI_BINARY=/usr/local/bin/pikpak` 和 `CLOUD_COPY_LOCAL_ROOT=/data/Download`。确认存放目录已存在，属于允许的根目录。持久化独立的 `/config`，避免把它放在浏览或下载目录下。复制还需 `ALLOW_MUTATION=true` 和数据卷写权限。
2. 在 Komodo 中，若使用 `PIKPAK_PROXY=socks5://warp:1080`，请让 API 与 WARP 加入同一个 Docker 网络，并确认代理服务名。直连时留空。仅 PikPak CLI 使用此设置。普通 Compose 通过 `.env` 配置。未设置 CLI 路径时保留原来的两个云端来源。
3. 管理员打开「云端文件 → PikPak → 开始授权」。在手机上点「复制短码并打开授权页」，或用手机扫描电脑上的二维码。在 `https://mypikpak.com/drive/activate` 登录并输入完整短码。核对设备为 NAS File Center，权限为读取文件（`files:read`）。无需把账号密码或个人访问令牌交给 NAS File Center。不要转发短码。
4. 回到文件页等待自动确认。短码以页面倒计时为准，过期后重新获取。若官网停在 Please wait，使用系统浏览器并检查手机网络。若 NAS 无法连接授权服务，先检查代理。授权后可点「已连接」核对代理、权限和存放位置。
5. 此连接由同一部署的管理员共用。登录状态保存在 `/config/pikpak` 的私有目录中，备份时应保护该目录。等传输完成或取消后可断开本机连接。需要撤销服务端权限时，请在 PikPak「账号与安全 → 已连接的应用」中移除相应设备。

### PikPak 并发下载

管理员可以在「云端文件 → PikPak → 传输任务 → 下载设置」或「系统设置 → PikPak 下载」修改上限。设置仅影响 PikPak，保存在应用数据库中。修改后，已开始的文件继续下载，新上限用于下一次分配。只有一个任务时也可以使用全部文件名额。

| 项目 | 默认值 | 范围 | 作用 |
| --- | --- | --- | --- |
| 同时下载的任务 | 2 | 1–8 | 按提交顺序开始，空位自动递补。 |
| 同时下载的文件 | 4 | 1–16 | 所有 PikPak 任务共享。可用文件名额少于任务上限时，同时下载的任务也会减少。 |
| 单个文件的连接数 | 2 | 1–8 | 每次启动文件下载时传给 CLI。小文件可能只使用一条连接。 |

连续两次下载超时或收到一次明确限流时，默认将文件并发上限临时降到设定值的一半，向下取整，至少保留 1 个。已开始的下载继续运行。明确限流时暂停启动新文件 15 秒，单次超时不会触发全局等待。等多出的下载自然结束，再按新上限补位。网络稳定后每隔 60 秒恢复 1 个名额，直到恢复原设置。关闭自动调节可保持手动上限。默认最多 8 条文件下载连接，实际速度受网络、文件大小和服务配额影响。

单个文件因网络异常、超时、源文件缺失或下载不完整而失败时，剩余文件按当前并发上限继续下载。首轮全部结束后，自动重试这些失败文件一次。仍有失败项时任务会保留明细，可选择「重试未完成项」。取消复制会同时取消待重试项。授权失效、配额耗尽或 NAS 存储异常时，当前任务停止启动新文件。

PikPak 的任务记录保存在应用数据库中，API 内的专用执行器不占用文件扫描 Worker。传输速度根据暂存文件写入量估算。下载完整且大小一致才发布到目标路径。多文件可乱序完成。遇到错误后可在同一授权下重试未完成项。已保存的文件保留，重试使用原来的文件 ID。若枚举目录时失败，将从选中的目录重新获取清单。服务被强制终止时，正在执行的任务在重启后显示失败，可能留下 `.nfc-pikpak-` 开头的私有暂存目录。删除记录只清除任务信息。

### 部署配置

1. 为 API 配置一个已有的 NAS 存放根目录并开启 `ALLOW_MUTATION`。两种接入都应映射到同一份 NAS 目录。
2. 接入 OpenList 时，在 OpenList 中将存放根目录登记为 **本地存储**，例如 `/NAS-Download`。选一个已配置的 OpenList 来源账号，允许读取云端来源、复制和写入目标存储。挂载路径以该账号能浏览到的 OpenList 路径为准。
3. 接入 rclone 时，填写已有 RC 地址和账号，给 API 挂载私有密码文件，并设置 NAS 存放根在 rclone 容器中的路径。可通过远程存储白名单限制可浏览的云端来源。两个服务可以独立配置。

| 变量 | 用途 |
| --- | --- |
| `CLOUD_COPY_LOCAL_ROOT` | NAS File Center 容器内已存在的可写导入根，例如 `/data/Download`。 |
| `PIKPAK_CLI_BINARY` | 官方 CLI 可执行文件路径。留空关闭 PikPak 来源。 |
| `PIKPAK_PROXY` | 可选的代理，例如 `socks5://warp:1080`。 |
| `PIKPAK_PARALLEL` | 首次保存设置前的单文件连接数，默认 2。保存后以系统设置为准。 |
| `CLOUD_COPY_RCLONE_LOCAL_ROOT` | 同一个导入根在 rclone 容器里的路径。 |
| `CLOUD_COPY_RCLONE_URL`、`CLOUD_COPY_RCLONE_USERNAME` | 内网 RC 地址与服务用户名。 |
| `CLOUD_COPY_RCLONE_PASSWORD_FILE` | API 中私有密码文件的绝对路径。 |
| `CLOUD_FILES_RCLONE_REMOTES` | 可选，逗号分隔的 rclone 远程存储名称。 |
| `CLOUD_FILES_OPENLIST_SOURCE_ID` | 已启用的 OpenList 来源 ID，默认沿用 `CLOUD_COPY_SOURCE_ID`。 |
| `CLOUD_FILES_OPENLIST_NAS_PATH` | 同一份 NAS 存放根在 OpenList 中的本地存储路径。 |
| `CLOUD_FILES_OPENLIST_WEB_URL`、`CLOUD_FILES_RCLONE_WEB_URL` | 可选，浏览器能访问的原服务地址。 |

旧版 `CLOUD_COPY_RCLONE_REMOTE` 对应 2.0.5 的 WebDAV 复制接口。新版的 OpenList 复制直接调用 OpenList，rclone 使用自己的既有远程存储。

需要检查复制后的内容时，可使用下方的下载完整性校验。

## 推荐使用：快速核对（默认）

进入「文件工具 → 下载校验来源 → 新增来源」，填写你自己的来源名称、AList / OpenList 类型、内网服务地址，以及可选的**只读**服务账号。来源可以新增、修改、停用，地址**不在代码中写死**。

对用户提供的 Docker Stack，两个示例配置为：

| 来源 | 地址（同一 nginx_network 的容器之间） |
| --- | --- |
| AList | `http://alist:5244` |
| OpenList | `http://openlist:5244` |

这些只是示例，不会自动创建，也不是程序内硬编码的默认值。OpenList 对外的 5245 映射不影响容器间的 5244 通信。容器在同一网络，并不自动免除 AList / OpenList 服务的访问控制。如果挂载目录不是游客可读，使用对应服务的只读账号登录；PikPak 密码仍然只在 AList/OpenList 原有挂载设置中配置。

NAS File Center 通过来源的 `POST /api/auth/login`（需要服务账号时）取得临时 token，并用 `POST /api/fs/list` 递归枚举目录。界面提供「浏览」可逐层选择来源文件夹，再用现有 NAS DirectoryPicker 选择本地下载文件夹。

「快速核对」比较每个相对目录路径、文件名、对象类型、文件大小及空目录，不读取云端文件内容，**不计算 SHA256**，不写入或删除源文件。结果 `METADATA_IDENTICAL` 只表示两边的可见清单匹配，**不能证明相同大小文件的内容未损坏**；`DIFFERENT` 为已确认缺失、多余、大小或类型不一致；`INCOMPLETE` 为权限、网络、分页或枚举不完整；`STALE` 为枚举期间检测到变化。校验完成前不展示成功。

来源管理需要管理员登录。来源配置保留在 NAS File Center 的 SQLite 数据库中；密码不保存在数据库或任务状态中，而是作为 0600 权限的独立文件位于 `/config/download-verification-secrets`（目录 0700），只通过服务端使用，API 不返回密码。API/Worker 已共用 `/config` 挂载的 Compose 通常不需要新增 secret mount 或 WebDAV 环境变量。**创建来源的账号应在 AList/OpenList 中限制为只读权限。**

当前地址校验支持 HTTPS origin，以及单段 Docker DNS 名称（如 `http://alist:5244`）或 RFC1918 内网 IP（如 `http://192.168.1.12:5244`）；普通公网地址不允许明文 HTTP。登录和列举请求不继承代理，拒绝重定向、限制 JSON 响应长度、拒绝路径逃逸、重复条目和不完整分页。应将 NAS File Center 放在可信 Docker 网络内，避免将来源管理授权给非管理员。

## 可选：严格 SHA256

切换「严格 SHA256」时，针对所选来源使用其 `/dav/` WebDAV，完整读取远端和 NAS 文件内容并计算 SHA256；要求此来源具有可用于 WebDAV 的只读账号和密码。由于 AList/OpenList 的网盘驱动有时返回外部 HTTP 重定向、转码或非完整流，WebDAV 客户端仍按既有安全模型拒绝这些响应，不会将它们当成校验成功。严格结果为 `VERIFIED_IDENTICAL`，和快速的 `METADATA_IDENTICAL` 明确区分。

既有旧版通过环境变量配置的单一 WebDAV 任务、历史记录及任务结果保留兼容。已有记录未变更为快速校验，也不会重新计算旧结果。

## NAS 运行与验证

将包含本变更的新镜像部署在 API 与 Worker 上，两者必须共用 `/config` 和同一 Docker 网络，且版本一致。在来源管理界面选择「新增来源」；先浏览一个小型、只读测试目录，再进行快速核对。校验 AList/OpenList 文件列表 API 实际权限及完整分页、只读服务账号、链接不重定向。生产文件不作为测试 fixture。

本变更保留用户现有隔离区挂载、Plan/Quarantine/Worker 语义，不要求打开写权限，也不修改现有 Komodo 配置。GitHub CI 不能替代真实极空间 NAS + AList/OpenList 集成验收；未完成实机验收前不应将新功能标记为已在 NAS 验证通过。

---

## 历史严格模式部署说明（兼容保留）

# OpenList WebDAV → NAS 严格 SHA256 下载完整性校验

此功能是独立只读任务，**不下载第二份文件，不对 PikPak 或 NAS 进行写入/删除/隔离操作**，也不改变现有双目录差异页面的 10,000 项 / 单对文件 256 MiB 限制。

## 使用

1. 由运维管理员在 OpenList 创建**只读 WebDAV 账号**，授予目标 PikPak 目录的只读访问，不授予文件上传/移动/删除权限。
2. 配置 OpenList 的 WebDAV `/dav/` 端点，**确保 GET 经 OpenList 返回 PikPak 文件原始字节**，不能是播放器转码流或指向不受控 CDN 的 HTTP 30x 跳转。程序默认拒绝跳转；不接受压缩表示、HTTP 206 部分内容。
3. 将 WebDAV 密码放在**仅 Worker 可读取**的只读受保护 secret 文件（例如单独只读 bind mount）。不要把密码明文写入 GitHub、环境变量值或 CI 日志。
4. API/Worker 设置以下一致的变量后重新部署（安全默认不启用本功能）：

```yaml
environment:
  - DOWNLOAD_VERIFY_WEBDAV_BASE_URL=https://your-openlist.example/dav/
  - DOWNLOAD_VERIFY_WEBDAV_USER=verification-readonly
  - DOWNLOAD_VERIFY_WEBDAV_PASSWORD_FILE=/run/secrets/nfc-webdav-password
# 仅为 Worker 容器添加只读 secret mount，
# 例如 /secure/nfc-webdav-password:/run/secrets/nfc-webdav-password:ro
```

若 OpenList 只能通过可信 Docker 内网 HTTP 访问，需额外显式设置
`DOWNLOAD_VERIFY_ALLOW_HTTP=true`；仅在已限定的内部服务网络上允许，公网必须用有效 TLS。固定的 WebDAV origin 来自管理员部署配置，用户发起校验时**不得提供任意 URL**。API 仅验证配置字段存在，不读取密码文件；Worker 运行任务时读取并验证 secret。运行时不继承 HTTP_PROXY/HTTPS_PROXY，也不会将 Basic 凭据随重定向泄漏给其它 host。

5. 登录管理员，打开“文件工具 → 下载完整性校验”，输入相对于已配置 `/dav/` 的远端目录，选择 NAS 的已下载本地根目录，点击“开始只读 SHA256 校验”。两边根目录以下的文件和目录相对路径必须完全相同。

## 结果

- `VERIFIED_IDENTICAL`：两次远端目录枚举、两次本地清单相符，所有对应普通文件完整读取并计算 SHA256 一致，目录和空目录也匹配。
- `DIFFERENT`：缺失/多余文件或目录、类型/大小不一致或 SHA256 不同。不会自动修复。
- `INCOMPLETE`：远端无法访问、读取中断、限额、网络错误、目录中存在不可核验的本地 symlink/特殊对象或任务未成功终结。
- `STALE`：校验过程中远端清单或 NAS 身份发生可检测的变化，需要重新校验。
- `WorkJob.completed` 只是执行状态；业务结论独立。任务被取消/暂停/失败，绝不能算全部一致。

V1 对单个文件进行两次完整读取：一次远端 WebDAV GET、一次本地读取；不对原始数据写临时副本。大型文件使用分块 SHA256，单个校验任务最高 200,000 条目，超限以 INCOMPLETE 终止，不可静默截断。流式任务支持暂停/取消，但暂停后重新从该文件开始读取，不对未校验完成的字节做断点哈希延续。已有运行记录和逐项结果可以在 UI 中分页查询。

## 安全和保证范围

- 本功能校验的是经 WebDAV 读到的字节，无法证明远端 PikPak 服务器底层存储未作修改或 OpenList 未返回替代表示。WebDAV 没有全局原子快照，双遍枚举只能发现**可观测的变化**；远端可能在两次枚举之间发生 ABA 而无法可靠检测。
- 连接从已批准的固定端点发出，显式禁用重定向及代理，单项 URL 由安全相对路径组成；不支持用户输入任意 host、URL 或远端上传命令。部署端仍应使用出站网络 ACL 约束目标 OpenList IP，保护 DNS 解析及内部管理网络。
- 本地 `ALLOWED_ROOTS`、隔离区禁止访问、no-follow fd、安全文件类型检查仍生效；只读任务不依赖 `ALLOW_MUTATION`。
- 旧目录比较 API、Quarantine、Plan 和文件索引行为不变。
- 单次全部内容校验可能引发大量 PikPak 外网流量、NAS 读 IO 和远端 API 速率限制。请在少量样本验证通过后再扩大规模。
- GitHub CI 只证明源码和合成用例；真实 OpenList/PikPak 原始流行为及极空间 NAS 接受测试必须单独完成，不将源代码合并等同为部署成功。


## 历史清理与独立来源管理（界面调整）

「文件工具 → 下载校验来源」是独立来源管理页面，支持新增、编辑、停用服务。下载校验页只保留「管理来源」入口，远端目录通过和 NAS 目录选择一致的 Radix 弹窗浏览，提供面包屑、筛选与确认选择。

校验历史每条记录都有「查看条目」「任务中心」「删除」三个统一样式的按钮。管理员可删除**已结束**的校验报告及其子项目；排队、运行中、暂停或取消中的报告无法删除。删除前二次确认。报告删除不会更改 NAS 文件、云端对象或来源配置，也不会删除 WorkJob/TaskEvent 审计记录，因此任务中心可能保留对应已删除报告的历史任务。历史记录支持分页。

「校验历史」额外支持勾选单条报告、全选**当前页允许删除**的报告及批量删除（单次最多 50 条）。不能删除的执行中、排队中、暂停或取消中任务不可勾选；关联任务记录不存在的旧报告可勾选。批量删除前需二次确认，服务端在同一数据库写事务内再次检查所有目标；任一报告已不存在或仍在执行则**整批拒绝，不会部分删除**。成功后仅移除校验报告和明细，保留 NAS、云端文件、来源配置和既有任务中心审计记录。接口为管理员专用 `POST /api/download-verifications/bulk-delete`，请求体示例为 `{"run_ids":[1,2]}`。
