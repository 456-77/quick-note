// GUI 回归（0.40.9）：AI agent 业务领域工具（语句库 / 工时记录 / 标签 / 单词本 / 待办）
//
// 场景：mock agent 连续执行 27 次工具调用（覆盖全部 17 个新工具：读/写/改/删），
// 全程「完全访问」不弹确认。核对：
//   1) 27 个工具结果全部 ok，且读工具返回了正确内容（工具结果 JSON 由 mock 收齐）；
//   2) 真实落盘：语句库 DDL + Java 实体、工时记录表格写回、笔记标签行、单词本墓碑、
//      每日待办 JSON；
//   3) 改动不产生任何备份文件；
//   4) AI 面板最终展示完整回复。
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1225-ai-domain-tools.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9559");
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 工具调用脚本
// 每轮请求按 tool 消息数量推进；call_0..call_26 与下标一一对应。
const script = [
  // 语句库（DDL + Java）：新增 → 搜索核对 → 改正文与标签 → 搜索核对 → 删除
  {
    name: "add_library_entry",
    args: { text: "CREATE TABLE t_agent (id BIGINT);", tags: ["Agent项目"], mode: "append" },
  },
  {
    name: "add_library_entry",
    args: { text: "public class AgentEntity {\n  private Long id;\n}", tags: ["Agent实体"] },
  },
  { name: "search_library", args: { query: "t_agent", kind: "ddl" } },
  { name: "search_library", args: { query: "AgentEntity", kind: "java" } },
  {
    name: "update_library_entry",
    args: {
      kind: "ddl",
      name: "t_agent",
      occurrence: 0,
      text: "CREATE TABLE t_agent (id BIGINT, name VARCHAR(50));",
      tags: ["Agent项目", "已更新"],
    },
  },
  { name: "search_library", args: { query: "t_agent", tag: "已更新" } },
  { name: "delete_library_entry", args: { kind: "ddl", name: "t_agent", occurrence: 0 } },
  { name: "delete_library_entry", args: { kind: "java", name: "AgentEntity", occurrence: 0 } },
  // 工时记录：新增 12.22（自动合计）→ append 追加 → 替换 12.21 → 删除 12.10 → 读取核对
  {
    name: "write_worklog_day",
    args: {
      date: "12.22",
      items: [
        { hours: 4, content: "任务A\n第二行" },
        { hours: 2, content: "任务B" },
      ],
    },
  },
  {
    name: "write_worklog_day",
    args: { date: "12.22", mode: "append", items: [{ hours: 1, content: "追加任务" }], hours: 7 },
  },
  {
    name: "write_worklog_day",
    args: { date: "12.21", mode: "replace", hours: 5, items: [{ hours: 5, content: "改写21" }] },
  },
  { name: "delete_worklog_day", args: { date: "12.10" } },
  { name: "read_worklog", args: {} },
  // 标签：列全部 → 改笔记标签 → 看该笔记标签
  { name: "list_tags", args: {} },
  { name: "edit_note_tags", args: { path: "测试笔记.md", add: ["Agent新标签"], remove: ["旧标签"] } },
  { name: "list_tags", args: { path: "测试笔记.md" } },
  // 单词本：新增（大写自动转小写）→ 改备注/标记已掌握 → 搜索核对 → 删除（墓碑）
  {
    name: "add_vocabulary_word",
    args: { word: "Serendipity", meaning: "意外发现", note: "agent 测试", phonetic: "/ˌserənˈdɪpəti/" },
  },
  { name: "update_vocabulary_word", args: { word: "serendipity", note: "已更新备注", learned: true } },
  { name: "list_vocabulary", args: { query: "serendipity" } },
  { name: "remove_vocabulary_word", args: { word: "serendipity" } },
  // 待办：加 A → 改 A（文字+完成）→ 加 B → 列表看原始 index → 昨天加一条 → allOpen → 删除 A
  { name: "add_todo", args: { text: "Agent待办A", date: "2026-12-22" } },
  { name: "update_todo", args: { index: 0, text: "Agent待办A-改", done: true, date: "2026-12-22" } },
  { name: "add_todo", args: { text: "Agent待办B", date: "2026-12-22" } },
  { name: "list_todos", args: { date: "2026-12-22", includeDone: true } },
  { name: "add_todo", args: { text: "昨日任务", date: "2026-12-21" } },
  { name: "list_todos", args: { allOpen: true } },
  { name: "delete_todo", args: { index: 0, date: "2026-12-22" } },
];

