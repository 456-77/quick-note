// 0.40.9 AI agent 业务领域工具（语句库 / 工时记录 / 标签 / 单词本 / 待办）纯逻辑断言。
// 只加载 domainExecutors.ts（不碰 Tauri/React），用 mock 的 ToolRuntime.domains
// 校验参数校验、目标定位、合并语义与输出格式；真实落盘在 GUI 测试里验证。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describeDomainToolCall, runDomainTool } from "../src/lib/ai/domainExecutors.ts";

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    failed += 1;
  }
};

const catalogPath = fileURLToPath(new URL("../src/lib/ai/tools.json", import.meta.url));
const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
const defs = new Map(catalog.tools.map((tool) => [tool.name, tool]));

const NEW_READ_TOOLS = ["search_library", "read_worklog", "list_tags", "list_vocabulary", "list_todos"];
const NEW_WRITE_TOOLS = [
  "add_library_entry",
  "update_library_entry",
  "delete_library_entry",
  "write_worklog_day",
  "delete_worklog_day",
  "edit_note_tags",
  "add_vocabulary_word",
  "update_vocabulary_word",
  "remove_vocabulary_word",
  "add_todo",
  "update_todo",
  "delete_todo",
];
const NEW_TOOLS = [...NEW_READ_TOOLS, ...NEW_WRITE_TOOLS];

// ---- 契约存在性：17 个新工具齐全，读/写确认策略正确 ----
assert(catalog.tools.length === 35, `工具总数为 35（原 17 + 0.40.9 新 17 + 0.40.10 save_attachment，实际 ${catalog.tools.length}）`);
const saveAttachmentDef = defs.get("save_attachment");
assert(!!saveAttachmentDef, "0.40.10 save_attachment 工具存在");
assert(
  saveAttachmentDef?.sideEffect === "write" && saveAttachmentDef?.confirm === "always",
  "save_attachment 是写工具必须确认",
);
assert(
  saveAttachmentDef?.parameters?.additionalProperties === false &&
    Array.isArray(saveAttachmentDef?.parameters?.required) &&
    saveAttachmentDef.parameters.required.length === 0,
  "save_attachment 参数 schema：attachment/path 均可选",
);
for (const name of NEW_READ_TOOLS) {
  const def = defs.get(name);
  assert(!!def, `新读工具存在：${name}`);
  assert(def?.sideEffect === "read" && def?.confirm === "never", `${name} 读工具不确认`);
}
for (const name of NEW_WRITE_TOOLS) {
  const def = defs.get(name);
  assert(!!def, `新写工具存在：${name}`);
  assert(def?.sideEffect === "write" && def?.confirm === "always", `${name} 写工具必须确认`);
}

const run = (name, args, runtime) => runDomainTool(defs.get(name), args, runtime);
const clone = (value) => JSON.parse(JSON.stringify(value));

