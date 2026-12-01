#!/usr/bin/env node
/**
 * sunder release — 一次成型发布器。
 *
 * 固定顺序（顺序本身就是防线，不要重排）：
 *   check + test -> bump -> CHANGELOG -> 打包 -> commit -> tag -> push -> GitHub Release -> 快照分支
 *
 * 三条从别的项目踩坑里换来的硬规则：
 *   1. **成功判据是最后一行 JSON `{"stage":"released"}`**，不是退出码。
 *      Windows 上 git 把进度写到 stderr，把 stderr 当失败会误判。
 *   2. **tag 已存在就跳过，绝不 -f**：覆盖 tag 会让已发布的资产对不上源码。
 *   3. **TLS 抖动重试 5 次**：`OpenSSL SSL_read: unexpected eof` 是本机常态，
 *      配合 HTTP/1.1 + schannel 后端再重试，比换代理快。
 *
 * 用法:
 *   node scripts/release.mjs                      # patch 位 +1，完整发布
 *   node scripts/release.mjs --bump minor
 *   node scripts/release.mjs --version 1.2.3
 *   node scripts/release.mjs --notes "本次重点"    # 追加到 CHANGELOG 小节
 *   node scripts/release.mjs --dry-run            # 只打印计划
 *   node scripts/release.mjs --pack-only          # 只出 zip，不碰 git
 *   node scripts/release.mjs --no-push            # 提交与 tag，但不推
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PKG_FILE = path.join(ROOT, "package.json");
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");
const RELEASES = path.join(ROOT, "releases");

/** Windows 上让 git 走 HTTP/1.1 + schannel，显著降低 TLS eof 概率。 */
const GIT_TUNING = ["-c", "http.version=HTTP/1.1", "-c", "http.postBuffer=524288000", "-c", "http.sslBackend=schannel"];
const STAGE_FILES = [
  "package.json",
  "LICENSE",
  "README.md",
  "CHANGELOG.md",
  "cordis.patch.yml",
  ".gitattributes",
  "lib",
  "bin",
  "scripts",
  "docs",
];

function parseArgs(argv) {
  const out = { bump: "patch", dryRun: false, packOnly: false, noPush: false, notes: "", version: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--pack-only") out.packOnly = true;
    else if (a === "--no-push") out.noPush = true;
    else if (a === "--bump") out.bump = argv[++i] || "patch";
    else if (a === "--version") out.version = String(argv[++i] || "").replace(/^v/, "");
    else if (a === "--notes") out.notes = String(argv[++i] || "");
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

function log(msg) {
  console.log(`[release] ${msg}`);
}

function fail(msg) {
  console.error(`[release] ✗ ${msg}`);
  process.exit(1);
}

/** 跑一个外部命令；返回 {code, out, err}。永不 throw —— 由调用方决定是否致命。 */
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    encoding: "utf8",
    stdio: opts.inherit ? "inherit" : "pipe",
    shell: false,
    env: process.env,
  });
  return {
    code: res.status === null ? -1 : res.status,
    out: res.stdout ?? "",
    err: res.stderr ?? "",
    error: res.error,
  };
}

function runOrFail(cmd, args, label, opts = {}) {
  const res = run(cmd, args, opts);
  if (res.code !== 0) {
    fail(`${label || cmd} 失败（exit ${res.code}）\n${res.err || res.out || ""}`);
  }
  return res;
}

