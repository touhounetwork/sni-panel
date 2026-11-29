import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("a batched billing session charges exactly like successive single billings", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-billing-session-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const runtime = await import("./server/dbRuntime.ts");
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      try {
        await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
        const billing = await import("./server/repositories/trafficBillingRepository.ts");
        const settings = await import("./server/repositories/settingsRepository.ts");
        await settings.setSetting("trafficBillingEnabled", "true");
        // Users 2 and 3 get identical traffic on mirrored hosts 1 and 2.
        for (const id of [2, 3]) await runtime.executeRaw('INSERT INTO "users" ("id","username","password","role","balanceCents") VALUES (?,?,?,?,?)', [id, "u" + id, "x", "user", 100000]);
        for (const id of [1, 2]) await runtime.executeRaw('INSERT INTO "hosts" ("id","name","ip","agentToken","userId") VALUES (?,?,?,?,1)', [id, "h" + id, "127.0.0." + id, "t" + id]);
        await runtime.executeRaw("INSERT INTO traffic_billing_configs (resourceType, resourceId, enabled, requiresPermission, pricePerGbCents, multiplier) VALUES ('host', 1, 1, 0, 7, 150), ('host', 2, 1, 0, 7, 150)");
        const config = await billing.findTrafficBillingConfig("host", 2);
        const GB = 1024 ** 3;
        // Three rules, several reports each, crossing GB boundaries unevenly.
        const reports = [[0.4, 0.7, 1.2], [0.7, 0.2, 0.9], [0.5, 1.6, 0.05], [2.3, 0.1, 0.8]];
        const chargesA = [], chargesB = [];
        for (const report of reports) {
          for (const [index, gb] of report.entries()) {
            chargesA.push((await billing.billTrafficUsage({ userId: 2, ruleId: 100 + index, bytes: Math.round(gb * GB), resourceType: "host", resourceId: 1 }))?.amountCents ?? null);
          }
          await runtime.withDatabaseTransaction(async () => {
            const inputs = report.map((gb, index) => ({ userId: 3, ruleId: 200 + index, bytes: Math.round(gb * GB), resourceType: "host", resourceId: 2 }));
            await billing.lockTrafficBillingUserRows(3);
            const session = await billing.openTrafficBillingSession(inputs);
            for (const input of inputs) chargesB.push((await session.bill(input, config))?.amountCents ?? null);
            await session.flush();
          });
        }
        assert.deepEqual(chargesB, chargesA, "same charges in the same order");
        const balance = async (id) => Number((await runtime.queryRaw('SELECT "balanceCents" AS b FROM "users" WHERE "id" = ?', [id]))[0].b);
        assert.equal(await balance(3), await balance(2));
        assert.ok(await balance(2) < 100000, "the scenario must actually charge");
        const usage = async (userId) => (await runtime.queryRaw('SELECT "totalBytes", "billedGb", "pendingMilliCents" FROM "traffic_billing_usage" WHERE "userId" = ?', [userId]))
          .map((row) => [Number(row.totalBytes), Number(row.billedGb), Number(row.pendingMilliCents)]);
        assert.deepEqual(await usage(3), await usage(2));
        const ruleUsage = async (userId, offset) => (await runtime.queryRaw('SELECT "ruleId", "totalBytes", "billedGb", "settled" FROM "traffic_billing_rule_usage" WHERE "userId" = ? ORDER BY "ruleId"', [userId]))
          .map((row) => [Number(row.ruleId) - offset, Number(row.totalBytes), Number(row.billedGb), Number(row.settled)]);
        assert.deepEqual(await ruleUsage(3, 200), await ruleUsage(2, 100));
      } finally { await runtime.closeDatabase(); }
    `], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "test.db"), FORWARDX_LOG_DIR: path.join(directory, "logs"), JWT_SECRET: "billing-session-test-secret-0123456789abc" }, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
