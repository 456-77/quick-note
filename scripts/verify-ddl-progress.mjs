// 0.31 新增的纯逻辑：DDL 收录（解析/合并/语句边界）、阅读位置（LRU 持久化）、
// 表格单元格高亮切分。逐条钉住边界：
//   - COMMENT 'xx;yy' 里的分号不能截断语句
//   - -- 行注释里的分号同理
//   - 同名表收录替换旧段、新表追加、用户说明文字保留
//   - 阅读位置顶部不记、LRU 淘汰、按仓库隔离
//
// 用法：node --experimental-strip-types scripts/verify-ddl-progress.mjs

import {
  ddlEntryName,
  endOfStatement,
  extractTableNames,
  locateDdlEntry,
  mergeDdlIntoNote,
  nextStatementBoundary,
  parseDdlColumns,
  parseDdlTables,
  removeDdlEntry,
  tableCommentOf,
  tableWordInText,
  tokenizeSql,
} from "../src/lib/ddl.ts";
import { applyDdlColumnDiff, isOracleStyleDdl, suggestNewDdlColumn } from "../src/lib/ddlEdit.ts";
import {
  buildKnownNameRegex,
  bumpKnownNamesVersion,
  knownNamesVersion,
  splitKnownNames,
} from "../src/lib/knownNames.ts";
import {
  isTreeNodeExpanded,
  loadTreeExpandMap,
  parseTreeExpandMap,
  saveTreeExpandMap,
  setDirExpanded,
} from "../src/lib/treeExpand.ts";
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

// ---------------------------------------------------------------- 表结构解析（0.40.23）
// 12-30 用户需求「ddl 弹窗增加表结构信息（参考 dbx）」：parseDdlColumns 把
// CREATE TABLE 列定义 + COMMENT ON COLUMN 解析成列清单。
const structOracle = [
  'CREATE TABLE "EXP_DOCUMENT_HISTORIES"',
  ' ( "HISTORY_ID" NUMBER NOT NULL ENABLE,',
  '   "DOCUMENT_TYPE" VARCHAR2(30) NOT NULL ENABLE,',
  '   "USER_ID" NUMBER NOT NULL ENABLE,',
  '   "EMPLOYEE_ID" NUMBER,',
  '   "OPERATION_TIME" DATE NOT NULL ENABLE,',
  '   "OPERATION_TIME_TZ" TIMESTAMP (6) WITH TIME ZONE NOT NULL ENABLE,',
  '   "OPERATION_TIME_LTZ" TIMESTAMP (6) WITH LOCAL TIME ZONE,',
  '   "DESCRIPTION" VARCHAR2(2000),',
  '   "CREATION_DATE" DATE DEFAULT sysdate NOT NULL ENABLE,',
  '   "CREATED_BY" NUMBER DEFAULT -1 NOT NULL ENABLE,',
  '   CONSTRAINT "EXP_DOCUMENT_HISTORIES_PK" PRIMARY KEY ("HISTORY_ID")',
  ' USING INDEX ENABLE',
  ' ) NOCOMPRESS;',
  'CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1" ON "EXP_DOCUMENT_HISTORIES" ("EMPLOYEE_ID");',
  "COMMENT ON TABLE \"EXP_DOCUMENT_HISTORIES\" IS '单据历史跟踪表';",
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'主键，供其他表外使用\';',
  "COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"DOCUMENT_TYPE\" IS '单据类型（EXP_REPORT费用报销）';",
].join("\n");
const oracleCols = parseDdlColumns(structOracle);
check(oracleCols.length === 10, "Oracle DDL 解析出 10 列（约束/索引不算列）", String(oracleCols.length));
check(oracleCols[0]?.name === "HISTORY_ID" && oracleCols[0]?.type === "NUMBER", "列名/类型保留原样", JSON.stringify(oracleCols[0]));
check(oracleCols[0]?.primaryKey === true && oracleCols[0]?.nullable === false, "表级约束主键列标记 primaryKey 且非空");
check(oracleCols[0]?.comment === "主键，供其他表外使用", "COMMENT ON COLUMN 归到对应列", String(oracleCols[0]?.comment));
check(oracleCols[1]?.type === "VARCHAR2(30)" && oracleCols[1]?.comment === "单据类型（EXP_REPORT费用报销）", "Oracle 类型与注释");
check(oracleCols[3]?.name === "EMPLOYEE_ID" && oracleCols[3]?.nullable === true && oracleCols[3]?.primaryKey === false, "无 NOT NULL 的普通列可空");
check(oracleCols[5]?.type === "TIMESTAMP(6) WITH TIME ZONE" && oracleCols[5]?.nullable === false, "多词类型规范为 TIMESTAMP(6) WITH TIME ZONE", String(oracleCols[5]?.type));
check(oracleCols[6]?.type === "TIMESTAMP(6) WITH LOCAL TIME ZONE" && oracleCols[6]?.nullable === true, "WITH LOCAL TIME ZONE 也保留");
check(oracleCols[8]?.type === "DATE" && oracleCols[8]?.defaultValue === "sysdate" && oracleCols[8]?.nullable === false, "DEFAULT sysdate 解析");
check(oracleCols[9]?.defaultValue === "-1" && oracleCols[9]?.nullable === false, "DEFAULT -1 解析");
check(oracleCols.every((c) => c.comment === null || c.name !== "USER_ID"), "COMMENT ON TABLE 不混入列注释");

