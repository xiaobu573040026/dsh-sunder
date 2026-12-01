# 发布流程

## 一条命令

```bash
node scripts/release.mjs
```

默认做：`check → test → patch 位 +1 → CHANGELOG → 打包 → commit → tag → push → GitHub Release → 快照分支`。

## 参数

| 参数 | 作用 |
| --- | --- |
| `--bump patch\|minor\|major` | 版本位，默认 patch |
| `--version 1.2.3` | 直接指定版本（覆盖 --bump） |
| `--notes "文本"` | 写进 CHANGELOG 小节与 Release 描述 |
| `--dry-run` | 只打印十步计划，不动任何文件 |
| `--pack-only` | 只出 zip，不碰 git |
| `--no-push` | 提交 + 打标签，但不推送 |

## 成功判据

**看最后一行 JSON：**

```json
{
  "stage": "released",
  "name": "dsh-sunder",
  "version": "0.1.1",
  "tag": "v0.1.1",
  "zip": "releases\\dsh-sunder-v0.1.1.zip",
  "size": 48213,
  "branch": "main"
}
```

`stage` 的取值：`released`（全成）/ `packed`（--pack-only）/ `local`（--no-push）。

**不要看退出码。** Windows 上 git 把进度信息写到 stderr，"有 stderr" 不等于"失败"。

## 三条硬规则

1. **tag 已存在就跳过，绝不 `-f`。**
   覆盖 tag 会让已发布的 Release 资产与源码对不上，事后无法审计。脚本用 `git rev-parse -q --verify refs/tags/<tag>` 先探测。

2. **TLS 抖动重试 5 次。**
   `OpenSSL SSL_read: unexpected eof` 在本机是常态。脚本已带 `-c http.version=HTTP/1.1 -c http.postBuffer=524288000 -c http.sslBackend=schannel`，并对网络类错误自动重试。

3. **产物 < 1024 字节判失败。**
   zip 为 0 字节通常是文件被占用（编辑器/杀软正在读）或 tar 参数写错。脚本会直接 fail 而不是推一个空包上去。

## 已知故障与处理

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `OpenSSL SSL_read: unexpected eof` | TLS 抖动 / 网络不稳 | 脚本自动重试；仍失败就重跑整条命令（幂等） |
| `tag already exists` | 上次发布中断在 tag 之后 | 脚本跳过；如需重发，用 `--version` 换个版本号，不要删 tag |
| 资产 0 字节 | zip 被占用 | 关掉资源管理器预览，重跑 `--pack-only` 确认产物正常 |
| 中文变 `?` | 用 PowerShell `Set-Content` 写文件用了非 UTF-8 | **本项目所有中文文件必须用编辑工具写**，不要用 shell 重定向 |
| `Committer identity unknown` | 未配全局 git 身份 | 脚本已用 `-c user.name=... -c user.email=...` 内联指定，不依赖全局配置 |
| `gh: not logged in` | 未登录 | `gh auth login`，凭据走系统凭据管理器，**不要把 token 写进脚本** |
| `pnpm add link:` 卡住 | 首次解析全部依赖需要网络 | 已 `--prefer-offline`；卡超过 10 分钟改在 DSH 退出状态下跑 |

## 发布前检查清单

- [ ] `node --test` 全绿
- [ ] `node scripts/release.mjs --dry-run` 看一遍计划
- [ ] `README.md` 的版本徽章与 `package.json` 一致（脚本只 bump package.json）
- [ ] 若改了 `lib/client.js`，确认面板在深色/浅色主题下都能看清
- [ ] 若改了政策段文本，跑一次 `node --test test/prompt.test.mjs`（有 6 条守卫）
- [ ] `CHANGELOG.md` 新小节里的 `--notes` 是否说得清"为什么改"，而不只是"改了什么"

## 快照分支

每次发布会额外推一个 `release/<version>` 分支，内容是那一版的确切状态。
用途：用户装 `v0.1.3` 出问题时，可以直接 `git diff release/0.1.2 release/0.1.3` 看两版差异，不用翻 commit 历史。
