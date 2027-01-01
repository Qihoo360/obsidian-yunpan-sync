<h1 align="center">360AI Cloud Sync</h1>

<p align="center">
  <a href="#zh">中文</a> ·
  <a href="#en">English</a>
</p>

<p align="center">
  <img src="docs/images/cloud-drive-logo.png" alt="360AI Cloud Disk" width="499">
</p>

<p align="center">
  <strong>在 Obsidian Desktop 与 360AI 云盘之间可靠地双向同步整个笔记库。</strong><br>
  <em>Reliable two-way synchronization between Obsidian Desktop and 360AI Cloud Disk.</em>
</p>

---

<a id="zh"></a>

360AI Cloud Sync 是面向 360AI 云盘用户的 Obsidian Desktop、Android 和 iOS 双向同步插件。它会比较上次同步基线、本地文件和云端文件，只传输真正发生变化的内容，并妥善处理删除、重命名和双边修改冲突。

### 为什么使用 360AI Cloud Sync

- **完整的双向同步**：同步文件和文件夹的新增、修改、删除、重命名与移动。
- **增量同步**：首次建立远端索引和同步基线，后续只处理本地或云端发生的变化。
- **重要操作看得见**：首次同步前可检查并选择待执行任务；同步过程中可查看总体进度和每个文件的进度。
- **会员状态刷新**：每次进入云盘设置页拉取最新个人信息；会员过期时可点击刷新图标，续费生效后更新显示并清除过期提示。刷新失败保留上次信息，可再次重试。
- **冲突内容不会静默覆盖**：两端同时修改时保留本地冲突副本，再应用云端版本。
- **大文件传输可恢复**：支持分块上传、缺失块补传、哈希校验和持久任务队列。
- **登录状态自动续期**：Access Token 失效后使用已保存的 OAuth Code 自动获取新 Token；只有 OAuth Code 也失效时才要求重新登录。

### 快速开始

需要 Obsidian **1.11.4 或更高版本**（Desktop、Android、iOS）。市场提示 `No appropriate version found.` 时，请检查 Obsidian 版本并升级；插件获准加载后也会对低版本显示“版本过低，请先升级 obsidian”。

1. 将 `main.js`、`manifest.json` 和 `styles.css` 放入 Vault 的 `.obsidian/plugins/yunpan-sync/` 目录。
2. 在 Obsidian 的 **设置 → 第三方插件** 中启用 **360AI Cloud Sync**。
3. 打开插件设置，点击 **登录**，在浏览器中完成 360AI 云盘授权。
4. 在云端目录选择器中选择已有文件夹，或创建一个新文件夹作为当前 Vault 的同步目录。
5. 新安装默认使用 **自动** 模式；也可以点击左侧功能区的同步图标，或从命令面板运行 **360AI Cloud Sync: 立即同步**。
6. 自动模式会主动检测并弹出首次同步任务列表；弹窗显示后倒计时 10 秒，超时按当前勾选项继续，也可立即继续或取消。取消后本次打开 Obsidian 期间不再自动弹出，可点击“立即同步”重新确认。

移动端进入设置页会先显示“准备登录…”，准备好后点击“登录”直接打开授权链接。若浏览器未打开，仍可使用“打开授权页面”或复制授权链接；准备失败时点击“重试准备”。

> [!IMPORTANT]
> 首次同步前请备份 Vault。双向同步会传播删除操作；如果同一路径在两端都有不同内容，插件会保留冲突副本，但备份仍是最稳妥的恢复方式。

### 同步模式

| 模式 | 行为 | 适合场景 |
| --- | --- | --- |
| **手动** | 只在点击“立即同步”或运行命令时同步 | 按需同步 |
| **自动**（新安装默认） | 本地变化停止约 10 秒后触发同步，同时约每 3 分钟检查云端变化；后台同步保持安静，失败时提示 | 多设备持续同步 |
| **低频自动** | 按设置的分钟间隔执行完整同步，可设 4–1440 分钟，默认 30 分钟 | 希望降低后台请求频率 |

