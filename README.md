# FetchShelf

面向 Docker 的抖音 / TikTok 采集、下载和媒体管理工具

> [!IMPORTANT]
> 项目通过 **Docker Compose** 部署，使用 **WebUI** 或 **Web API** 管理采集与媒体。

## 项目简介

FetchShelf 用于在自己的设备上管理抖音和 TikTok 公开内容采集任务。它更适合作为
长期运行的 Docker 服务，而不是一次性的桌面下载器。

WebUI 目前提供的主要能力：

- 管理抖音与 TikTok 账号，批量采集发布、喜欢、收藏等内容
- 将多个账号合并为一个批量任务，并配置每日定时采集
- 查看任务进度、单账号结果以及暂停、继续和停止状态
- 通过账户看板搜索、排序并查看每个目标的最近作品和最近采集时间
- 账号批次采集结束后自动选择并固定缺失的看板封面，无需打开网页；保留已有封面
- 在媒体库中分页浏览目录，以瀑布流、缩略图和 Lightbox 预览图片或视频
- 在“沉浸浏览”中像短视频 App 一样刷已下载的作品，支持主页、喜欢、收藏和关注
- 管理配置、Cookie、采集身份、代理和账号路由
- 通过 FastAPI 文档调用 Web API

## WebUI 预览

以下截图来自实际 WebUI，使用虚构演示账号、任务和统计数据；配图为授权示例照片，
不包含真实采集账号或登录信息。[截图说明与图片署名](docs/screenshot/webui/README.md)。

**下载工作台** — 集中查看媒体库统计、采集身份和批量任务进度。

![下载工作台：运行概览与任务中心](docs/screenshot/webui/workbench.jpg)

**账户看板** — 按封面浏览账号，支持搜索、筛选与纯媒体展示。

![账户看板：纯媒体模式](docs/screenshot/webui/account-board.jpg)

**沉浸浏览** — 在桌面和手机上浏览已下载作品，使用喜欢、收藏与分享入口。

![桌面沉浸浏览](docs/screenshot/webui/immersive-desktop.jpg)

<img src="docs/screenshot/webui/immersive-mobile.jpg" width="300" alt="手机沉浸浏览" />

## 分布式架构规划

以下是目标架构，**尚未实现**。当前版本仍在单机进程内调度任务，使用 SQLite
保存运行状态，并通过本地文件系统管理媒体；尚不支持远程 Worker 或 S3 存储。

```mermaid
flowchart TD
    UI["Web 客户端"] --> API["FetchShelf API"]
    API --> DB["PostgreSQL：媒体目录、任务、检查点"]
    Scheduler["调度器"] --> DB

    W1["Worker 1"] <-->|"领取任务 / 心跳 / 结果"| API
    W2["Worker 2"] <-->|"领取任务 / 心跳 / 结果"| API
    W3["Worker N"] <-->|"领取任务 / 心跳 / 结果"| API

    W1 --> Storage["媒体存储：本地文件系统 / S3"]
    W2 --> Storage
    W3 --> Storage
    API --> Storage
    UI -->|"经授权的媒体播放"| Storage
```

| 组件 | 职责 |
| --- | --- |
| API | 客户端认证、媒体查询、Worker 协调和媒体访问授权 |
| 调度器 | 按采集计划生成持久任务 |
| Worker | 领取任务、上报心跳、采集内容、下载媒体和生成预览 |
| PostgreSQL | 保存媒体目录、任务租约、分页检查点和采集身份状态 |
| 存储接口 | 统一访问本地文件系统与 S3，可按部署需要组合使用 |

各角色可同机部署，也可独立扩展；Worker 主动连接 API。采集身份与网络出口保持
稳定绑定，共享限流和冷却状态，遇到验证时暂停相关身份并保留进度。

