// 0.31 新增的纯逻辑：DDL 收录（解析/合并/语句边界）、阅读位置（LRU 持久化）、
// 表格单元格高亮切分。逐条钉住边界：
//   - COMMENT 'xx;yy' 里的分号不能截断语句
//   - -- 行注释里的分号同理
//   - 同名表收录替换旧段、新表追加、用户说明文字保留
//   - 阅读位置顶部不记、LRU 淘汰、按仓库隔离
//
// 用法：node --experimental-strip-types scripts/verify-ddl-progress.mjs

import {
  endOfStatement,
  extractTableNames,
  locateDdlEntry,
  mergeDdlIntoNote,
  nextStatementBoundary,
  parseDdlTables,
  removeDdlEntry,
  tableCommentOf,
  tableWordInText,
  tokenizeSql,
} from "../src/lib/ddl.ts";
import { splitHighlight } from "../src/lib/inlineSyntax.ts";
import {
  deleteProgress,
  loadProgress,
  saveProgress,
} from "../src/lib/readProgress.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};

// ---------------------------------------------------------------- 语句边界

check(endOfStatement("create table a (x int); select 1") === 22, "分号在字段表后", String(endOfStatement("create table a (x int); select 1")));
check(endOfStatement("comment '含;分号' ; tail") === 15, "字符串里的分号被跳过", String(endOfStatement("comment '含;分号' ; tail")));
check(endOfStatement("a -- 注释;分号\n; b") === 11, "行注释里的分号被跳过", String(endOfStatement("a -- 注释;分号\n; b")));
check(endOfStatement("没有分号") === -1, "无分号返回 -1");

// ---------------------------------------------------------------- 解析

const noteText = [
  "# 数据库表 DDL",
  "",
  "```sql",
  "CREATE TABLE IF NOT EXISTS `ids_check_scenario` (",
  "  id bigint NOT NULL COMMENT '场景ID;主键',",
  "  name varchar(64)",
  ") COMMENT='检查场景';",
  "create table ids_check_plan (id bigint);",
  "```",
  "",
  "正文里散一句 create table ids_task (task_id bigint); 也算。",
].join("\n");

const tables = parseDdlTables(noteText);
check(tables.size === 3, "围栏内两条 + 正文一条都收录", [...tables.keys()].join(","));
check(
  tables.get("ids_check_scenario")?.at(-1)?.ddl.includes("COMMENT='检查场景';"),
  "含字符串分号的语句完整收录到分号",
);
check(
  tables.get("ids_check_scenario")?.at(-1)?.ddl.startsWith("CREATE TABLE IF NOT EXISTS"),
  "语句从 CREATE 开始",
);
check(
  !tables.get("ids_check_plan")?.at(-1)?.ddl.includes("ids_task"),
  "第二条语句不含下一条的内容",
);
check(extractTableNames(noteText).join(",") === "ids_check_scenario,ids_check_plan,ids_task", "表名按出现顺序去重");
// 0.39.16 用户反馈「表名存在 xxx.表名 能正确识别吗」：库键归一到裸表名，
// 完整限定名保留在 entry.name 里供显示（旧断言要求整体作为键，已翻转）
const schemaLib = parseDdlTables("create table db.tbl_x (a int);");
check(
  schemaLib.has("tbl_x") && schemaLib.get("tbl_x")?.[0]?.name === "db.tbl_x",
  "schema 前缀归一到裸表名（显示名保留限定名）",
);
check(parseDdlTables("create table `tbl_y` (a int);").has("tbl_y"), "反引号包裹的单名剥掉包裹符");

// ---------------------------------------------------------------- 合并

const DDL_A = "CREATE TABLE a (id bigint);";
const DDL_B = "CREATE TABLE b (id bigint);";
const intro = "# 我的 DDL 库\n\n说明文字不许动。\n";

let merged = mergeDdlIntoNote(intro, DDL_A + "\n" + DDL_B);
check(merged.includes("说明文字不许动。"), "合并保留用户说明文字");
check(merged.includes("```sql\nCREATE TABLE a") && merged.includes("CREATE TABLE b"), "新表追加进围栏块");