所有模式都保留 **立即同步** 命令。停止或暂停后会持续保持暂停，包括重启和重新联网后；点击恢复才继续。运行期间侧边栏显示停止入口。

断网只会临时中断同步，不会关闭自动同步。恢复网络后，自动和低频自动模式立即继续未完成任务并检查两端变化，之后按原模式运行；手动模式等待操作。移动端在后台联网时，回到 Obsidian 前台后再继续。断网或切后台中断首次任务确认时，恢复后会重新展示确认；用户主动取消仍等待手动操作。

### 同步过程与恢复

- **远端索引**：首次及后续检测只读取绑定云端目录及其子目录的元数据，每页 200 项、顺序分页，不遍历账号其他目录，不下载文件内容。后续先检查轻量账号版本，版本未变化时复用绑定目录索引；版本变化时只重新读取绑定目录。分页前后校验版本，完整读取后原子切换，失败或停止保留上次完整索引；升级时保留同步基线、任务和上传恢复信息。
- **任务预览**：首次同步展示上传、下载、新建目录、删除、重命名和移动等计划任务，每页 100 条；搜索防抖 150ms，跨页保留勾选，“全选”覆盖全部搜索结果。首次确认弹窗倒计时 10 秒后自动按当前勾选项执行（包括勾选的删除操作），点击取消可停止。
- **传输进度**：手动同步时，弹窗、状态栏和右侧面板统一显示本轮全部上传、下载的总进度；百分比独立显示，等待、同步中、失败和完成具有明确文字与图标。自动和低频后台同步保持界面安静，仍可随时打开同步进度查看当前运行。同步中文件优先，已完成文件放到底部折叠区，两区各自分页；切换文件不重置同步图标动画。
- **目录选择**：首次登录必须明确选择云端目录，取消后等待操作；选择记录按当前笔记库、账号和云空间保存。缓存目录失效时重新选择。
- **失败重试**：临时错误等待退避后自动继续，等待可停止，不计入最终失败。取消、断网和关机中断保留任务；自动模式重启后继续，手动模式等待操作。可重试单个或全部最终失败任务。
- **忽略文件**：失败文件可选择“忽略此文件”，按当前笔记库内的完整路径保存排除规则，后续不再上传或下载该路径，保留两端文件和基线。同名但不同目录的文件不受影响；在“过滤规则”中删除或停用对应排除项并保存可取消忽略。“删除记录”仅清除失败记录，下轮仍会重新检测。
- **过滤规则**：可按文件名、目录或通配符包含或排除内容，支持启停、调整顺序和区分大小写；规则按列表从上到下匹配，最后命中的规则生效，同时作用于上传、下载和本地变更监听。
- **完整性校验**：上传和下载使用文件哈希及分块哈希校验，下载完成后再替换目标文件。
- **同步状态**：手动同步时状态栏展示当前阶段，内容无变化时会明确提示“本地与云端已是最新”；后台自动同步保持状态栏稳定，错误仍会提示。
- **响应与阶段** 本地扫描、索引处理和任务生成每处理 100 项或约 8 毫秒让出一次主线程。手动同步展示云端请求、索引处理、本地扫描、任务生成、传输、校验和保存进度。界面通常每 200 毫秒最多刷新一次，完成、停止及错误立即显示。性能统计仅保留最近一次运行的阶段耗时、数量和最长处理批次。
- **本地文件变化** 扫描时遇到文件被改写或短暂消失，插件会单独重读该文件，最多额外尝试两次。如果文件仍在变化，插件会保留两端文件和同步基线，在跳过清单中显示路径，下次同步再检查。
- **文件传输** 上传和下载共享 5 个文件槽位。目录、删除、移动和重命名串行，父目录成功后才执行子任务。下载地址查询最多同时执行 3 个，启动间隔至少 50 毫秒。其他 OpenAPI 请求串行，启动间隔至少 200 毫秒。限流后同一账号的请求共同退避，下载地址查询在最近一次限流后的 60 秒内按串行规则执行。
- **校验与续传** 桌面端哈希与上传按 512 KiB 分块读取，下载范围请求每次最多 1 MiB。新下载的单块文件直接校验并保存。多块文件在重启后校验缓存并补传缺失块，整份文件校验通过后再替换目标。移动端最终仍使用整文件写入。