function makeRuntime() {
  const calls = [];
  const libraryEntries = [
    {
      kind: "ddl",
      key: "t_user",
      name: "t_user",
      project: "",
      occurrence: 0,
      tags: ["国寿", "基础"],
      time: "2026-12-01 10:00",
      comment: "用户表",
      ddl: "CREATE TABLE t_user (id BIGINT);",
    },
    {
      kind: "ddl",
      key: "t_user",
      name: "t_user",
      project: "",
      occurrence: 1,
      tags: ["海亮"],
      time: "2026-12-02 11:30",
      comment: null,
      ddl: "CREATE TABLE t_user (id BIGINT, name VARCHAR(64));",
    },
    {
      kind: "java",
      key: "User",
      name: "User",
      project: "",
      occurrence: 0,
      tags: ["国寿"],
      time: "2026-12-03 09:15",
      comment: "用户实体",
      ddl: "public class User {}",
    },
  ];
  const worklogState = {
    path: "工作文件/工作记录/工时记录.md",
    exists: true,
    days: [
      {
        date: "12.21",
        hours: 8,
        items: [
          { hours: 4, content: "熟悉环境<br>第二条" },
          { hours: 4, content: "写代码" },
        ],
      },
      { date: "12.20", hours: 6, items: [{ hours: null, content: "会议" }] },
      {
        date: "12.10",
        hours: null,
        items: [
          { hours: 2, content: "学习" },
          { hours: 3, content: "练习" },
        ],
      },
    ],
  };
  const tagMap = new Map([
    ["notes/a.md", ["工作", "基础"]],
    ["b.md", ["工作"]],
  ]);
  const vocabEntries = [
    {
      word: "scenario",
      meaning: "场景",
      note: "",
      phonetic: "/səˈnɑːriəʊ/",
      meta: "2026-12-01 · 笔记",
      learned: false,
    },
    { word: "promise", meaning: "承诺", note: "异步", phonetic: "", meta: "2026-12-02 · 笔记", learned: true },
    { word: "iterate", meaning: "迭代", note: "", phonetic: "", meta: "2026-12-03 · 笔记", learned: false },
  ];
  const todoRows = {
    "2026-12-22": [
      { index: 0, text: "未完成A", done: false },
      { index: 1, text: "已完成B", done: true },
      { index: 2, text: "未完成C", done: false },
    ],
    "2026-12-21": [{ index: 0, text: "昨天未完成", done: false }],
    "2026-12-20": [{ index: 0, text: "更早已完成", done: true }],
  };
  const rowsFor = (date, includeDone) =>
    (todoRows[date] ?? [])
      .filter((row) => includeDone || !row.done)
      .sort((a, b) => Number(a.done) - Number(b.done));

  const domains = {
    library: {
      list: async () => {
        calls.push(["library.list"]);
        return clone(libraryEntries);
      },
      add: async (input) => {
        calls.push(["library.add", input]);
        return `已保存 1 张表 → .quicknote/数据库表DDL.md`;
      },
      update: async (input) => {
        calls.push(["library.update", input]);
        return `已更新 ${input.target.name}`;
      },
      remove: async (input) => {
        calls.push(["library.remove", input]);
        return `表「${input.name}」已删除`;
      },
    },
    worklog: {
      read: async () => {
        calls.push(["worklog.read"]);
        return clone(worklogState);
      },
      saveDays: async (days) => {
        calls.push(["worklog.saveDays", clone(days)]);
        worklogState.days = clone(days);
        return {
          message: `已保存工时记录：${days.length} 天 → ${worklogState.path}`,
          path: worklogState.path,
        };
      },
    },
    tags: {
      list: async () => {
        calls.push(["tags.list"]);
        const byTag = new Map();
        for (const [path, tags] of tagMap.entries()) {
          for (const tag of tags) {
            if (!byTag.has(tag)) byTag.set(tag, []);
            byTag.get(tag).push(path);
          }
        }
        return [...byTag.entries()].map(([name, notes]) => ({ name, notes: notes.sort() }));
      },
      get: async (path) => {
        calls.push(["tags.get", path]);
        return { path, tags: [...(tagMap.get(path) ?? [])] };
      },
      edit: async ({ path, add, remove }) => {
        calls.push(["tags.edit", { path, add, remove }]);
        const current = tagMap.get(path) ?? [];
        const next = current.filter((tag) => !remove.includes(tag));
        for (const tag of add) if (!next.includes(tag)) next.push(tag);
        tagMap.set(path, next);
        return { message: `已更新 ${path} 的标签`, path, tags: next };
      },
    },
    vocab: {
      list: async () => {
        calls.push(["vocab.list"]);
        return clone(vocabEntries);
      },
      add: async (input) => {
        calls.push(["vocab.add", input]);
        const exists = vocabEntries.some((entry) => entry.word.toLowerCase() === input.word.toLowerCase());
        if (exists) return { message: `单词本里已有「${input.word}」`, added: false, word: input.word };
        vocabEntries.push({
          word: input.word,
          meaning: input.meaning ?? "",
          note: input.note ?? "",
          phonetic: input.phonetic ?? "",
          meta: "2026-12-22 · AI 添加",
          learned: false,
        });
        return { message: `已加入单词本：${input.word}`, added: true, word: input.word };
      },
      update: async (input) => {
        calls.push(["vocab.update", input]);
        return { message: `已更新单词「${input.word}」`, word: input.word };
      },
      remove: async (input) => {
        calls.push(["vocab.remove", input]);
        return { message: `已从单词本删除「${input.word}」`, word: input.word };
      },
    },
    todos: {
      list: async (input) => {
        calls.push(["todos.list", input]);
        const today = "2026-12-22";
        if (input.allOpen) {
          const groups = Object.keys(todoRows)
            .filter((date) => rowsFor(date, false).length > 0)
            .sort((a, b) => b.localeCompare(a))
            .map((date) => ({ date, items: rowsFor(date, false) }));
          return { today, date: today, items: [], groups };
        }
        const date = input.date ?? today;
        return { today, date, items: rowsFor(date, input.includeDone) };
      },
      add: async (input) => {
        calls.push(["todos.add", input]);
        const date = input.date ?? "2026-12-22";
        return { message: `已添加待办（${date}）：${input.text}`, date };
      },
      update: async (input) => {
        calls.push(["todos.update", input]);
        const date = input.date ?? "2026-12-22";
        return { message: `已修改待办（${date} #${input.index}）`, date };
      },
      remove: async (input) => {
        calls.push(["todos.remove", input]);
        const date = input.date ?? "2026-12-22";
        return { message: `已删除待办（${date} #${input.index}）`, date };
      },
    },
  };
  const runtime = { vault: "V:/test-vault", vaultName: "test-vault", currentPath: null, domains };
  return {
    runtime,
    calls,
    worklogState,
    tagMap,
    lastCall: (label) => [...calls].reverse().find((row) => row[0] === label),
  };
}

