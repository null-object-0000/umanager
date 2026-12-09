# UManager 使用指南

[返回项目首页](../README.md) · [下载最新版](https://umanager.devtrends.site/#download)

## 它能做什么

**软件管理**

- 扫描本机已安装的受管应用，区分 `.deb` 安装版 / 便携版 / 开发版；
- 从厂商官网或官方仓库安装、更新、卸载 `.deb` 应用，按「全部 / 已安装 / 可更新」三个 Tab 浏览；
- 下载时核对 HTTPS 精确域名、响应大小、SHA-256，以及 `.deb` 的包名 / 版本 / 架构；
- 安装 / 更新分两阶段：安装包先进后台下载队列（可排队、可取消，并发数 1–3 可调），下载期间可以离开详情页去装别的软件或逛别的页面；下载校验完成后，在软件详情点击「安装 / 更新」，完成系统授权后自动复核并安装；
- 双击本地 `.deb` 即可用 UManager 打开安装；
- 从 GitHub Release 校验并一键升级 UManager 自身。

**批量更新与任务中心**

- 单个软件下载和批量更新共用任务中心；「待处理」包含下载完成、等待安装及失败中断的任务，「进行中」只展示正在运行的任务。批量任务内的下载不重复展示为独立安装任务。

- 在「更新」页点「批量更新 .deb」，重新检查并勾选本次更新的软件；第一版覆盖已安装的受管 `.deb`，UManager 自更新、CLI 和 Wine 应用仍单独确认。
- 安装包复用后台下载队列，下载期间可以离开页面或最小化主窗口。关闭窗口会退出 UManager，有未完成的下载或批量任务时会提示确认。到「任务中心」查看进度；下载失败的项目保留原因，下载成功的项目可以统一授权复核。
- 核对版本清单后点击「更新」，系统授权、逐项复核和串行安装连续完成。只有通过复核的确切计划集合才能执行，过期计划重新复核。
- 安装串行执行；系统存在未完成的软件包操作、依赖未满足、检测到声明的冲突或执行失败时，停止后续安装。已成功的项目保留结果，不自动回滚；「重新检查未完成项」重新读取本机与签名源状态，让你选择仍需更新的项目建立新批次。
- 本机保留最近最多 100 批记录（总记录限制 8 MiB，优先淘汰较旧记录并裁剪日志），包括版本、下载来源、SHA-256、结果与操作日志。程序重启后，未完成批次显示中断，必须重新检查和确认，不恢复安装授权。结束一个尚未安装的批次会保留共享下载，可在「任务中心」单独管理。

UManager 不内置剪贴板管理能力；请自行安装独立的剪贴板管理工具。

**开发环境**

- 运行时工具链：Node.js（nvm）与 Rust（rustup）的检测、安装、切换、卸载，全程无 root；
- Node.js 每个已安装版本均可展开查看全局 npm 包（包名、版本、安装位置及异常），支持刷新。各版本的全局包独立，切换默认版本不会迁移包；卸载旧版本前可先核对包列表。
- CLI 工具：Claude Code、OpenCode、Pi、Codex CLI、DeepSeek Harness、Hermes Agent 等 AI 编程 CLI，以及 uv、pnpm 与 Vibe Usage（AI 编码工具用量追踪，命令 `vibe-usage`），识别 npm / 官方安装器 / PATH 来源并安装、更新、卸载。

**安全模型**

- 软件信息只来自 Ed25519 签名的 feed，不在本机抓取官网或解析 APT 索引；
- 特权动作走固定白名单、固定 argv 的 Polkit helper，不经过 shell；
- 受管软件点击「安装 / 更新」后，先 dry-run 复核，再执行同一计划；同一登录会话只弹一次管理员授权。本地安装包和卸载清理仍需单独核对确认。

### 可选的彻底清理

卸载 `.deb` 应用时，默认仍保留个人数据、软件包配置及依赖。需要释放空间时，在卸载窗口开启「彻底清理」，点击「扫描残留并预览清单」，逐项勾选后锁定计划。管理员复核通过后，还需要再次确认才会开始删除。

清单显示个人目录 / 安装包缓存的路径和实际占用、系统残留文件，以及可移除依赖的包名和版本。依赖必须同时满足：位于目标软件的已安装依赖链中、标记为自动安装、APT 预演允许移除。手动安装、共享、Essential / Protected 软件包及其他无关孤立依赖不会作为候选项。取消部分依赖后若会破坏剩余软件，复核将拒绝该清单。

个人数据规则目前覆盖 Docker Desktop、VS Code、Chrome 稳定版和 Edge 稳定版；其他软件仅自动检测 UManager 中对应的 `.deb` 缓存，界面会提示未覆盖的范围。Docker 软件源 / 密钥只有在相关组件均不再保留时才允许删除。其余未知目录及软件源需另行检查，不按名称猜测删除。UManager 自卸载暂不提供清理自身数据的选项。

数据删除无法撤销，请先退出目标软件并核对清单。清理计划有效期为 15 分钟；执行前再次核对依赖版本与目录身份，状态变化时需要重新扫描。个人文件始终以当前用户权限清理；软件包及审核过的系统文件由 helper 处理。部分清理失败会列出未删除的项目。厂商包自带的卸载 / purge 脚本也会运行，它们可能自行处理配置文件。


## Windows 应用（Wine）

在「Windows 应用」页管理企业微信 Windows 版：检测已有安装、启动、安装、更新、卸载，以及修改专用 Wine 环境的配置。

- 首次使用前准备 Wine 和 `fonts-noto-cjk`；Wine 可从 UManager 软件商店管理。
- 自动沿用 `~/.local/share/wineprefixes/wecom`（若存在），否则在 `~/.local/share/umanager/windows/wecom` 创建独立环境。
- 默认配置为 Windows 10、192 DPI、X11/XWayland、Tahoma 的 Noto Sans CJK SC 字体替换，以及标题栏修复。设置可在页面修改，不复制账号、聊天记录或整份注册表。
- 安装/更新从签名 feed 获取官方 EXE 地址、版本、大小及 SHA-256；点「更新」后先下载并校验安装包（卡片按钮会变成进度环，下载期间可以继续使用企业微信），校验完成后再复核确认、打开官方向导。保持默认安装目录；安装器可能顺带启动企业微信，不必刻意退出，UManager 以磁盘上的实际安装版本判定完成。
- 卸载运行官方卸载向导；聊天记录的保留选项由用户在向导中选择。UManager 保留 Wine 环境目录，不递归删除已有环境。
- 安装、更新、卸载和配置均以普通用户运行，不使用 Polkit。下载校验阶段无需退出企业微信，但真正安装、卸载或应用配置前必须先退出；详情页提供「强制停止」，按 prefix 结束该 Wine 环境里的企业微信进程（可能丢失未发送的输入）。
- 新安装和更新需要 CI 发布带 `windowsApplications` 的签名 feed；旧 feed 下仍可管理本机安装，但不会降级到本地抓取或执行未校验的安装包。

开发构建额外需要 `gcc-mingw-w64-x86-64`，用于从源码编译随 App 内置的 Windows 标题栏辅助程序；可通过 `UMANAGER_MINGW_CC` 指定交叉编译器。最终用户不需要编译器。

Wine 生命周期集成测试使用隔离显示和一次性环境中的专用测试 EXE，覆盖安装、更新、配置、卸载，不操作真实企业微信：

```bash
xvfb-run -a env WINEDLLOVERRIDES=winemenubuilder.exe=d \
  cargo test --manifest-path src-tauri/Cargo.toml \
  wine_install_update_configure_uninstall_lifecycle -- --ignored --nocapture
```

这项测试验证管理流程；企业微信官方安装向导，以及聊天、音视频、文件传输兼容性仍需真实应用验收。

## ZIP 内的 DEB 安装包

从 v0.14.1 起，Apifox 可直接从官方 CDN 安装和更新，无需手动解压。后台队列先按签名 feed 校验 ZIP 大小与 SHA-256，再提取唯一匹配的普通 DEB 文件，校验其大小、SHA-256、包名、版本和架构；支持取消，失败会清理临时文件。安装仍使用现有的不可变计划与特权 helper。

这项能力需要 v0.14.1 的主程序及配套 helper。旧版本会将 `zipDeb` 源视为不支持，不会直接安装 ZIP。

## 官网 tar.gz 应用

Google Antigravity 使用官网新版 Linux x64 tar.gz（Antigravity App），不使用已停止更新的 1.x APT 仓库。后台下载队列校验签名 feed 中的地址、大小与 SHA-256，再检查归档路径、程序 ELF 架构与应用版本。

tar.gz 与 `.deb` 共用软件详情页、下载进度与安装入口。在详情中点击「下载安装包」，完成后点击「安装」，自动复核并执行同一安装计划。安装在 `~/.local/share/umanager/apps/antigravity/`，桌面启动项位于 `~/.local/share/applications/umanager-antigravity.desktop`。全程以普通用户执行，无需 Polkit，不运行归档内的安装脚本。更新、启动和卸载也在软件商店管理；旧版本保留到卸载，以免影响正在运行的程序，卸载保留应用个人数据。

此能力需要包含 `tarGz` 支持的新版 UManager，并等待 CI 发布新版签名 feed；旧客户端会把该来源识别为不支持。它不参与 `.deb` 批量更新，也不接管自行解压或旧 APT 安装的 Antigravity。官方应用自身的系统依赖仍需满足；Electron 沙箱的 AppArmor 兼容处理见下文。

### Antigravity AppArmor 兼容修复（v0.17.1）

Ubuntu 启用非特权用户命名空间限制时，直接从桌面或托盘启动 Antigravity 可能被 AppArmor 阻止。安装或升级 UManager 的 `.deb` 时，会在已有管理员授权中自动安装并加载 App、IDE 的专用规则；规则匹配 UManager 管理目录下的主程序与 64 位 SHA-256 版本目录，后续安装、更新 Antigravity 无需重复授权或修复。只允许 Chromium 沙箱需要的 `userns`，不关闭沙箱、不关闭全局限制、不给 `chrome-sandbox` 设置 setuid。CLI 不需要此规则。

未启用该限制的系统不修改策略。配置失败会让 `.deb` 安装明确报错，可修复 AppArmor 后执行 `sudo dpkg --configure u-manager` 重试。规则保留原有管理员自定义文件；本地覆盖放在 `/etc/apparmor.d/local/umanager-antigravity-app`、`/etc/apparmor.d/local/umanager-antigravity-ide`。卸载 UManager 时保留规则，避免影响仍保留的 Antigravity；便携运行或源码开发不会自动配置系统规则。

### Antigravity 启动代理与 Dock 图标（v0.17.2）

App、IDE 的桌面入口通过独立的普通用户启动适配器运行，副本保存在 `~/.local/share/umanager/bin/`；不经过 UManager 窗口或单实例逻辑，卸载 UManager 后也能继续启动已安装的应用。每次启动优先保留显式 HTTP/HTTPS 代理环境，其次读取 UManager 已启用的网络代理，最后读取 GNOME 手动 HTTP/HTTPS 系统代理。不会写死 `7890`，不会更改系统代理、节点或全局环境；保留已有 `NO_PROXY` 并补入 `localhost`、`127.0.0.1`、`::1`，确保本地界面直连。自动 PAC 和仅配置在系统中的 SOCKS 代理不转换为环境变量，可在 UManager 中显式填写代理地址。

首次打开新版 UManager 会更新已安装 Antigravity 的受管启动入口，之后安装、更新都使用同样的入口。另生成隐藏的产品 ID 匹配入口与 `StartupWMClass`，让 Dock 正确关联归档内的官方图标；应用菜单不增加重复项。保留同名第三方入口，卸载只删除 UManager 自己的匹配入口。不会改写厂商程序或个人登录数据。

### Antigravity App、CLI 与 IDE

三个产品分别管理，版本与更新日志各自从官方来源采集并签名发布，详情页可查看对应产品、对应版本的说明与官网日志链接。App 和 IDE 使用用户目录 tar.gz 安装流程；IDE 读取 `product.json` 的 `ideVersion`，不把基础编辑器版本当成产品版本。IDE 的 `tarGzV2` 元数据需要包含产品版本校验支持的新客户端，旧客户端会拒绝自动安装。

Antigravity CLI 出现在 AI 工具 / 开发环境中，命令为 `agy`，通过官方安装脚本安装到 `~/.local/bin/agy`，用 `agy update` 更新；卸载只移除该程序，保留个人配置。CLI 最新版本取自官方更新索引；若对应版本的更新日志尚未发布，只展示官网链接，不套用旧版本说明。