### 冲突处理

自动合并使用保存在本机的 UTF-8 文本基线，每份最多 1 MiB。图片、PDF 等附件只保留同步所需的元数据。升级时会清理旧的附件内容缓存。合并限制不改变文件同步大小设置。

两端都修改了同一文件时，插件按所选冲突策略处理。使用默认策略时，能安全合并的文本会自动合并。无法合并时，插件会保留冲突副本。

1. 本地文件会被保存为 `文件名 (冲突文件-设备名-YYYYMMDD-HHmmss).扩展名`，文件夹为 `文件夹名 (冲突文件夹-设备名-YYYYMMDD-HHmmss)`；时间采用设备本地时区。
   名称超长时，保留原名称的首尾、完整扩展名，并加入原路径的 8 位短哈希；中文后缀和重名序号一并计入 255 字节及 255 个 UTF-16 编码单元的限制。完整原始路径保存在本机冲突记录中，状态面板会提示名称已缩短。
2. 云端版本会写回原路径；如果云端已经删除该文件，则原路径会按云端状态删除。
3. 冲突副本会继续参与后续同步。
4. 可在右侧同步状态面板中打开原文件和冲突副本，并在检查后标记为已处理。
5. 已有英文 `conflict` 副本和已保存目标路径的任务继续沿用原名称。无法生成合规名称、目录子项路径检查失败或副本保存失败时，保留本地内容并报告错误，阻止依赖保存成功的覆盖或删除。

### 文件范围与过滤

- 默认同步当前 Vault 中除 `.obsidian` 以外、符合过滤规则和大小范围的文件和文件夹。
- PC 和手机默认单文件大小范围为 **0–30 MB**，1 MB = 1024² 字节，包含边界。设置中可修改上下限，输入 0–500 的整数，且下限必须小于上限；输入框失焦后自动保存。大小未知或不在范围内的文件会在状态面板中说明跳过原因，不读取内容，不删除两端原文件或同步基线；包含排除内容的目录不会被递归删除或移动。
- 手机默认排除工程/建模文件、音视频、压缩包和安装包；**Office、PDF、笔记和图片保留**，仍受大小范围及自定义规则限制。这些手机默认规则在升级时补充一次，原有规则优先；以后关闭或删除默认规则不会再次补回。PC 的默认格式规则不变。
- 移动端同步跟随 Obsidian 的在线/离线事件，前台运行，切到后台暂停；插件不配置或判断 Wi-Fi/蜂窝网络类型，因为 Obsidian 移动端没有向第三方插件提供可靠的网络传输类型接口。
- 网络限制覆盖同步元数据、传输、请求重试及同步触发的凭据续期，不限制用户主动登录和查看账号。切换到不允许的网络后不发起新的同步请求；Obsidian 已发出的请求无法可靠取消，可能仍产生少量尾部流量。
- 可选择同步 `.obsidian` 配置目录；插件自身目录始终排除，避免同步本地数据库、凭据和设备状态。
- 开启配置目录同步后，默认排除 `.obsidian/workspace.json`、`.obsidian/workspace-mobile.json` 和旧版 `.obsidian/workspace`，避免频繁更新的标签页、侧栏布局和设备工作区状态互相覆盖。这三条规则会为新老用户补充一次，原有规则优先；在“过滤规则”中停用或删除对应排除项并保存，可恢复同步，之后不会再次补回。排除会保留两端已有文件及同步基线。其他软件配置、主题、CSS 片段及第三方插件配置继续按现有规则同步。
- `.trash`、`.yunpan-sync`、系统文件和常见临时文件始终排除。
- 可按路径和通配符设置“排除”或“包含”规则，例如排除 `Private/**` 后包含 `Private/keep/**`；规则同时作用于上传和下载。
- 每个 Vault 绑定一个独立的 360AI 云盘目录，可在可视化目录选择器中选择或新建目录。