// ================================================================ 语句库
{
  const { runtime } = makeRuntime();
  let res = await run("search_library", {}, runtime);
  assert(res.ok, "search_library 无参数成功");
  assert(res.data.includes("语句库共 3 条"), "语句库显示总数");
  assert(res.data.includes("occurrence=1") && res.data.includes("CREATE TABLE t_user"), "列出 occurrence 与语句正文");
  assert(res.data.includes("[java] User") && res.data.includes("注释：用户实体"), "Java 实体与注释可见");

  res = await run("search_library", { query: "t_user 海亮" }, runtime);
  assert(res.ok && res.data.includes("匹配 1 条") && res.data.includes("海亮"), "多词 AND 命中标签");
  assert(!res.data.includes("国寿"), "未命中的同名语句不出现");

  res = await run("search_library", { kind: "java" }, runtime);
  assert(res.ok && res.data.includes("[java] User") && !res.data.includes("[ddl]"), "kind=java 只查 Java 实体");

  res = await run("search_library", { tag: "#国寿" }, runtime);
  assert(res.ok && res.data.includes("匹配 2 条"), "tag 过滤（带 # 自动归一）");
  assert(res.data.includes("[ddl] t_user") && res.data.includes("[java] User"), "tag 过滤命中两条");

  res = await run("search_library", { limit: 1 }, runtime);
  assert(res.ok && res.data.includes("显示 1 条"), "limit 限制展示条数");

  res = await run("search_library", { kind: "bad" }, runtime);
  assert(!res.ok && res.error.includes("kind"), "非法 kind 报错");

  res = await run("search_library", { query: "绝对不存在的词xyz" }, runtime);
  assert(res.ok && res.data.includes("匹配 0 条"), "无匹配时仍 ok 并说明 0 条");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("add_library_entry", { text: "CREATE TABLE t_x (id INT);", tags: [" #A ", "b", "a"] }, runtime);
  assert(res.ok, "add_library_entry 成功");
  let call = lastCall("library.add");
  assert(
    call && call[1].mode === "append" && call[1].tags.length === 2 && call[1].tags[0] === "A",
    "add 默认 append，标签清洗去重",
    JSON.stringify(call),
  );
  res = await run("add_library_entry", { text: "CREATE TABLE t_y (id INT);", mode: "replace", tags: [] }, runtime);
  assert(res.ok && lastCall("library.add")[1].mode === "replace", "add 支持 replace 模式");
  res = await run("add_library_entry", { text: "   " }, runtime);
  assert(!res.ok && res.error.includes("text"), "add 拒绝空文本");
  res = await run("add_library_entry", { text: "x", mode: "bad" }, runtime);
  assert(!res.ok && res.error.includes("mode"), "add 拒绝非法 mode");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("update_library_entry", { kind: "ddl", name: "t_user", text: "CREATE TABLE t_user (id INT);" }, runtime);
  assert(!res.ok && res.error.includes("多条匹配"), "同名多份未传 occurrence 报歧义");
  res = await run(
    "update_library_entry",
    { kind: "ddl", name: "t_user", occurrence: 1, text: "CREATE TABLE t_user (id BIGINT, name VARCHAR(64));", tags: ["海亮", "新"] },
    runtime,
  );
  assert(res.ok, "带 occurrence 更新成功");
  let call = lastCall("library.update");
  assert(call && call[1].target.occurrence === 1 && call[1].tags.length === 2 && call[1].text.includes("VARCHAR"), "更新传对目标与正文/标签", JSON.stringify(call));
  res = await run("update_library_entry", { kind: "ddl", name: "t_user", occurrence: 0, tags: [] }, runtime);
  assert(res.ok, "只改标签（清空）成功");
  call = lastCall("library.update");
  assert(call && call[1].text === undefined && Array.isArray(call[1].tags) && call[1].tags.length === 0, "只改标签时不传 text 且空数组保留", JSON.stringify(call));
  res = await run("update_library_entry", { kind: "ddl", name: "t_user", occurrence: 0 }, runtime);
  assert(!res.ok && res.error.includes("至少传一个"), "text/tags 都不传报错");
  res = await run("update_library_entry", { kind: "ddl", name: "t_user", occurrence: 0, text: "  " }, runtime);
  assert(!res.ok && res.error.includes("text"), "空正文报错");
  res = await run("update_library_entry", { kind: "ddl", name: "t_user", occurrence: 0, project: "别的项目", tags: ["x"] }, runtime);
  assert(!res.ok && res.error.includes("没有找到"), "project 不匹配报找不到");
  res = await run("update_library_entry", { kind: "java", name: "User", occurrence: 0, tags: ["新"] }, runtime);
  assert(res.ok && lastCall("library.update")[1].target.kind === "java", "Java 实体按名称更新标签");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("delete_library_entry", { kind: "ddl", name: "t_user" }, runtime);
  assert(!res.ok && res.error.includes("多条匹配"), "删除同名多份必须带 occurrence");
  res = await run("delete_library_entry", { kind: "ddl", name: "t_user", occurrence: 0 }, runtime);
  assert(res.ok && lastCall("library.remove")[1].occurrence === 0, "删除按 occurrence 定位");
  res = await run("delete_library_entry", { kind: "ddl", name: "no_such_table" }, runtime);
  assert(!res.ok && res.error.includes("没有找到"), "删除不存在报错");
}

