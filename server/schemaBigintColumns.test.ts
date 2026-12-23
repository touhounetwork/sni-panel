import assert from "node:assert/strict";
import test from "node:test";
import { ensureDatabaseSchema, getDatabaseTableDefs } from "./dbSchema";

const PROBE_COUNTER_TABLES = ["probe_counter_snapshots", "probe_counter_heads"];
const SIZE_TABLES = ["support_ticket_attachments", "plugin_assets"];

function mysqlMock(columnTypes: Map<string, Map<string, string>>) {
  const queries: string[] = [];
  const pool = {
    getConnection() { throw new Error("unused"); },
    async query(sql: string) {
      queries.push(sql);
      const table = sql.match(/`([^`]+)`/)?.[1];
      if (sql.startsWith("SHOW COLUMNS")) {
        return [[...columnTypes.get(table!)!.entries()].map(([Field, Type]) => ({ Field, Type })), []];
      }
      if (sql.startsWith("SHOW INDEX")) return [[], []];
      for (const m of sql.matchAll(/MODIFY COLUMN `([^`]+)` (BIGINT(?: UNSIGNED)?|\w+)/g)) {
        const type = m[2].toLowerCase();
        columnTypes.get(table!)!.set(m[1], /unsigned$/.test(type) ? `${type.replace(/ unsigned$/, "")}(20) unsigned` : `${type}(20)`);
      }
      return [[], []];
    },
    async execute() { return [[], []]; },
  };
  return { pool, queries };
}

function mysqlLegacyTypes() {
  const legacy: Record<string, string> = { epoch: "int(11)" };
  return new Map(getDatabaseTableDefs().map(table => [table.name,
    new Map(table.columns.map(column => [column.name, legacy[column.type] || (column.type === "bigint" ? "bigint(20)" : column.type)])),
  ]));
}

function postgresMock(columnTypes: Map<string, Map<string, string>>) {
  const queries: string[] = [];
  const defs = getDatabaseTableDefs();
  const pool = { async query(sql: string, params: any[] = []) {
    queries.push(sql);
    if (sql.includes("pg_catalog.pg_attribute")) {
      return { rows: params[0].flatMap((name: string) =>
        [...(columnTypes.get(name) || new Map()).entries()].map(([column_name, data_type]) => ({ table_name: name, column_name, data_type }))) };
    }
    if (sql.includes("pg_catalog.pg_index")) {
      return { rows: defs.flatMap(table => [
        ...(table.indexes || []).map(cols => ({ table_name: table.name, index_name: `idx_${table.name}_${cols.join("_")}`.slice(0, 60) })),
        ...(table.unique || []).map(cols => ({ table_name: table.name, index_name: `uniq_${table.name}_${cols.join("_")}`.slice(0, 60) })),
      ]) };
    }
    const alter = sql.match(/^ALTER TABLE "([^"]+)" (.*)$/);
    if (alter) {
      for (const clause of alter[2].split(", ")) {
        const m = clause.match(/ALTER COLUMN "([^"]+)" TYPE BIGINT/);
        if (m) columnTypes.get(alter[1])!.set(m[1], "bigint");
      }
    }
    return { rows: sql.startsWith("SELECT") ? [{ value: "already-backfilled" }] : [] };
  } };
  return { pool, queries };
}

function postgresLegacyTypes() {
  return new Map(getDatabaseTableDefs().map(table => [table.name,
    new Map(table.columns.map(column => [column.name, column.type === "bigint" ? "bigint" : "integer"])),
  ]));
}

test("ID reference, epoch, probe and size columns use BIGINT", () => {
  const defs = getDatabaseTableDefs();
  for (const table of defs) {
    for (const column of table.columns) {
      if (column.name === "agentProcessId") {
        assert.equal(column.type, "int", "agentProcessId is a process PID, not a row ID");
        continue;
      }
      if (/(Id)$/.test(column.name) && ["int", "bigint", "idref"].includes(column.type)) {
        assert.equal(column.type, "idref", `${table.name}.${column.name} references a BIGINT UNSIGNED row id`);
      }
      if (["createdBy", "assignedTo"].includes(column.name)) {
        assert.equal(column.type, "idref", `${table.name}.${column.name} references a BIGINT UNSIGNED row id`);
      }
    }
  }
  for (const table of PROBE_COUNTER_TABLES) {
    for (const name of ["totalCount", "totalSuccesses"]) {
      assert.equal(defs.find(def => def.name === table)?.columns.find(column => column.name === name)?.type, "bigint");
    }
  }
  for (const table of SIZE_TABLES) {
    assert.equal(defs.find(def => def.name === table)?.columns.find(column => column.name === "size")?.type, "bigint");
  }
});