媒体使用稳定 ID，任务重试不产生重复记录。文件校验并登记为可用后才进入媒体库；
Worker 的临时目录不作为永久存储。远程 Worker 通过认证上传接口写入文件存储，
或直接上传至 S3。客户端通过 API 授权访问媒体，S3 访问使用临时签名 URL。
文件夹扫描用于导入与核对，不再是日常浏览的数据来源。

## 自动归档受限账号

WebUI 设置中的 `auto_archive_restricted_accounts` 默认开启。抖音账号采集时，
只有完整主页 API 成功返回并明确报告注销、封禁、禁言或禁止关注，才会将该账号
移入回收站；记录原配置、归档时间及平台提示，已下载媒体保持不变。
私密账号、空作品列表、验证码、403 或限流不会触发自动归档。回收站可恢复账号，
任务详情保留判定依据；关闭此设置后停止自动移入。TikTok 不适用此自动规则。

## 沉浸浏览

侧边栏的“沉浸浏览”打开全屏短视频界面，也可以直接访问 `http://主机IP:5555/ui/feed`。
它只读取已下载到本机的媒体，不会向平台发送喜欢、收藏或关注。

- **作品流**：推荐、关注、最新；上下滑动切换，视频连播，图文自动翻页并播放配乐
- **新入库**：浏览最近 7 天账号采集实际保存的作品；在任务中心点“浏览新增作品”可查看单次任务的全部新增。按首次保存时间记录，重复下载不重复计数，图集计为一件作品。
- **手势**：单击暂停，双击喜欢，长按 2 倍速，拖动进度条定位，左滑进入作者主页，右滑返回
- **主页**：固定头像、昵称、作品与获赞统计，可按最新、最热、最早和类型筛选
- **我的内容**：喜欢、收藏、关注和“不看此账号”保存在服务器上，所有设备同步
- **发现**：按账号、文案或话题搜索，查看热门作品与常见话题
- **评论**：打开评论时通过采集身份按需拉取，不写入媒体库；没有可用身份时只显示提示

手机和平板上是原生 App 式布局，电脑上是带侧边导航和键盘快捷键的网页布局。
iPhone / iPad 可在 Safari 分享菜单中选择“添加到主屏幕”，打开后没有浏览器栏；
主屏幕应用与 Safari 的存储相互独立，首次打开需要再输入一次访问令牌。

作品索引在首次打开时于后台建立：约 30 万作品的媒体库，文件扫描约半分钟，互动数据约 6 分钟，期间可以正常浏览。
索引保存为 `settings/ui_feed_index.sqlite3`（数十万作品约数百 MB），可随时删除并自动重建，
部署备份不包含它。喜欢和收藏单独保存在 `settings/ui_feed_state.sqlite3`，属于需要保留的数据。
点赞等互动数据来自 `storage_format` 为 `sql` 时写入的 `Data/DetailData.db`（只读访问）；
没有该数据库时仍可浏览，只是不显示互动数量，文案取自文件名。

## 部署与访问

| 方式 | 用途 |
| --- | --- |
| Docker Compose | 从源码构建并部署服务，不依赖预构建镜像 |
| WebUI | 浏览器操作界面，入口为 `/ui` |
| Web API | 程序化调用，接口文档位于 `/docs` |

## 快速开始

### 1. 准备环境

需要安装：

- Git
- Docker Engine 或 Docker Desktop
- Docker Compose v2（使用 `docker compose` 命令）

克隆仓库：

```bash
git clone https://github.com/silencoo/FetchShelf.git
cd FetchShelf
```

### 2. 创建环境配置

```bash
cp .env.example .env
```

