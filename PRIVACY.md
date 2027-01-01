# 隐私说明 / Privacy

本插件把当前 Vault 中符合过滤规则的文件与用户选择的 360AI 云盘目录双向同步。请求包含文件路径、名称、大小、哈希、时间、内容及必要的账号标识和授权凭据。删除会双向传播，首次同步前应备份 Vault。

生产服务包括：`https://openapi.eyun.360.cn/intf.php`、`https://yunpan.com/index/oauthCode`、`https://mcp.yunpan.com`，以及官网、会员续费与反馈页面 `https://www.yunpan.com`。上传下载使用 OpenAPI 返回并校验的 HTTPS Store 地址，域名须位于 `.yunpan.360.cn`、`.yunpan.com` 或 `.yunpan.cn`。会员图标可从校验后的公共 `qhimg.com` 域名加载。桌面和移动端 OAuth 使用 MCP 动态注册、PKCE 与 `obsidian://yunpan-sync` 协议回跳；桌面授权后展示 HTTPS 完成页，不再启动本机 HTTP 回调服务。

Access Token、云盘 Token、OAuth Code 和待完成的桌面及移动授权信息存储于 Obsidian Secret Storage；普通偏好由 Obsidian 保存。索引、任务、失败信息、冲突及最后成功时间保存在插件目录的 `sync.sqlite`。插件自身目录排除在同步范围之外。

三方合并会在本地 `sync.sqlite` 中保存上次同步的可合并 UTF-8 文本，每份最多 1 MiB。图片、PDF 等附件只在同步基线中保留路径、大小、时间、哈希和云端标识等元数据。升级时自动清理旧的附件正文缓存。未完成的多分块下载会在笔记库的 `.yunpan-sync/downloads/` 中暂存文件块，供断点续传使用。

For three-way merging, the local `sync.sqlite` database retains the last synchronized version of eligible UTF-8 text, up to 1 MiB per file. Baselines for attachments such as images and PDFs retain metadata only. The upgrade removes old attachment contents from the baseline cache. Incomplete multi-block downloads temporarily store file blocks in `.yunpan-sync/downloads/` within the vault for resuming transfers.

分块传输时，同目录的 `sync.sqlite.progress` 临时记录任务 ID、传输方向、块序号、下载块大小与摘要以及校验值，便于中断后续传。该文件不包含文件正文或授权凭据，进度合入主库后会清理。

During transfers, `sync.sqlite.progress` temporarily stores task IDs, transfer directions, block numbers, download block sizes and hashes, and a checksum in the same excluded directory. It contains no file contents or credentials. The plugin removes it after saving the progress to the main database.

插件通过业务接口传递来源标识（obsidian）、设备名称、设备 ID，以及由已持久化设备 ID 计算的 M2（32 位小写十六进制 MD5 摘要）。M2 不单独存储，在登录、凭证刷新和文件业务请求中使用同一计算方式，供后端雷达统计识别插件配置；它不是硬件指纹，也不保证不可关联。其稳定范围是现有设备 ID 对应的插件配置：同一物理设备的不同 Vault 不保证相同，复制配置会继承标识，清除配置并重新生成设备 ID 会改变标识。云盘后端记录用户授权成功及每次文件上传、获取下载地址、删除、重命名、移动和创建目录的结果，并向统计服务上报账号标识、套餐、会员状态、注册渠道、设备信息、原始已用空间，以及文件名称、可用的原始字节大小和操作结果。插件不直接连接统计服务；统计不包含文件正文或授权凭据。云盘服务的数据处理受其[隐私政策](https://www.yunpan.com/index/privateagreement)和服务条款约束。云盘容量及会员可能收费，本插件不是 Obsidian 官方 Sync 服务。

This plugin sends selected vault files and required metadata and credentials to the production 360AI Cloud Disk services listed above. OAuth credentials remain in Obsidian Secret Storage; local task state stays in the excluded plugin directory. Business requests include the Obsidian source, device name, device ID and M2, the 32-character lowercase hexadecimal MD5 digest of the persisted device ID. M2 is derived rather than stored separately and uses the same calculation for login, credential refresh and file requests so backend analytics can identify the plugin configuration. It is not a hardware fingerprint or a guarantee of unlinkability. Its scope is the configuration containing that device ID: different vaults on the same physical device may differ, copying configuration inherits the identifier, and clearing configuration and regenerating the device ID changes it. The cloud backend reports successful authorization and individual file operation outcomes, including account and membership information, registration channels, raw storage usage, file names and available byte sizes. The plugin does not connect directly to analytics services. These events exclude file contents and credentials. Cloud storage and membership may incur service charges. Back up your vault before enabling two-way synchronization.