// ================================================================ 工时记录
{
  const { runtime } = makeRuntime();
  let res = await run("read_worklog", {}, runtime);
  assert(res.ok && res.data.includes("共 3 天"), "读取工时记录总数");
  assert(res.data.includes("12.21") && res.data.includes("合计 8 小时"), "显示每天合计工时");
  assert(res.data.includes("[4 小时] 熟悉环境") && res.data.includes("第二条"), "条目工时与 <br> 断行展示");
  assert(res.data.includes("按条目合计 5 小时"), "当天合计为空时按条目合计展示");
  assert(res.data.indexOf("12.21") < res.data.indexOf("12.20"), "默认按日期从新到旧");

  res = await run("read_worklog", { query: "会议" }, runtime);
  assert(res.ok && res.data.includes("匹配 1 天") && res.data.includes("会议") && !res.data.includes("熟悉环境"), "query 过滤工时记录");

  res = await run("read_worklog", { from: "12.10", to: "12.20" }, runtime);
  assert(res.ok && res.data.includes("12.10") && res.data.includes("12.20") && !res.data.includes("12.21"), "from/to 日期范围过滤");
  assert(res.data.indexOf("12.20") < res.data.indexOf("12.10"), "过滤后仍从新到旧");

  res = await run("read_worklog", { from: "13.1" }, runtime);
  assert(!res.ok && res.error.includes("M.D"), "非法日期格式报错");
  res = await run("read_worklog", { from: "12.21", to: "12.10" }, runtime);
  assert(!res.ok && res.error.includes("不能晚于"), "from 晚于 to 报错");
}