const structMysql = [
  "CREATE TABLE `t_order` (",
  "  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',",
  "  `status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '状态',",
  "  `amount` decimal(10,2) DEFAULT NULL,",
  "  `name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT '',",
  "  `created_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,",
  "  `flag` tinyint(1) DEFAULT '1' NOT NULL,",
  "  `note` varchar(200) COMMENT '含,逗号(括号)的注释',",
  "  PRIMARY KEY (`id`),",
  "  UNIQUE KEY `uk_name` (`name`),",
  "  KEY `idx_status` (`status`)",
  ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单表';",
].join("\n");
const mysqlCols = parseDdlColumns(structMysql);
check(mysqlCols.length === 7, "MySQL DDL 解析出 7 列（KEY/UNIQUE 段跳过）", String(mysqlCols.length));
check(mysqlCols[0]?.name === "id" && mysqlCols[0]?.type === "bigint(20)" && mysqlCols[0]?.primaryKey === true, "表级 PRIMARY KEY 标记 id 为主键", JSON.stringify(mysqlCols[0]));
check(mysqlCols[0]?.nullable === false && mysqlCols[0]?.comment === "主键", "内联 COMMENT 解析为主键注释");
check(mysqlCols[1]?.defaultValue === "'0'" && mysqlCols[1]?.comment === "状态", "内联 DEFAULT '0' 与 COMMENT", JSON.stringify(mysqlCols[1]));
check(mysqlCols[2]?.defaultValue === null && mysqlCols[2]?.nullable === true, "DEFAULT NULL 视为无默认值");
check(mysqlCols[3]?.type === "varchar(64)" && mysqlCols[3]?.defaultValue === "''", "CHARACTER SET/COLLATE 从类型截断，空串默认值保留", JSON.stringify(mysqlCols[3]));
check(mysqlCols[4]?.type === "datetime" && mysqlCols[4]?.defaultValue === "CURRENT_TIMESTAMP", "ON UPDATE 从默认值截断", String(mysqlCols[4]?.defaultValue));
check(mysqlCols[5]?.defaultValue === "'1'" && mysqlCols[5]?.nullable === false, "DEFAULT 在 NOT NULL 前也正确");
check(mysqlCols[6]?.comment === "含,逗号(括号)的注释", "注释里的逗号括号不误切", String(mysqlCols[6]?.comment));

// 列级内联 PRIMARY KEY + '' 转义注释 + schema.table.col 注释 + 注释里的分号/括号
const structEdge = [
  "CREATE TABLE s1.t1 (",
  "  id NUMBER PRIMARY KEY,",
  "  `k` VARCHAR2(10) DEFAULT 'a''b',",
  "  -- 行内注释,带逗号",
  "  memo VARCHAR2(100) /* 块注释 */ COMMENT 'it''s ok',",
  ");",
  "COMMENT ON COLUMN s1.t1.memo IS 'schema 三段注释';",
].join("\n");
const edgeCols = parseDdlColumns(structEdge);
check(edgeCols.length === 3, "表名带 schema/行内注释/块注释仍解析 3 列", String(edgeCols.length));
check(edgeCols[0]?.name === "id" && edgeCols[0]?.primaryKey === true && edgeCols[0]?.nullable === false, "列级内联 PRIMARY KEY 生效", JSON.stringify(edgeCols[0]));
check(edgeCols[1]?.name === "k" && edgeCols[1]?.defaultValue === "'a''b'", "带 '' 转义的字面量默认值完整");
check(edgeCols[2]?.comment === "schema 三段注释", "schema.table.col 三段注释匹配到 memo", String(edgeCols[2]?.comment));
check(parseDdlColumns("SELECT 1").length === 0, "非建表语句返回空数组");
check(parseDdlColumns("CREATE TABLE t2 AS SELECT * FROM t1").length === 0, "CREATE TABLE ... AS SELECT 无列定义返回空数组");
check(parseDdlColumns("").length === 0, "空文本返回空数组");

// ---------------------------------------------------------------- 表结构编辑（0.40.29）
// 01-01 需求「ddl 这个结构表添加编辑功能」：结构视图改列 → applyDdlColumnDiff
// 把改动外科手术式写回原始 DDL（列段 / 表级 PK / COMMENT ON COLUMN），其余保持原样。