为 WebUI Token 和身份加密密钥生成两个不同的随机值：

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
python -c "import base64,secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())"
```

编辑 `.env`：

```dotenv
TZ=Asia/Shanghai
WEBUI_PORT=5555
SETTINGS_DIR=./settings
DOWNLOADS_DIR=./downloads
FETCHSHELF_API_TOKEN=替换为第一个随机值
FETCHSHELF_IDENTITY_KEY=替换为第二个随机值
```

正式部署建议为持久化目录使用绝对路径，例如：

```dotenv
SETTINGS_DIR=/srv/fetchshelf/settings
DOWNLOADS_DIR=/srv/fetchshelf/downloads
```

不要把 `.env`、Cookie、Token 或身份加密密钥提交到 Git。

### 3. 构建并启动

```bash
docker compose up -d --build
docker compose ps
```

首次构建需要下载 Python、Node、Chromium 和 ffmpeg 相关依赖，耗时取决于网络和设备性能。

### 4. 打开 WebUI

浏览器访问：

```text
http://主机IP:5555/ui
```

在 WebUI 中输入 `.env` 里的 `FETCHSHELF_API_TOKEN`。首次启动后还需要：

1. 打开“设置”
2. 将下载根目录 `root` 设置为 `/app/downloads`
3. 保存配置
4. 按需添加账号、定时任务和采集身份

如果修改了 `WEBUI_PORT`，请使用对应端口访问。

## 持久化目录

容器本身可以随时重建，真正需要保护的是以下宿主机数据：

| 宿主机配置 | 容器路径 | 内容 |
| --- | --- | --- |
| `SETTINGS_DIR` | `/app/settings` | `settings.json`、数据库、任务记录、缓存、账户头像等 |
| `DOWNLOADS_DIR` | `/app/downloads` | 下载的图片、视频和导出数据 |
| `.env` | 以环境变量注入 | WebUI Token、身份加密密钥和挂载路径 |

`FETCHSHELF_IDENTITY_KEY` 用于加密采集身份中的 Cookie、代理和设备信息。密钥丢失或更换后，已有密文
无法恢复，因此应单独安全备份。正式环境也可以通过 `FETCHSHELF_IDENTITY_KEY_FILE` 使用 Docker
Secret，文件形式的密钥优先于环境变量。

## 常用操作

查看运行状态：

```bash
docker compose ps
docker compose logs --tail=100
```

持续查看日志：

```bash
docker compose logs -f
```

停止或重新启动：

```bash
docker compose stop
docker compose restart
```

修改代码或配置后重建：

```bash
docker compose up -d --build
```

## 更新与迁移

TrueNAS 的固定目录部署、版本记录与备份保留策略见
[TrueNAS 部署说明](deploy/truenas/README.md)。不要通过日期目录名判断当前运行版本。
TikTok-Api 依赖已随仓库保存，无需初始化 Git 子模块。

### 更新当前部署

更新前先备份 `.env`、`SETTINGS_DIR` 和 `DOWNLOADS_DIR`，并确认没有正在写入的采集任务。

```bash
git pull
docker compose build --pull
docker compose up -d
docker compose ps
docker compose logs --tail=100
```

只要持久化目录保持不变，重建容器不会主动删除已下载媒体和配置。更新后应检查：

- WebUI 能否正常登录
- 账号和 Deleted Accounts 数量是否正确
- 定时任务、监控任务及任务历史是否完整
- 下载根目录仍为 `/app/downloads`
- 新任务能否正常启动、暂停和继续

### 从旧容器迁移

迁移已有 Docker 数据时，不要直接删除旧容器或旧目录。建议顺序如下：

1. 记录旧容器的镜像、环境变量和挂载路径
2. 暂停采集任务，等待当前文件写入结束
3. 备份配置目录、下载目录和身份加密密钥；支持快照的存储系统建议同时创建快照
4. 将新 Compose 的 `SETTINGS_DIR`、`DOWNLOADS_DIR` 指向原持久化目录
5. 停止旧容器后再启动新容器
6. 核对账号数量、任务状态、媒体目录和最近作品时间
7. 确认稳定运行后，再决定是否移除旧容器或快照

同一时间不要让新旧两个容器写入同一套配置和下载目录。

如果从改名前的版本升级，还需要注意：

- 将旧 `.env` 中的 WebUI Token 和身份密钥分别写入
  `FETCHSHELF_API_TOKEN`、`FETCHSHELF_IDENTITY_KEY`；旧变量名不会继续生效
- 身份密钥的值必须保持不变，否则已加密的 Cookie、代理和设备信息无法解密
- 新 Compose 的服务名和容器名均为 `fetchshelf`，启动前应先停止占用同一端口的旧容器
- 首次启动会把配置目录中的旧数据库一次性复制为 `FetchShelf.db`，不会修改或删除原数据库

## Cookie、身份与访问安全

- 许多公开账号不配置 Cookie 也可以采集；Cookie 不是所有任务的默认必需项。
- 使用登录 Cookie 可能改善部分内容的可见性，但也会增加登录账号被限流或风控的风险。
- 建议按任务需求决定是否使用 Cookie，不要把“Cookie 失效即暂停”设成所有任务的默认规则。
- 未配置服务器令牌时，仅允许 loopback 请求；Docker 或局域网访问通常会返回 `403`。
- 不要把 WebUI 直接暴露到公网。确需远程访问时，应使用 HTTPS、反向代理和额外的访问控制。
- 外部 `encipher.py` 会以应用权限执行，只能使用可信代码。

Cookie 获取方式可参考 [Cookie 获取教程](./docs/Cookie获取教程.md)。

## API 与高级用法

容器启动后可访问：

- WebUI：`http://主机IP:5555/ui`
- Swagger API 文档：`http://主机IP:5555/docs`
- ReDoc：`http://主机IP:5555/redoc`