merged = mergeDdlIntoNote(merged, "CREATE TABLE a (id bigint, name varchar(10));");
check(!merged.includes("CREATE TABLE a (id bigint);"), "同名表旧段被整段替换");
check(merged.includes("CREATE TABLE a (id bigint, name varchar(10));"), "新段就位");
check((merged.match(/CREATE TABLE a/g) ?? []).length === 1, "替换后不残留重复段");
check(mergeDdlIntoNote(intro, "没有建表语句") === intro, "无可识别内容返回原文");

// 语句里的 $& 不被当替换占位符
const dollar = mergeDdlIntoNote("", "CREATE TABLE t_money (amount varchar(8) COMMENT '$100;$&');\n\nCREATE TABLE t_money (amount varchar(9) COMMENT '$200;$&');");
check(dollar.includes("$&") && !dollar.includes("$100;$&'),$200"), "$& 字面保留", dollar);

// ------------------------------------------- 0.32 语句硬边界（围栏 / 下一 CREATE）
//
// 用户反馈「DDL 弹窗有多余的内容」：粘贴残段没有收口分号时，endOfStatement
// 吃到别人家语句的分号，把围栏标记与下一张表整段吞进悬浮内容。

const fenceNote = [
  "# DDL",
  "",
  "```sql",
  "CREATE TABLE `ids_task` (",
  "  task_id bigint NOT NULL,",
  "  `review_point` varchar(1) DEFAULT NULL COMMENT '审核点是否缺失（Y/N）',",
  "  PRIMARY KEY (`task_id`) USING BTREE",
  ") ENGINE=InnoDB AUTO_INCREMENT=74523 DEFAULT CHARSET=utf8mb4 COMMENT='检查任务表'",
  "```",
  "",
  "```sql",
  "CREATE TABLE `ids_task_itf` (",
  "  itf_id bigint NOT NULL AUTO_INCREMENT,",
  "  source_system varchar(30) NOT NULL",
  ");",
  "```",
].join("\n");

check(
  nextStatementBoundary("a int;\n```sql\nCREATE TABLE b", 0) === 7,
  "边界定位到围栏行行首",
  String(nextStatementBoundary("a int;\n```sql\nCREATE TABLE b", 0)),
);
check(
  nextStatementBoundary("a int,\ncreate table b (x int);", 0) === 7,
  "边界定位到下一条 CREATE 行首",
  String(nextStatementBoundary("a int,\ncreate table b (x int);", 0)),
);
check(nextStatementBoundary("x varchar(2) COMMENT '含```围栏' ,\ny int", 0) === -1, "字符串里的围栏不算边界");
check(nextStatementBoundary("x int -- 注释里有 create table\n, y int", 0) === -1, "行注释里的 create 不算边界");

const fenceTables = parseDdlTables(fenceNote);
check(fenceTables.size === 2, "围栏内两条语句都收录", [...fenceTables.keys()].join(","));
const taskDdl = fenceTables.get("ids_task")?.at(-1)?.ddl ?? "";
check(taskDdl.startsWith("CREATE TABLE `ids_task`"), "残段语句从 CREATE 开始", taskDdl.slice(0, 40));
check(!taskDdl.includes("```"), "悬浮内容不含围栏标记");
check(!taskDdl.includes("ids_task_itf"), "残段语句不吞下一张表");
check(taskDdl.includes("AUTO_INCREMENT=74523") && taskDdl.includes("COMMENT='检查任务表'"), "残段语句保留到 ENGINE 行");
check(
  (fenceTables.get("ids_task_itf")?.at(-1)?.ddl ?? "").endsWith(";"),
  "有分号的语句照常收到分号",
  fenceTables.get("ids_task_itf")?.at(-1)?.ddl,
);

// 合并不吞噬：旧段没有分号时，替换范围不能吃到下一条语句
const unsealedNote = [
  "```sql",
  "CREATE TABLE a (id bigint)",
  "```",
  "```sql",
  "CREATE TABLE b (id bigint);",
  "```",
].join("\n");
const resealed = mergeDdlIntoNote(unsealedNote, "CREATE TABLE a (id bigint, name varchar(10));");
check(resealed.includes("CREATE TABLE b (id bigint);"), "未收口旧段替换后下一张表完好", resealed);
check(resealed.includes("CREATE TABLE a (id bigint, name varchar(10));"), "新段就位");
check((resealed.match(/CREATE TABLE a/g) ?? []).length === 1, "替换后无重复段");

