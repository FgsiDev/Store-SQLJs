import { isBunRuntime, toSafeNumber } from "zapo-js/util";
import {
  createSqliteTableNameSqlResolver,
  resolveSqliteTableNames,
  serializeSqliteTableNames,
} from "./table-names.js";
import { createSqlJsDatabase } from "./sqljs-adapter.js";
const SQLITE_PRAGMA_TOKEN_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const DEFAULT_SQLITE_PRAGMAS = Object.freeze({
  journal_mode: "WAL",
  synchronous: "NORMAL",
  busy_timeout: 5000,
});
const ALLOWED_SQLITE_PRAGMAS = {
  auto_vacuum: "token_or_int",
  busy_timeout: "int",
  cache_size: "int",
  foreign_keys: "token_or_int",
  journal_mode: "token",
  journal_size_limit: "int",
  legacy_alter_table: "token_or_int",
  locking_mode: "token",
  mmap_size: "int",
  page_size: "int",
  recursive_triggers: "token_or_int",
  secure_delete: "token_or_int",
  synchronous: "token_or_int",
  temp_store: "token_or_int",
  wal_autocheckpoint: "int",
};
function statementFor(db, sql) {
  const prepare = db.prepare ?? db.query;
  if (!prepare) {
    throw new Error("sqlite driver does not expose prepare/query method");
  }
  const statement = prepare.call(db, sql);
  if (
    !statement ||
    typeof statement.run !== "function" ||
    typeof statement.get !== "function" ||
    typeof statement.all !== "function"
  ) {
    throw new Error("invalid sqlite statement API");
  }
  return statement;
}
function isPromiseLike(value) {
  return (
    !!value &&
    (typeof value === "object" || typeof value === "function") &&
    typeof value.then === "function"
  );
}
function rollbackSafely(db) {
  try {
    db.exec("ROLLBACK");
  } catch {
    return;
  }
}
function wrapConnection(db, driver, resolveSql) {
  const statementCache = new Map();
  let closed = false;
  let transactionTail = Promise.resolve();
  const ensureOpen = () => {
    if (closed) {
      throw new Error("sqlite connection is closed");
    }
  };
  const cachedStatementFor = (sql) => {
    ensureOpen();
    const resolvedSql = resolveSql(sql);

    if (driver === "sqljs") {
      return statementFor(db, resolvedSql);
    }

    const cached = statementCache.get(resolvedSql);
    if (cached) {
      return cached;
    }

    const statement = statementFor(db, resolvedSql);
    statementCache.set(resolvedSql, statement);
    return statement;
  };
  return {
    driver,
    exec(sql) {
      ensureOpen();
      db.exec(resolveSql(sql));
    },
    run(sql, params) {
      const statement = cachedStatementFor(sql);
      if (!params || params.length === 0) {
        statement.run();
        return;
      }
      statement.run(...params);
    },
    get(sql, params) {
      const statement = cachedStatementFor(sql);
      const row =
        !params || params.length === 0
          ? statement.get()
          : statement.get(...params);
      return row ?? null;
    },
    all(sql, params) {
      const statement = cachedStatementFor(sql);
      const rows =
        !params || params.length === 0
          ? statement.all()
          : statement.all(...params);
      return Array.isArray(rows) ? rows : [];
    },
    runInTransaction(run) {
      ensureOpen();
      const previous = transactionTail;
      let release = null;
      transactionTail = new Promise((resolve) => {
        release = resolve;
      });
      const queued = previous.then(() => {
        ensureOpen();
        try {
          db.exec("BEGIN");
          let result;
          try {
            result = run();
          } catch (error) {
            rollbackSafely(db);
            throw error;
          }
          if (isPromiseLike(result)) {
            rollbackSafely(db);
            throw new Error("sqlite transaction callback must be synchronous");
          }
          db.exec("COMMIT");
          if (typeof db._persist === "function") {
            db._persist();
          }
          return result;
        } catch (error) {
          rollbackSafely(db);
          throw error;
        }
      });
      return queued.finally(() => {
        release?.();
      });
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      statementCache.clear();
      db.close();
    },
  };
}
function mergePragmas(pragmas) {
  return {
    ...DEFAULT_SQLITE_PRAGMAS,
    ...(pragmas ?? {}),
  };
}
function normalizePragmaKey(rawKey) {
  const key = rawKey.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_SQLITE_PRAGMAS, key)) {
    throw new Error(`unsupported sqlite pragma "${rawKey}"`);
  }
  return key;
}
function normalizePragmaToken(key, rawValue) {
  const value = rawValue.trim();
  if (value.length === 0 || !SQLITE_PRAGMA_TOKEN_PATTERN.test(value)) {
    throw new Error(`invalid sqlite pragma "${key}" value "${rawValue}"`);
  }
  return value;
}
function normalizePragmaValue(key, rawValue) {
  const kind = ALLOWED_SQLITE_PRAGMAS[key];
  if (kind === "int") {
    if (typeof rawValue !== "number") {
      throw new Error(`sqlite pragma "${key}" must be a number`);
    }
    return String(toSafeNumber(rawValue, `sqlite pragma "${key}"`));
  }
  if (kind === "token") {
    if (typeof rawValue !== "string") {
      throw new Error(`sqlite pragma "${key}" must be a string token`);
    }
    return normalizePragmaToken(key, rawValue);
  }
  if (typeof rawValue === "number") {
    return String(toSafeNumber(rawValue, `sqlite pragma "${key}"`));
  }
  return normalizePragmaToken(key, rawValue);
}
function normalizePragmas(pragmas) {
  const normalized = {};
  for (const [rawKey, rawValue] of Object.entries(mergePragmas(pragmas))) {
    const key = normalizePragmaKey(rawKey);
    normalized[key] = normalizePragmaValue(key, rawValue);
  }
  return normalized;
}
function applyPragmas(db, pragmas) {
  for (const [key, value] of Object.entries(pragmas)) {
    const statement = `${key}=${value}`;
    if (db.pragma) {
      db.pragma(statement);
      continue;
    }
    db.exec(`PRAGMA ${statement}`);
  }
}
function closeDatabaseSafely(db) {
  try {
    db.close();
  } catch {
    return;
  }
}
async function openSqlJs(path, resolveSql, pragmas) {
  const adapter = createSqlJsDatabase(path);
  await adapter.init();
  try {
    applyPragmas(adapter, pragmas);
  } catch (error) {
    closeDatabaseSafely(adapter);
    throw error;
  }
  return wrapConnection(adapter, "sqljs", resolveSql);
}
async function openBunSqlite(path, resolveSql, pragmas) {
  let loaded;
  try {
    loaded = await import("bun:sqlite");
  } catch {
    throw new Error(
      'bun runtime sqlite module "bun:sqlite" is unavailable. Run this in Bun or set driver to "sqljs".',
    );
  }
  if (!loaded || typeof loaded !== "object") {
    throw new Error("invalid bun sqlite module export");
  }
  const ctor = loaded.Database;
  if (typeof ctor !== "function") {
    throw new Error("invalid bun sqlite module export");
  }
  const db = new ctor(path);
  try {
    applyPragmas(db, pragmas);
  } catch (error) {
    closeDatabaseSafely(db);
    throw error;
  }
  return wrapConnection(db, "bun", resolveSql);
}
function resolveDriver(requested) {
  if (requested && requested !== "auto") {
    return requested;
  }
  return isBunRuntime() ? "bun" : "sqljs";
}
function requireConnection(entry) {
  const connection = entry.connection;
  if (!connection) {
    throw new Error("sqlite connection is not open");
  }
  return connection;
}
function createConnectionHandle(entry, cacheKey) {
  let closed = false;
  const ensureOpen = () => {
    if (closed) {
      throw new Error("sqlite connection handle is closed");
    }
  };
  return {
    driver: requireConnection(entry).driver,
    exec(sql) {
      ensureOpen();
      requireConnection(entry).exec(sql);
    },
    run(sql, params) {
      ensureOpen();
      requireConnection(entry).run(sql, params);
    },
    get(sql, params) {
      ensureOpen();
      return requireConnection(entry).get(sql, params);
    },
    all(sql, params) {
      ensureOpen();
      return requireConnection(entry).all(sql, params);
    },
    runInTransaction(run) {
      ensureOpen();
      return requireConnection(entry).runInTransaction(run);
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (entry.refs <= 0) {
        return;
      }
      entry.refs -= 1;
      if (entry.refs > 0) {
        return;
      }
      if (SQLITE_CONNECTION_CACHE.get(cacheKey) === entry) {
        SQLITE_CONNECTION_CACHE.delete(cacheKey);
      }
      const connection = entry.connection;
      entry.connection = null;
      connection?.close();
    },
  };
}
export async function openSqliteConnection(options, logger) {
  const { path } = options;
  if (!path) {
    throw new Error("openSqliteConnection requires options.path");
  }
  const driver = resolveDriver(options.driver);
  const resolvedTableNames = resolveSqliteTableNames(options.tableNames);
  const resolveSql = createSqliteTableNameSqlResolver(resolvedTableNames);
  const normalizedPragmas = normalizePragmas(options.pragmas);
  const cacheKey = `${driver}|${path}|${Object.entries(normalizedPragmas)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(";")}|${serializeSqliteTableNames(resolvedTableNames)}`;
  let entry = SQLITE_CONNECTION_CACHE.get(cacheKey);
  if (!entry) {
    const startedAt = Date.now();
    const createdConnection =
      driver === "bun"
        ? openBunSqlite(path, resolveSql, normalizedPragmas)
        : openSqlJs(path, resolveSql, normalizedPragmas);
    const createdEntry = {
      connection: null,
      connectionPromise: Promise.resolve(null),
      refs: 0,
    };
    createdEntry.connectionPromise = createdConnection
      .then((connection) => {
        createdEntry.connection = connection;
        logger?.info("sqlite connection opened", {
          path,
          driver,
          pragmas: normalizedPragmas,
          durationMs: Date.now() - startedAt,
        });
        return connection;
      })
      .catch((error) => {
        if (SQLITE_CONNECTION_CACHE.get(cacheKey) === createdEntry) {
          SQLITE_CONNECTION_CACHE.delete(cacheKey);
        }
        logger?.error("sqlite connection failed to open", {
          path,
          driver,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      });
    SQLITE_CONNECTION_CACHE.set(cacheKey, createdEntry);
    entry = createdEntry;
  }
  if (!entry) {
    throw new Error("sqlite connection cache entry was not initialized");
  }
  entry.refs += 1;
  try {
    await entry.connectionPromise;
  } catch (error) {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && SQLITE_CONNECTION_CACHE.get(cacheKey) === entry) {
      SQLITE_CONNECTION_CACHE.delete(cacheKey);
    }
    throw error;
  }
  return createConnectionHandle(entry, cacheKey);
}
const SQLITE_CONNECTION_CACHE = new Map();