const editOracle = [
  'CREATE TABLE "EXP_DOCUMENT_HISTORIES"',
  ' ( "HISTORY_ID" NUMBER NOT NULL ENABLE,',
  '   "DOCUMENT_TYPE" VARCHAR2(30) NOT NULL ENABLE,',
  '   "DOCUMENT_ID" NUMBER NOT NULL ENABLE,',
  '   "USER_ID" NUMBER NOT NULL ENABLE,',
  '   "EMPLOYEE_ID" NUMBER,',
  '   "OPERATION_TIME_TZ" TIMESTAMP (6) WITH TIME ZONE NOT NULL ENABLE,',
  '   "DESCRIPTION" VARCHAR2(2000),',
  '   "CREATION_DATE" DATE DEFAULT sysdate NOT NULL ENABLE,',
  '   "CREATED_BY" NUMBER DEFAULT -1 NOT NULL ENABLE,',
  '   CONSTRAINT "EXP_DOCUMENT_HISTORIES_PK" PRIMARY KEY ("HISTORY_ID")',
  ' USING INDEX ENABLE',
  ' ) NOCOMPRESS;',
  'CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1" ON "EXP_DOCUMENT_HISTORIES" ("DOCUMENT_ID");',
  "COMMENT ON TABLE \"EXP_DOCUMENT_HISTORIES\" IS '单据历史跟踪表';",
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'主键，供其他表外使用\';',
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."DOCUMENT_TYPE" IS \'单据类型（EXP_REPORT费用报销）\';',
].join("\n");
const eoCols = parseDdlColumns(editOracle);
const eoApply = (index, patch) => {
  const after = eoCols.map((c, i) => (i === index ? { ...c, ...patch } : c));
  const out = applyDdlColumnDiff(editOracle, eoCols, after);
  return out === null ? null : { out, cols: parseDdlColumns(out) };
};
check(isOracleStyleDdl(editOracle) === true, "isOracleStyleDdl 识别 Oracle（COMMENT ON/VARCHAR2）");
check(applyDdlColumnDiff(editOracle, eoCols, eoCols) === editOracle, "无改动原样返回 DDL");
check(applyDdlColumnDiff("SELECT 1", [{ ...eoCols[0], name: "X" }], [{ ...eoCols[0], name: "Y" }]) === null, "非建表语句返回 null");
check(applyDdlColumnDiff(editOracle, eoCols.slice(1), eoCols.slice(1).map((c, i) => (i === 0 ? { ...c, name: "X" } : c))) === null, "before 与 DDL 列数不符返回 null");

let er = eoApply(1, { name: "DOC_TYPE" });
check(
  !!er && er.out.includes('"DOC_TYPE" VARCHAR2(30) NOT NULL ENABLE,') && !er.out.includes('"DOCUMENT_TYPE" VARCHAR2(30)'),
  "改名：列定义标识符替换（保留引号风格与约束）",
  er?.out.slice(0, 220),
);
check(!!er && er.out.includes('COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."DOC_TYPE" IS \'单据类型（EXP_REPORT费用报销）\';'), "改名：COMMENT ON COLUMN 列名同步");
check(!!er && er.cols[1]?.name === "DOC_TYPE" && er.cols[1]?.comment === "单据类型（EXP_REPORT费用报销）", "改名后解析列名与注释正确", JSON.stringify(er?.cols[1]));
check(!!er && er.out.includes('CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1" ON "EXP_DOCUMENT_HISTORIES" ("DOCUMENT_ID");'), "改名不影响索引语句");

er = eoApply(1, { type: "VARCHAR2(120)" });
check(!!er && er.out.includes('"DOCUMENT_TYPE" VARCHAR2(120) NOT NULL ENABLE,') && er.cols[1]?.type === "VARCHAR2(120)", "改类型：列定义类型替换");
check(!!er && er.out.includes('"OPERATION_TIME_TZ" TIMESTAMP (6) WITH TIME ZONE NOT NULL ENABLE,'), "改类型保留其它列原排版（TIMESTAMP (6) 空格不归一）");

er = eoApply(4, { nullable: false });
check(!!er && er.out.includes('"EMPLOYEE_ID" NUMBER NOT NULL ENABLE,') && er.cols[4]?.nullable === false, "可空 YES→NO：补 NOT NULL ENABLE（沿用 Oracle 风格）", er?.out.split("\n").find((l) => l.includes("EMPLOYEE_ID")));
er = eoApply(1, { nullable: true });
check(!!er && er.out.includes('"DOCUMENT_TYPE" VARCHAR2(30),') && er.cols[1]?.nullable === true, "可空 NO→YES：去掉 NOT NULL ENABLE");
check(!!er && er.out.includes('"DOCUMENT_TYPE" VARCHAR2(30),') && !er.out.includes("DOCUMENT_TYPE\" VARCHAR2(30) NOT NULL"), "可空 NO→YES 不残留 ENABLE");

