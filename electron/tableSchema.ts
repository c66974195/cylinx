/**
 * 表结构统一模型 + 各数据库方言的 DDL 生成。
 *
 * 「编辑表 / 转存 SQL」功能共用同一套结构描述（TableSchema）：
 * - describeTable 扩展读取索引、外键、基本信息（引擎/表空间/字符集/排序规则/注释）
 * - 编辑表根据变更后的 TableSchema 生成并执行 ALTER / CREATE 语句
 * - 转存 SQL 由 TableSchema 生成可执行的 CREATE TABLE（仅结构或结构和数据）
 *
 * 方言差异全部集中在这里，db.ts 只负责查原始元数据与执行生成的 SQL。
 */

import type { DbType } from './dialect'
import { quoteIdent } from './dialect'

/** 表基本信息 */
export interface TableMeta {
  /** 表注释（表级） */
  comment: string
  /** 存储引擎，如 InnoDB / MyISAM（MySQL 专有，其它库留空） */
  engine: string
  /** 表空间，如 users（Oracle / PostgreSQL 分区表可用，MySQL 留空） */
  tablespace: string
  /** 默认字符集，如 utf8mb4 */
  charset: string
  /** 默认排序规则，如 utf8mb4_general_ci */
  collation: string
}

/** 单列信息（编辑表可操作的最小单元） */
export interface ColumnSchema {
  name: string
  /** 类型，如 varchar / int / timestamp */
  type: string
  /** 长度/精度，如 191 / 10,2；无则为空串 */
  length: string
  nullable: boolean
  defaultValue: string | null
  comment: string
  /** 是否主键 */
  primaryKey: boolean
}

/** 索引信息 */
export interface IndexSchema {
  name: string
  /** unique 唯一索引，普通为空 */
  unique: boolean
  /** 包含的列（顺序即索引列序） */
  columns: string[]
}

/** 外键信息 */
export interface ForeignKeySchema {
  name: string
  columns: string[]
  /** 关联表名 */
  refTable: string
  refColumns: string[]
}

/** 统一的表结构模型 */
export interface TableSchema {
  table: string
  meta: TableMeta
  columns: ColumnSchema[]
  indexes: IndexSchema[]
  foreignKeys: ForeignKeySchema[]
}

/** 类型 → 是否需要长度/精度（用于转存与编辑校验时提示） */
function needsLength(type: string): boolean {
  const t = type.toLowerCase()
  return ['varchar', 'char', 'numeric', 'decimal', 'precision', 'float', 'double', 'bit'].includes(t)
}

/**
 * 由 ColumnSchema 生成列的完整类型定义（含长度）。
 * MySQL：`varchar(191)`；PostgreSQL：`varchar(191)`；SQL Server：`varchar(191)`；Oracle：`VARCHAR2(191)`。
 */
export function columnTypeSql(type: DbType, c: ColumnSchema): string {
  const t = (c.type || '').toLowerCase().trim()
  const len = (c.length || '').trim()
  const hasLen = needsLength(t) && len
  // Oracle 用 VARCHAR2；数值用 NUMBER；精度/标度用逗号分隔（NUMBER(10,2)）
  if (type === 'oracle') {
    if (t === 'varchar' || t === 'char') return hasLen ? `VARCHAR2(${len})` : 'VARCHAR2(255)'
    if (t === 'numeric' || t === 'decimal') return len ? `NUMBER(${len})` : 'NUMBER'
    if (t === 'int' || t === 'integer') return 'NUMBER(10)'
    if (t === 'bigint') return 'NUMBER(19)'
    if (t === 'timestamp' || t === 'datetime') return 'TIMESTAMP'
    return t.toUpperCase()
  }
  if (type === 'sqlserver') {
    if (t === 'numeric' || t === 'decimal') return len ? `DECIMAL(${len})` : 'DECIMAL(18,0)'
    if (t === 'int' || t === 'bigint') return t === 'bigint' ? 'BIGINT' : 'INT'
    return hasLen ? `${c.type}(${len})` : c.type
  }
  // mysql / postgresql
  // enum/set 的取值列表被 lengthOfMysql 提取到 length 里（如 'active','inactive'），
  // 必须拼回类型定义，否则生成 `MODIFY col enum NOT NULL` 这种缺值列表的非法 SQL
  // （MySQL 会报 near '' / near 'NOT NULL' / near 'COMMENT ...'）。
  if (t === 'enum' || t === 'set') return len ? `${t}(${len})` : c.type
  // MySQL 的 varchar/char 必须带长度；元数据缺长度时补默认值，
  // 否则生成裸 `varchar NOT NULL` 会报 near 'NOT NULL' 语法错（转存 SQL 执行失败）。
  // PostgreSQL / SQL Server 允许无长度 varchar，保持不变。
  if (type === 'mysql' && (t === 'varchar' || t === 'char') && !len) return `${c.type}(255)`
  if (t === 'numeric' || t === 'decimal') return len ? `DECIMAL(${len})` : 'DECIMAL(18,2)'
  if (t === 'int' || t === 'bigint' || t === 'integer') return hasLen ? `${c.type}(${len})` : c.type
  return hasLen ? `${c.type}(${len})` : c.type
}

