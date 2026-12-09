# 更新日志

## 0.2.11 — 2026-12-09

修「同步中 98% 和同步完成同时出现」背后的自动同步空转：

- **空转退避**：零落地的自动同步每连击 2 轮就把下次间隔拉长（60s → 5min → 15min 封顶）；任何实际进展立即恢复 60s。不再每 75 秒空跑一轮、状态栏闪烁「同步中 98%」。
- **补齐 0.2.9 的回归测试**：`moreLoopGuard` / `accumulateProgress` / planSync 空记录防护共 10 个用例此前未真正入库（两次更新重装恰好覆盖了长测试窗口内的未提交改动），本版补齐并新增 `staleAfterMs` 用例。

## 0.2.10 — 2026-12-09

修「进度条停在 83% 爬不动」与一次同步被杀毒打断：

- **单轮对象配额 6 → 48**：几百个对象的积压按 6/轮要磨几个小时；0.2.8 起中间轮不提交、收尾统一提交，放大配额安全，带宽仍由 60 MB 字节预算兜底。
- **atomicWrite 抗锁**：Windows 杀毒/索引器会短暂锁住刚写过的目标文件，rename 撞 EPERM/EACCES/EBUSY 时小退避重试 3 次——一次扫描不再把整轮同步打挂（baseline.json 实际发生过）。
- **百分比跨 job 接续**：30 分钟到点自动重开后，进度从上个 job 的终点继续，不再从零回落。

## 0.2.9 — 2026-12-08

修掉「状态栏一直显示同步中」：不是死锁，是积压 341 个对象 × 单轮 6 个预算追不上，加上自动同步 60 秒无缝重启，job 一个接一个永远在跑。

- **停止条件**：more 循环连续 2 轮零落地且网盘下载字节零增长时主动停止（`moreLoopGuard`），不再空转到 30 分钟上限；状态交给「待下载」积压展示。
- **自动同步分级退避**：积压停滞收尾后，下一次自动同步推迟 5 分钟（正常仍 60 秒）。
- **固定失败项治理**：写入失败（junction 拒绝等）与导出失败会话在 TTL 内不再进 plan、不计入 more 判定；本机暂缺时不再生成 `record` 为 null 的空推送项（会在 putObject 处崩）。
- **同步进度条**：`/state` 的 `job` 增加 `progress {done, total, percent, pendingDownloads}`，done/total 按去重键跨轮累计，不随单轮重置；状态栏显示 `同步中 43%（156/364，待下载 N）`，空闲时显示「待下载 / 云端待同步」徽标；面板加真进度条（含网盘下载子进度），同步结束显示结果摘要。
- **回归测试**：`moreLoopGuard` 停止判据、`accumulateProgress` 累计口径、planSync 空记录防护。

## 0.2.8 — 2026-12-08

修掉「同步永久失败：Maximum call stack size exceeded」：提交链是每次同步追加一条的线性链，5200+ 提交时递归合并撞栈（宿主 ELECTRON_RUN_AS_NODE 栈更小），2026-11-28 起每轮必炸。

- `mergeRemote` 递归改显式栈迭代（5 万条链不爆栈，行为等价）。
- `doSync` 中间轮 `deferCommit`，收尾统一提交，暂缓记录落盘 `pending-commit.json` 断电补交。
- 远端记录缺失 / 历史空提交项不再生成空 apply 项：本机有内容就重传修复。
- `spawn EINVAL`：PATH 上的 opencode 是 rustup 的 .cmd shim，Node ≥ 20.12 拒绝无 shell spawn；扩展配置里填 `cli` 绝对路径解决。

## 0.2.7 — 2026-11-20

修掉「点同步 20 秒后报 `Host did not answer in time.`」：不是同步失败，是被宿主掐死。

- **长接口改后台任务**：`POST /sync`、`/join`、`/repair`、`/extensions/pack` 立刻返回 `{started, job}`，干活留在后台；`GET /state` 增加 `job`（阶段/进度/轮次/错误）与 `downloads`。
- **面板改轮询**：同步、应用、加入、备份四处调用改为「发起 → 轮询 `/state` → 取结果」，期间显示 `同步中：done/total（等待网盘下载 N 项）`。
- **下载协调层**（新增 `service/downloads.mjs`）：针对「按需下载」的网盘，流式读 + 字节数比对 + 哈希校验，四态 `downloading / stalled / missing / corrupt`；停顿 30 秒断开重试（5/15/45 秒退避），状态落盘 `downloads.json`。
- **单轮预算**：每轮 120 秒 / 60 MB / 6 个对象，超了留到下一轮，基线只为真正落地的项推进；小对象优先。
- **自动续轮**：还有 `downloading/stalled` 就 60 秒后再来一轮，最多 5 次。
- **性能**：`/preview` 不再拉远端对象（1113 ms，原来 85 秒级）；`/state` 不再每次读 1374 个提交（省 347 ms/次）；`/doctor` 只 stat 不读对象。
- **会话**：`resolveCli` 改多候选（配置 → `OPENCODE_CLI` → 旧内置路径 → PATH），都没有就整体跳过会话同步，避免每轮白拉 86 MB 后全部导入失败。
- **修复**：关掉「会话」勾选时台账侧未过滤，生成 `record` 为 null 的推送项导致 `/preview` 崩溃。

## 0.2.6 — 2026-11-17

- 会话跨机可见性：`archiveImported` 默认 false，导入不再归档；会话落地目录用 `fs.realpath` 规范磁盘真实大小写，映射路径不存在时统一落「跨机同步」。
- 导出追赶预算 10 → 30；`/state` 增加 `sessionCacheCount`。

## 0.2.5 — 2026-11-17

- `settings.json` 改投影式同步：哈希、上传、比对只看共享键；应用时合并，项目按路径求并集，`activeProjectId` 不再被另一台机器覆盖。
- 不再同步 Python 产物（`__pycache__`、`*.pyc`）。

## 0.2.4 — 2026-11-16

- 对象文件乱序到达时单条挂起（`deferred`），不再中断整次同步；基线只推进成功项。
- 冲突自动取舍遇远端对象缺失且记录过期（>1 小时）时改判本机胜出并重新上传，避免永久挂起。
- 子会话先于父会话时抛 `PARENT_MISSING`，父会话落地后最多重试 3 轮。

## 0.2.3 — 2026-11-16

- `spawn` 前校验 `cwd` 与 CLI，把 Windows 的 ENOENT 报清楚（「会话目录不存在」/「找不到 OpenCode 可执行文件」）。
- 导入 404（`SessionNotFoundError`）不再中断同步。

## 0.2.0 — 2026-11

- 提交式增量同步：`commits/` + 内容寻址 `objects/`，按 baseline 三方比对，支持删除提案与冲突解决。