- 使用本插件必须拥有 360AI 云盘账号并连接网络。插件本身不收费；云盘容量、会员权益与续费由 360AI 云盘提供并可能产生费用，设置页的续费按钮会打开云盘网页。
- 为完成同步，插件会向上述服务发送文件路径、名称、大小、哈希、修改时间、文件内容，以及账号 `qid` 和必要的 OAuth/访问凭据。除用户选择绑定的云端目录外，插件不会把 Vault 文件发送给其他服务。
- 登录后在设置页展示账号、手机号或邮箱、会员状态、到期时间和存储空间，并提供续费入口。
- Access Token 失效时自动使用原 OAuth Code 续期，不会频繁打开浏览器要求重新授权。

### 使用前须知

- Desktop、Android 和 iOS 均支持手动、自动和低频自动同步，新安装默认自动，升级保留已有有效模式。自动同步需完成登录、目录绑定及首次任务确认。移动端自动同步和低频自动仅在 Obsidian 前台运行，离开前台或锁屏后会暂停并保存任务；回到 Obsidian 后会继续按所选模式工作。
- 历史版本移动端 OAuth 的真实设备验证见 [验证记录](RELEASE.md#真实设备验证记录)；各版本新增改动的验证状态见发布说明。
- Android 和 iOS 登录通过 MCP 选择移动授权页；桌面端使用桌面授权页并在 HTTPS 完成页返回 Obsidian。两端均使用 PKCE 和协议回跳。
- 同步前刷新会员与容量信息。会员过期、上传预计新增占用超过剩余容量，或无法可靠获取上传容量时暂停本次同步并保留任务；续费或扩容后可重试。
- 首次同步需要扫描本地与云端；文件较多时会比后续增量同步耗时更长。
- 桌面端大文件使用分块读写。Android 和 iOS 本次仍通过适配器整文件读写，处理大视频、图片时依然受设备可用内存限制。
- 删除会双向传播。删除前请确认其他设备上的修改已经完成同步。
- 被过滤的文件不会上传，也不会从云端下载，因此两端可能有意保持不同。
- 云端文件或父目录改名后，可点击失败文件的“重新检测”或“重试失败任务”。重试重新读取云端元数据，按节点身份更新任务，不继续使用旧名称；不会自动截断或替换非法名称。扫描阶段的文件名错误也支持重试；本地文件可点击“重新检测”旁的“打开此文件”，在 Obsidian 中修改文件名后再检测。
- 同步进行时请尽量避免由其他程序持续改写同一批文件；失败任务可以在状态面板中重试。
- 本插件不是 Obsidian 官方 Sync 服务。
- 本插件也不是 Obsidian 官方发布或背书的产品；云端数据处理受 360AI 云盘服务条款与隐私政策约束。

---

<a id="en"></a>

360AI Cloud Sync is an Obsidian plugin for Desktop, Android, and iOS. It compares the last synchronized baseline with local and remote state, transfers only what changed, and handles deletion, rename, move, and concurrent-edit conflicts.

### Why 360AI Cloud Sync

- **Complete two-way sync**: Synchronize file and folder creation, modification, deletion, rename, and move operations.
- **Incremental updates**: Build a remote index and baseline on the first run, then process only local or cloud changes.
- **Visible operations**: Review and select planned tasks before the first sync, then follow overall and per-file progress while it runs.
- **No silent conflict overwrite**: Preserve a local conflict copy before applying the cloud version when both sides change.
- **Recoverable large-file transfers**: Use block upload, missing-block recovery, hash verification, and a persistent task queue.
- **Automatic session renewal**: Reuse the saved OAuth Code when the Access Token expires; ask for browser authorization again only after the OAuth Code itself expires.

### Quick Start

Requires Obsidian **1.11.4 or later** on Desktop, Android, and iOS. If the community installer reports `No appropriate version found.`, check and upgrade your Obsidian version. The plugin also checks the API version when it is allowed to load.

1. Place `main.js`, `manifest.json`, and `styles.css` in `.obsidian/plugins/yunpan-sync/` inside your vault.
2. Enable **360AI Cloud Sync** under **Settings → Community plugins** in Obsidian.
3. Open the plugin settings and click **Sign in** to authorize 360AI Cloud Disk in your browser.
4. Choose an existing cloud folder, or create a new folder to bind to the current vault.
5. New installations default to **Automatic** mode. You can also click the sync ribbon icon or run **360AI Cloud Sync: Sync now** from the command palette.
6. Review the planned tasks and continue when they look correct.

On mobile, wait for sign-in preparation to finish, then tap **登录** to open the authorization link directly. If the browser does not open, use **打开授权页面** or copy the link. If preparation fails, tap **重试准备** to retry.

> [!IMPORTANT]
> Back up your vault before the first sync. Two-way sync propagates deletions. The plugin preserves a conflict copy when both sides contain different content at the same path, but a backup remains the safest recovery option.

### Sync Modes

| Mode | Behavior | Best for |
| --- | --- | --- |
| **Manual** | Sync only when you click **Sync now** or run the command | On-demand sync |
| **Automatic** (default for new installations) | Sync local changes about 10 seconds after editing stops and check remote changes about every 3 minutes; background runs stay quiet and only failures notify you | Continuous multi-device sync |
| **Scheduled** | Run a full sync every 4–1440 minutes as configured; defaults to 30 minutes | Reducing background request frequency |

The **Sync now** command remains available in every mode. Stop and pause persist across restarts and reconnects until explicitly resumed. The sidebar offers Stop while a run is active.

Going offline temporarily interrupts synchronization without disabling automatic sync. Automatic and scheduled modes resume pending work and check both sides immediately after reconnection, then continue their normal schedules. Manual mode waits for an action. Mobile resumes after returning to the foreground. An initial task preview interrupted by connectivity or backgrounding can reopen on recovery; a user dismissal still requires a manual action.

### Progress and Recovery

- **Remote index**: Read only the bound directory and its descendants, in sequential pages of 200 nodes. Detection never downloads file contents. A filename error protects the affected subtree and baseline while complete branches continue; network failure or cancellation retains the previous index.
- **Task review**: Preview planned operations in pages of 100. Search uses a 150ms debounce; selection persists across pages and select-all covers every search result.
- **Transfer progress**: Manual sync shows overall progress across all uploads and downloads in the dialog, status bar, and sidebar. Automatic and scheduled background runs stay quiet, while the progress view remains available on demand. Percentages remain fully visible, and file states use explicit text and icons. Active files come first; completed files move into a collapsed history section with separate pagination. Switching files does not restart the sync icon animation.
- **Directory selection**: Explicitly choose a cloud directory before the first scan. Choices are cached per account and cloud space within this vault; missing directories require a new selection.
- **Retry and resume**: Temporary errors wait for automatic retry without appearing as final failures. Interrupted tasks and verified download blocks survive restart. Automatic mode resumes pending work; manual mode waits for an action. Stop remains cancellable during retry waits.
- **Ignore a file**: Failed files offer an ignore action that saves a full-path exclusion in this vault. Later runs skip uploads and downloads for that path, preserving both copies and the baseline. Same-named files in other directories are unaffected. Remove or disable the exclusion in Filter rules and save to resume syncing. Deleting a failure record only clears its history; later runs still detect the file.
- **Integrity checks**: Verify whole-file and block hashes during transfer, and replace a downloaded target only after validation succeeds.
- **Clear outcomes**: Manual sync uses the status bar to report the current phase and explicitly says when local and cloud content are already up to date. Background errors remain visible without turning successful runs into repeated notifications.
- **Responsive processing** Scanning, indexing and planning yield after at most 100 items or about 8 ms. Manual progress distinguishes transfer, verification and saving. The UI refreshes at most once per 200 ms and immediately on completion, interruption or error. Performance statistics retain only the latest run’s phase timings, counts and longest processing batch.
- **Local edits** If a file changes or briefly disappears during a scan, the plugin retries that file up to twice. Persistent changes protect both copies and the baseline. The skipped list shows the path and the next sync checks the file again.
- **Transfer scheduling** Uploads and downloads share five file slots. Directory, delete, move and rename operations remain sequential and respect parent dependencies. Up to three download address lookups can overlap, with starts at least 50 ms apart. Other OpenAPI calls remain sequential with starts at least 200 ms apart. Rate limits pause requests across the account and restore serial scheduling for 60 seconds after the last limit.
- **Verification and resume** Desktop hashing and uploads use 512 KiB reads. Download ranges are capped at 1 MiB. New single-block downloads go directly to verification and saving. Multi-block downloads reuse verified cached blocks after interruptions. The plugin verifies the entire file before replacing the target. Mobile adapters write the final file using a whole-file buffer.

### Conflict Handling

Automatic merging uses locally stored UTF-8 text baselines of up to 1 MiB each. The plugin keeps metadata for attachments such as images and PDFs and removes legacy attachment contents from the baseline cache on upgrade. These limits do not change the transfer size settings.

When both copies change, the selected conflict policy applies. The default policy merges text where possible and preserves a conflict copy when a safe merge is unavailable.

1. Local files are saved as `name (冲突文件-device-YYYYMMDD-HHmmss).ext`; folders use `name (冲突文件夹-device-YYYYMMDD-HHmmss)`. Timestamps use the device timezone.
   Long names retain their beginning, ending and full extension, with an 8-digit path hash. The suffix and collision sequence count toward both the 255-byte and 255-UTF-16-unit segment budgets. The complete original path is retained in the local conflict record, and the status panel indicates shortened names.
2. The cloud version is written to the original path. If the cloud copy was deleted, the original path follows that remote deletion.
3. The conflict copy remains part of future synchronization.
4. Use the right-side sync status view to open both files and mark the conflict as resolved after review.
5. Existing English `conflict` copies and tasks with persisted destination paths keep their names. If naming, descendant path checks or preservation fail, local content is retained and dependent replacements or deletions are blocked.

### Scope and Filters

- By default, vault files outside `.obsidian` participate when their paths and sizes satisfy the sync rules.
- Desktop and mobile use an inclusive **0–30 MB** per-file range by default (1 MB = 1024² bytes). Both limits accept integers from 0 to 500, and the minimum must be smaller than the maximum; values save when the input loses focus. Unknown or excluded sizes are skipped without deleting either copy or its baseline. Directories containing excluded content are protected from recursive deletion and moves.
- Mobile adds editable exclusions for engineering/modeling files, audio/video, archives and installers once on upgrade. **Office, PDF, notes and images remain included**, subject to size limits and custom rules. Existing custom rules retain priority; removed defaults are not re-added. Desktop format defaults stay unchanged.
- Mobile synchronization follows Obsidian online/offline events, runs in the foreground, and pauses in the background. The plugin does not configure or infer Wi-Fi versus cellular because Obsidian mobile does not expose a reliable transport-type API to third-party plugins.
- Retrying a filename error refreshes remote metadata and resolves tasks by stable node identity, including parent renames and moves. Scan-only errors also have a retry action. Invalid names are never truncated or replaced automatically.
- You may enable `.obsidian` synchronization. The plugin's own directory is always excluded so its database, credentials, and device state never enter the sync set.
- When configuration sync is enabled, `.obsidian/workspace.json`, `.obsidian/workspace-mobile.json`, and the legacy `.obsidian/workspace` are excluded by default to keep frequently changing tabs, sidebar layouts, and workspace state local to each device. These three rules are added once for both new and existing installations, with existing rules taking priority. Disable or delete the exclusions in Filter rules and save to resume syncing; they will not be added again. Excluded files and their sync baselines are preserved on both sides. Other settings, themes, CSS snippets, and third-party plugin settings continue to follow the existing rules.
- `.trash`, `.yunpan-sync`, operating-system metadata, and common temporary files are always excluded.
- Include or exclude paths and wildcards; rules are evaluated from top to bottom and the last match wins. The filter applies to both uploads and downloads.
- Each vault binds to one 360AI Cloud Disk folder, selected or created through the visual cloud directory picker.


- A 360AI Cloud Disk account and a network connection are required. The plugin itself does not charge a fee. Cloud storage, membership benefits, and renewal are provided by 360AI Cloud Disk and may be paid services; the renewal button opens the provider's website.
- To synchronize your vault, the plugin sends file paths, names, sizes, hashes, modification times, file contents, account `qid`, and the OAuth/access credentials required by those services. It does not send vault files to services other than the cloud folder you choose to bind.
- After sign-in, the settings page shows account details, membership status, expiration, and storage usage, with a renewal link.
- An expired Access Token is renewed with the existing OAuth Code instead of repeatedly opening browser authorization.

### Before You Sync

- Desktop, Android, and iOS support manual, automatic, and scheduled synchronization. New installations default to automatic mode; upgrades preserve a saved valid mode. Automatic mode starts initial detection and opens a task preview after sign-in. The initial preview automatically confirms the current selection after 10 seconds, including selected deletions; cancel to stop. Cancellation suppresses automatic prompts for that binding until Obsidian is reopened; manual sync can reopen the preview. On mobile, automatic and scheduled synchronization run only while Obsidian is in the foreground; backgrounding or locking the device pauses and saves the queue, then resumes the selected mode when Obsidian returns to the foreground.
- Historical mobile OAuth device validation is documented in the [verification record](RELEASE.md#真实设备验证记录); see the release notes for validation of newer changes.
- Android and iOS request the mobile authorization page through MCP. Desktop uses the desktop authorization page and an HTTPS completion page. Both return through the Obsidian protocol with PKCE protection.
- Every sync refreshes membership and quota information. Expired membership, insufficient remaining storage, or unreliable upload quota information pauses the run without discarding tasks; retry after renewal or expansion.
- The initial run scans both local and cloud content and may take longer than later incremental runs for a large vault.
- Desktop uses chunked file IO. Android and iOS still use whole-file adapter reads and writes in this update, so large videos and images remain limited by available device memory.
- Deletions propagate in both directions. Make sure changes from other devices have synchronized before deleting important content.
- Filtered files are neither uploaded nor downloaded, so the two sides may intentionally differ.
- Avoid having another application continuously rewrite the same files during synchronization. Failed tasks can be retried from the status view.
- This plugin is not the official Obsidian Sync service.
- This plugin is not published or endorsed by Obsidian. Cloud-side data processing is governed by the 360AI Cloud Disk terms and privacy policy.

---

## Development / 开发

```bash
npm install
npm test
npm run build
```

The production build generates `main.js`. A complete manual installation consists of:

- `main.js`
- `manifest.json`
- `styles.css`






## Public build / 公开版本

仅连接生产服务；不提供环境切换。使用 Node.js 22，执行 `npm ci --ignore-scripts`、`npm run verify`。标准安装文件为 `main.js`、`manifest.json` 和 `styles.css`。

See [Privacy](PRIVACY.md), [release checks and device verification](RELEASE.md), [MIT License](LICENSE), and [third-party notices](THIRD_PARTY_NOTICES.md). Real device production verification remains recorded separately in RELEASE.md.