/** 默认值子句：数字/函数原样，字符串加引号 */
function defaultValueSql(dv: string): string {
  if (/^\d+(\.\d+)?$/.test(dv) || /^[A-Z_]+\(\)$/i.test(dv) || dv.toUpperCase().startsWith('CURRENT')) {
    return `DEFAULT ${dv}`
  }
  return `DEFAULT '${dv.replace(/'/g, "''")}'`
}

/**
 * 把 JS Date 格式化为 SQL 标准日期时间字面量 YYYY-MM-DD HH:mm:ss[.SSS]。
 * 用本地时间分量：数据库驱动（mysql2 等）按本地时区把 DATETIME 读成 Date，
 * 用 getFullYear/getHours 才能还原库里的原始墙上时间。
 */
function formatSqlDate(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  const ms = d.getMilliseconds()
  return ms ? `${base}.${p(ms, 3)}` : base
}

/**
 * 转存 INSERT 的值序列化：Date 必须写成标准 SQL 字面量，
 * 否则 String(date) 会得到 "Mon Nov 16 2026 00:00:00 GMT+0800 (中国标准时间)"，
 * MySQL 报 Incorrect datetime value。字符串若是 Date.toString() 形态也尝试还原。
 */
function sqlLiteral(v: any): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? '1' : '0'
  let d: Date | null = null
  if (v instanceof Date) d = v
  else if (typeof v === 'string' &&
    /^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT/.test(v)) {
    const parsed = new Date(v)
    if (!isNaN(parsed.getTime())) d = parsed
  }
  if (d) return isNaN(d.getTime()) ? 'NULL' : `'${formatSqlDate(d)}'`
  return `'${String(v).replace(/'/g, "''")}'`
}

/**
 * 列定义的完整 SQL（类型 + 非空 + 默认值），不含主键（主键单独成行）。
 * 注意：列注释只有 MySQL 支持内联 COMMENT 子句，其它方言的注释由
 * columnCommentStmts 单独生成（PG/Oracle 用 COMMENT ON，MSSQL 用扩展属性）。
 */
function columnDefSql(type: DbType, c: ColumnSchema): string {
  const parts: string[] = [quoteIdent(type, c.name), columnTypeSql(type, c)]
  if (!c.nullable) parts.push('NOT NULL')
  if (c.defaultValue !== null && c.defaultValue !== '') {
    parts.push(defaultValueSql(c.defaultValue))
  }
  if (c.comment && type === 'mysql') parts.push(`COMMENT '${c.comment.replace(/'/g, "''")}'`)
  return parts.join(' ')
}

/** 列注释语句（非 MySQL；MySQL 已在列定义内联） */
function columnCommentStmts(type: DbType, table: string, c: ColumnSchema): string[] {
  const q = (n: string) => quoteIdent(type, n)
  if (!c.comment) return []
  if (type === 'postgresql' || type === 'oracle') {
    return [`COMMENT ON COLUMN ${q(table)}.${q(c.name)} IS '${c.comment.replace(/'/g, "''")}'`]
  }
  if (type === 'sqlserver') {
    return [
      `EXEC sp_updateextendedproperty 'MS_Description', N'${c.comment.replace(/'/g, "''")}', 'SCHEMA', 'dbo', 'TABLE', ${q(table)}, 'COLUMN', ${q(c.name)}`
    ]
  }
  return []
}

/** 主键列（保持列序） */
function primaryKeyCols(cols: ColumnSchema[]): ColumnSchema[] {
  return cols.filter((c) => c.primaryKey)
}