// ------------------------------------------- 0.32 SQL 着色 token / 单元格查词

const tokens = tokenizeSql("CREATE TABLE `ids_task` (task_id bigint NOT NULL DEFAULT 7 COMMENT '主键;ID' -- 行注释\n)");
const kwTexts = tokens.filter((token) => token.cls === "kw").map((token) => token.text.toLowerCase());
check(kwTexts.includes("create") && kwTexts.includes("table") && kwTexts.includes("bigint"), "关键字命中（大小写不敏感）", kwTexts.join(","));
check(tokens.some((token) => token.cls === "id" && token.text === "`ids_task`"), "反引号标识符成 token");
check(tokens.some((token) => token.cls === "str" && token.text === "'主键;ID'"), "字符串整体成 token（含分号）");
check(tokens.some((token) => token.cls === "num" && token.text === "7"), "数字成 token");
check(tokens.some((token) => token.cls === "cmt" && token.text === "-- 行注释"), "行注释成 token");
const joined = tokens.map((token) => token.text).join("");
check(joined.length > 0, "token 文本非空");
const lib = new Map([["ids_task", "..."], ["ids_task_itf", "..."]]);
check(tableWordInText("ids_task、ids_task_itf", lib) === "ids_task", "复合单元格命中第一个已收录表名");
check(tableWordInText("普通中文说明", lib) === null, "无表名的单元格不命中");
check(tableWordInText("看 ids_task_itf 详情", lib) === "ids_task_itf", "正文中混入表名也能命中");
// 0.39.40 用户反馈「表名或者实体名后面紧跟一个 . 无法出现 ddl 弹窗」
check(tableWordInText("ids_task.", lib) === "ids_task", "句尾点（表名.）命中");
check(tableWordInText("ids_task.get_type()", lib) === "ids_task", "表名.字段/方法 命中表名");
check(tableWordInText("lg_znxd.ids_task.", lib) === "ids_task", "限定名+尾点命中裸名键");
check(tableWordInText("hsdt_basic_data_table.", lib) === null, "库外名字尾点不误命中");

// --------------------------------------- 0.40.21 附属语句（Oracle 风格导出 DDL）
//
// 12-29 用户反馈「这种形式的 ddl 收录时会被截断」：Oracle 导出把 CREATE INDEX /
// COMMENT ON TABLE / COMMENT ON COLUMN / ALTER TABLE 放在 CREATE TABLE 分号后面，
// 旧实现只取到第一个分号，索引与注释全丢。只吸收明确指向同一张表的语句。

const oracleScript = [
  'CREATE TABLE "GL_ACCOUNT_ENTRY" (',
  '  "ACCOUNT_ENTRY_ID" NUMBER NOT NULL ENABLE,',
  '  "TRANSACTION_TYPE" VARCHAR2(30),',
  '  CONSTRAINT "GL_ACCOUNT_ENTRY_PK" PRIMARY KEY ("ACCOUNT_ENTRY_ID") USING INDEX ENABLE',
  ') NOCOMPRESS;',
  'CREATE INDEX "GL_ACCOUNT_ENTRY_N1" ON "GL_ACCOUNT_ENTRY" ("TRANSACTION_TYPE");',
  '  CREATE UNIQUE INDEX "UK_GE" ON "GL_ACCOUNT_ENTRY" ("ACCOUNT_ENTRY_ID");',
  "COMMENT ON TABLE \"GL_ACCOUNT_ENTRY\" IS '总账分录表';",
  "  COMMENT ON COLUMN \"GL_ACCOUNT_ENTRY\".\"TRANSACTION_TYPE\" IS '事务类型';",
  'ALTER TABLE "GL_ACCOUNT_ENTRY" ADD CONSTRAINT "CK_GE" CHECK (1=1);',
  "CREATE TABLE other_tbl (id int);",
  "CREATE INDEX ix_other ON other_tbl (id);",
  "COMMENT ON TABLE other_tbl IS '别的表';",
].join("\n");

