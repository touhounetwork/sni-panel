import * as db from "./db";
import { pushAgentRefresh } from "./agentEvents";
import { afterDatabaseCommit } from "./dbRuntime";

/**
 * After a user's forwarding access changes, mark their tunnels for re-apply
 * and wake every Agent that runs one of their rules: rule hosts, tunnel exits
 * and tunnel entries (an enabled entry group's hosts replace the tunnel's own
 * entry host). Reads are batched; pushes wait for the surrounding commit.
 */
export async function refreshUserRuleAgents(userId: number, reason: string) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (rule.hostId) hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  const tunnelRows = tunnelIds.size ? await db.getTunnelsByIds([...tunnelIds]) as any[] : [];
  await db.setTunnelsNotRunning(tunnelRows.map((tunnel) => Number(tunnel.id)));
  const groupHosts = await db.getEnabledEntryGroupHostIds(tunnelRows.map((tunnel) => Number(tunnel.entryGroupId || 0)));
  for (const tunnel of tunnelRows) {
    const groupHostIds = groupHosts.get(Number(tunnel.entryGroupId || 0)) || [];
    for (const hostId of groupHostIds.length ? groupHostIds : [Number(tunnel.entryHostId)]) hostIds.add(hostId);
    hostIds.add(Number(tunnel.exitHostId));
  }
  await afterDatabaseCommit(() => {
    for (const hostId of hostIds) {
      if (Number.isFinite(hostId) && hostId > 0) pushAgentRefresh(hostId, reason);
    }
  });
}