/**
 * 生成 CREATE TABLE DDL（仅结构）。
 * 各库主键、注释、引擎/字符集等子句的写法差异在此统一。
 */
export function createTableSql(type: DbType, schema: TableSchema): string {
  const q = (n: string) => quoteIdent(type, n)
  const colLines = schema.columns.map((c) => '  ' + columnDefSql(type, c))
  const pkCols = primaryKeyCols(schema.columns)
  if (pkCols.length > 0) {
    const pk = pkCols.map((c) => q(c.name)).join(', ')
    colLines.push(`  PRIMARY KEY (${pk})`)
  }

  let ddl = `CREATE TABLE ${q(schema.table)} (\n${colLines.join(',\n')}\n)`

  // 表级子句
  if (type === 'mysql') {
    if (schema.meta.engine) ddl += ` ENGINE=${schema.meta.engine}`
    if (schema.meta.charset) ddl += ` DEFAULT CHARSET=${schema.meta.charset}`
    if (schema.meta.collation) ddl += ` COLLATE=${schema.meta.collation}`
    if (schema.meta.comment) ddl += ` COMMENT='${schema.meta.comment.replace(/'/g, "''")}'`
  }
  const stmts = [ddl]
  if (schema.meta.comment && type !== 'mysql') {
    if (type === 'postgresql' || type === 'oracle') {
      stmts.push(`COMMENT ON TABLE ${q(schema.table)} IS '${schema.meta.comment.replace(/'/g, "''")}'`)
    } else if (type === 'sqlserver') {
      stmts.push(
        `EXEC sp_addextendedproperty 'MS_Description', N'${schema.meta.comment.replace(/'/g, "''")}', 'SCHEMA', 'dbo', 'TABLE', ${q(schema.table)}`
      )
    }
  }
  // 列注释（非 MySQL）
  for (const c of schema.columns) {
    stmts.push(...columnCommentStmts(type, schema.table, c))
  }
  return stmts.join(';\n') + ';'
}

/**
 * 生成 ALTER TABLE 变更语句。
 * 根据变更类型产出可逐条执行的 SQL 数组：
 * - 改列属性 / 改注释：MODIFY / ALTER COLUMN
 * - 增列 / 删列：ADD / DROP COLUMN
 * - 改主键：先删旧主键约束再建新主键（按列序）
 * - 改索引：DROP + CREATE
 * - 改外键：DROP + ADD
 *
 * 传入 before/after 两个 TableSchema，由调用方逐条执行（每条独立、失败定位清晰）。
 */