er = eoApply(7, { defaultValue: "SYSDATE" });
check(!!er && er.out.includes('"CREATION_DATE" DATE DEFAULT SYSDATE NOT NULL ENABLE,') && er.cols[7]?.defaultValue === "SYSDATE", "改默认值：替换 DEFAULT 值保留 NOT NULL ENABLE");
er = eoApply(7, { defaultValue: null });
check(!!er && er.out.includes('"CREATION_DATE" DATE NOT NULL ENABLE,') && er.cols[7]?.defaultValue === null, "删默认值：移除 DEFAULT 子句");
er = eoApply(8, { defaultValue: "current_timestamp" });
check(!!er && er.out.includes('"CREATED_BY" NUMBER DEFAULT current_timestamp NOT NULL ENABLE,') && er.cols[8]?.defaultValue === "current_timestamp", "改默认值为表达式");

er = eoApply(0, { comment: "新注释" });
check(!!er && er.out.includes('COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'新注释\';') && er.cols[0]?.comment === "新注释", "改注释：更新 COMMENT ON COLUMN 字符串", er?.out.split("\n").find((l) => l.includes("HISTORY_ID")));
er = eoApply(0, { comment: "it's ok" });
check(!!er && er.out.includes("IS 'it''s ok';") && er.cols[0]?.comment === "it's ok", "注释单引号转义 ''");
er = eoApply(0, { comment: null });
check(!!er && !er.out.includes('COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID"') && er.cols[0]?.comment === null, "删注释：整行 COMMENT ON COLUMN 移除");
check(!!er && er.out.includes('COMMENT ON TABLE "EXP_DOCUMENT_HISTORIES" IS \'单据历史跟踪表\';'), "删列注释不影响表注释");

er = eoApply(4, { comment: "员工编号" });
check(!!er && er.out.includes('COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."EMPLOYEE_ID" IS \'员工编号\';') && er.cols[4]?.comment === "员工编号", "Oracle 风格给无注释列新增 COMMENT ON COLUMN", er?.out.split("\n").slice(-2).join("|"));

er = eoApply(4, { primaryKey: true });
check(!!er && er.out.includes('PRIMARY KEY ("HISTORY_ID", "EMPLOYEE_ID")'), "主键：追加到表级 PRIMARY KEY 列清单", er?.out.split("\n").find((l) => l.includes("PRIMARY KEY")));
check(!!er && er.cols[4]?.primaryKey === true && er.cols[4]?.nullable === false, "新增主键列解析为非空");
er = eoApply(0, { primaryKey: false });
check(!!er && !er.out.includes("PRIMARY KEY") && er.out.includes("USING INDEX ENABLE") === false, "取消唯一主键：整段 CONSTRAINT 约束移除", er?.out.split("\n").find((l) => l.includes("USING")));
check(!!er && er.cols.every((c) => !c.primaryKey), "取消主键后解析无主键列");
er = eoApply(0, { name: "HISTORY_PK" });
check(!!er && er.out.includes('PRIMARY KEY ("HISTORY_PK")') && er.out.includes('"HISTORY_PK" NUMBER NOT NULL ENABLE,') && er.out.includes('"HISTORY_PK" IS \'主键，供其他表外使用\''), "主键列改名：列定义/约束/注释三处同步", er?.out.split("\n").filter((l) => l.includes("HISTORY_PK")).join(" | "));

const eoDelete = (index) => {
  const after = eoCols.filter((_, i) => i !== index);
  const out = applyDdlColumnDiff(editOracle, eoCols, after);
  return out === null ? null : { out, cols: parseDdlColumns(out) };
};
er = eoDelete(4);
check(!!er && er.cols.length === 8 && !er.out.includes('"EMPLOYEE_ID"'), "删列：列段移除、逗号重排无残渣", er?.out.split("\n").slice(4, 7).join(" | "));
er = eoDelete(1);
check(!!er && er.cols.length === 8 && !er.out.includes("DOCUMENT_TYPE"), "删列：连带 COMMENT ON COLUMN 语句移除", er?.out.split("\n").filter((l) => l.includes("DOCUMENT_TYPE")).join(" | "));
er = eoDelete(0);
check(!!er && er.cols.length === 8 && !er.out.includes("PRIMARY KEY") && !er.out.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"HISTORY_ID\""), "删主键列：移除 PK 约束与主键注释");

