import { withGroupMemberMutation } from "../groupMemberMutation";
import { withDatabaseTransaction } from "../dbRuntime";
import { z } from "zod";
import { nanoid } from "nanoid";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { maskToken } from "./helpers";
import { configureAgentDiscovery } from "../agentDiscovery";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { hostAgentPanelUrlOverride } from "../../shared/agentPanelUrl";
import { supersedeAgentEventClient } from "../agentEvents";
import { recordConfigAuditEvent } from "../configAudit";

function ruleOwnerSummary(owners: Array<{ userId: number; username: string | null; name: string | null; ruleCount: number }>) {
  const visibleOwners = owners.slice(0, 5);
  const labels = visibleOwners.map((owner) => {
    const username = owner.username || `用户 ID ${owner.userId}`;
    const label = owner.name && owner.name !== username ? `${owner.name}（${username}）` : username;
    return `用户 ${label}：${owner.ruleCount} 条`;
  });
  const hiddenRuleCount = owners.slice(visibleOwners.length)
    .reduce((total, owner) => total + owner.ruleCount, 0);
  if (hiddenRuleCount > 0) labels.push(`其他用户 ${hiddenRuleCount} 条`);
  return labels.join("、");
}

export const agentTokensRouter = router({
  list: adminProcedure.query(async () => {
    const tokens = await db.getAgentTokens();
    return tokens.filter((token: any) => !token.discoveryRegistrationId || token.host).map((token: any) => ({
      ...token,
      discoveryRegistrationId: undefined,
      token: maskToken(token.token),
    }));
  }),
  // 本地保留：管理员手动新建单台主机 Token（与自动发现并存，决定 5）。
  create: adminProcedure
    .input(z.object({ description: z.string().max(200).optional() }))
    .mutation(async ({ ctx, input }) => {
      const token = nanoid(32);
      const id = await db.createAgentToken({
        token,
        description: input.description ?? null,
        userId: ctx.user.id,
      });
      return { id, token };
    }),
  configureDiscovery: adminProcedure
    .input(z.object({ enabled: z.boolean().optional(), rotate: z.boolean().optional() }))
    .mutation(({ ctx, input }) => configureAgentDiscovery(ctx.user.id, input)),
  update: adminProcedure
    .input(z.object({ id: z.number().int().positive(), description: z.string().max(200).nullable().optional() }))
    .mutation(async ({ input }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      await db.updateAgentTokenDescription(input.id, input.description?.trim() || null);
      return { success: true };
    }),
  reorder: adminProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(2000) }))
    .mutation(async ({ input }) => {
      await db.reorderAgentTokens(input.ids);
      return { success: true };
    }),
  delete: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      if (ctx.user.role !== "admin" && token.userId !== ctx.user.id) {
        throw new Error("无权删除该 Token");
      }
      return withGroupMemberMutation(async () => {
        const checkedToken = await db.getAgentTokenById(input.id);
        if (!checkedToken) throw new Error("Token 不存在");
        if (ctx.user.role !== "admin" && checkedToken.userId !== ctx.user.id) throw new Error("无权删除该 Token");
        const hostIds = await db.getAgentTokenAffectedHostIds(checkedToken);
        const assertHostOwnership = async (hostId: number) => {
          const host = await db.getHostById(hostId);
          if (host && ctx.user.role !== "admin" && host.userId !== ctx.user.id) {
            throw new Error("无权操作此主机");
          }
        };
        // Check the whole set's ownership before any historical repair.
        for (const hostId of hostIds) await assertHostOwnership(hostId);
        for (const hostId of hostIds) {
          const blockers = await db.getHostRuleDeleteBlockers(hostId);
          if (blockers.ruleCount > 0) {
            const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.ruleOwners) : "";
            const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
            throw new Error(`该 Token 关联主机下还有 ${blockers.ruleCount} 条未删除的转发规则${ownerHint}。请先删除这些规则后再删除 Token`);
          }
          if (blockers.managedRuleCount > 0) {
            const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.managedRuleOwners) : "";
            const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
            throw new Error(`该 Token 关联主机仍被 ${blockers.managedRuleCount} 条未删除的转发组/转发链规则引用${ownerHint}。请先移除引用后再删除 Token`);
          }
          const links = await db.getHostLinkDeleteBlockers(hostId);
          if (links.groupCount > 0) throw new Error("该主机仍是转发组或入口组的成员，请先从组中移除");
          if (links.tunnelCount > 0) throw new Error("该主机仍被隧道的独立入口、中继或出口使用，请先移除对应引用");
        }
        return withDatabaseTransaction(async () => {
          const latest = await db.getAgentTokenById(input.id);
          const latestHostIds = latest ? await db.getAgentTokenAffectedHostIds(latest) : [];
          if (!latest || latest.token !== checkedToken.token || latest.userId !== checkedToken.userId
            || latest.hostId !== checkedToken.hostId || JSON.stringify(latestHostIds) !== JSON.stringify(hostIds)) {
            throw new Error("主机引用已变化，请刷新后重试");
          }
          if (ctx.user.role !== "admin" && latest.userId !== ctx.user.id) throw new Error("无权删除该 Token");
          for (const hostId of hostIds) {
            await assertHostOwnership(hostId);
            await db.assertHostHasNoForwardingReferences(hostId);
          }
          let releasedPendingCleanup = 0;
          for (const hostId of hostIds) releasedPendingCleanup += await db.releaseHostPendingRuleCleanup(hostId);
          // Pending cleanup can itself expose a new use; reject before clearing bindings.
          for (const hostId of hostIds) await db.assertHostHasNoForwardingReferences(hostId);
          await db.deleteAgentToken(input.id);
          let removedHosts = 0;
          for (const hostId of hostIds) {
            if (await db.deleteHostIfUnreferenced(hostId)) removedHosts += 1;
          }
          // Automatic cleanup may retain a host for a plan or another Token. New
          // forwarding uses must still abort the entire Token deletion, including
          // uses introduced while a later host was being cleaned up.
          for (const hostId of hostIds) await db.assertHostHasNoForwardingReferences(hostId);
          return { success: true, releasedPendingCleanup, removedHosts };
        });
      });
    }),
  reset: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const { hostIds } = await withDatabaseTransaction(async () => {
        const current = await db.getAgentTokenById(input.id);
        if (!current) throw new Error("Token 不存在");
        return { hostIds: await db.replaceAgentToken(current.id, current.token, nanoid(32)) };
      });
      for (const hostId of hostIds) {
        // The running Agent keeps its forwarding but stops using the old Token;
        // reinstalling with the new Token takes the host over again.
        supersedeAgentEventClient(hostId);
        await recordConfigAuditEvent({
          resourceType: "host", resourceId: hostId, hostId, action: "update", source: "admin:agent-token-reset",
          before: { agentAuth: "previous" }, after: { agentAuth: "reset" },
        });
      }
      return { success: true, hostCount: hostIds.length };
    }),
  getInstallToken: adminProcedure
    .input(z.object({ id: z.number().optional(), token: z.string().optional() }))
    .query(async ({ input }) => {
      if (!input.id && !input.token) throw new Error("缺少 Token 参数");
      const token = input.id
        ? await db.getAgentTokenById(input.id)
        : await db.getAgentTokenByToken(input.token!);
      if (!token) throw new Error("Token 不存在");
      const host = token.hostId ? await db.getHostById(token.hostId) : await db.getHostByAgentToken(token.token);
      return { token: token.token, agentPanelUrl: hostAgentPanelUrlOverride(host), boundHost: host ? { id: host.id, name: host.name, isOnline: isHostStatusOnline(host) } : null };
    }),
});
