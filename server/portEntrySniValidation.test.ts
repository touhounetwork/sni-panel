import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("entry group member changes are validated against SNI rules of referencing port resources", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-port-entry-sni-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const runtime = await import("./server/dbRuntime.ts");
      await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.FORWARDX_TEST_DB}});
      try {
        const { ensureDatabaseSchema } = await import("./server/dbSchema.ts");
        await ensureDatabaseSchema();
        const service = await import("./server/services/forwardGroupService.ts");
        const { rulesRouter } = await import("./server/routers/rules.ts");
        const insert = (table, values) => runtime.executeRaw('INSERT INTO "' + table + '" (' + Object.keys(values).map(k => '"' + k + '"').join(",") + ") VALUES (" + Object.keys(values).map(() => "?").join(",") + ")", Object.values(values));
        await insert("users", { id: 1, username: "admin", password: "x", role: "admin", canAddRules: 1, manualCanAddRules: 1 });
        const now = Math.floor(Date.now() / 1000);
        for (let id = 1; id <= 5; id++) await insert("hosts", { id, name: "host-" + id, ip: "192.0.2." + id, ipv4: "192.0.2." + id, agentToken: "token-" + id, userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: id === 4 ? "1.0.0" : "3.12.0", portRangeStart: 1, portRangeEnd: 65535 });
        const rules = rulesRouter.createCaller({ req: { headers: {} }, res: { clearCookie() {}, setHeader() {} }, user: { id: 1, username: "admin", role: "admin", accountEnabled: true }, authSession: null, authFailureReason: null });
        const base = { groupType: "host", recordType: "A", ddnsAutoResolveEnabled: false, forwardType: "gost", protocol: "both", isEnabled: true, autoFailback: true, failoverSeconds: 60, recoverSeconds: 60 };
        const member = (hostId) => ({ memberType: "host", hostId, isEnabled: true });
        const entryInput = (hostIds) => ({ ...base, name: "entries", groupMode: "entry", domain: "entry.example.test", members: hostIds.map(member) });
        const entryId = await service.createForwardGroupFromInput(entryInput([1, 2]), 1);
        const portId = await service.createForwardGroupFromInput({ ...base, name: "port", groupMode: "port", entryGroupId: entryId, members: [], domain: null }, 1);
        await rules.create({ forwardGroupId: portId, name: "a", sourcePort: 443, targetIp: "203.0.113.10", targetPort: 443, sni: "a.example.test", isEnabled: true });
        // Another resource already serves host 5's port 443 with ordinary forwarding.
        await rules.create({ hostId: 5, name: "plain", forwardType: "nftables", protocol: "tcp", sourcePort: 443, targetIp: "203.0.113.1", targetPort: 443, isEnabled: true });
        const hosts = async (groupId) => (await runtime.queryRaw('SELECT "hostId" FROM forward_group_members WHERE "groupId"=? ORDER BY "hostId"', [groupId])).map(row => Number(row.hostId));

        await assert.rejects(service.updateForwardGroupFromInput(entryId, entryInput([1, 2, 4])), /host-4.*更高版本/);
        assert.deepEqual(await hosts(entryId), [1, 2], "a rejected entrance rolls the entry group back");
        assert.deepEqual(await hosts(portId), [1, 2]);
        await assert.rejects(service.updateForwardGroupFromInput(entryId, entryInput([1, 2, 5])), /端口 443/);
        assert.deepEqual(await hosts(entryId), [1, 2]);

        await service.updateForwardGroupFromInput(entryId, entryInput([1, 2, 3]));
        assert.deepEqual(await hosts(portId), [1, 2, 3], "a valid entrance reaches the port resource");
        const copies = await runtime.queryRaw('SELECT "hostId" FROM forward_rules WHERE "forwardGroupId"=? AND "forwardGroupRuleId" IS NOT NULL AND "isEnabled"=1 AND "pendingDelete"=0 ORDER BY "hostId"', [portId]);
        assert.deepEqual(copies.map(row => Number(row.hostId)), [1, 2, 3]);

        // Disabled resources are still guarded: enabling must not bypass the check.
        const db = await import("./server/db.ts");
        await db.setForwardGroupEnabled(portId, false);
        await assert.rejects(service.updateForwardGroupFromInput(entryId, entryInput([1, 2, 3, 4])), /host-4.*更高版本/);
        await db.setForwardGroupEnabled(portId, true);
        assert.deepEqual(await hosts(portId), [1, 2, 3]);
      } finally { await runtime.closeDatabase(); }
    `], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "test.db"), FORWARDX_LOG_DIR: path.join(directory, "logs"), JWT_SECRET: "port-entry-sni-validation-secret-0123456789" }, encoding: "utf8", timeout: 180_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