{
  const { runtime, worklogState, lastCall } = makeRuntime();
  let res = await run(
    "write_worklog_day",
    {
      date: "12-22",
      items: [
        { hours: 3, content: "任务A\n第二行" },
        { hours: 1.5, content: "任务B" },
      ],
    },
    runtime,
  );
  assert(res.ok && res.summary.includes("新增") && res.summary.includes("12.22"), "新增一天（日期归一为 M.D）", res.summary);
  let call = lastCall("worklog.saveDays");
  const added = call[1][call[1].length - 1];
  assert(call[1].length === 4 && added.date === "12.22", "新日期追加到末尾");
  assert(added.hours === 4.5, "hours 省略时按条目工时自动合计", String(added.hours));
  assert(added.items[0].content === "任务A<br>第二行" && added.items[1].hours === 1.5, "内容换行存为 <br>，条目工时保留");
  assert(res.data.includes("12.22") && res.data.includes("任务A"), "返回写后预览");

  res = await run(
    "write_worklog_day",
    { date: "12.21", mode: "append", items: [{ hours: 2, content: "追加" }] },
    runtime,
  );
  assert(res.ok && res.summary.includes("追加"), "append 模式追加条目", res.summary);
  call = lastCall("worklog.saveDays");
  const day21 = call[1].find((day) => day.date === "12.21");
  assert(day21.items.length === 3 && day21.items[2].content === "追加", "append 保留原条目并追加");
  assert(day21.hours === 8, "append 省略 hours 时沿用原当天工时", String(day21.hours));

  res = await run(
    "write_worklog_day",
    { date: "12.20", mode: "replace", hours: 7, items: [{ hours: 7, content: "改过的会议" }] },
    runtime,
  );
  assert(res.ok && res.summary.includes("更新") && res.summary.includes("12.20"), "replace 更新已有日期", res.summary);
  call = lastCall("worklog.saveDays");
  const day20 = call[1].find((day) => day.date === "12.20");
  assert(day20.hours === 7 && day20.items.length === 1 && day20.items[0].content === "改过的会议", "replace 整天替换且保持位置");
  assert(call[1].findIndex((day) => day.date === "12.20") === 1, "已有日期替换不改顺序");

  res = await run("write_worklog_day", { date: "12.23", mode: "append", hours: 2 }, runtime);
  assert(res.ok, "append 到不存在日期等同新增");
  call = lastCall("worklog.saveDays");
  const day23 = call[1].find((day) => day.date === "12.23");
  assert(day23 && day23.hours === 2 && day23.items.length === 0, "append 新日期只带小时也成功");

  res = await run("write_worklog_day", { date: "12.21", mode: "append" }, runtime);
  assert(res.ok && res.summary.includes("没有变化"), "append 无条目无 hours 不写盘");

  res = await run("write_worklog_day", { date: "12.24", items: [{ content: "   " }] }, runtime);
  assert(!res.ok && res.error.includes("不能为空"), "条目内容与工时都为空报错");
  res = await run("write_worklog_day", { date: "12.24", items: [{ hours: -1, content: "坏工时" }] }, runtime);
  assert(!res.ok && res.error.includes("非负"), "条目负工时报错");
  res = await run("write_worklog_day", { date: "12.24", hours: -2 }, runtime);
  assert(!res.ok && res.error.includes("不能小于"), "当日负工时报错");
  res = await run("write_worklog_day", { date: "12.24", mode: "bad" }, runtime);
  assert(!res.ok && res.error.includes("mode"), "非法 mode 报错");
  assert(worklogState.days.some((day) => day.date === "12.22"), "mock 状态同步");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("delete_worklog_day", { date: "12.20" }, runtime);
  assert(res.ok && res.summary.includes("12.20"), "删除某天成功");
  const call = lastCall("worklog.saveDays");
  assert(call[1].length === 2 && !call[1].some((day) => day.date === "12.20"), "删除后不再包含该天");
  res = await run("delete_worklog_day", { date: "12.20" }, runtime);
  assert(!res.ok && res.error.includes("没有日期"), "删除不存在的日期报错");
  res = await run("delete_worklog_day", { date: "bad" }, runtime);
  assert(!res.ok && res.error.includes("M.D"), "删除非法日期报错");
}

{
  const { runtime } = makeRuntime();
  runtime.domains.worklog.read = async () => ({ path: "工时记录.md", exists: false, days: [] });
  const res = await run("read_worklog", {}, runtime);
  assert(res.ok && res.summary.includes("不存在") && res.data.includes("文件不存在"), "无工时文件时明确提示");
}