const eoAdd = (col) => {
  const out = applyDdlColumnDiff(editOracle, eoCols, [...eoCols, col]);
  return out === null ? null : { out, cols: parseDdlColumns(out) };
};
const newCol = suggestNewDdlColumn(editOracle, eoCols);
check(newCol.name === "NEW_COLUMN" && newCol.type === "VARCHAR2(200)" && newCol.nullable === true, "suggestNewDdlColumn：Oracle 风格默认 NEW_COLUMN / VARCHAR2(200)", JSON.stringify(newCol));
er = eoAdd(newCol);
check(!!er && er.cols.length === 10 && er.cols[9]?.name === "NEW_COLUMN", "加列：解析出 10 列（新列在表末）");
check(!!er && er.out.includes('"NEW_COLUMN" VARCHAR2(200),\n   CONSTRAINT "EXP_DOCUMENT_HISTORIES_PK"'), "加列：插在 CONSTRAINT 之前、分隔符沿用原缩进", er?.out.slice(er?.out.indexOf("DESCRIPTION"), er?.out.indexOf("DESCRIPTION") + 120));
er = eoAdd({ ...newCol, comment: "备注列", defaultValue: "0", nullable: false });
check(!!er && er.out.includes('"NEW_COLUMN" VARCHAR2(200) DEFAULT 0 NOT NULL ENABLE,') && er.out.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"NEW_COLUMN\" IS '备注列';"), "加列：默认值/非空/COMMENT ON COLUMN 一并写入");
check(!!er && er.cols[9]?.comment === "备注列" && er.cols[9]?.defaultValue === "0" && er.cols[9]?.nullable === false, "加列解析字段齐全");
check(!!er && er.out.includes('COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'主键，供其他表外使用\';'), "加列不影响已有 COMMENT ON 语句");
const newCol2 = suggestNewDdlColumn(editOracle, [...eoCols, newCol]);
check(newCol2.name === "NEW_COLUMN_2", "suggestNewDdlColumn 重名递增 NEW_COLUMN_2");

