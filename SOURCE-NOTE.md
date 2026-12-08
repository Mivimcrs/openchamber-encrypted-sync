# 源码快照说明（v0.2.3）

这份目录是从本机安装副本 `~/.config/openchamber/extensions/encrypted-sync/`
（OpenChamber 2.7.2，2026-11-16 打补丁后）原样复制出来的**可再打包快照**。

## 哪些是源码，哪些是构建产物

| 路径 | 性质 |
|---|---|
| `service/*.mjs` | **真源码**，运行时由宿主直接以 ESM 加载，改完重启扩展服务即生效 |
| `panel/index.html`、`status/index.html` | 页面骨架，可直接改 |
| `panel/main.js`、`status/main.js` | **esbuild 打包产物**，本机没有其 TS/JS 源码，禁止手改（会被下次构建覆盖，也没有构建链可复现） |
| `package.json`、`icon.svg`、`README.md` | 清单与静态资源 |

## 与原版的差异（相对 0.2.2）

- `service/sessions.mjs`：spawn 前校验 `cwd` / `cli`；`ensureLocation` 不再吞 mkdir 错误；导入 404 识别为 `PARENT_MISSING`。
- `service/engine.mjs`：apply 逐条容错，子会话挂起后最多重试 3 轮；`baseline` 只推进成功项。
- `service/main.mjs`：日志与 `/state` 增加逐项失败信息。

完整 diff 见 `..\..\补丁\encrypted-sync-0.2.3.patch`。

## 重新打包

```
pwsh .\..\..\打包\make-zip.ps1
```

产物输出到 `..\..\发布\encrypted-sync-<version>.zip`。

## 注意

- 本快照不是从源码工程构建的：面板/状态页 bundle 无法重建。若原工程还在别处，应把 `补丁\*.patch` 应用回工程再正式构建。
- 安装 zip 时宿主按 `contributes.panel.id`（`encrypted-sync`）识别，重打包不会改变数据目录与授权记录。
