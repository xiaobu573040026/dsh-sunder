#!/usr/bin/env node
/**
 * sunder reload — 装配检查器。
 *
 * 存在的理由：DSH 插件的失败模式几乎都不是"代码报错"，而是**装了但没被加载**：
 *   - 加进了 dependencies 但没进 dsh.profile.bundles  -> 永远不 apply
 *   - 进了 bundles 但宿主没重启                        -> 进程里没有这段代码
 *   - 加载了但 section 被宿主拒绝                      -> 面板显示"未注册"
 * 这三种在日志里都不显眼，所以这里一次性把它们分开报出来，并给出下一步动作。
 *
 * 它只读不写：不装插件、不改 profile、不杀进程。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
const NAME = PKG.name;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function resolveProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR;
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".dsh");
  const profile = process.env.DSH_PROFILE || "desktop";
  return path.join(home, "profiles", profile);
}

function line(ok, label, detail) {
  console.log(`${ok === true ? "✓" : ok === false ? "✗" : "•"} ${label}${detail ? "  " + detail : ""}`);
}

function tailEvents(file, limit) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    return lines.slice(-limit).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function stateDir() {
  if (process.env.DSH_SUNDER_STATE) return path.resolve(process.env.DSH_SUNDER_STATE);
  return path.join(PKG_ROOT, ".state");
}

function main() {
  const profileDir = resolveProfileDir();
  const profilePkg = readJson(path.join(profileDir, "package.json"));

  console.log(`sunder reload  ·  v${PKG.version}`);
  console.log(`包目录:      ${PKG_ROOT}`);
  console.log(`profile 目录: ${profileDir}`);
  console.log("");

  if (!profilePkg) {
    line(false, "profile/package.json 不存在", profileDir);
    console.log("\n结论: 找不到 profile，无法判断装配状态。设 DSH_PROFILE_DIR 指向真实 profile。");
    return 1;
  }

  const deps = profilePkg.dependencies || {};
  const depSpec = deps[NAME];
  const bundles = profilePkg?.dsh?.profile?.bundles || [];
  const inBundles = bundles.includes(NAME);
  const linked = fs.existsSync(path.join(profileDir, "node_modules", NAME, "package.json"));

  line(Boolean(depSpec), "已加入 dependencies", depSpec || "缺失");
  line(linked, "node_modules 里有软链/实体", linked ? "ok" : "未安装（需要 pnpm install）");
  line(inBundles, "已加入 dsh.profile.bundles", inBundles ? `第 ${bundles.indexOf(NAME) + 1} 位` : "缺失 -> 不会 apply");

  const sd = stateDir();
  const events = tailEvents(path.join(sd, "events.jsonl"), 400);
  const applies = events.filter((e) => e.kind === "apply");
  const sections = events.filter((e) => e.kind === "section");
  const injects = events.filter((e) => e.kind === "inject");
  const lastApply = applies[applies.length - 1];

  console.log("");
  line(applies.length > 0 ? true : false, "宿主执行过 apply", lastApply ? `${lastApply.t} · v${lastApply.version}` : "无记录 -> 插件从未被加载");
  line(sections.length > 0 ? true : false, "政策段注册成功", sections.length ? `${sections.length} 次（最近 order=${sections[sections.length - 1].order}）` : "无记录");
  line(injects.length > 0 ? true : null, "发生过请求侧注入", injects.length ? `${injects.length} 次` : "还没有 LLM 调用（发一条消息再看）");
  console.log(`  事件文件: ${path.join(sd, "events.jsonl")}`);

  const ready = Boolean(depSpec) && linked && inBundles && applies.length > 0 && sections.length > 0;
  console.log("");
  if (ready) {
    console.log("结论: 已装配且已加载。改配置不需要重启（宿主每 1s 内重读 config.json）。");
    console.log("自证: node bin/sunder.mjs verify");
    return 0;
  }

  console.log("结论: 还没装好。按顺序执行：");
  if (!depSpec) console.log(`  1) 在 ${profileDir} 里执行: pnpm add link:${PKG_ROOT.replace(/\\/g, "/")}`);
  if (!linked) console.log(`  1) 同上（安装后 node_modules/${NAME} 会出现）`);
  if (!inBundles) console.log(`  2) 把 "${NAME}" 加进 ${path.join(profileDir, "package.json")} 的 dsh.profile.bundles 数组`);
  if (applies.length === 0 || sections.length === 0) console.log(`  3) 完全退出 DSH（不是关窗口）后重新打开，再跑一次本命令`);
  return 1;
}

process.exitCode = main();
