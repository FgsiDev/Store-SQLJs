import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
let _sqlModule = null;
async function getSqlModule() {
  if (_sqlModule) return _sqlModule;
  const sql = await import("sql.js");
  _sqlModule = await sql.default();
  return _sqlModule;
}
function isMutation(sql) {
  const upper = sql.trim().toUpperCase();
  return (
    upper.startsWith("INSERT") ||
    upper.startsWith("UPDATE") ||
    upper.startsWith("DELETE") ||
    upper.startsWith("CREATE") ||
    upper.startsWith("ALTER") ||
    upper.startsWith("DROP") ||
    upper.startsWith("REPLACE")
  );
}
export function createSqlJsDatabase(filePath) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  let db = null;
  let sql = null;
  let modified = false;
  function persist() {
    if (!db || !modified) return;
    const data = db.export();
    writeFileSync(filePath, Buffer.from(data));
    modified = false;
  }
  return {
    async init() {
      sql = await getSqlModule();
      if (existsSync(filePath)) {
        const buf = readFileSync(filePath);
        db = new sql.Database(new Uint8Array(buf));
      } else {
        db = new sql.Database();
      }
    },
    exec(sqlStr) {
      if (!db) throw new Error("sql.js database not initialized");
      db.exec(sqlStr);
      if (isMutation(sqlStr)) modified = true;
    },
    pragma(statement) {
      if (!db) throw new Error("sql.js database not initialized");
      try {
        db.run(`PRAGMA ${statement}`);
      } catch {}
    },
    prepare(sqlStr) {
      if (!db) throw new Error("sql.js database not initialized");
      const stmt = db.prepare(sqlStr);
      return {
        run(...params) {
          if (params.length > 0) stmt.bind(params);
          stmt.step();
          stmt.free();
          if (isMutation(sqlStr)) modified = true;
        },
        get(...params) {
          if (params.length > 0) stmt.bind(params);
          if (stmt.step()) {
            const row = stmt.getAsObject();
            stmt.free();
            return row;
          }
          stmt.free();
          return undefined;
        },
        all(...params) {
          if (params.length > 0) stmt.bind(params);
          const rows = [];
          while (stmt.step()) {
            rows.push(stmt.getAsObject());
          }
          stmt.free();
          return rows;
        },
      };
    },
    close() {
      persist();
      if (db) {
        db.close();
        db = null;
      }
    },
    _persist() {
      persist();
    },
  };
}
