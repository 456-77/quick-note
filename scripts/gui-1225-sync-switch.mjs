// GUI 回归（0.40.17，12-25 用户反馈「切换了仓库然后切回来，手动点击同步报错请先
// 选择仓库」）：
//   1) 切换仓库后同步状态还在异步读盘（本测试用 CDP 包装 invoke 延迟
//      sync_state_load / sync_state_load_for 模拟）的窗口里点「立即同步」：
//      修复前直接误报「云同步：请先选择仓库」；修复后挂起请求、引擎建好后自动
//      补跑一轮（出现同步失败/同步中的真实状态），全程不再出现「请先选择仓库」；
//   2) 状态文件损坏（stateError）时点「立即同步」：超时后提示真实原因
//      「同步状态文件无法解析…」，同样不再误报「请先选择仓库」。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1225-sync-switch.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9563");
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体`);
  process.exit(2);
}

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const vaultKey = (v) =>
  v
    .replace(/[\\/]+/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_\-\u4e00-\u9fff]/g, "~");

const work = join(tmpdir(), `qn-syncswitch-${Date.now()}`);
const vaultA = join(work, "vault-A");
const vaultB = join(work, "vault-B");
const udf = join(work, ".udf");
for (const dir of [vaultA, vaultB, udf]) mkdirSync(dir, { recursive: true });
writeFileSync(join(vaultA, "a.md"), "# A 仓库\n\nAAA\n", "utf8");
writeFileSync(join(vaultB, "b.md"), "# B 仓库\n\nBBB\n", "utf8");

const keyA = vaultKey(vaultA);

// 清理 gui-test 同步状态（测试实例不能连真实服务器；结束恢复）并写入假后端配置：
// 账号已配置 + A 仓库开着自动同步（复现用户环境）
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
const backupNames = existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : [];
for (const name of backupNames) {
  copyFileSync(join(appConfigDir, name), join(backupDir, name));
  rmSync(join(appConfigDir, name), { force: true });
}
const baseState = {
  vault: "",
  serverUrl: "http://127.0.0.1:1",
  username: "testuser",
  password: "testpass",
  enabled: false,
  scope: "folder",
  vaultName: "",
  cursor: 0,
  hashes: {},
  attachmentHashes: {},
  attachmentStamps: {},
  lastSyncAt: 0,
  refreshToken: "",
  pendingConflicts: [],
  enabledByVault: { [keyA]: true },
};
const sharedFile = join(appConfigDir, "sync-state.json");
const perVaultAFile = join(appConfigDir, `sync-state-${keyA}.json`);
writeFileSync(sharedFile, JSON.stringify({ ...baseState, vault: vaultA }, null, 2), "utf8");
writeFileSync(
  perVaultAFile,
  JSON.stringify({ ...baseState, vault: vaultA, enabled: true, enabledByVault: { [keyA]: true } }, null, 2),
  "utf8",
);

const child = spawn(exe, [vaultA], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  },
  stdio: "ignore",
});

let ws = null;
let nextId = 1;
const cdp = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const onMessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      ws.removeEventListener("message", onMessage);
      msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result);
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (expr, timeoutMs, pollMs = 150) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
};
process.on("exit", cleanup);

const waitReady = async () => {
  const ready = await waitFor(
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  return !!ready;
};

const pillText = () => evaluate(`document.querySelector('.vault-pill')?.textContent ?? ''`);
const syncText = () => evaluate(`document.querySelector('.sync-status')?.textContent ?? ''`);

const clickRecent = async (namePart) => {
  await evaluate(`document.querySelector('.vault-pill')?.click(); true`);
  await sleep(350);
  const clicked = await evaluate(`(() => {
    const btn = [...document.querySelectorAll('.vault-menu-item button')].find((b) => (b.textContent ?? '').includes(${JSON.stringify(namePart)}));
    btn?.click();
    return !!btn;
  })()`);
  return clicked;
};

/** 记录所有出现过的错误横幅文本（轮询期间 MutationObserver 落进 window.__qnBanners）。 */
const banners = () =>
  evaluate(`JSON.stringify(window.__qnBanners ?? [])`).then((s) => JSON.parse(s));

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target = pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  check(await waitReady(), "应用启动并打开仓库 A");

  // 设置「切换仓库直接在当前窗口切换」+ 最近仓库 [B, A] 后重载
  await evaluate(`(() => {
    const raw = localStorage.getItem('quicknote.settings');
    const s = raw ? JSON.parse(raw) : {};
    s.vaultOpenMode = 'current';
    localStorage.setItem('quicknote.settings', JSON.stringify(s));
    localStorage.setItem('quicknote.vaultRecents', JSON.stringify([${JSON.stringify(vaultB)}, ${JSON.stringify(vaultA)}]));
    return true;
  })()`);
  await cdp("Page.reload", { ignoreCache: true });
  await sleep(900);
  check(await waitReady(), "重载后打开仓库 A");
  await sleep(600);
  check((await pillText()) === "vault-A", "当前仓库为 A", await pillText());
  // 横幅监听器：记录测试期间出现过的所有错误提示
  await evaluate(`(() => {
    window.__qnBanners = [];
    const push = () => {
      document.querySelectorAll('.banner-error span').forEach((s) => {
        const t = (s.textContent ?? '').trim();
        if (t && !window.__qnBanners.includes(t)) window.__qnBanners.push(t);
      });
    };
    push();
    window.__qnBannerObs = new MutationObserver(push);
    window.__qnBannerObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    return true;
  })()`);

  // ---- ① 切到 B
  check(await clickRecent("vault-B"), "从仓库菜单切到 B");
  await sleep(1600);
  check((await pillText()) === "vault-B", "当前仓库变为 B", await pillText());

  // ---- ② 模拟切回 A 时同步状态读盘慢（把 sync_state_load* 延迟 1200ms）
  await evaluate(`(() => {
    const internal = window.__TAURI_INTERNALS__;
    if (!internal || !window.__qnOrigInvoke) {
      window.__qnOrigInvoke = internal.invoke;
      internal.invoke = (cmd, args, opts) => {
        if (cmd === 'sync_state_load' || cmd === 'sync_state_load_for') {
          return new Promise((resolve, reject) => {
            setTimeout(() => Promise.resolve(window.__qnOrigInvoke(cmd, args, opts)).then(resolve, reject), 1200);
          });
        }
        return window.__qnOrigInvoke(cmd, args, opts);
      };
    }
    return true;
  })()`);
  check(await clickRecent("vault-A"), "从仓库菜单切回 A");
  // 不等加载完成：立刻点状态栏的「立即同步」（syncNow）
  await sleep(60);
  await evaluate(`document.querySelector('.sync-status')?.click(); true`);
  await sleep(350);
  const early = await evaluate(
    `JSON.stringify([...document.querySelectorAll('.banner-error span')].map((n) => n.textContent ?? ''))`,
  );
  check(!early.includes("请先选择仓库"), "加载窗口内点同步：不误报「请先选择仓库」", early);

  // 等延迟结束 → 引擎建好 → 挂起请求自动补跑（假后端 127.0.0.1:1 连接失败）
  const reran = await waitFor(
    `(window.__qnBanners ?? []).some((b) => b.includes('无法连接同步服务器')) || (document.querySelector('.sync-status')?.textContent ?? '').includes('同步中')`,
    6000,
    200,
  );
  check(!!reran, "等待引擎就绪后自动补跑同步（进入同步或出现连接失败提示）", JSON.stringify(await banners()));
  await sleep(400);
  const all1 = await banners();
  check(!all1.some((b) => b.includes("请先选择仓库")), "全程没有出现「请先选择仓库」", JSON.stringify(all1));

  // 还原 invoke 包装、清掉已出现的失败横幅
  await evaluate(`(() => {
    try {
      if (window.__qnOrigInvoke) window.__TAURI_INTERNALS__.invoke = window.__qnOrigInvoke;
    } catch {}
    document.querySelectorAll('.banner-error button').forEach((b) => b.click());
    window.__qnBanners = [];
    return true;
  })()`);
  await sleep(300);
  check((await pillText()) === "vault-A", "仍停留在 A 仓库", await pillText());

  // ---- ③ 状态文件损坏（stateError）：点同步给出真实原因而不是「请先选择仓库」
  // 切到 B，再把 A 的 per-vault 状态文件写坏，然后切回 A 触发重读
  check(await clickRecent("vault-B"), "切到 B 准备损坏 A 的状态文件");
  await sleep(1200);
  writeFileSync(perVaultAFile, "{ not valid json", "utf8");
  check(await clickRecent("vault-A"), "切回 A（状态文件已损坏）");
  const stateBanner = await waitFor(
    `[...document.querySelectorAll('.banner-error span')].some((s) => (s.textContent ?? '').includes('同步状态文件无法解析'))`,
    6000,
  );
  check(!!stateBanner, "切回后显示状态文件无法解析的提示");
  await evaluate(`document.querySelector('.sync-status')?.click(); true`);
  const reasonBanner = await waitFor(
    `(window.__qnBanners ?? []).some((b) => b.includes('云同步：同步状态文件无法解析'))`,
    5000,
    200,
  );
  check(!!reasonBanner, "点同步 2.5s 后给出真实原因（状态文件无法解析）而不是「请先选择仓库」", JSON.stringify(await banners()));
  const all2 = await banners();
  check(!all2.some((b) => b === "云同步：请先选择仓库"), "状态文件损坏场景也未出现误导的「请先选择仓库」", JSON.stringify(all2));
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    for (const name of readdirSync(appConfigDir)) {
      if (name.startsWith("sync-state") && !backupNames.includes(name)) {
        rmSync(join(appConfigDir, name), { force: true });
      }
    }
    for (const name of readdirSync(backupDir)) {
      copyFileSync(join(backupDir, name), join(appConfigDir, name));
    }
  } catch {}
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
}

console.log(failures === 0 ? "\n切仓库后手动同步不误报 + 自动补跑验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