// ---------------------------------------------------------------- mock 网关
const requests = [];
const mock = createServer((req, res) => {
  if (req.method === "GET" && String(req.url).endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
    return;
  }
  if (req.method !== "POST" || !String(req.url).endsWith("/chat/completions")) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    requests.push(body);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const step = messages.filter((message) => message?.role === "tool").length;
    const respond = () => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({
            id: "mock-domain",
            object: "chat.completion.chunk",
            created: Date.now(),
            model: "mock-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      if (step < script.length) {
        const item = script[step];
        send({ role: "assistant" });
        send({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${step}`,
              type: "function",
              function: { name: item.name, arguments: "" },
            },
          ],
        });
        send({
          role: "assistant",
          tool_calls: [{ index: 0, function: { arguments: JSON.stringify(item.args) } }],
        });
        send({ role: "assistant" }, "tool_calls");
      } else {
        send({ role: "assistant", content: "所有领域工具已执行完成。" });
        send({ role: "assistant" }, "stop");
      }
      res.write("data: [DONE]\n\n");
      res.end();
    };
    // 给上一个工具留 80ms 让弹窗/防抖落盘在下一轮工具执行前完成（模拟真实模型延迟）
    if (step < script.length) setTimeout(respond, 80);
    else respond();
  });
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 夹具
const work = join(tmpdir(), `qn-domain-${Date.now()}`);
const vault = join(work, "vault-domain").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, ".quicknote"), { recursive: true });
mkdirSync(join(vault, "工作文件", "工作记录"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n#旧标签\n\n正文段落：hello agent。\n", "utf8");
writeFileSync(
  join(vault, ".quicknote", "数据库表DDL.md"),
  "# 数据库表DDL\n\n```sql\nCREATE TABLE t_old (id BIGINT);\n```\n",
  "utf8",
);
writeFileSync(
  join(vault, ".quicknote", "Java实体.md"),
  "# Java实体\n\n```java\npublic class OldEntity {\n}\n```\n",
  "utf8",
);
writeFileSync(
  join(vault, "工作文件", "工作记录", "工时记录.md"),
  [
    "# 工时记录",
    "",
    "| 时间 | 工时 | 内容 |",
    "| --- | --- | --- |",
    "| 12.21 | 8 | 4：熟悉环境<br>4：写代码 |",
    "| 12.10 | 3 | 3：学习 |",
    "",
  ].join("\n"),
  "utf8",
);

// 隔离同步状态与账户级单词本（测试实例不能连真实服务器；结束恢复）
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "config-backup");
mkdirSync(backupDir, { recursive: true });
const managedConfigName = (name) =>
  name.startsWith("sync-state") || name === "vocabulary.md" || name === "vocabulary-migrated.json";
for (const name of readdirSync(appConfigDir)) {
  if (!managedConfigName(name)) continue;
  copyFileSync(join(appConfigDir, name), join(backupDir, name));
  rmSync(join(appConfigDir, name), { force: true });
}

const child = spawn(exe, [vault], {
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
const cdp = (ws, method, params = {}) =>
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
const evaluate = async (ws, expression) => {
  const r = await cdp(ws, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (ws, expression, timeoutMs, pollMs = 200) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expression).catch(() => false);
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
  try {
    mock.close();
  } catch {}
};

const readSafe = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const waitDisk = async (predicate, timeoutMs = 8000, pollMs = 200) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    try {
      if (predicate()) return true;
    } catch {}
    await sleep(pollMs);
  }
  return false;
};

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
  await cdp(ws, "Runtime.enable");
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch {}

  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "应用启动并打开测试仓库");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 15000);
  check(!!vaultKey, "仓库键已落盘");

  // 注入 AI 网关配置（旧字段迁移同 gui-1210/1222）后 reload
  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "mock-model",
        aiModelList: ["mock-model"],
        aiExtraHeaders: "",
        aiWebMode: "tool",
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(900);
  await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    20000,
  );

  // 打开测试笔记（标签编辑走激活编辑器通道 → 自动保存）
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes('测试笔记.md'));
      row?.click();
      return !!row;
    })()`,
  );
  const noteOpen = await waitFor(
    ws,
    `[...document.querySelectorAll('.cm-line')].some((n) => n.textContent.includes("hello agent"))`,
    15000,
  );
  check(!!noteOpen, "测试笔记已打开");
  await sleep(700);

  // 打开 AI 面板（快捷键事件走全局绑定）
  await evaluate(ws, `(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", code: "KeyI", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`);
  check(
    !!(await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 10000)),
    "打开 AI 面板",
  );

  // 切「完全访问」，27 个写工具不弹确认
  await evaluate(ws, `(() => {
    const chip = document.querySelector('.ai-mode-chip');
    if (!chip) return false;
    chip.click();
    return true;
  })()`);
  await sleep(300);
  check(
    (await evaluate(ws, `document.querySelector('.ai-mode-chip')?.textContent ?? ''`)).includes("完全访问"),
    "已切到完全访问",
  );

  // 发送消息
  const typed = await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-panel.is-active .ai-input');
    if (!input) return false;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, "请执行领域工具测试");
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    return true;
  })()`);
  check(!!typed, "输入并发送消息");

  let agentDone = false;
  for (let waited = 0; waited < 45000; waited += 250) {
    const uiDone = await evaluate(
      ws,
      `(() => {
        const msgs = [...document.querySelectorAll('.ai-msg.is-assistant .ai-md')];
        return msgs.some((m) => m.textContent.includes("所有领域工具已执行完成")) && !document.querySelector('.ai-send.is-stop');
      })()`,
    ).catch(() => false);
    if (uiDone && requests.length >= script.length + 1) {
      agentDone = true;
      break;
    }
    await sleep(250);
  }
  check(
    !!agentDone,
    "mock agent 执行 27 次工具调用并返回最终回复",
    `requests=${requests.length}/${script.length + 1}`,
  );

  // ------------------------------------------------------------ 收齐工具结果并核对
  const finalBody = requests[requests.length - 1] ?? {};
  const finalMessages = Array.isArray(finalBody.messages) ? finalBody.messages : [];
  const callNames = new Map();
  for (const message of finalMessages) {
    if (message?.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call?.id && call?.function?.name) callNames.set(call.id, call.function.name);
      }
    }
  }
  const toolResults = [];
  for (const message of finalMessages) {
    if (message?.role !== "tool") continue;
    let parsed = null;
    try {
      parsed = JSON.parse(message.content);
    } catch {}
    toolResults.push({
      id: String(message.tool_call_id ?? ""),
      name: callNames.get(message.tool_call_id) ?? "",
      parsed,
    });
  }
  toolResults.sort((a, b) => {
    const na = Number(a.id.replace(/\D/g, ""));
    const nb = Number(b.id.replace(/\D/g, ""));
    return na - nb;
  });
  check(
    toolResults.length === script.length,
    `收齐 ${script.length} 个工具结果`,
    `实际 ${toolResults.length}`,
  );
  const nameMismatch = toolResults
    .map((item, index) => ({ index, expected: script[index]?.name, actual: item.name }))
    .filter((row) => row.actual && row.expected && row.actual !== row.expected);
  check(nameMismatch.length === 0, "工具调用顺序与脚本一致", JSON.stringify(nameMismatch.slice(0, 3)));

  const failedTools = [];
  toolResults.forEach((item, index) => {
    if (!item.parsed?.ok) {
      failedTools.push(`#${index} ${script[index]?.name}: ${item.parsed?.error ?? "无结果/解析失败"}`);
    }
  });
  check(failedTools.length === 0, "27 个领域工具调用全部 ok", failedTools.join(" | "));

  const resultAt = (index) => {
    const parsed = toolResults[index]?.parsed;
    if (!parsed) return "";
    return [parsed.summary, parsed.data, parsed.error].filter(Boolean).join("\n");
  };

  // ---- 语句库 ----
  check(resultAt(0).includes("已保存") && resultAt(0).includes("数据库表DDL.md"), "add_library_entry（DDL）保存成功", resultAt(0));
  check(resultAt(1).includes("已保存") && resultAt(1).includes("Java实体.md"), "add_library_entry（Java）保存成功", resultAt(1));
  check(
    resultAt(2).includes("t_agent") && resultAt(2).includes("Agent项目") && resultAt(2).includes("CREATE TABLE t_agent"),
    "search_library 搜到新增 DDL 语句",
    resultAt(2).slice(0, 300),
  );
  check(
    resultAt(3).includes("AgentEntity") && resultAt(3).includes("Agent实体") && resultAt(3).includes("public class AgentEntity"),
    "search_library 搜到新增 Java 实体",
    resultAt(3).slice(0, 300),
  );
  check(
    resultAt(5).includes("name VARCHAR(50)") && resultAt(5).includes("已更新") && resultAt(5).includes("occurrence=0"),
    "update_library_entry 改正文 + 标签后搜索命中",
    resultAt(5).slice(0, 400),
  );
  check(resultAt(6).includes("已从") && resultAt(6).includes("删除"), "delete_library_entry（DDL）成功", resultAt(6));
  check(resultAt(7).includes("已从") && resultAt(7).includes("删除"), "delete_library_entry（Java）成功", resultAt(7));

  // ---- 工时记录 ----
  check(resultAt(8).includes("12.22") && resultAt(8).includes("合计 6 小时"), "write_worklog_day 新增 12.22 且按条目自动合计 6 小时", resultAt(8));
  check(
    resultAt(9).includes("12.22") && resultAt(9).includes("合计 7 小时") && resultAt(9).includes("追加任务") && resultAt(9).includes("3 条"),
    "write_worklog_day append 追加并保留原条目（7 小时 3 条）",
    resultAt(9),
  );
  check(resultAt(10).includes("12.21") && resultAt(10).includes("改写21") && resultAt(10).includes("5 小时"), "write_worklog_day replace 更新 12.21", resultAt(10));
  check(resultAt(11).includes("已删除工时记录：12.10"), "delete_worklog_day 删除 12.10", resultAt(11));
  const worklogRead = resultAt(12);
  check(
    worklogRead.includes("共 2 天") &&
      worklogRead.includes("12.22") &&
      worklogRead.includes("12.21") &&
      worklogRead.includes("[4 小时] 任务A") &&
      worklogRead.includes("第二行") &&
      worklogRead.includes("任务B") &&
      worklogRead.includes("追加任务") &&
      worklogRead.includes("改写21"),
    "read_worklog 返回写回后的全部条目",
    worklogRead.slice(0, 500),
  );
  check(!worklogRead.includes("12.10") && !worklogRead.includes("熟悉环境"), "read_worklog 不再包含已删除记录", worklogRead.slice(0, 300));

  // ---- 标签 ----
  check(resultAt(13).includes("旧标签"), "list_tags 列出初始标签", resultAt(13));
  check(
    resultAt(14).includes("Agent新标签") && resultAt(14).includes("旧标签") && resultAt(14).includes("添加") && resultAt(14).includes("移除"),
    "edit_note_tags 返回真实增删",
    resultAt(14),
  );
  check(
    resultAt(15).includes("Agent新标签") && !resultAt(15).includes("旧标签"),
    "list_tags(path) 反映修改后的标签",
    resultAt(15),
  );

  // ---- 单词本 ----
  check(resultAt(16).includes("serendipity") && resultAt(16).includes("已加入单词本"), "add_vocabulary_word 自动转小写并加入", resultAt(16));
  check(resultAt(17).includes("已更新单词") && resultAt(17).includes("备注") && resultAt(17).includes("已掌握"), "update_vocabulary_word 改备注并标记已掌握", resultAt(17));
  const vocabRead = resultAt(18);
  check(
    vocabRead.includes("serendipity（已掌握）") && vocabRead.includes("意外发现") && vocabRead.includes("已更新备注") && vocabRead.includes("AI 添加"),
    "list_vocabulary 查到已掌握词条与释义/备注",
    vocabRead.slice(0, 400),
  );
  check(resultAt(19).includes("已从单词本删除"), "remove_vocabulary_word 删除成功", resultAt(19));

  // ---- 待办 ----
  check(resultAt(20).includes("2026-12-22") && resultAt(20).includes("Agent待办A"), "add_todo 添加 A", resultAt(20));
  check(
    resultAt(21).includes("文字改为「Agent待办A-改」") && resultAt(21).includes("标记为已完成"),
    "update_todo 原子改文字 + 完成状态",
    resultAt(21),
  );
  const todoList = resultAt(23);
  check(
    todoList.includes("[x] #0 Agent待办A-改") && todoList.includes("[ ] #1 Agent待办B") && todoList.includes("已完成 1"),
    "list_todos(includeDone) 返回原始 index（0/1）与状态",
    todoList,
  );
  const todoOpen = resultAt(25);
  check(
    // 日期无关断言：「（今天）」后缀只在运行当天等于 12-22 时出现
    todoOpen.includes("## 2026-12-22") &&
      todoOpen.includes("#1 Agent待办B") &&
      todoOpen.includes("## 2026-12-21") &&
      todoOpen.includes("#0 昨日任务"),
    "list_todos(allOpen) 汇总所有日期未完成待办",
    todoOpen.slice(0, 500),
  );
  check(!todoOpen.includes("Agent待办A-改"), "allOpen 不包含已完成待办");
  check(resultAt(26).includes("已删除待办（2026-12-22 #0）：Agent待办A-改"), "delete_todo 按 index 删除 A", resultAt(26));

  // ------------------------------------------------------------ 磁盘真值核对
  const ddlFile = readSafe(join(vault, ".quicknote", "数据库表DDL.md"));
  check(ddlFile.includes("t_old") && !ddlFile.includes("t_agent") && !ddlFile.includes("Agent项目"), "DDL 库笔记：新增已删、原有 t_old 保留", ddlFile);
  const javaFile = readSafe(join(vault, ".quicknote", "Java实体.md"));
  check(javaFile.includes("OldEntity") && !javaFile.includes("AgentEntity") && !javaFile.includes("Agent实体"), "Java 实体库：新增已删、原有 OldEntity 保留", javaFile);

  const worklogFile = readSafe(join(vault, "工作文件", "工作记录", "工时记录.md"));
  check(
    worklogFile.includes("12.22") &&
      /12\.22\s*\|\s*7\s*\|/.test(worklogFile) &&
      worklogFile.includes("任务A") &&
      worklogFile.includes("第二行") &&
      worklogFile.includes("2：任务B") &&
      worklogFile.includes("1：追加任务") &&
      worklogFile.includes("4：任务A<br>第二行"),
    "工时记录表格写回 12.22（7 小时、3 条目、<br> 断行）",
    worklogFile,
  );
  check(
    worklogFile.includes("12.21") && worklogFile.includes("改写21") && /12\.21\s*\|\s*5\s*\|/.test(worklogFile),
    "工时记录表格写回 12.21",
    worklogFile,
  );
  check(!worklogFile.includes("12.10") && !worklogFile.includes("熟悉环境") && !worklogFile.includes("3：学习"), "工时记录已删除 12.10", worklogFile);

  const notePath = join(vault, "测试笔记.md");
  const noteSaved = await waitDisk(() => {
    const text = readSafe(notePath);
    return text.includes("#Agent新标签") && !text.includes("#旧标签") && text.includes("hello agent");
  });
  check(!!noteSaved, "笔记文件自动保存：旧标签移除、新标签写入", readSafe(notePath));

  const vocabPath = join(appConfigDir, "vocabulary.md");
  const vocabSaved = await waitDisk(() => {
    const text = readSafe(vocabPath);
    return /-\s+serendipity\s+\^deleted/.test(text);
  });
  check(!!vocabSaved, "账户级单词本写入删除墓碑（serendipity ^deleted）", readSafe(vocabPath));
  check(!readSafe(vocabPath).includes("意外发现"), "单词本删除后不保留旧词条字段", readSafe(vocabPath));

  const dailyConfigPath = join(vault, ".quicknote", "quick-daily-note.json");
  let dailyConfig = null;
  const dailySaved = await waitDisk(() => {
    try {
      const parsed = JSON.parse(readFileSync(dailyConfigPath, "utf8"));
      const day22 = parsed?.todos?.["2026-12-22"];
      const day21 = parsed?.todos?.["2026-12-21"];
      if (!Array.isArray(day22) || !Array.isArray(day21)) return false;
      dailyConfig = parsed;
      return (
        day22.length === 2 &&
        day22[0].text === "Agent待办A-改" &&
        day22[0].done === true &&
        day22[0].deleted === true &&
        day22[1].text === "Agent待办B" &&
        day22[1].done === false &&
        day21.length === 1 &&
        day21[0].text === "昨日任务"
      );
    } catch {
      return false;
    }
  }, 10000);
  check(!!dailySaved, "每日待办 JSON：A 墓碑 + B 未完成 + 昨日任务", JSON.stringify(dailyConfig?.todos ?? null).slice(0, 500));

  // 不产生任何备份文件（用户明确要求 agent 修改文件不备份）
  const allFiles = readdirSync(vault, { recursive: true }).map((p) => String(p).replace(/\\/g, "/"));
  const backups = allFiles.filter((p) => /\.(bak|backup|orig|qntmp|tmp)$/i.test(p) || /backup|备份/i.test(p));
  check(backups.length === 0, "领域工具改动没有产生任何备份文件", backups.join(", "));
  console.log("  仓库文件:", allFiles.join(" | "));

  // 最终 AI 回复在界面上可见
  const finalVisible = await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-msg.is-assistant .ai-md')].some((m) => m.textContent.includes("所有领域工具已执行完成"))`,
  );
  check(!!finalVisible, "AI 面板显示最终回复");
  console.log("  请求轮数:", requests.length, "工具结果:", toolResults.length);
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  cleanup();
  try {
    for (const name of readdirSync(appConfigDir)) {
      if (managedConfigName(name) && !existsSync(join(backupDir, name))) {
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

console.log(failures === 0 ? "\nAI agent 业务领域工具 GUI 验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