export function alterTableSql(type: DbType, before: TableSchema, after: TableSchema): string[] {
  const sql: string[] = []
  const q = (n: string) => quoteIdent(type, n)
  const t = q(after.table)
  const colName = (c: string) => q(c)

  const find = (name: string) => before.columns.find((c) => c.name === name)
  const afterFind = (name: string) => after.columns.find((c) => c.name === name)

  const attrsChanged = (oldC: ColumnSchema, newC: ColumnSchema): boolean =>
    newC.type !== oldC.type ||
    newC.length !== oldC.length ||
    newC.nullable !== oldC.nullable ||
    String(newC.defaultValue ?? '') !== String(oldC.defaultValue ?? '') ||
    newC.comment !== oldC.comment

  // ---- 改名配对 ----
  // before 有、after 无的列 与 after 有、before 无的列配对，视为改名；
  // 未配对的才是真的删除/新增。若只把「消失+新增」当改名，会同时生成
  // DROP + ADD + RENAME 三条互相冲突的语句（RENAME 时旧列已不存在）→ 执行失败。
  // 配对优先按「类型 + 长度相同」，其次按出现顺序。
  const removedCols = before.columns.filter((c) => !afterFind(c.name))
  const addedCols = after.columns.filter((c) => !find(c.name))
  const usedAdded = new Set<number>()
  const renames: Array<{ from: ColumnSchema; to: ColumnSchema }> = []
  for (const r of removedCols) {
    // 优先「类型 + 长度」都相同，其次仅类型相同；类型不同的一律视为删除/新增，
    // 避免「删一列 + 另加一列」被误判成改名。
    let idx = addedCols.findIndex(
      (a, i) => !usedAdded.has(i) && a.type.toLowerCase() === r.type.toLowerCase() && a.length === r.length
    )
    if (idx < 0) {
      idx = addedCols.findIndex(
        (a, i) => !usedAdded.has(i) && a.type.toLowerCase() === r.type.toLowerCase()
      )
    }
    if (idx >= 0) {
      usedAdded.add(idx)
      renames.push({ from: r, to: addedCols[idx] })
    }
  }
  const renamedFrom = new Set(renames.map((r) => r.from.name))
  const renamedTo = new Set(renames.map((r) => r.to.name))
  const beforeOf = (c: ColumnSchema): ColumnSchema | undefined =>
    find(c.name) ?? renames.find((r) => r.to === c)?.from

  // ---- 列顺序变化检测与重排计划（仅 MySQL 支持 FIRST/AFTER）----
  // before/after 的列属性完全一致、只是顺序不同时，attrsChanged 全为 false，
  // 若不单独处理会生成 0 条语句：前端提示成功但数据库列序纹丝不动。
  const isPureNew = (c: ColumnSchema) => addedCols.includes(c) && !renamedTo.has(c.name)
  const existingAfter = after.columns.filter((c) => !isPureNew(c))
  // before 中保留列的顺序（改名映射成新名，剔除被删除的列）
  const currentOrder = before.columns
    .filter((c) => !removedCols.includes(c) || renamedFrom.has(c.name))
    .map((c) => renames.find((r) => r.from === c)?.to.name ?? c.name)
  const orderChanged =
    JSON.stringify(existingAfter.map((c) => c.name)) !== JSON.stringify(currentOrder)

  // 模拟「改名/增列/删列」执行后的列序，算出最少移动方案：只移动位置真正不对的列。
  // 这样自增列、生成列等 MODIFY 会丢失的属性尽量不被触碰（尤其常在第一位的自增主键）。
  const reorderPlans: Array<{ col: ColumnSchema; position: string }> = []
  const reorderNames = new Set<string>()
  if (type === 'mysql' && orderChanged) {
    const cur = [...currentOrder]
    // 按 after 顺序插入纯新增列，与第 3 步 ADD ... FIRST/AFTER 的定位保持一致
    for (let i = 0; i < after.columns.length; i++) {
      const col = after.columns[i]
      if (!isPureNew(col)) continue
      const prev = i > 0 ? after.columns[i - 1].name : null
      if (prev && cur.includes(prev)) cur.splice(cur.indexOf(prev) + 1, 0, col.name)
      else if (prev) cur.push(col.name)
      else cur.unshift(col.name)
    }
    // 按 after 顺序把每个已有列移到目标前驱之后；已就位的不生成语句
    for (let i = 0; i < after.columns.length; i++) {
      const col = after.columns[i]
      if (isPureNew(col)) continue
      const prev = i > 0 ? after.columns[i - 1].name : null
      const curIdx = cur.indexOf(col.name)
      const shouldBe = prev ? cur.indexOf(prev) + 1 : 0
      if (curIdx === shouldBe) continue
      cur.splice(curIdx, 1)
      cur.splice(prev ? cur.indexOf(prev) + 1 : 0, 0, col.name)
      reorderPlans.push({ col, position: prev ? ` AFTER ${colName(prev)}` : ' FIRST' })
      reorderNames.add(col.name)
    }
  }

  /** 按方言生成「修改列属性」语句（不含主键；改名已由 CHANGE/RENAME 处理） */
  const pushModify = (newC: ColumnSchema) => {
    if (type === 'mysql') {
      sql.push(`ALTER TABLE ${t} MODIFY ${columnDefSql('mysql', newC)}`)
    } else if (type === 'oracle') {
      const parts = [colName(newC.name), columnTypeSql('oracle', newC)]
      if (!newC.nullable) parts.push('NOT NULL')
      if (newC.defaultValue !== null && newC.defaultValue !== '') parts.push(defaultValueSql(newC.defaultValue))
      sql.push(`ALTER TABLE ${t} MODIFY (${parts.join(' ')})`)
      sql.push(...columnCommentStmts('oracle', after.table, newC))
    } else if (type === 'postgresql') {
      sql.push(`ALTER TABLE ${t} ALTER COLUMN ${colName(newC.name)} TYPE ${columnTypeSql('postgresql', newC)}`)
      sql.push(
        `ALTER TABLE ${t} ALTER COLUMN ${colName(newC.name)} ${newC.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`
      )
      if (newC.defaultValue !== null && newC.defaultValue !== '') {
        sql.push(`ALTER TABLE ${t} ALTER COLUMN ${colName(newC.name)} SET ${defaultValueSql(newC.defaultValue)}`)
      } else {
        sql.push(`ALTER TABLE ${t} ALTER COLUMN ${colName(newC.name)} DROP DEFAULT`)
      }
      sql.push(...columnCommentStmts('postgresql', after.table, newC))
    } else {
      // sqlserver：类型/可空走 ALTER COLUMN；默认值需单独加约束；注释走扩展属性
      sql.push(
        `ALTER TABLE ${t} ALTER COLUMN ${colName(newC.name)} ${columnTypeSql('sqlserver', newC)} ${newC.nullable ? 'NULL' : 'NOT NULL'}`
      )
      if (newC.defaultValue !== null && newC.defaultValue !== '') {
        const df = `DF_${schema_tableSafe(after.table)}_${schema_tableSafe(newC.name)}`
        sql.push(`ALTER TABLE ${t} ADD CONSTRAINT ${df} ${defaultValueSql(newC.defaultValue)} FOR ${colName(newC.name)}`)
      }
      sql.push(...columnCommentStmts('sqlserver', after.table, newC))
    }
  }

  // 1) 改名（先执行，让后续 MODIFY 使用新列名）
  for (const r of renames) {
    if (type === 'mysql') {
      // MySQL 5.7 / 8 通用 CHANGE，需完整列定义
      sql.push(`ALTER TABLE ${t} CHANGE ${colName(r.from.name)} ${columnDefSql('mysql', r.to)}`)
    } else if (type === 'sqlserver') {
      sql.push(`EXEC sp_rename '${after.table}.${r.from.name}', '${r.to.name}', 'COLUMN'`)
    } else {
      sql.push(`ALTER TABLE ${t} RENAME COLUMN ${colName(r.from.name)} TO ${colName(r.to.name)}`)
    }
  }

  // 2) 修改列属性（含改名后的列）
  // 顺序发生变化时，参与重排的列由第 5 步的「MODIFY + FIRST/AFTER」统一处理
  // （其列定义已是 after 的最新属性），这里跳过，避免同一列生成两条 MODIFY。
  for (const col of after.columns) {
    const old = beforeOf(col)
    if (!old) continue // 纯新增，后面处理
    if (reorderNames.has(col.name)) continue
    if (attrsChanged(old, col)) pushModify(col)
  }

  // 3) 新增列
  // MySQL 支持 FIRST / AFTER 定位：按 after 的目标列序把新列放到指定位置。
  // 否则「插入字段」保存后新列只会 ADD 到末尾，前端排好的顺序无法传达给数据库。
  // 按 after 顺序执行，前驱若是新列会先被 ADD，故 AFTER 引用它一定有效。
  // 其它方言的 ADD COLUMN 语法不支持指定位置（列总在末尾），属数据库固有限制。
  if (type === 'mysql') {
    for (let i = 0; i < after.columns.length; i++) {
      const col = after.columns[i]
      if (!isPureNew(col)) continue
      const prev = i > 0 ? after.columns[i - 1] : null
      const position = prev ? ` AFTER ${colName(prev.name)}` : ' FIRST'
      sql.push(`ALTER TABLE ${t} ADD ${columnDefSql('mysql', col)}${position}`)
      sql.push(...columnCommentStmts('mysql', after.table, col))
    }
  } else {
    for (const col of addedCols) {
      if (renamedTo.has(col.name)) continue
      if (type === 'oracle') sql.push(`ALTER TABLE ${t} ADD (${columnDefSql('oracle', col)})`)
      else sql.push(`ALTER TABLE ${t} ADD ${columnDefSql(type, col)}`)
      sql.push(...columnCommentStmts(type, after.table, col))
    }
  }

  // 4) 删除列
  for (const col of removedCols) {
    if (renamedFrom.has(col.name)) continue
    if (type === 'oracle') sql.push(`ALTER TABLE ${t} DROP (${colName(col.name)})`)
    else sql.push(`ALTER TABLE ${t} DROP COLUMN ${colName(col.name)}`)
  }

  // 5) 调整已有列顺序（仅 MySQL：MODIFY ... FIRST / AFTER）
  // 用前面算好的最少移动方案；放在增列(3)/删列(4)之后，确保 AFTER 引用的列已存在。
  for (const plan of reorderPlans) {
    sql.push(`ALTER TABLE ${t} MODIFY ${columnDefSql('mysql', plan.col)}${plan.position}`)
  }

  // ---- 主键 ----
  const beforePk = primaryKeyCols(before.columns).map((c) => c.name)
  const afterPk = primaryKeyCols(after.columns).map((c) => c.name)
  const pkChanged = JSON.stringify(beforePk) !== JSON.stringify(afterPk)
  if (pkChanged) {
    if (beforePk.length > 0) {
      // 删旧主键
      if (type === 'sqlserver') {
        sql.push(`ALTER TABLE ${t} DROP CONSTRAINT PK_${schema_tableSafe(after.table)}`)
      } else if (type === 'oracle') {
        sql.push(`ALTER TABLE ${t} DROP PRIMARY KEY CASCADE`)
      } else {
        sql.push(`ALTER TABLE ${t} DROP PRIMARY KEY`)
      }
    }
    if (afterPk.length > 0) {
      const pk = afterPk.map(colName).join(', ')
      if (type === 'sqlserver') {
        sql.push(`ALTER TABLE ${t} ADD CONSTRAINT PK_${schema_tableSafe(after.table)} PRIMARY KEY (${pk})`)
      } else {
        sql.push(`ALTER TABLE ${t} ADD PRIMARY KEY (${pk})`)
      }
    }
  }

  // ---- 索引 ----
  // 先删 before 中有、after 中无的；再建 after 中有、before 中无的
  for (const idx of before.indexes) {
    if (!after.indexes.find((i) => i.name === idx.name)) {
      sql.push(dropIndexSql(type, after.table, idx.name))
    }
  }
  for (const idx of after.indexes) {
    if (!before.indexes.find((i) => i.name === idx.name)) {
      sql.push(createIndexSql(type, after.table, idx))
    }
  }

  // ---- 外键 ----
  for (const fk of before.foreignKeys) {
    if (!after.foreignKeys.find((f) => f.name === fk.name)) {
      sql.push(dropForeignKeySql(type, after.table, fk.name))
    }
  }
  for (const fk of after.foreignKeys) {
    if (!before.foreignKeys.find((f) => f.name === fk.name)) {
      sql.push(addForeignKeySql(type, after.table, fk))
    }
  }

  // ---- 表注释 / 引擎 / 字符集（仅 MySQL 可直接改；其它库改注释用 COMMENT ON）----
  if (type === 'mysql') {
    if (before.meta.comment !== after.meta.comment) {
      sql.push(`ALTER TABLE ${t} COMMENT='${after.meta.comment.replace(/'/g, "''")}'`)
    }
    if (before.meta.engine !== after.meta.engine && after.meta.engine) {
      sql.push(`ALTER TABLE ${t} ENGINE=${after.meta.engine}`)
    }
    if (before.meta.charset !== after.meta.charset && after.meta.charset) {
      sql.push(`ALTER TABLE ${t} CONVERT TO CHARACTER SET ${after.meta.charset}`)
    }
    if (before.meta.collation !== after.meta.collation && after.meta.collation) {
      sql.push(`ALTER TABLE ${t} COLLATE=${after.meta.collation}`)
    }
  } else {
    if (before.meta.comment !== after.meta.comment) {
      if (type === 'sqlserver') {
        sql.push(
          `EXEC sp_updateextendedproperty 'MS_Description', N'${after.meta.comment.replace(/'/g, "''")}', 'SCHEMA', 'dbo', 'TABLE', ${t}`
        )
      } else {
        sql.push(`COMMENT ON TABLE ${t} IS '${after.meta.comment.replace(/'/g, "''")}'`)
      }
    }
  }

  return sql
}