前端开发说明见 [webui/README.md](./webui/README.md)，完整历史参数说明见
[FetchShelf 文档](./docs/FetchShelf文档.md)。

## 常见问题

### WebUI 显示 403 或 Token 验证失败

在 **设置 → 界面与访问 → 更换服务器令牌** 中输入当前令牌和新令牌。
新令牌即时生效，并保存在设置目录的私有文件中。当前浏览器会自动续签会话，其他设备和 API 客户端需要使用新令牌。
`FETCHSHELF_API_TOKEN` 用于首次配置。尚未在浏览器中更换令牌时，修改 `.env` 后需要重新创建容器：

```bash
docker compose up -d
```

### 文件没有出现在宿主机下载目录

确认 WebUI 设置中的 `root` 为 `/app/downloads`，并检查 `DOWNLOADS_DIR` 是否正确挂载。

### Linux ARM64 是否支持一键处理头像

Docker 主体可以在常见 ARM64 环境构建，但 Linux ARM64 的 MediaPipe 支持取决于可用依赖。
人脸识别头像处理在 Linux AMD64 上支持更完整；不支持时不影响普通采集和下载。

## 合规与免责声明

本项目仅供学习、研究和处理已获授权的内容。使用者应遵守所在地法律法规、平台规则、隐私要求和
知识产权约束，并对自己的部署、账号、数据采集和文件使用行为承担全部责任。

项目按现状提供，不承诺接口长期有效，也不对第三方平台变化、账号限制、数据损失或使用后果负责。
请勿使用本项目下载、传播未获授权的受版权保护内容，或从事任何违法活动。

使用、修改和分发本项目时还需遵守 [GNU General Public License v3.0](./license)。

## 致谢

本项目由 `TikTokDownloader` 演进而来，感谢原作者
[JoeanAmier](https://github.com/JoeanAmier/TikTokDownloader) 以及所有开源依赖和贡献者。

### 浏览器运行时

采集身份的交互登录、抖音浏览器采集和 TikTok 浏览器会话统一使用 CloakBrowser。
不支持切换到 Playwright 自带的 Chromium、Firefox 或 WebKit，也不会在启动失败时切换运行时。
Playwright 仅作为 CloakBrowser 的控制库保留。Docker 镜像预装 CloakBrowser 二进制；
本地源码运行时由 CloakBrowser 下载所需二进制。旧配置中的 `tiktok_api_browser` 和
`tiktok_api_browser_engine` 不再生效。更换浏览器运行时不保证解除平台的登录限制。
