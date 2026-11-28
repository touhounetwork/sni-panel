import assert from "node:assert/strict";
import test from "node:test";
import { connectionLimitAction, connectionLimitSpecs } from "./connectionLimits";

test("connection quota covers tunnel, chain and ordinary entry ports across protocols", () => {
  const rules = [
    { userId: 1, sourcePort: 20000, forwardType: "iptables", protocol: "both" },
    { userId: 1, sourcePort: 20001, forwardType: "gost", tunnelId: 2, protocol: "tcp" },
    { userId: 1, sourcePort: 20002, forwardType: "nginx", forwardGroupId: 3, protocol: "udp" },
    { userId: 1, sourcePort: 20000, protocol: "both" },
    { userId: 2, sourcePort: 20003, protocol: "both" },
    { userId: 1, sourcePort: 65536, protocol: "tcp" },
  ];
  const limits = (id: number) => ({ maxConnections: id === 1 ? 16 : 0 });
  const expected = [{ userId: 1, maxConnections: 16, tcpPorts: [20000, 20001], udpPorts: [20000, 20002] }];
  assert.deepEqual(connectionLimitSpecs(rules, limits), expected);
  assert.deepEqual(connectionLimitSpecs([...rules].reverse(), limits), expected);
});

test("quota removal is explicit and unsupported Agents report failure", () => {
  assert.equal(connectionLimitAction([], false), null);
  assert.deepEqual(connectionLimitAction([], true)?.connectionLimits, []);
  const specs = [{ userId: 1, maxConnections: 16, tcpPorts: [20000], udpPorts: [] }];
  assert.deepEqual(connectionLimitAction(specs, true)?.commands, []);
  assert.match(connectionLimitAction(specs, false)!.commands.join("\n"), /连接数限制未生效.*exit 1/);
});

test("SNI shared entry ports and splitter ports stay outside the per-user connection quota", () => {
  const specs = connectionLimitSpecs([
    { userId: 7, sourcePort: 443, protocol: "tcp", sni: "a.example.com", sniSplitterPort: 24000 },
    { userId: 8, sourcePort: 443, protocol: "tcp", sni: "b.example.com", sniSplitterPort: 24000 },
    { userId: 7, sourcePort: 24000, protocol: "tcp", sniSplitterPort: 24000 },
    { userId: 7, sourcePort: 10000, protocol: "tcp" },
    { userId: 8, sourcePort: 10001, protocol: "both" },
  ], () => ({ maxConnections: 8 }));
  assert.deepEqual(specs, [
    { userId: 7, maxConnections: 8, tcpPorts: [10000], udpPorts: [] },
    { userId: 8, maxConnections: 8, tcpPorts: [10001], udpPorts: [10001] },
  ]);
  assert.ok(specs.every(spec => !spec.tcpPorts.includes(443) && !spec.tcpPorts.includes(24000)));
});

test("a protocol port owned by several users is dropped alone while other ports still sync", () => {
  const specs = connectionLimitSpecs([
    { userId: 1, sourcePort: 30000, protocol: "both" },
    { userId: 2, sourcePort: 30000, protocol: "tcp" },
    { userId: 1, sourcePort: 30001, protocol: "tcp" },
    { userId: 2, sourcePort: 30002, protocol: "udp" },
  ], () => ({ maxConnections: 4 }));
  assert.deepEqual(specs, [
    { userId: 1, maxConnections: 4, tcpPorts: [30001], udpPorts: [30000] },
    { userId: 2, maxConnections: 4, tcpPorts: [], udpPorts: [30002] },
  ]);
});