// ================================================================ 标签
{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("list_tags", {}, runtime);
  assert(res.ok && res.data.includes("#工作（2 篇）") && res.data.includes("#基础（1 篇）"), "列出全部标签及计数");
  res = await run("list_tags", { query: "工" }, runtime);
  assert(res.ok && res.data.includes("#工作") && !res.data.includes("#基础"), "query 过滤标签名称");
  res = await run("list_tags", { query: "不存在" }, runtime);
  assert(res.ok && res.summary.includes("没有匹配"), "无匹配标签返回提示");

  res = await run("list_tags", { tag: "#工作" }, runtime);
  assert(res.ok && res.data.includes("notes/a.md") && res.data.includes("b.md"), "按标签查带该标签的笔记");
  res = await run("list_tags", { tag: "不存在" }, runtime);
  assert(res.ok && res.summary.includes("没有标签"), "查不存在的标签给出提示");

  res = await run("list_tags", { path: "notes\\a.md" }, runtime);
  assert(res.ok && res.data.includes("#工作") && res.data.includes("#基础"), "按 path 查笔记标签（反斜杠归一）");
  assert(lastCall("tags.get")[1] === "notes/a.md", "tags.get 收到归一后的路径");
  res = await run("list_tags", { path: "../a.md" }, runtime);
  assert(!res.ok && res.error.includes("仓库内相对路径"), "拒绝越界路径");
  res = await run("list_tags", { path: "a.md", tag: "工作" }, runtime);
  assert(!res.ok && res.error.includes("只能传一个"), "path 与 tag 互斥");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("edit_note_tags", { path: "notes\\a.md", add: ["#新标签", "工作"], remove: ["基础"] }, runtime);
  assert(res.ok, "edit_note_tags 成功");
  const call = lastCall("tags.edit");
  assert(call[1].path === "notes/a.md", "编辑标签路径归一");
  assert(call[1].add.length === 2 && call[1].add[0] === "新标签", "add 去 # 并归一");
  assert(call[1].remove.length === 1 && call[1].remove[0] === "基础", "remove 归一");
  assert(res.data.includes("#新标签"), "返回当前标签");

  res = await run("edit_note_tags", { path: "notes/a.md", add: [], remove: [] }, runtime);
  assert(!res.ok && res.error.includes("至少传一个"), "add/remove 全空报错");
  res = await run("edit_note_tags", { path: "notes/a.md", add: ["重复"], remove: ["重复"] }, runtime);
  assert(!res.ok && res.error.includes("不能同时"), "同一标签同时增删报错");
  res = await run("edit_note_tags", { path: "notes/a.md", add: ["带 空格"] }, runtime);
  assert(!res.ok && res.error.includes("不合法"), "非法标签名报错");
  res = await run("edit_note_tags", { path: "../x.md", add: ["新"] }, runtime);
  assert(!res.ok && res.error.includes("仓库内相对路径"), "拒绝越界路径");
}