test("MySQL create table keeps epoch columns as BIGINT", async () => {
  const types = new Map(getDatabaseTableDefs().map(table => [table.name,
    new Map(table.columns.map(column => [column.name, column.type === "bigint" ? "bigint" : "int"])),
  ]));
  const { pool, queries } = mysqlMock(types);
  await ensureDatabaseSchema(pool as any);
  const createUsers = queries.find(sql => sql.startsWith("CREATE TABLE IF NOT EXISTS `users`"));
  assert.match(createUsers || "", /`createdAt` BIGINT NOT NULL DEFAULT \(UNIX_TIMESTAMP\(\)\)/);
  const createSessions = queries.find(sql => sql.startsWith("CREATE TABLE IF NOT EXISTS `auth_sessions`"));
  assert.match(createSessions || "", /`userId` BIGINT UNSIGNED NOT NULL/);
});

test("MySQL widens legacy INT id, epoch, probe and size columns once", async () => {
  const types = mysqlLegacyTypes();
  for (const target of [
    ["auth_sessions", "userId"], ["forward_rules", "hostId"], ["support_tickets", "assignedTo"],
    ["probe_counter_heads", "totalCount"], ["support_ticket_attachments", "size"], ["plugin_assets", "size"],
  ] as const) types.get(target[0])!.set(target[1], "int(11)");
  // A panel upgraded by the previous build may already have a signed BIGINT reference column.
  types.get("command_batches")!.set("createdBy", "bigint(20)");
  const { pool, queries } = mysqlMock(types);

  await ensureDatabaseSchema(pool as any);

  const widen = queries.filter(sql => /^ALTER TABLE .* MODIFY COLUMN /.test(sql));
  assert.ok(widen.length > 0);
  for (const [table, column] of [["auth_sessions", "userId"], ["forward_rules", "hostId"], ["command_batches", "createdBy"],
    ["support_tickets", "assignedTo"], ["probe_counter_heads", "totalCount"], ["support_ticket_attachments", "size"]] as const) {
    assert.ok(widen.some(sql => sql.startsWith(`ALTER TABLE \`${table}\``) && sql.includes(`MODIFY COLUMN \`${column}\` BIGINT`)),
      `${table}.${column} must be widened to BIGINT`);
  }
  assert.ok(widen.some(sql => sql.startsWith("ALTER TABLE `command_batches`") && sql.includes("MODIFY COLUMN `createdBy` BIGINT UNSIGNED")),
    "signed BIGINT reference columns must be aligned to BIGINT UNSIGNED");
  for (const [table, column] of [["auth_sessions", "userId"], ["command_batches", "createdBy"], ["support_tickets", "assignedTo"]] as const) {
    assert.ok(widen.some(sql => sql.startsWith(`ALTER TABLE \`${table}\``) && sql.includes(`MODIFY COLUMN \`${column}\` BIGINT UNSIGNED`)),
      `${table}.${column} must be BIGINT UNSIGNED`);
  }
  {
  }
  assert.equal(types.get("users")!.get("createdAt"), "bigint(20)");
  assert.equal(types.get("auth_sessions")!.get("userId"), "bigint(20) unsigned");
  assert.equal(types.get("command_batches")!.get("createdBy"), "bigint(20) unsigned");
  assert.equal(types.get("hosts")!.get("agentProcessId"), "int");

  queries.length = 0;
  await ensureDatabaseSchema(pool as any);
  assert.equal(queries.some(sql => /MODIFY COLUMN/.test(sql)), false, "restarts must not re-widen BIGINT columns");
});

test("PostgreSQL widens legacy INTEGER ids and epoch columns to BIGINT with BIGINT defaults", async () => {
  const types = postgresLegacyTypes();
  types.get("auth_sessions")!.set("userId", "integer");
  const { pool, queries } = postgresMock(types);

  await ensureDatabaseSchema(pool as any);

  assert.ok(queries.some(sql => /^ALTER TABLE "auth_sessions" .*ALTER COLUMN "userId" TYPE BIGINT/.test(sql)));
  assert.ok(queries.some(sql => /^ALTER TABLE "users" .*ALTER COLUMN "createdAt" TYPE BIGINT/.test(sql)));
  assert.ok(queries.some(sql => sql.includes('ALTER COLUMN "createdAt" SET DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)')));
  assert.equal(types.get("users")!.get("createdAt"), "bigint");
  assert.equal(types.get("auth_sessions")!.get("userId"), "bigint");

  queries.length = 0;
  await ensureDatabaseSchema(pool as any);
  assert.equal(queries.some(sql => /ALTER COLUMN/.test(sql)), false);
});
