import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePlanTrafficMode, planTrafficBytes } from "../shared/planTraffic";

// The schema dialect is fixed at import time, so select SQLite before loading the database modules.
process.env.DATABASE_TYPE = "sqlite";
process.env.JWT_SECRET ||= "plan-traffic-migration-test-secret-32";
process.env.FORWARDX_LOG_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-plan-mode-logs-"));
const runtime = await import("./dbRuntime");
const { ensureDatabaseSchema } = await import("./dbSchema");
const { getSetting } = await import("./repositories/settingsRepository");
const { migratePlanSnapshotTrafficMode, migratePlanTrafficModesOnce, PLAN_TRAFFIC_MODE_MIGRATION_KEY } = await import("./planTrafficModeMigration");

test("snapshot rewrite only touches an explicit both value and keeps every other field", () => {
  const snapshot = { name: "Plan both", trafficMode: "both", hostIds: [1, 2], tunnelIds: [3], forwardGroupIds: [], extra: { nested: true } };
  assert.deepEqual(JSON.parse(migratePlanSnapshotTrafficMode(JSON.stringify(snapshot))!), { ...snapshot, trafficMode: "inbound_outbound" });
  for (const value of [null, undefined, "", "not json", "[\"both\"]", "\"both\"", "null",
    JSON.stringify({ name: "both", hostIds: [1] }), JSON.stringify({ trafficMode: "outbound", name: "both" }),
    JSON.stringify({ trafficMode: "inbound_outbound" })]) {
    assert.equal(migratePlanSnapshotTrafficMode(value), null, String(value));
  }
});