// MySQL 风格：内联 COMMENT / DEFAULT / NOT NULL、反引号、表级 PRIMARY KEY
const editMysql = [
  "CREATE TABLE `t_order` (",
  "  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',",
  "  `status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '状态',",
  "  `amount` decimal(10,2) DEFAULT NULL,",
  "  `name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT '',",
  "  `created_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,",
  "  `flag` tinyint(1) DEFAULT '1' NOT NULL,",
  "  `note` varchar(200) COMMENT '含,逗号(括号)的注释',",
  "  PRIMARY KEY (`id`),",
  "  UNIQUE KEY `uk_name` (`name`),",
  "  KEY `idx_status` (`status`)",
  ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单表';",
].join("\n");
const myCols = parseDdlColumns(editMysql);
check(isOracleStyleDdl(editMysql) === false, "isOracleStyleDdl 识别 MySQL 风格");
const myApply = (index, patch) => {
  const after = myCols.map((c, i) => (i === index ? { ...c, ...patch } : c));
  const out = applyDdlColumnDiff(editMysql, myCols, after);
  return out === null ? null : { out, cols: parseDdlColumns(out) };
};
er = myApply(1, { comment: "状态2", defaultValue: "'2'", nullable: true });
check(!!er && er.out.includes("`status` tinyint(4) DEFAULT '2' COMMENT '状态2',"), "MySQL：改默认值/注释/可空（去掉 NOT NULL）", er?.out.split("\n").find((l) => l.includes("`status`")));
check(!!er && er.cols[1]?.nullable === true && er.cols[1]?.defaultValue === "'2'" && er.cols[1]?.comment === "状态2", "MySQL：更新后解析一致");
er = myApply(1, { comment: null });
check(!!er && er.out.includes("`status` tinyint(4) NOT NULL DEFAULT '0',"), "MySQL：删内联 COMMENT");
er = myApply(2, { nullable: false });
check(!!er && er.out.includes("`amount` decimal(10,2) DEFAULT NULL NOT NULL,") && er.cols[2]?.nullable === false, "MySQL：加 NOT NULL（无 ENABLE 后缀）");
er = myApply(2, { defaultValue: "0" });
check(!!er && er.out.includes("`amount` decimal(10,2) DEFAULT 0,") && er.cols[2]?.defaultValue === "0", "MySQL：DEFAULT NULL → DEFAULT 0");
er = myApply(1, { defaultValue: null });
check(!!er && er.out.includes("`status` tinyint(4) NOT NULL COMMENT '状态',") && er.cols[1]?.defaultValue === null, "MySQL：移除 DEFAULT 子句");
er = myApply(3, { name: "title" });
check(!!er && er.out.includes("`title` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT '',") && er.cols[3]?.name === "title", "MySQL：改列名保留 CHARACTER SET/COLLATE/DEFAULT");
er = myApply(4, { defaultValue: null });
check(!!er && er.out.includes("`created_at` datetime ON UPDATE CURRENT_TIMESTAMP,") && er.cols[4]?.defaultValue === null, "MySQL：删 DEFAULT 后 ON UPDATE 保留");
er = myApply(0, { name: "uid" });
check(!!er && er.out.includes("PRIMARY KEY (`uid`),") && er.out.includes("`uid` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',"), "MySQL：主键列改名同步 PRIMARY KEY 清单");
er = myApply(5, { primaryKey: true, nullable: false });
check(!!er && er.out.includes("PRIMARY KEY (`id`, `flag`),") && er.cols[5]?.primaryKey === true, "MySQL：给已有表级主键追加联合主键列");
er = myApply(6, { comment: "it's 注释" });
check(!!er && er.out.includes("COMMENT 'it''s 注释'") && er.cols[6]?.comment === "it's 注释", "MySQL：内联 COMMENT 单引号转义");
er = myApply(6, { comment: null });
check(!!er && er.out.includes("`note` varchar(200),"), "MySQL：移除内联 COMMENT 子句");
const myAdd = applyDdlColumnDiff(editMysql, myCols, [...myCols, { name: "remark", type: "varchar(100)", nullable: false, defaultValue: "''", comment: "备注", primaryKey: false }]);
check(!!myAdd && myAdd.includes("`remark` varchar(100) DEFAULT '' NOT NULL COMMENT '备注',\n  PRIMARY KEY (`id`),"), "MySQL：表末加列（默认值/非空/内联注释）", myAdd?.split("\n").slice(7, 10).join(" | "));
check(!!myAdd && parseDdlColumns(myAdd).length === 8 && parseDdlColumns(myAdd)[7]?.comment === "备注", "MySQL：加列解析 8 列");
const myDelete = applyDdlColumnDiff(editMysql, myCols, myCols.filter((_, i) => i !== 6));
check(!!myDelete && !myDelete.includes("`note`") && parseDdlColumns(myDelete).length === 6 && myDelete.includes("`flag` tinyint(1) DEFAULT '1' NOT NULL,\n  PRIMARY KEY (`id`),"), "MySQL：删除列后分隔符/主键段完好", myDelete?.split("\n").slice(6, 9).join(" | "));
const myPkAdd = applyDdlColumnDiff(editMysql, myCols, myCols.map((c, i) => (i === 2 ? { ...c, primaryKey: true, nullable: false } : c)));
check(!!myPkAdd && myPkAdd.includes("PRIMARY KEY (`id`, `amount`),") && parseDdlColumns(myPkAdd).filter((c) => c.primaryKey).length === 2, "MySQL：给表追加联合主键列");
const myPkRemove = applyDdlColumnDiff(editMysql, myCols, myCols.map((c, i) => (i === 0 ? { ...c, primaryKey: false } : c)));
check(!!myPkRemove && !myPkRemove.includes("PRIMARY KEY") && parseDdlColumns(myPkRemove).every((c) => !c.primaryKey), "MySQL：取消唯一主键移除完整约束段");
const myNew = suggestNewDdlColumn(editMysql, myCols);
check(myNew.name === "new_column" && myNew.type === "VARCHAR(255)", "suggestNewDdlColumn：MySQL 小写列名 / VARCHAR(255)", JSON.stringify(myNew));

