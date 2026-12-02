/**
 * 输入框（SQL / 命令 / JSON）自动补全的关键字表。
 * 按数据库类型给出，避免在 Redis / MongoDB 连接下仍然提示 MySQL 的关键字。
 */
import type { DbType } from './types'

/** 通用 SQL 子句关键字（各 SQL 方言共用部分） */
const SQL_COMMON = [
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'TRUNCATE',
  'FROM', 'WHERE', 'AND', 'OR', 'AS', 'ON', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER',
  'GROUP', 'ORDER', 'BY', 'HAVING', 'VALUES', 'INTO', 'DISTINCT', 'COUNT', 'SUM',
  'AVG', 'MAX', 'MIN', 'NULL', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'INDEX',
  'UNIQUE', 'DEFAULT', 'CONSTRAINT', 'TABLE', 'COLUMN', 'DATABASE', 'VIEW'
]

export const COMPLETION_KEYWORDS: Record<DbType, string[]> = {
  mysql: [
    ...SQL_COMMON,
    'USE', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH', 'REPLACE', 'RENAME', 'SET',
    'CALL', 'BEGIN', 'COMMIT', 'ROLLBACK', 'GRANT', 'REVOKE', 'LOCK', 'UNLOCK',
    'LOAD', 'OPTIMIZE', 'ANALYZE', 'REPAIR', 'CHECK', 'FLUSH', 'START', 'SAVEPOINT',
    'RELEASE', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'MERGE', 'IF', 'ELSEIF',
    'AUTO_INCREMENT', 'COMMENT', 'ENGINE', 'CHARSET', 'COLLATE', 'LIMIT', 'OFFSET',
    'LEFT JOIN', 'RIGHT JOIN', 'GROUP_CONCAT', 'UNION', 'UNION ALL'
  ],
  postgresql: [
    ...SQL_COMMON,
    'SHOW', 'EXPLAIN', 'ANALYZE', 'VACUUM', 'COMMENT', 'GRANT', 'REVOKE', 'SET',
    'BEGIN', 'COMMIT', 'ROLLBACK', 'WITH', 'RECURSIVE', 'RETURNING', 'CONFLICT',
    'DO', 'NOTHING', 'WINDOW', 'OVER', 'PARTITION', 'FETCH', 'OFFSET', 'LIMIT',
    'ILIKE', 'SIMILAR', 'SERIAL', 'BIGSERIAL', 'GENERATED', 'ALWAYS', 'IDENTITY',
    'SEQUENCE', 'SCHEMA', 'CAST', '::', 'DISTINCT ON', 'LATERAL', 'FULL JOIN',
    'CROSS JOIN', 'EXCLUDED', 'INDEX', 'CONCURRENTLY'
  ],
  sqlserver: [
    ...SQL_COMMON,
    'USE', 'SHOW', 'EXPLAIN', 'SET', 'DECLARE', 'BEGIN', 'COMMIT', 'ROLLBACK',
    'TRAN', 'TRANSACTION', 'MERGE', 'TOP', 'PERCENT', 'WITH', 'OVER', 'PARTITION',
    'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'OFFSET', 'FETCH', 'NEXT', 'ROWS',
    'ONLY', 'IDENTITY', 'CAST', 'CONVERT', 'TRY_CAST', 'COALESCE', 'ISNULL', 'IIF',
    'GETDATE', 'DATEDIFF', 'DATEADD', 'LEN', 'DATALENGTH', 'CHARINDEX', 'PROC',
    'PROCEDURE', 'FUNCTION', 'TRIGGER', 'NOLOCK', 'WITHIN', 'CUBE', 'ROLLUP'
  ],
  oracle: [
    ...SQL_COMMON,
    'USE', 'SHOW', 'EXPLAIN', 'SET', 'DECLARE', 'BEGIN', 'END', 'MERGE', 'WITH',
    'DUAL', 'ROWNUM', 'ROWID', 'LEVEL', 'CONNECT BY', 'START WITH', 'NOCYCLE',
    'FETCH', 'FIRST', 'NEXT', 'ROWS', 'ONLY', 'OFFSET', 'SYSDATE', 'USER', 'NVL',
    'NVL2', 'COALESCE', 'DECODE', 'TO_CHAR', 'TO_NUMBER', 'TO_DATE', 'SUBSTR',
    'INSTR', 'LENGTH', 'TRIM', 'SEQUENCE', 'SYNONYM', 'PROCEDURE', 'FUNCTION',
    'PACKAGE', 'TRIGGER', 'SAVEPOINT', 'COMMIT', 'ROLLBACK', 'GRANT', 'REVOKE',
    'ASC', 'DESC', 'NULLS FIRST', 'NULLS LAST', 'ANALYZE', 'RENAME'
  ],
  // Redis 命令（大写，与官方文档一致）
  redis: [
    'GET', 'SET', 'DEL', 'EXISTS', 'EXPIRE', 'PEXPIRE', 'EXPIREAT', 'PEXPIREAT',
    'TTL', 'PTTL', 'PERSIST', 'KEYS', 'SCAN', 'RANDOMKEY', 'TYPE', 'RENAME',
    'RENAMENX', 'MOVE', 'DUMP', 'RESTORE', 'TOUCH', 'UNLINK', 'COPY',
    'INCR', 'DECR', 'INCRBY', 'DECRBY', 'INCRBYFLOAT', 'APPEND', 'STRLEN',
    'GETSET', 'GETRANGE', 'SETRANGE', 'GETBIT', 'SETBIT', 'BITCOUNT', 'BITOP',
    'SETNX', 'SETEX', 'PSETEX', 'MGET', 'MSET', 'MSETNX',
    'HGET', 'HSET', 'HSETNX', 'HDEL', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN',
    'HEXISTS', 'HMGET', 'HMSET', 'HINCRBY', 'HINCRBYFLOAT', 'HSCAN', 'HSTRLEN',
    'LPUSH', 'RPUSH', 'LPUSHX', 'RPUSHX', 'LPOP', 'RPOP', 'LRANGE', 'LLEN',
    'LINDEX', 'LSET', 'LREM', 'LTRIM', 'LRANGE', 'LINSERT', 'LPOS',
    'SADD', 'SREM', 'SMEMBERS', 'SISMEMBER', 'SMISMEMBER', 'SCARD', 'SPOP',
    'SRANDMEMBER', 'SUNION', 'SINTER', 'SDIFF', 'SUNIONSTORE', 'SINTERSTORE',
    'SDIFFSTORE', 'SSCAN', 'SMOVE',
    'ZADD', 'ZREM', 'ZRANGE', 'ZREVRANGE', 'ZRANGEBYSCORE', 'ZREVRANGEBYSCORE',
    'ZSCORE', 'ZCARD', 'ZINCRBY', 'ZCOUNT', 'ZRANK', 'ZREVRANK', 'ZSCAN',
    'ZRANGEBYLEX', 'ZREMRANGEBYRANK', 'ZREMRANGEBYSCORE',
    'PFADD', 'PFCOUNT', 'PFMERGE',
    'XADD', 'XLEN', 'XRANGE', 'XREVRANGE', 'XREAD', 'XREADGROUP', 'XACK',
    'XGROUP', 'XPENDING', 'XTRIM',
    'GEOADD', 'GEODIST', 'GEOHASH', 'GEOPOS', 'GEOSEARCH',
    'PING', 'ECHO', 'AUTH', 'SELECT', 'DBSIZE', 'FLUSHDB', 'FLUSHALL',
    'INFO', 'CONFIG', 'CLIENT', 'COMMAND', 'SUBSCRIBE', 'PSUBSCRIBE',
    'PUBLISH', 'UNSUBSCRIBE', 'PUNSUBSCRIBE', 'MULTI', 'EXEC', 'DISCARD',
    'WATCH', 'UNWATCH', 'EVAL', 'EVALSHA', 'SCRIPT', 'SLOWLOG', 'TIME', 'QUIT'
  ],
  // MongoDB：操作名 + JSON 指令字段
  mongodb: [
    'find', 'findOne', 'findone', 'insertOne', 'insertMany', 'updateOne',
    'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'aggregate', 'count',
    'countDocuments', 'estimatedDocumentCount', 'distinct', 'bulkWrite',
    'createIndex', 'createIndexes', 'dropIndex', 'drop', 'watch', 'mapReduce',
    'collection', 'operation', 'filter', 'projection', 'sort', 'limit', 'skip',
    'pipeline', 'document', 'documents', 'update', 'replacement', 'options',
    'match', 'group', 'project', 'unwind', 'lookup', 'sortByCount', 'out',
    '_id', 'name'
  ]
}

/**
 * 补全时用于切出「当前词」的正则：
 * - SQL 类按标识符（含反引号）切分；
 * - Redis / MongoDB 输入可能是命令或 JSON，直接按整段非空白切分。
 */
export function wordPatternFor(type: DbType): RegExp {
  return type === 'redis' || type === 'mongodb' ? /[^\s]+/ : /[\w`.]+/
}

/** 与 wordPatternFor 对应的 validFor（用于判断已敲入的文本是否仍可用于筛选候选） */
export function validForPatternFor(type: DbType): RegExp {
  return type === 'redis' || type === 'mongodb' ? /^[^\s]*$/ : /^[\w`.]*$/
}

/** Redis 的键可能很多（listTables 最多 2000），补全时截断避免每次击键都全量排序 */
export const MAX_KEY_SUGGESTIONS = 400