// ================================================================ 单词本
{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("list_vocabulary", {}, runtime);
  assert(res.ok && res.data.includes("单词本共 3 词") && res.data.includes("scenario"), "列出单词本并统计");
  assert(res.data.includes("（已掌握）") && res.data.includes("（待学习）"), "显示掌握状态");
  res = await run("list_vocabulary", { learned: false }, runtime);
  assert(res.ok && res.data.includes("匹配 2 条") && res.data.includes("scenario") && !res.data.includes("promise"), "learned=false 只列待学习");
  res = await run("list_vocabulary", { learned: true }, runtime);
  assert(res.ok && res.data.includes("匹配 1 条") && res.data.includes("promise"), "learned=true 只列已掌握");
  res = await run("list_vocabulary", { query: "异步" }, runtime);
  assert(res.ok && res.data.includes("promise") && !res.data.includes("scenario"), "query 搜索释义/备注");
  res = await run("list_vocabulary", { limit: 1 }, runtime);
  assert(res.ok && res.data.includes("显示 1 条"), "limit 限制词条数");
  res = await run("list_vocabulary", { learned: "no" }, runtime);
  assert(!res.ok && res.error.includes("布尔"), "learned 非布尔报错");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run(
    "add_vocabulary_word",
    { word: "  Hello ", meaning: " 你好 ", note: "问候", phonetic: "/həˈləʊ/" },
    runtime,
  );
  assert(res.ok && res.summary.includes("hello"), "添加单词成功且转小写", res.summary);
  let call = lastCall("vocab.add");
  assert(
    call[1].word === "hello" &&
      call[1].meaning === "你好" &&
      call[1].note === "问候" &&
      call[1].phonetic === "/həˈləʊ/",
    "add 参数归一转发",
    JSON.stringify(call),
  );
  res = await run("add_vocabulary_word", { word: "Promise", meaning: "重复" }, runtime);
  assert(!res.ok && res.error.includes("已经有") && res.error.includes("update_vocabulary_word"), "重复添加提示改用 update");
  res = await run("add_vocabulary_word", { word: "   " }, runtime);
  assert(!res.ok && res.error.includes("word"), "空单词报错");
  res = await run("add_vocabulary_word", { word: "a|b" }, runtime);
  assert(!res.ok && res.error.includes("|"), "拒绝含竖线单词");

  res = await run("update_vocabulary_word", { word: "Hello", meaning: "", learned: true }, runtime);
  assert(res.ok, "更新单词成功");
  call = lastCall("vocab.update");
  assert(call[1].word === "hello" && call[1].meaning === "" && call[1].learned === true, "update 支持清空释义+标记已掌握", JSON.stringify(call));
  res = await run("update_vocabulary_word", { word: "hello" }, runtime);
  assert(!res.ok && res.error.includes("至少传一个"), "update 无字段报错");
  res = await run("update_vocabulary_word", { word: "hello", learned: "yes" }, runtime);
  assert(!res.ok && res.error.includes("布尔"), "update learned 非布尔报错");

  res = await run("remove_vocabulary_word", { word: "Hello" }, runtime);
  assert(res.ok && lastCall("vocab.remove")[1].word === "hello", "删除单词转小写转发");
  res = await run("remove_vocabulary_word", { word: "" }, runtime);
  assert(!res.ok && res.error.includes("word"), "删除空单词报错");
}

// ================================================================ 待办
{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("list_todos", {}, runtime);
  assert(res.ok && res.data.includes("[ ] #0 未完成A") && res.data.includes("[ ] #2 未完成C"), "默认查今天未完成（含原始 index）");
  assert(!res.data.includes("已完成B"), "默认不含已完成");
  assert(lastCall("todos.list")[1].allOpen === false && lastCall("todos.list")[1].includeDone === false, "list 转发默认开关");

  res = await run("list_todos", { includeDone: true }, runtime);
  assert(res.ok && res.data.includes("[x] #1 已完成B") && res.data.includes("已完成 1"), "includeDone 包含已完成");
  res = await run("list_todos", { date: "2026-12-21" }, runtime);
  assert(res.ok && res.data.includes("昨天未完成") && res.summary.includes("2026-12-21"), "按指定日期查询");
  res = await run("list_todos", { allOpen: true }, runtime);
  assert(
    res.ok && res.data.includes("## 2026-12-22（今天）") && res.data.includes("## 2026-12-21") && !res.data.includes("更早已完成"),
    "allOpen 汇总所有日期未完成待办",
  );
  assert(res.summary.includes("2 个日期") && res.summary.includes("3 条"), "allOpen 汇总统计");
  res = await run("list_todos", { date: "12-22" }, runtime);
  assert(!res.ok && res.error.includes("YYYY-MM-DD"), "非法日期格式报错");
}