/** 带重试的执行：只对网络类命令用（push / gh release）。 */
function runRetry(cmd, args, label, attempts = 5, opts = {}) {
  let last = null;
  for (let i = 1; i <= attempts; i += 1) {
    const res = run(cmd, args, opts);
    if (res.code === 0) {
      if (i > 1) log(`${label || cmd} 第 ${i} 次成功`);
      return res;
    }
    last = res;
    const text = `${res.err} ${res.out}`;
    const retriable = /SSL_read|unexpected eof|RPC failed|early EOF|Could not resolve host|timed out|Connection reset|502|503/i.test(text);
    log(`${label || cmd} 第 ${i}/${attempts} 次失败${retriable ? "（可重试）" : "（不可重试）"}: ${(res.err || res.out).trim().split("\n")[0]}`);
    if (!retriable) break;
    if (i < attempts) spawnSync(process.platform === "win32" ? "cmd" : "sleep", process.platform === "win32" ? ["/c", "timeout", "/t", "3", "/nobreak>nul"] : ["3"], { stdio: "ignore" });
  }
  fail(`${label || cmd} 重试耗尽\n${(last?.err || last?.out || "").trim()}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function bumpVersion(version, kind) {
  const [maj, min, pat] = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  if (kind === "major") return `${maj + 1}.0.0`;
  if (kind === "minor") return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** 在 CHANGELOG 顶部插入一节。找不到锚点就插到第一个 `## ` 之前。 */
function insertChangelog(version, notes) {
  const today = new Date().toISOString().slice(0, 10);
  const body =
    `## [${version}] - ${today}\n\n` +
    (notes ? notes.trim() + "\n\n" : "") +
    `- 详见仓库标签 v${version} 与 releases/ 下的打包产物。\n\n`;

  if (!fs.existsSync(CHANGELOG)) {
    fs.writeFileSync(CHANGELOG, `# Changelog\n\n${body}`, "utf8");
    return;
  }
  const text = fs.readFileSync(CHANGELOG, "utf8");
  if (text.includes(`## [${version}]`)) {
    log(`CHANGELOG 已有 ${version} 小节，跳过`);
    return;
  }
  const idx = text.indexOf("\n## ");
  const next = idx === -1 ? `${text.trimEnd()}\n\n${body}` : `${text.slice(0, idx + 1)}${body}${text.slice(idx + 1)}`;
  const tmp = `${CHANGELOG}.tmp`;
  fs.writeFileSync(tmp, next, "utf8");
  fs.renameSync(tmp, CHANGELOG);
}

function stagePackage() {
  const staging = path.join(RELEASES, `.staging-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const copied = [];
  for (const item of STAGE_FILES) {
    const src = path.join(ROOT, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(staging, item), { recursive: true });
    copied.push(item);
  }
  // 包里不该有本地产物 / 大体积配图（docs/cards 只服务小红书，不进 npm 包）
  for (const junk of [".state", "releases", "node_modules", ".git", "docs/cards"]) {
    fs.rmSync(path.join(staging, junk), { recursive: true, force: true });
  }
  return { staging, copied };
}

function makeZip(version) {
  fs.mkdirSync(RELEASES, { recursive: true });
  const zip = path.join(RELEASES, `dsh-sunder-v${version}.zip`);
  fs.rmSync(zip, { force: true });
  const { staging, copied } = stagePackage();
  log(`打包内容: ${copied.join(", ")}`);

  // 优先用系统 tar（Windows 10+ 自带 bsdtar，-a 按扩展名选格式）
  let res = run("tar", ["-a", "-c", "-f", zip, "-C", staging, "."]);
  if (res.code !== 0) {
    log("tar 不可用，回退 PowerShell Compress-Archive");
    res = run("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Compress-Archive -Path '${staging.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`,
    ]);
  }
  fs.rmSync(staging, { recursive: true, force: true });
  if (res.code !== 0) fail(`打包失败: ${res.err || res.out}`);

  const size = fs.existsSync(zip) ? fs.statSync(zip).size : 0;
  if (size < 1024) fail(`打包产物异常（${size} 字节，疑似被占用或空包）: ${zip}`);
  log(`产物: ${path.relative(ROOT, zip)} (${size} 字节)`);
  return { zip, size };
}