// 边界：列级内联 PRIMARY KEY 转表级约束；行内注释带逗号；schema 三段 COMMENT ON COLUMN
const editEdge = [
  "CREATE TABLE s1.t1 (",
  "  id NUMBER PRIMARY KEY,",
  "  `k` VARCHAR2(10) DEFAULT 'a''b',",
  "  -- 行内注释,带逗号",
  "  memo VARCHAR2(100) /* 块注释 */ COMMENT 'it''s ok',",
  ");",
  "COMMENT ON COLUMN s1.t1.memo IS 'schema 三段注释';",
].join("\n");
const edge2Cols = parseDdlColumns(editEdge);
const edgePkAdd = applyDdlColumnDiff(editEdge, edge2Cols, edge2Cols.map((c, i) => (i === 2 ? { ...c, primaryKey: true } : c)));
check(!!edgePkAdd && edgePkAdd.includes("id NUMBER,\n  `k`") && edgePkAdd.includes("PRIMARY KEY (id, memo),"), "内联主键转表级约束（id 内联 PRIMARY KEY 移除 + 新建联合约束）", edgePkAdd);
check(!!edgePkAdd && parseDdlColumns(edgePkAdd).filter((c) => c.primaryKey).map((c) => c.name).join(",") === "id,memo", "内联主键转换后解析两列主键");
const edgePkRemove = applyDdlColumnDiff(editEdge, edge2Cols, edge2Cols.map((c, i) => (i === 0 ? { ...c, primaryKey: false } : c)));
check(!!edgePkRemove && edgePkRemove.includes("id NUMBER,") && parseDdlColumns(edgePkRemove).every((c) => !c.primaryKey), "取消内联主键：移除列内 PRIMARY KEY");
const edgeCommentEdit = applyDdlColumnDiff(editEdge, edge2Cols, edge2Cols.map((c, i) => (i === 2 ? { ...c, comment: "新注释" } : c)));
check(!!edgeCommentEdit && edgeCommentEdit.includes("COMMENT ON COLUMN s1.t1.memo IS '新注释';") && edgeCommentEdit.includes("COMMENT 'it''s ok'"), "schema 三段 COMMENT ON 更新（列内联注释保持原样）");
const edgeDefaultEdit = applyDdlColumnDiff(editEdge, edge2Cols, edge2Cols.map((c, i) => (i === 1 ? { ...c, defaultValue: "'c'" } : c)));
check(!!edgeDefaultEdit && edgeDefaultEdit.includes("`k` VARCHAR2(10) DEFAULT 'c',") && edgeDefaultEdit.includes("-- 行内注释,带逗号\n  memo VARCHAR2(100) /* 块注释 */ COMMENT 'it''s ok',"), "改默认值不动别人（行内注释/块注释原样）");
const edgeDelete = applyDdlColumnDiff(editEdge, edge2Cols, edge2Cols.filter((_, i) => i !== 2));
check(!!edgeDelete && !edgeDelete.includes("memo") && !edgeDelete.includes("COMMENT ON COLUMN s1.t1.memo") && edgeDelete.includes("`k` VARCHAR2(10) DEFAULT 'a''b'"), "删除列连带 COMMENT ON 语句并保留其它列");
const edgeTwo = applyDdlColumnDiff(editEdge, edge2Cols, [...edge2Cols, edge2Cols[1], edge2Cols[1]]);
check(edgeTwo === null, "一次插入多列（不支持的批量变更）返回 null");

// ---------------------------------------------------------------- CREATE VIEW 收录（0.40.30）
// 01-01 用户需求「CREATE VIEW ... 关于视图也要支持添加」：CREATE TABLE / VIEW 同一套解析。

const viewSql = [
  'CREATE VIEW "WFL_WORKFLOW_NODE_VL" AS',
  "SELECT t.node_id, a.description_text AS NAME",
  "FROM WFL_WORKFLOW_NODE T, FND_DESCRIPTIONS A",
  "WHERE T.NAME_ID = A.DESCRIPTION_ID(+)",
  "      AND A.LANGUAGE(+) = USERENV('LANG');",
].join("\n");
const viewLib = parseDdlTables(viewSql);
check(
  viewLib.has("wfl_workflow_node_vl") && viewLib.get("wfl_workflow_node_vl")[0].ddl.includes("FROM WFL_WORKFLOW_NODE T"),
  "CREATE VIEW 解析入库（键=裸视图名小写，语句含完整 SELECT）",
  JSON.stringify([...viewLib.keys()]),
);
check(extractTableNames(viewSql).join(",") === "wfl_workflow_node_vl", "extractTableNames 识别视图名");
check(parseDdlColumns(viewSql).length === 0, "视图不误当 CREATE TABLE 解析列（结构视图为空）");
check(ddlEntryName(viewSql) === "WFL_WORKFLOW_NODE_VL", "ddlEntryName 识别视图显示名", ddlEntryName(viewSql));
const viewNote = `# DDL\n\n\`\`\`sql\n-- @tags: 粤海\n${viewSql}\n\`\`\`\n`;
const mergedView = mergeDdlIntoNote("# DDL\n\n", viewSql, "", { tags: ["粤海"] });
check(
  mergedView.includes('CREATE VIEW "WFL_WORKFLOW_NODE_VL" AS') && mergedView.includes("-- @tags: 粤海"),
  "视图可被收录合并进 DDL 笔记（带 @tags 行）",
  mergedView.slice(0, 180),
);
const viewLocated = locateDdlEntry(viewNote, "wfl_workflow_node_vl", "", 0);
check(
  !!viewLocated && viewNote.slice(viewLocated.from, viewLocated.to).includes("USERENV('LANG');"),
  "locateDdlEntry 能定位视图语句",
  JSON.stringify(viewLocated),
);
const viewRemoved = removeDdlEntry(viewNote, "wfl_workflow_node_vl", "", 0);
check(!!viewRemoved && !viewRemoved.text.includes("WFL_WORKFLOW_NODE_VL"), "removeDdlEntry 能删除视图条目");
const replaceViewSql = 'CREATE OR REPLACE FORCE VIEW "V2" AS SELECT 1 AS X FROM DUAL;';
check(
  parseDdlTables(replaceViewSql).get("v2")?.at(-1)?.ddl.includes("SELECT 1 AS X"),
  "CREATE OR REPLACE FORCE VIEW 也能收录",
);
check(parseDdlTables("CREATE OR REPLACE VIEW app_v AS SELECT 1;").has("app_v"), "CREATE OR REPLACE VIEW 收录");
check(parseDdlTables("CREATE MATERIALIZED VIEW mv1 AS SELECT 1 X FROM DUAL;").has("mv1"), "CREATE MATERIALIZED VIEW 收录");
check(
  nextStatementBoundary("SELECT 1 FROM t\nCREATE VIEW v2 AS SELECT 2;", 0) === 16,
  "无分号残段以 CREATE VIEW 行为硬边界",
  String(nextStatementBoundary("SELECT 1 FROM t\nCREATE VIEW v2 AS SELECT 2;", 0)),
);
const bothLib = parseDdlTables("CREATE TABLE t1 (id int);\nCREATE VIEW v1 AS SELECT id FROM t1;");
check(bothLib.has("t1") && bothLib.has("v1"), "表与视图混合收录均入库", JSON.stringify([...bothLib.keys()]));
const mergeViewReplace = mergeDdlIntoNote(
  viewNote,
  'CREATE VIEW "WFL_WORKFLOW_NODE_VL" AS SELECT 9 AS X;',
  "",
  { tags: ["粤海"] },
);
check(
  mergeViewReplace.includes("SELECT 9 AS X") && !mergeViewReplace.includes("FND_DESCRIPTIONS"),
  "同名视图收录替换旧语句",
);