test("one-time plan traffic migration keeps deductions and never rewrites later admin choices", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-plan-mode-migration-"));
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: path.join(directory, "test.db") } } as any);
    await ensureDatabaseSchema();
    const q = (sql: string, params: any[] = []) => runtime.queryRaw<any>(sql, params);
    for (const [id, mode] of [[1, "both"], [2, "outbound"], [3, "inbound_outbound"], [4, "both"]] as const) {
      await runtime.executeRaw("INSERT INTO subscription_plans (id, name, trafficMode) VALUES (?, ?, ?)", [id, `Plan ${id}`, mode]);
    }
    const explicitBoth = JSON.stringify({ name: "Old", portCount: 5, trafficLimit: 100, trafficMode: "both", hostIds: [7], tunnelIds: [8], forwardGroupIds: [9], custom: "kept" });
    const untouched: Record<number, string | null> = {
      11: null,
      12: "",
      13: "{not valid json both",
      14: JSON.stringify({ name: "both", hostIds: [7] }),
      15: JSON.stringify({ trafficMode: "outbound", name: "both" }),
      16: JSON.stringify(["both"]),
    };
    await runtime.executeRaw("INSERT INTO user_subscriptions (id, userId, planId, planSnapshot) VALUES (?, ?, ?, ?)", [10, 1, 1, explicitBoth]);
    for (const [id, snapshot] of Object.entries(untouched)) {
      await runtime.executeRaw("INSERT INTO user_subscriptions (id, userId, planId, planSnapshot) VALUES (?, ?, ?, ?)", [Number(id), 1, 1, snapshot]);
    }
    const legacyCharge = 100 + 200; // Before v3.12 "both" charged inbound + outbound once.

    // A failure rolls back plans, snapshots and the marker together.
    await runtime.executeRaw("ALTER TABLE user_subscriptions RENAME TO user_subscriptions_hidden");
    await assert.rejects(migratePlanTrafficModesOnce());
    await runtime.executeRaw("ALTER TABLE user_subscriptions_hidden RENAME TO user_subscriptions");
    assert.equal((await q("SELECT trafficMode FROM subscription_plans WHERE id = 1"))[0].trafficMode, "both");
    assert.equal(await getSetting(PLAN_TRAFFIC_MODE_MIGRATION_KEY), null);

    assert.deepEqual(await migratePlanTrafficModesOnce(), { migrated: true, plans: 2, snapshots: 1 });
    assert.ok(await getSetting(PLAN_TRAFFIC_MODE_MIGRATION_KEY));
    assert.deepEqual((await q("SELECT id, trafficMode FROM subscription_plans ORDER BY id")).map(row => [row.id, row.trafficMode]),
      [[1, "inbound_outbound"], [2, "outbound"], [3, "inbound_outbound"], [4, "inbound_outbound"]]);
    const migrated = JSON.parse((await q("SELECT planSnapshot FROM user_subscriptions WHERE id = 10"))[0].planSnapshot);
    assert.deepEqual(migrated, { ...JSON.parse(explicitBoth), trafficMode: "inbound_outbound" });
    for (const [id, snapshot] of Object.entries(untouched)) {
      assert.equal((await q("SELECT planSnapshot FROM user_subscriptions WHERE id = ?", [Number(id)]))[0].planSnapshot, snapshot, `subscription ${id}`);
    }

    // Deductions after migration equal the historical 1x charge, including fallbacks.
    assert.equal(planTrafficBytes(normalizePlanTrafficMode(migrated.trafficMode), 100, 200), legacyCharge);
    assert.equal(planTrafficBytes(normalizePlanTrafficMode(JSON.parse(untouched[14]!).trafficMode), 100, 200), legacyCharge);
    assert.equal(planTrafficBytes(normalizePlanTrafficMode(undefined), 100, 200), legacyCharge);
    assert.equal(planTrafficBytes(normalizePlanTrafficMode((await q("SELECT trafficMode FROM subscription_plans WHERE id = 1"))[0].trafficMode), 100, 200), legacyCharge);

    // An administrator later opting into the doubled mode is not reverted on restart.
    await runtime.executeRaw("UPDATE subscription_plans SET trafficMode = 'both' WHERE id = 4");
    await runtime.executeRaw("UPDATE user_subscriptions SET planSnapshot = ? WHERE id = 10", [JSON.stringify({ ...migrated, trafficMode: "both" })]);
    assert.deepEqual(await migratePlanTrafficModesOnce(), { migrated: false, plans: 0, snapshots: 0 });
    assert.equal((await q("SELECT trafficMode FROM subscription_plans WHERE id = 4"))[0].trafficMode, "both");
    assert.equal(JSON.parse((await q("SELECT planSnapshot FROM user_subscriptions WHERE id = 10"))[0].planSnapshot).trafficMode, "both");
    assert.equal(planTrafficBytes(normalizePlanTrafficMode("both"), 100, 200), 2 * legacyCharge);
  } finally {
    await runtime.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy backup imports convert old two-way plans while current backups keep doubled both", async () => {
  const { convertLegacySnapshotPlanTrafficModes, snapshotUsesCurrentPlanTrafficModes, PLAN_TRAFFIC_MODE_MIGRATION_KEY } = await import("./planTrafficModeMigration");
  const legacy = () => ({
    appVersion: "3.11.0",
    tables: {
      subscription_plans: [{ id: 1, trafficMode: "both" }, { id: 2, trafficMode: "outbound" }],
      user_subscriptions: [
        { id: 1, planSnapshot: JSON.stringify({ trafficMode: "both", hostIds: [3] }) },
        { id: 2, planSnapshot: "" },
        { id: 3, planSnapshot: "{bad" },
      ],
    } as Record<string, Record<string, any>[]>,
  });
  const old = legacy();
  assert.deepEqual(convertLegacySnapshotPlanTrafficModes(old), { plans: 1, snapshots: 1 });
  assert.equal(old.tables.subscription_plans[0].trafficMode, "inbound_outbound");
  assert.equal(old.tables.subscription_plans[1].trafficMode, "outbound");
  assert.deepEqual(JSON.parse(old.tables.user_subscriptions[0].planSnapshot), { trafficMode: "inbound_outbound", hostIds: [3] });
  assert.equal(old.tables.user_subscriptions[1].planSnapshot, "");
  assert.equal(old.tables.user_subscriptions[2].planSnapshot, "{bad");
  assert.equal(planTrafficBytes(normalizePlanTrafficMode(old.tables.subscription_plans[0].trafficMode), 100, 200), 300, "deduction stays 1x");

  for (const appVersion of ["3.12.0", "3.13.1", "4.0.0", "2.3.305", "2.4.0"]) {
    const current = { ...legacy(), appVersion };
    assert.equal(snapshotUsesCurrentPlanTrafficModes(current), true, appVersion);
    assert.deepEqual(convertLegacySnapshotPlanTrafficModes(current), { plans: 0, snapshots: 0 }, appVersion);
    assert.equal(current.tables.subscription_plans[0].trafficMode, "both", appVersion);
  }
  const marked = legacy();
  marked.appVersion = "";
  marked.tables.system_settings = [{ key: PLAN_TRAFFIC_MODE_MIGRATION_KEY, value: "1764300000" }];
  assert.equal(snapshotUsesCurrentPlanTrafficModes(marked), true, "a migration marker proves current semantics");
  for (const appVersion of ["", "unknown", "3.11.9", "2.3.304"]) {
    assert.equal(snapshotUsesCurrentPlanTrafficModes({ ...legacy(), appVersion }), false, appVersion || "empty");
  }
});