const oracleLib = parseDdlTables(oracleScript);
const oracleDdl = oracleLib.get("gl_account_entry")?.at(-1)?.ddl ?? "";
check(oracleDdl.includes('CREATE INDEX "GL_ACCOUNT_ENTRY_N1"'), "CREATE TABLE 后的索引被一并收录");
check(oracleDdl.includes('CREATE UNIQUE INDEX "UK_GE"'), "唯一索引（带前导空白）被一并收录");
check(oracleDdl.includes('COMMENT ON TABLE "GL_ACCOUNT_ENTRY"'), "COMMENT ON TABLE 被一并收录");
check(oracleDdl.includes('COMMENT ON COLUMN "GL_ACCOUNT_ENTRY"."TRANSACTION_TYPE"'), "COMMENT ON COLUMN 被一并收录");
check(oracleDdl.includes("ALTER TABLE \"GL_ACCOUNT_ENTRY\""), "ALTER TABLE 同表被一并收录");
check(!oracleDdl.includes("other_tbl") && !oracleDdl.includes("ix_other"), "别的表的附属语句不被吞");
check(
  oracleLib.get("other_tbl")?.at(-1)?.ddl === "CREATE TABLE other_tbl (id int);\nCREATE INDEX ix_other ON other_tbl (id);\nCOMMENT ON TABLE other_tbl IS '别的表';",
  "第二张表自己吸收自己的附属语句",
  oracleLib.get("other_tbl")?.at(-1)?.ddl,
);
check(tableCommentOf(oracleDdl) === "总账分录表", "Oracle COMMENT ON TABLE 作为表注释", String(tableCommentOf(oracleDdl)));

// 不相关的语句 / 别的表上的语句是边界
const unrelLib = parseDdlTables("CREATE TABLE t1 (id int);\nSELECT 1;\nCOMMENT ON TABLE t1 IS 'x';\nCREATE INDEX ix_t2 ON t2 (id);\n");
check(unrelLib.get("t1")?.at(-1)?.ddl === "CREATE TABLE t1 (id int);", "非附属语句处停止（不吞后续注释）", unrelLib.get("t1")?.at(-1)?.ddl);
check(parseDdlTables("CREATE TABLE t1 (id int);\nCREATE INDEX ix_t2 ON t2 (id);").get("t1")?.at(-1)?.ddl === "CREATE TABLE t1 (id int);", "别的表索引不并入");
// 元数据行是硬边界
const metaStop = [
  "```sql",
  "-- @tags: A",
  "CREATE TABLE m1 (id int);",
  "COMMENT ON COLUMN m1.id IS 'x';",
  "```",
  "```sql",
  "-- @tags: B",
  "CREATE TABLE m2 (id int);",
  "```",
].join("\n");
const metaLib = parseDdlTables(metaStop);
check(metaLib.get("m1")?.at(-1)?.ddl.includes("COMMENT ON COLUMN m1.id"), "围栏/注释前正常吸收");
check(metaLib.get("m1")?.[0]?.tags.join(",") === "A" && metaLib.get("m2")?.[0]?.tags.join(",") === "B", "围栏外下一条的 @tags 不受影响");