// ---------------------------------------------------------------- 已知名称高亮匹配（0.40.30）
const knownTables = new Map([["known_table", []], ["alpha_long_name", []]]);
const knownClasses = new Map([["KnownEntity", []]]);
const knownRe = buildKnownNameRegex(knownTables, knownClasses);
check(!!knownRe, "buildKnownNameRegex 有名称时非空");
const knownParts = splitKnownNames("单据 `known_table`、KnownEntity 与 fresh_view_vl", knownRe);
check(
  knownParts.filter((p) => p.known).map((p) => p.text).join(",") === "known_table,KnownEntity",
  "splitKnownNames 命中表名与实体名（大小写不敏感）",
  JSON.stringify(knownParts),
);
check(
  splitKnownNames("xknown_table known_table2 known_table. ok", knownRe)
    .filter((p) => p.known)
    .map((p) => p.text)
    .join(",") === "known_table",
  "词边界：前缀/后缀粘连不误标，点号后照样命中",
);
check(
  knownParts.map((p) => p.text).join("") === "单据 `known_table`、KnownEntity 与 fresh_view_vl",
  "splitKnownNames 拼接无损还原原文",
);
check(buildKnownNameRegex(new Map(), undefined) === null, "空库返回 null");
const knownVersionBefore = knownNamesVersion();
bumpKnownNamesVersion();
check(knownNamesVersion() === knownVersionBefore + 1, "bumpKnownNamesVersion 递增");

// ---------------------------------------------------------------- 文件树展开状态（0.40.30）
const fakeStorage = (() => {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
  };
})();
check(Object.keys(loadTreeExpandMap(fakeStorage)).length === 0, "空存储加载空 map");
let expMap = setDirExpanded({}, "H:/vault", "目录甲", false);
expMap = setDirExpanded(expMap, "H:/vault", "附件目录", true);
check(isTreeNodeExpanded(expMap, "H:/vault", "目录甲", true) === false, "显式收起覆盖默认展开");
check(isTreeNodeExpanded(expMap, "H:/vault", "附件目录", false) === true, "显式展开覆盖默认收起");
check(
  isTreeNodeExpanded(expMap, "H:/vault", "目录乙", true) === true &&
    isTreeNodeExpanded(expMap, "H:/vault", "不存在", false) === false,
  "未记录目录回落默认",
);
check(isTreeNodeExpanded(expMap, "H:/other", "目录甲", true) === true, "按仓库隔离");
check(setDirExpanded(expMap, "H:/vault", "目录甲", false) === expMap, "值未变返回原引用");
saveTreeExpandMap(expMap, fakeStorage);
const loadedExpand = loadTreeExpandMap(fakeStorage);
check(
  isTreeNodeExpanded(loadedExpand, "H:/vault", "目录甲", true) === false &&
    isTreeNodeExpanded(loadedExpand, "H:/vault", "附件目录", false) === true,
  "保存后加载恢复",
);
check(Object.keys(parseTreeExpandMap("not json")).length === 0, "非法 JSON 容错为空 map");
check(Object.keys(parseTreeExpandMap('{"v":{"a":"x","b":true}}').v).join(",") === "b", "非法值被过滤");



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