/** SQL Server 主键约束名需要合法标识符 */
function schema_tableSafe(name: string): string {
  return String(name || 't').replace(/[^A-Za-z0-9_]/g, '_')
}

/** 删除索引 */
export function dropIndexSql(type: DbType, table: string, indexName: string): string {
  const q = (n: string) => quoteIdent(type, n)
  if (type === 'mysql') return `DROP INDEX ${q(indexName)} ON ${q(table)}`
  if (type === 'sqlserver') return `DROP INDEX ${q(indexName)} ON ${q(table)}`
  // PostgreSQL / Oracle：索引对象独立，DROP INDEX
  return `DROP INDEX ${q(indexName)}`
}

/** 创建索引 */
export function createIndexSql(type: DbType, table: string, idx: IndexSchema): string {
  const q = (n: string) => quoteIdent(type, n)
  const colName = (c: string) => q(c)
  const cols = idx.columns.map(colName).join(', ')
  if (idx.unique && (type === 'mysql' || type === 'postgresql' || type === 'oracle' || type === 'sqlserver')) {
    return `CREATE UNIQUE INDEX ${q(idx.name)} ON ${q(table)} (${cols})`
  }
  return `CREATE INDEX ${q(idx.name)} ON ${q(table)} (${cols})`
}

/** 删除外键 */
export function dropForeignKeySql(type: DbType, table: string, fkName: string): string {
  const q = (n: string) => quoteIdent(type, n)
  if (type === 'sqlserver') return `ALTER TABLE ${q(table)} DROP CONSTRAINT ${q(fkName)}`
  if (type === 'mysql') return `ALTER TABLE ${q(table)} DROP FOREIGN KEY ${q(fkName)}`
  // PostgreSQL / Oracle
  return `ALTER TABLE ${q(table)} DROP CONSTRAINT ${q(fkName)}`
}