// 收录（merge）后重解析仍完整；替换把旧附属语句一起换掉；定位/删除覆盖全长
const oracleMerged = mergeDdlIntoNote("", oracleScript, "", { tags: ["粤海"], time: "2026-12-29 16:17" });
check(oracleMerged.includes('CREATE INDEX "GL_ACCOUNT_ENTRY_N1"') && oracleMerged.includes("COMMENT ON TABLE"), "merge 收录保留索引与注释");
const oracleReparsed = parseDdlTables(oracleMerged).get("gl_account_entry")?.at(-1)?.ddl ?? "";
check(oracleReparsed.includes('CREATE UNIQUE INDEX "UK_GE"') && oracleReparsed.includes("ALTER TABLE"), "写回库笔记后重解析仍完整");
const oracleReplaced = mergeDdlIntoNote(
  oracleMerged,
  'CREATE TABLE "GL_ACCOUNT_ENTRY" (id number);\nCREATE INDEX "IX_NEW" ON "GL_ACCOUNT_ENTRY" (id);\nCOMMENT ON TABLE "GL_ACCOUNT_ENTRY" IS \'新表\';',
  "",
  {},
);
check(oracleReplaced.includes('CREATE INDEX "IX_NEW"') && oracleReplaced.includes("新表"), "替换后新附属语句就位");
check(!oracleReplaced.includes("GL_ACCOUNT_ENTRY_N1") && !oracleReplaced.includes("事务类型"), "替换时旧附属语句被整段换掉", oracleReplaced);
const oracleLoc = locateDdlEntry(oracleMerged, "gl_account_entry");
check(!!oracleLoc && oracleLoc.to - oracleLoc.from === (parseDdlTables(oracleMerged).get("gl_account_entry")?.[0]?.ddl.length ?? -1), "定位 span 覆盖附属语句全长");
const oracleRm = removeDdlEntry(oracleMerged, "gl_account_entry");
check(!!oracleRm && !oracleRm.text.includes("GL_ACCOUNT_ENTRY") && !oracleRm.text.includes("总账分录表"), "删除语句时附属索引/注释一并移除");
// 行注释里的分号不截断附属语句
const commentSemi = parseDdlTables("CREATE TABLE c1 (id int);\nCREATE INDEX ix_c1 ON c1 (id); -- 索引;注释\nCOMMENT ON TABLE c1 IS 'c1;表';")
  .get("c1")?.at(-1)?.ddl ?? "";
check(commentSemi.includes("COMMENT ON TABLE c1") && commentSemi.includes("'c1;表'"), "附属语句字符串/注释里的分号不截断", commentSemi);



class MemStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.map.set(key, value);
  }
  removeItem(key) {
    this.map.delete(key);
  }
}
const storage = new MemStorage();
const VAULT_A = "H:/vault-a";
const VAULT_B = "H:/vault-b";

check(loadProgress(storage, VAULT_A, "a.md") === null, "无记录返回 null");
saveProgress(storage, VAULT_A, "a.md", 1200);
check(loadProgress(storage, VAULT_A, "a.md") === 1200, "记录后可读回");
check(loadProgress(storage, VAULT_B, "a.md") === null, "按仓库隔离");
saveProgress(storage, VAULT_A, "a.md", 2);
check(loadProgress(storage, VAULT_A, "a.md") === null, "顶部附近不记（清掉旧值）");
saveProgress(storage, VAULT_A, "a.md", 500);
saveProgress(storage, VAULT_A, "a.md", 900);
const db = JSON.parse(storage.getItem("quicknote.readprogress.v1"));
check(db[VAULT_A]["a.md"] === 900, "重复写入覆盖同一条");
// LRU：灌满上限后最旧的被淘汰
for (let i = 0; i < 420; i += 1) saveProgress(storage, VAULT_A, `note-${i}.md`, 100 + i);
const dbFull = JSON.parse(storage.getItem("quicknote.readprogress.v1"));
const count = Object.values(dbFull).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0);
check(count <= 400, `条目数不超上限（实际 ${count}）`);
check(dbFull[VAULT_A]["note-0.md"] === undefined, "最旧的先淘汰");
check(dbFull[VAULT_A]["note-419.md"] === 519, "最新的保留");
deleteProgress(storage, VAULT_A, "note-419.md");
check(loadProgress(storage, VAULT_A, "note-419.md") === null, "删除生效");

// ---------------------------------------------------------------- 高亮切分

const parts = splitHighlight("前 ==重要== 中 ==两个词== 后");
check(parts.length === 5, "切出五段", JSON.stringify(parts));
check(parts[1].text === "重要" && parts[1].hit === true, "命中段内容与标记");
check(parts[0].text === "前 " && parts[0].hit === false, "普通段");
check(splitHighlight("100 == 200")[0].hit === false && splitHighlight("100 == 200").length === 1, "比较运算不误判");
check(splitHighlight("== 顶格空格不是高亮==").length === 1, "首字符为空不命中");
// 与正文 findHighlights 同一口径：内容里含 = 不算高亮（防 a == b == c 误判）
check(splitHighlight("==a=b==").length === 1 && !splitHighlight("==a=b==")[0].hit, "内容含 = 不命中（与正文口径一致）");
check(splitHighlight("").length === 1 && splitHighlight("")[0].text === "", "空文本单段");

console.log(failures === 0 ? "\nDDL/阅读位置/高亮切分全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
