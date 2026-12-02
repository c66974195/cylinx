/**
 * 查询结果导出 Excel（xlsx）的纯逻辑与写盘实现。
 * 纯函数部分可在 logicTest 中直接验证；writeExcel 只在主进程 IPC 中调用。
 */
import * as XLSX from 'xlsx'

/**
 * 把数据库返回的值规范为 Excel 单元格可安全写入的类型：
 * - null / undefined → 空字符串（xlsx 会写成空单元格）
 * - Date → ISO 形式的可读时间字符串（避免时区/序列化差异）
 * - BigInt → 字符串（防止 JS number 精度丢失）
 * - Buffer / Uint8Array → base64 字符串（二进制字段可读）
 * - 对象 → JSON 字符串（如 Redis / Mongo 的嵌套值）
 * - number / boolean / string → 原样保留，Excel 可正确识别数值与布尔
 */
export function normalizeCell(v: any): string | number | boolean {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'object') {
    if (Buffer.isBuffer(v)) return v.toString('base64')
    if (v instanceof Uint8Array) return Buffer.from(v).toString('base64')
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  return String(v)
}

/** 按指定列顺序把一行对象投影成 excel 行；缺失列留空 */
export function projectRow(row: any, columns: string[]): (string | number | boolean)[] {
  return columns.map((c) => normalizeCell(row?.[c]))
}

/** 生成工作表名：xlsx 工作表名不能超过 31 字符且不能含 : \ / ? * [ ] */
export function sheetName(raw?: string): string {
  const cleaned = (raw || '查询结果').replace(/[:\\/?*\[\]]/g, '_').slice(0, 31)
  return cleaned || '查询结果'
}

/** 生成默认文件名：查询结果_YYYYMMDD_HHmmss.xlsx */
export function excelFilename(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return `查询结果_${stamp}.xlsx`
}

/**
 * 生成 xlsx 工作簿的 Buffer。表头用原始列名，数据按 columns 顺序对齐。
 * columns 为空时回退到首行的键集合。
 */
export function buildExcelBuffer(columns: string[], rows: any[], name = '查询结果'): Buffer {
  const cols = columns.length ? columns : (rows[0] ? Object.keys(rows[0]) : [])
  const header = cols.map((c) => String(c))
  const body = rows.map((r) => projectRow(r, cols))
  const aoa: any[][] = [header, ...body]
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, sheetName(name))
  return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' }) as Buffer
}