/** 新增外键 */
export function addForeignKeySql(type: DbType, table: string, fk: ForeignKeySchema): string {
  const q = (n: string) => quoteIdent(type, n)
  const colName = (c: string) => q(c)
  const cols = fk.columns.map(colName).join(', ')
  const refCols = fk.refColumns.map(colName).join(', ')
  return `ALTER TABLE ${q(table)} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${cols}) REFERENCES ${q(fk.refTable)} (${refCols})`
}

/** 转存 SQL 的三种模式：仅结构 / 结构+数据 / 仅数据 */
export type ExportSqlMode = 'structure' | 'structure-data' | 'data'

/**
 * 结构部分（CREATE TABLE + 索引 + 外键），按行返回。
 * 抽出来供「整表导出」与「分批流式导出」共用，避免逻辑重复。
 */
export function structureSqlLines(type: DbType, schema: TableSchema): string[] {
  const lines: string[] = [createTableSql(type, schema), '']
  // createIndexSql / addForeignKeySql 本身不带分号（它们也被 alterTableSql 复用），
  // 作为独立语句输出时必须补齐分号，否则多条语句连在一起无法执行。
  for (const idx of schema.indexes) {
    const s = createIndexSql(type, schema.table, idx)
    lines.push(s.endsWith(';') ? s : `${s};`)
  }
  for (const fk of schema.foreignKeys) {
    const s = addForeignKeySql(type, schema.table, fk)
    lines.push(s.endsWith(';') ? s : `${s};`)
  }
  return lines
}

