import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Direct-tunnel SNI rules split at the exit (ADR-0001) and share one entry
// port per resource (ADR-0002). When the tunnel's primary entry changes they
// move with it as one unit per port, like ordinary rules.
test("changing a tunnel's primary entry moves its SNI rules per shared port and rolls back on conflicts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-sni-entry-move-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const mod = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const tunnelRepo = await mod("server/repositories/tunnelRepository.ts");
    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw('INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(data));
    };
    const now = Math.floor(Date.now() / 1000);
    for (let id = 1; id <= 4; id++) await insert("hosts", {
      id, name: "host-" + id, ip: "198.51.100." + id, ipv4: "198.51.100." + id,
      userId: 1, isOnline: 1, lastHeartbeat: now, portRangeStart: 1, portRangeEnd: 65535,
    });
    await insert("tunnels", { id: 300, name: "sni-tunnel", entryHostId: 1, exitHostId: 3, mode: "tls", listenPort: 19020, userId: 1, isEnabled: 1 });
    const rule = (id, data) => insert("forward_rules", {
      id, name: "rule-" + id, userId: 1, protocol: "tcp", forwardType: "gost", targetIp: "203.0.113.50", targetPort: 443,
      isEnabled: 1, isRunning: 1, ...data,
    });
    await rule(1, { hostId: 1, tunnelId: 300, sourcePort: 443, sni: "a.example.com", sniSplitterPort: 24000, tunnelExitPort: 19020 });
    await rule(2, { hostId: 1, tunnelId: 300, sourcePort: 443, sni: "b.example.com", sniSplitterPort: 24000, tunnelExitPort: 19020, isEnabled: 0 });
    await rule(3, { hostId: 1, tunnelId: 300, sourcePort: 8080, tunnelExitPort: 19020 });
    const rows = () => runtime.queryRaw('SELECT "id", "hostId", "isRunning", "sniSplitterPort" FROM "forward_rules" WHERE "tunnelId" = 300 ORDER BY "id"');
    const before = await rows();
    const moveEntryTo = (hostId) => runtime.executeRaw('UPDATE "tunnels" SET "entryHostId" = ? WHERE "id" = 300', [hostId]);

    // A plain rule on the new entry's SNI port blocks the move; the whole sync rolls back.
    await rule(10, { hostId: 2, sourcePort: 443, forwardType: "realm" });
    await moveEntryTo(2);
    await assert.rejects(() => tunnelRepo.syncTunnelRuleEntryHosts(300), /SNI 分流规则.*rule-1.*rule-2.*443/);
    assert.deepEqual(await rows(), before, "the ordinary rule must not move without its SNI siblings");
    await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = 10');

    // Another resource's SNI rule on that port is a conflict too (ADR-0002).
    await rule(11, { hostId: 2, sourcePort: 443, sni: "c.example.com", forwardType: "realm" });
    await assert.rejects(() => tunnelRepo.syncTunnelRuleEntryHosts(300), /其它链路资源的 SNI 分流规则/);
    assert.deepEqual(await rows(), before);
    await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = 11');

    const affected = await tunnelRepo.syncTunnelRuleEntryHosts(300);
    assert.deepEqual([...affected].sort(), [1, 2], "both entry Agents are refreshed");
    assert.deepEqual(await rows(), [
      { id: 1, hostId: 2, isRunning: 0, sniSplitterPort: 24000 },
      { id: 2, hostId: 2, isRunning: 0, sniSplitterPort: 24000 },
      { id: 3, hostId: 2, isRunning: 0, sniSplitterPort: null },
    ], "SNI rules move as one unit and keep their exit splitter port");

    // Deleting an old entry repairs leftover SNI references, skipping conflicts.
    await moveEntryTo(4);
    await rule(12, { hostId: 4, sourcePort: 443, forwardType: "realm" });
    await tunnelRepo.repairTunnelRuleEntryHostsForHost(2);
    assert.deepEqual((await rows()).map(row => [row.id, row.hostId]), [[1, 2], [2, 2], [3, 4]],
      "the conflicting SNI port stays on the old entry for the deletion check");
    await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = 12');
    await tunnelRepo.repairTunnelRuleEntryHostsForHost(2);
    assert.deepEqual((await rows()).map(row => [row.id, row.hostId]), [[1, 4], [2, 4], [3, 4]]);

    // Review P1: a sibling on an entry-group member must not skip the new entry's port check.
    await insert("hosts", { id: 5, name: "group-member", ip: "198.51.100.5", ipv4: "198.51.100.5", userId: 1, isOnline: 1, lastHeartbeat: now, portRangeStart: 1, portRangeEnd: 65535 });
    await insert("hosts", { id: 6, name: "busy-entry", ip: "198.51.100.6", ipv4: "198.51.100.6", userId: 1, isOnline: 1, lastHeartbeat: now, portRangeStart: 1, portRangeEnd: 65535 });
    await insert("forward_groups", { id: 900, name: "entries", userId: 1, groupMode: "entry", groupType: "host", forwardType: "gost", protocol: "tcp", targetIp: "203.0.113.50", targetPort: 443, isEnabled: 1 });
    await insert("forward_group_members", { groupId: 900, memberType: "host", hostId: 5, priority: 0, isEnabled: 1 });
    await insert("tunnels", { id: 301, name: "grouped-sni", entryHostId: 1, entryGroupId: 900, exitHostId: 3, mode: "tls", listenPort: 19030, userId: 1, isEnabled: 1 });
    await rule(20, { hostId: 1, tunnelId: 301, sourcePort: 8443, sni: "x.example.com", sniSplitterPort: 24010, tunnelExitPort: 19030 });
    await rule(21, { hostId: 5, tunnelId: 301, sourcePort: 8443, sni: "y.example.com", sniSplitterPort: 24010, tunnelExitPort: 19030 });
    // Another tunnel listens on 8443 at host 6 (its exit), invisible to rule-only checks.
    await insert("tunnels", { id: 302, name: "occupier", entryHostId: 3, exitHostId: 6, mode: "tls", listenPort: 8443, userId: 1, isEnabled: 1 });
    await runtime.executeRaw('UPDATE "tunnels" SET "entryHostId" = 6 WHERE "id" = 301');
    await assert.rejects(() => tunnelRepo.syncTunnelRuleEntryHosts(301), /8443.*已被占用|已被占用.*8443/);
    assert.deepEqual((await runtime.queryRaw('SELECT "id", "hostId" FROM "forward_rules" WHERE "tunnelId" = 301 ORDER BY "id"')).map(r => [r.id, r.hostId]), [[20, 1], [21, 5]]);

    // Review P2: duplicate domains inside the moved group are rejected, not merged.
    await insert("tunnels", { id: 303, name: "legacy-dup", entryHostId: 1, exitHostId: 3, mode: "tls", listenPort: 19040, userId: 1, isEnabled: 1 });
    await rule(30, { hostId: 1, tunnelId: 303, sourcePort: 9443, sni: "dup.example.com", sniSplitterPort: 24020, tunnelExitPort: 19040 });
    await rule(31, { hostId: 1, tunnelId: 303, sourcePort: 9443, sni: "DUP.example.com", sniSplitterPort: 24020, tunnelExitPort: 19040 });
    await runtime.executeRaw('UPDATE "tunnels" SET "entryHostId" = 2 WHERE "id" = 303');
    await assert.rejects(() => tunnelRepo.syncTunnelRuleEntryHosts(303), /域名 dup\.example\.com 重复/);

    // A port outside the new entry's policy is rejected.
    await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = 30000, "portRangeEnd" = 30010 WHERE "id" = 2');
    await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = 31');
    await assert.rejects(() => tunnelRepo.syncTunnelRuleEntryHosts(303), /不允许使用端口 9443/);
    await runtime.closeDatabase();
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "test.db"), FORWARDX_LOG_DIR: path.join(directory, "logs") },
      encoding: "utf8", timeout: 90_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
