import { isForwardRuleProtocolTcpEnabled, isForwardRuleProtocolUdpEnabled } from "../shared/forwardTypes";
import { normalizeSniValue } from "../shared/sni";

export type ConnectionLimitSpec = { userId: number; maxConnections: number; tcpPorts: number[]; udpPorts: number[] };

function isSniRule(rule: any) {
  return !!normalizeSniValue(rule?.sni) || Number(rule?.sniSplitterPort || 0) > 0;
}

// All enabled entry listeners on this host, including tunnels and chain rules.
// SNI entry ports are shared across owners (ADR-0002) and the splitter's
// internal port belongs to the shared splitter, so both stay outside the
// per-user nftables quota; SNI routes keep the splitter's own limits instead.
// A protocol port that still belongs to more than one user cannot be
// attributed to a single quota: only that port is dropped, every other port
// keeps syncing so one conflict never fails the whole action on the Agent.
export function connectionLimitSpecs(rules: any[], limitsForUser: (id: number) => { maxConnections?: number }): ConnectionLimitSpec[] {
  const sniPorts = new Set<number>();
  for (const rule of rules) {
    if (!isSniRule(rule)) continue;
    for (const value of [rule.sourcePort, rule.sniSplitterPort]) {
      const port = Number(value || 0);
      if (Number.isInteger(port) && port > 0 && port <= 65535) sniPorts.add(port);
    }
  }
  const owners = new Map<string, Set<number>>();
  const candidates: Array<{ userId: number; port: number; tcp: boolean; udp: boolean }> = [];
  for (const rule of rules) {
    if (isSniRule(rule)) continue;
    const userId = Number(rule.userId), port = Number(rule.sourcePort);
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (sniPorts.has(port)) continue;
    const tcp = isForwardRuleProtocolTcpEnabled(rule.protocol);
    const udp = isForwardRuleProtocolUdpEnabled(rule.protocol);
    for (const [enabled, protocol] of [[tcp, "tcp"], [udp, "udp"]] as const) {
      if (!enabled) continue;
      const key = `${protocol}:${port}`;
      const set = owners.get(key) || new Set<number>();
      set.add(userId);
      owners.set(key, set);
    }
    candidates.push({ userId, port, tcp, udp });
  }
  const sharedByUsers = (protocol: "tcp" | "udp", port: number) => (owners.get(`${protocol}:${port}`)?.size || 0) > 1;
  const users = new Map<number, ConnectionLimitSpec>();
  for (const { userId, port, tcp, udp } of candidates) {
    const maxConnections = Math.max(0, Math.floor(Number(limitsForUser(userId).maxConnections) || 0));
    if (!maxConnections) continue;
    const spec = users.get(userId) || { userId, maxConnections, tcpPorts: [], udpPorts: [] };
    if (tcp && !sharedByUsers("tcp", port)) spec.tcpPorts.push(port);
    if (udp && !sharedByUsers("udp", port)) spec.udpPorts.push(port);
    users.set(userId, spec);
  }
  return [...users.values()].sort((a, b) => a.userId - b.userId).map(spec => ({
    ...spec, tcpPorts: [...new Set(spec.tcpPorts)].sort((a, b) => a - b), udpPorts: [...new Set(spec.udpPorts)].sort((a, b) => a - b),
  })).filter(spec => spec.tcpPorts.length || spec.udpPorts.length);
}

export function connectionLimitAction(specs: ConnectionLimitSpec[], supported: boolean) {
  if (!supported && !specs.length) return null;
  return {
    statusType: "runtime", op: "apply", forwardType: "connection-limit-sync",
    sourcePort: 0, targetIp: "", targetPort: 0, protocol: "both", reportStatus: true,
    connectionLimits: specs, knownRunning: supported,
    commands: supported ? [] : ["echo '连接数限制未生效：请升级 ForwardX Agent，节点需要 nftables 和 CAP_NET_ADMIN。' >&2; exit 1"],
  };
}