{
  const { runtime, lastCall } = makeRuntime();
  let res = await run("add_todo", { text: "  新任务  ", date: "2026-12-23" }, runtime);
  assert(res.ok && res.summary.includes("2026-12-23") && res.summary.includes("新任务"), "添加待办成功");
  let call = lastCall("todos.add");
  assert(call[1].text === "新任务" && call[1].date === "2026-12-23", "add 参数归一转发");
  res = await run("add_todo", { text: "今天任务" }, runtime);
  assert(res.ok && lastCall("todos.add")[1].date === undefined, "省略 date 由运行时取今天");
  res = await run("add_todo", { text: "  " }, runtime);
  assert(!res.ok && res.error.includes("text"), "空待办文字报错");

  res = await run("update_todo", { index: 0, text: " 改后文字 ", done: true, date: "2026-12-22" }, runtime);
  assert(res.ok, "更新待办成功");
  call = lastCall("todos.update");
  assert(call[1].index === 0 && call[1].text === "改后文字" && call[1].done === true, "update 转发文字/完成状态/index");
  res = await run("update_todo", { index: 1 }, runtime);
  assert(!res.ok && res.error.includes("至少传一个"), "update 无字段报错");
  res = await run("update_todo", { index: 0, text: "" }, runtime);
  assert(!res.ok && res.error.includes("text"), "update 空文字报错");
  res = await run("update_todo", { index: -1, done: true }, runtime);
  assert(!res.ok && res.error.includes("非负整数"), "update 负 index 报错");
  res = await run("update_todo", { index: 1.5, done: true }, runtime);
  assert(!res.ok && res.error.includes("非负整数"), "update 小数 index 报错");

  res = await run("delete_todo", { index: 2, date: "2026-12-21" }, runtime);
  assert(res.ok && res.summary.includes("#2"), "删除待办成功");
  call = lastCall("todos.remove");
  assert(call[1].index === 2 && call[1].date === "2026-12-21", "delete 转发 index/date");
  res = await run("delete_todo", {}, runtime);
  assert(!res.ok && res.error.includes("index"), "delete 缺 index 报错");
}

// ================================================================ 缺省与摘要
{
  const bare = { vault: null, vaultName: "", currentPath: null };
  let res = await run("search_library", {}, bare);
  assert(!res.ok && res.error.includes("语句库"), "未接入语句库时给出明确错误");
  res = await run("list_todos", {}, bare);
  assert(!res.ok && res.error.includes("待办"), "未接入待办时给出明确错误");

  const { runtime } = makeRuntime();
  res = await run("list_tags", { path: "不存在的.md" }, runtime);
  // mock get 返回空标签（真实 App 对不存在笔记会报错）；这里仅确认不崩溃
  assert(res.ok, "空标签路径返回正常结果");
}

{
  const samples = [
    ["search_library", { query: "t_user", kind: "ddl", tag: "国寿" }],
    ["add_library_entry", { text: "CREATE TABLE t (id INT)", mode: "replace" }],
    ["update_library_entry", { kind: "ddl", name: "t_user", occurrence: 1 }],
    ["delete_library_entry", { kind: "java", name: "User" }],
    ["read_worklog", { from: "12.1", to: "12.22", query: "会议" }],
    ["write_worklog_day", { date: "12.22", items: [{ content: "x" }] }],
    ["delete_worklog_day", { date: "12.22" }],
    ["list_tags", {}],
    ["list_tags", { path: "a.md" }],
    ["list_tags", { tag: "工作" }],
    ["edit_note_tags", { path: "a.md", add: ["x"], remove: ["y"] }],
    ["list_vocabulary", { query: "promise", learned: false }],
    ["add_vocabulary_word", { word: "Hello" }],
    ["update_vocabulary_word", { word: "promise" }],
    ["remove_vocabulary_word", { word: "promise" }],
    ["list_todos", {}],
    ["list_todos", { allOpen: true }],
    ["add_todo", { text: "写周报", date: "2026-12-22" }],
    ["update_todo", { index: 0, date: "2026-12-22" }],
    ["delete_todo", { index: 1 }],
  ];
  for (const [name, args] of samples) {
    const text = describeDomainToolCall(name, args);
    assert(typeof text === "string" && text.trim() !== "" && text !== name, `describeDomainToolCall(${name}) 有中文摘要`, String(text));
  }
  assert(describeDomainToolCall("search_library", { query: "t_user" }).includes("t_user"), "摘要包含搜索词");
  assert(describeDomainToolCall("write_worklog_day", { date: "12.22", mode: "append" }).includes("追加"), "摘要区分追加");
  assert(describeDomainToolCall("unknown_tool", {}) === null, "未知工具摘要返回 null");
}

if (failed > 0) {
  console.error(`\n验证失败：${failed} 条`);
  process.exit(1);
}
console.log("AI agent 业务领域工具（语句库/工时/标签/单词/待办）纯逻辑全部通过 ✓");