function gitInfo() {
  const inside = run("git", ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0) fail("当前目录不是 git 仓库，先 git init");
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim() || "main";
  const remote = run("git", ["remote", "get-url", "origin"]);
  const status = run("git", ["status", "--porcelain"]).out.trim();
  return { branch, hasRemote: remote.code === 0, remote: remote.out.trim(), dirty: Boolean(status) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "用法: node scripts/release.mjs [--bump patch|minor|major] [--version x.y.z] [--notes 文本] [--dry-run] [--pack-only] [--no-push]",
    );
    return;
  }

  const pkg = readJson(PKG_FILE);
  const current = pkg.version;
  const next = args.version || bumpVersion(current, args.bump);
  const tag = `v${next}`;

  log(`包名: ${pkg.name}`);
  log(`版本: ${current} -> ${next}`);
  if (args.notes) log(`备注: ${args.notes}`);

  if (args.dryRun) {
    log("dry-run：只打印计划，不执行");
    log("1) node --check 全部入口");
    log("2) node --test");
    log(`3) package.json version = ${next}`);
    log(`4) CHANGELOG 插入 [${next}]`);
    log(`5) 打包 releases/${pkg.name}-${tag}.zip`);
    log(`6) git add -A && git commit -m "release: ${tag}"`);
    log(`7) git tag -a ${tag}（已存在则跳过）`);
    log(`8) git push origin <branch> && git push origin ${tag}`);
    log(`9) gh release create ${tag} <zip>`);
    log(`10) git push origin HEAD:release/${next}`);
    return;
  }

  // ---- 1. 静态检查 + 测试 ----
  log("步骤 1/8: 语法检查 + 单元测试");
  const checkTargets = [
    "lib/prompt.js",
    "lib/detect.js",
    "lib/index.js",
    "lib/api.js",
    "lib/client.js",
    "bin/sunder.mjs",
    "scripts/release.mjs",
    "scripts/reload.mjs",
  ];
  for (const file of checkTargets) {
    runOrFail(process.execPath, ["--check", file], `node --check ${file}`);
  }
  const tests = run(process.execPath, ["--test"], { inherit: false });
  if (tests.code !== 0) fail(`测试未通过\n${tests.out}\n${tests.err}`);
  const passLine = (tests.out.match(/(?:^|\s)pass (\d+)/m) || [])[1] || "?";
  log(`测试通过: ${passLine} 条`);

  // ---- 2. 版本号 ----
  log("步骤 2/8: 写入版本号");
  pkg.version = next;
  writeJson(PKG_FILE, pkg);

  // ---- 3. CHANGELOG ----
  log("步骤 3/8: 更新 CHANGELOG");
  insertChangelog(next, args.notes);

  // ---- 4. 打包 ----
  log("步骤 4/8: 打包");
  const { zip, size } = makeZip(next);

  if (args.packOnly) {
    log("pack-only：到此为止（未触碰 git）");
    console.log(JSON.stringify({ stage: "packed", version: next, zip: path.relative(ROOT, zip), size }, null, 2));
    return;
  }

  // ---- 5. commit ----
  const info = gitInfo();
  log(`步骤 5/8: 提交（分支 ${info.branch}${info.hasRemote ? "，远端 " + info.remote : "，无远端"}）`);
  if (!info.hasRemote && !args.noPush) fail("没有 origin 远端；先 gh repo create 或 --no-push");
  runOrFail("git", ["add", "-A"], "git add");
  const commit = run("git", ["-c", "user.name=xiaobu573040026", "-c", "user.email=xiaobu573040026@users.noreply.github.com", "commit", "-m", `release: ${tag}`]);
  if (commit.code !== 0 && !/nothing to commit|no changes added/i.test(commit.out + commit.err)) {
    fail(`git commit 失败\n${commit.err || commit.out}`);
  }

  // ---- 6. tag ----
  log(`步骤 6/8: 打标签 ${tag}`);
  const exists = run("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]);
  if (exists.code === 0) {
    log(`标签 ${tag} 已存在，跳过（绝不覆盖）`);
  } else {
    runOrFail("git", ["-c", "user.name=xiaobu573040026", "-c", "user.email=xiaobu573040026@users.noreply.github.com", "tag", "-a", tag, "-m", `sunder ${tag}`], "git tag");
  }

  if (args.noPush) {
    log("no-push：已提交并在本地打标签，未推送");
    console.log(JSON.stringify({ stage: "local", version: next, zip: path.relative(ROOT, zip), size }, null, 2));
    return;
  }

  // ---- 7. push ----
  log(`步骤 7/8: 推送 ${info.branch} 与 ${tag}`);
  runRetry("git", [...GIT_TUNING, "push", "origin", info.branch], "git push branch");
  runRetry("git", [...GIT_TUNING, "push", "origin", tag], "git push tag");

  // ---- 8. GitHub Release + 快照分支 ----
  log("步骤 8/8: 创建 GitHub Release");
  const notesText = args.notes
    ? `${args.notes}\n\n打包产物见附件。`
    : `sunder ${tag}\n\n打包产物见附件。`;
  const ghCheck = run("gh", ["auth", "status"]);
  if (ghCheck.code !== 0) fail("gh 未登录，先 gh auth login");
  const existing = run("gh", ["release", "view", tag, "--json", "tagName"]);
  if (existing.code === 0) {
    log(`Release ${tag} 已存在，改为覆盖上传资产`);
    runRetry("gh", ["release", "upload", tag, zip, "--clobber"], "gh release upload");
  } else {
    runRetry("gh", ["release", "create", tag, zip, "--title", `sunder ${tag}`, "--notes", notesText], "gh release create");
  }
  runRetry("git", [...GIT_TUNING, "push", "origin", `HEAD:release/${next}`], "git push snapshot branch");

  console.log(
    JSON.stringify(
      { stage: "released", name: pkg.name, version: next, tag, zip: path.relative(ROOT, zip), size, branch: info.branch },
      null,
      2,
    ),
  );
}

main();