/** INSERT 语句行（每行一条完整可执行语句） */
export function insertSqlLines(
  type: DbType,
  schema: TableSchema,
  rows: Record<string, any>[]
): string[] {
  if (rows.length === 0) return []
  const cols = schema.columns.map((c) => quoteIdent(type, c.name)).join(', ')
  const table = quoteIdent(type, schema.table)
  return rows.map((row) => {
    const vals = schema.columns.map((c) => sqlLiteral(row[c.name]))
    return `INSERT INTO ${table} (${cols}) VALUES (${vals.join(', ')});`
  })
}

/**
 * 转存 SQL：由 TableSchema 生成可执行脚本。
 * @param mode structure=仅建表；structure-data=建表+INSERT；data=仅 INSERT（不含建表/索引）
 * @param dataRows 数据行（mode 含 data 时传入，每行一个对象，键为列名）
 */
export function exportTableSql(
  type: DbType,
  schema: TableSchema,
  mode: ExportSqlMode = 'structure',
  dataRows: Record<string, any>[] = []
): string {
  const withStructure = mode !== 'data'
  const withData = mode === 'structure-data' || mode === 'data'
  const lines: string[] = []

  if (withStructure) {
    lines.push(...structureSqlLines(type, schema))
  }
  if (withData && dataRows.length > 0) {
    lines.push(...insertSqlLines(type, schema, dataRows))
    lines.push('')
  }
  return lines.join('\n')
}
