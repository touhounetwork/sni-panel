import * as db from "./db";
import { normalizePositiveIds } from "./repositories/repositoryUtils";
import { isSniEntryAgentVersionSupported, normalizeSniValue, SNI_SPLITTER_MIN_AGENT_VERSION } from "@shared/sni";
import type { Tunnel } from "../drizzle/schema";
import { isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom } from "./portPolicy";

// SNI 分流规则共用一个入口端口（ADR-0002），所以「这个端口能不能用」不再是一次
// 布尔查询。判定同时服务两条路径：创建/更新规则时（抛错），以及表单实时校验端口
// 时（返回原因）。两边必须是同一份实现，否则界面会说端口可用而提交时报占用。

export type SniEntryPortState = Awaited<ReturnType<typeof db.getForwardGroupSniEntryPortState>>;

export type ForwardRuleConflictTarget = {
  id?: unknown;
  name?: unknown;
};

export type DirectTunnelSniEntryPortState = {
  shareableRuleIds: number[];
  splitterPort: number | null;
  tunnelExitPort: number | null;
  duplicateRule: ForwardRuleConflictTarget | null;
  plainRule: ForwardRuleConflictTarget | null;
  otherResourceSniRule: ForwardRuleConflictTarget | null;
  anySniRule: ForwardRuleConflictTarget | null;
};

function dbBool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return value === true || value === 1 || value === "1" || String(value).trim().toLowerCase() === "true";
}

export function forwardRuleConflictLabel(rule: ForwardRuleConflictTarget | null | undefined) {
  const name = String(rule?.name || "").trim();
  const id = Number(rule?.id || 0);
  if (name && id > 0) return `「${name}」（ID ${id}）`;
  if (name) return `「${name}」`;
  if (id > 0) return `ID ${id}`;
  return "已有规则";
}

export async function directTunnelSniEntryHostIds(tunnel: Tunnel) {
  const hostIds = new Set<number>();
  const primaryEntryHostId = Number(tunnel?.entryHostId || 0);
  if (primaryEntryHostId > 0) hostIds.add(primaryEntryHostId);
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId <= 0) return Array.from(hostIds);
  const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
  if (!entryGroup || !dbBool(entryGroup.isEnabled) || String(entryGroup.groupMode || "") !== "entry") {
    return Array.from(hostIds);
  }
  for (const member of entryGroup.members || []) {
    if (!member || !dbBool(member.isEnabled, true) || String(member.memberType || "") !== "host") continue;
    const hostId = Number(member.hostId || 0);
    if (hostId > 0) hostIds.add(hostId);
  }
  return Array.from(hostIds);
}

export async function getDirectTunnelSniEntryPortState(options: {
  tunnel: Tunnel;
  sourcePort: number;
  sni: string | null;
  excludeRuleIds?: number[];
}): Promise<DirectTunnelSniEntryPortState> {
  const tunnelId = Number(options.tunnel?.id || 0);
  const sourcePort = Number(options.sourcePort || 0);
  const excludedIds = new Set(normalizePositiveIds(options.excludeRuleIds));
  const empty: DirectTunnelSniEntryPortState = {
    shareableRuleIds: [],
    splitterPort: null,
    tunnelExitPort: null,
    duplicateRule: null,
    plainRule: null,
    otherResourceSniRule: null,
    anySniRule: null,
  };
  const entryHostIds = await directTunnelSniEntryHostIds(options.tunnel);
  if (tunnelId <= 0 || entryHostIds.length === 0 || sourcePort <= 0) return empty;
  const ruleById = new Map<number, any>();
  const rulesByEntryHost = await Promise.all(
    entryHostIds.map((entryHostId) => db.getForwardRulesForAgent(entryHostId)),
  );
  for (const entryHostRules of rulesByEntryHost) {
    for (const rule of entryHostRules as any[]) {
      const ruleId = Number(rule?.id || 0);
      if (ruleId > 0 && !ruleById.has(ruleId)) ruleById.set(ruleId, rule);
    }
  }
  const rows = Array.from(ruleById.values()).filter((rule) => (
    rule
    && !excludedIds.has(Number(rule.id || 0))
    && !dbBool(rule.pendingDelete)
    && !dbBool(rule.isForwardGroupTemplate)
  ));
  const portRows = rows.filter((rule) => Number(rule.sourcePort || 0) === sourcePort);
  const activeRows = portRows.filter((rule) => dbBool(rule.isEnabled));
  const sniRows = activeRows.filter((rule) => !!normalizeSniValue(rule.sni));
  const sameTunnelRows = sniRows.filter((rule) => Number(rule.tunnelId || 0) === tunnelId);
  const normalizedSni = normalizeSniValue(options.sni);
  // Disabled rules still count: enabling one must not create a duplicate.
  const duplicateRule = normalizedSni
    ? portRows.find((rule) => (
      normalizeSniValue(rule.sni) === normalizedSni
    )) || null
    : null;
  const splitterPort = sameTunnelRows
    .map((rule) => Number(rule.sniSplitterPort || 0))
    .find((port) => Number.isInteger(port) && port > 0 && port <= 65535) || null;
  const tunnelExitPort = sameTunnelRows
    .map((rule) => Number(rule.tunnelExitPort || 0))
    .find((port) => Number.isInteger(port) && port > 0 && port <= 65535) || null;
  return {
    shareableRuleIds: normalizePositiveIds(sameTunnelRows.map((rule) => Number(rule.id))),
    splitterPort,
    tunnelExitPort,
    duplicateRule,
    plainRule: activeRows.find((rule) => !normalizeSniValue(rule.sni)) || null,
    otherResourceSniRule: sniRows.find((rule) => Number(rule.tunnelId || 0) !== tunnelId) || null,
    anySniRule: sniRows[0] || null,
  };
}

/**
 * 域名维度的唯一性：同一台入口主机的同一入口端口内完整域名唯一（含默认去向 `*`），
 * 跨承载资源也算重复；不同入口端口各有一张分流表，允许相同域名指向不同落地。
 * 表单的实时预检只问这一件事——入口端口被谁占用是端口维度的判定，SNI 分流组
 * 共用入口端口是设计本身（ADR-0002），放进预检只会让端口错误显示在域名框下。
 */
export function sniDomainDuplicateReason(
  duplicateRule: ForwardRuleConflictTarget | null | undefined,
  normalizedSni: string,
) {
  if (!duplicateRule) return null;
  return `SNI 域名 ${normalizedSni} 与规则 ${forwardRuleConflictLabel(duplicateRule)} 冲突`;
}

export function assertSniEntryPortCanUseSni(state: SniEntryPortState, sourcePort: number, normalizedSni: string) {
  const duplicateReason = sniDomainDuplicateReason(state?.duplicateRule, normalizedSni);
  if (duplicateReason) {
    throw new Error(duplicateReason);
  }
  if (state?.plainRule) {
    throw new Error(`入口端口 ${sourcePort} 已被普通转发规则 ${forwardRuleConflictLabel(state.plainRule)} 占用，无法创建 SNI 分流规则`);
  }
}

/** Check the complete prospective entrance set before any member is replaced. */
export async function validateForwardGroupSniMembers(groupId: number, members: Array<{ memberType?: unknown; hostId?: unknown; isEnabled?: unknown }>) {
  const group = await db.getForwardGroupById(groupId);
  if (!["failover", "port"].includes(String(group?.groupMode))) return;
  const templates = (await db.getForwardGroupTemplateRules(groupId) as any[])
    .filter(rule => normalizeSniValue(rule.sni) && !dbBool(rule.pendingDelete) && (dbBool(rule.isEnabled) || dbBool(rule.disabledByGroup)));
  if (templates.length === 0) return;
  const enabledMembers = members.filter(member => dbBool(member.isEnabled, true));
  if (String(group?.groupType) !== "host" || enabledMembers.some(member => String(member.memberType) !== "host")) {
    throw new Error("SNI 分流仅支持主机型转发组");
  }
  const hosts = enabledMembers.length > 0 ? await db.getHostsByIds(enabledMembers.map(member => Number(member.hostId))) as any[] : [];
  const hostById = new Map(hosts.map(host => [Number(host.id), host]));
  for (const member of enabledMembers) {
    const hostId = Number(member.hostId);
    const host = hostById.get(hostId);
    if (!host || !isSniEntryAgentVersionSupported(host.agentVersion)) {
      throw new Error(`入口 Agent「${host?.name || hostId}」（ID ${hostId}）需要 ${SNI_SPLITTER_MIN_AGENT_VERSION} 或更高版本，当前版本 ${host?.agentVersion || "未上报"}`);
    }
    const policy = portPolicyFrom(host);
    for (const template of templates) {
      if (!isPortAllowedByPolicy(Number(template.sourcePort), policy)) throw new Error(`入口 ${host.name}：${portPolicyErrorMessage(policy, "入口端口")}`);
    }
  }
  const memberHostIds = normalizePositiveIds(enabledMembers.map(member => Number(member.hostId)));
  // An entrance already listening for a template passed these checks when its
  // copy was created, and sync keeps an unchanged listener without re-checking
  // occupancy. Only new or re-enabled entrances need the queries below.
  const byPort = new Map<number, { ownIds: number[]; hostIds: Set<number> }>();
  for (const template of templates) {
    const port = Number(template.sourcePort);
    const sni = normalizeSniValue(template.sni);
    const children = await db.getForwardGroupChildRulesForTemplate(Number(template.id)) as any[];
    const ownIds = normalizePositiveIds([template.id, ...children.map(child => child.id)]);
    const live = new Set(children
      .filter(child => dbBool(child.isEnabled) && !dbBool(child.pendingDelete) && Number(child.sourcePort) === port)
      .map(child => Number(child.hostId)));
    const pending = memberHostIds.filter(hostId => !live.has(hostId));
    if (pending.length === 0) continue;
    // Domain uniqueness is per template; one query covers every pending entrance.
    const state = await db.getForwardGroupSniEntryPortState({ groupId, sourcePort: port, entryHostIds: pending, sni, excludeRuleIds: ownIds });
    const duplicateReason = sniDomainDuplicateReason(state.duplicateRule, sni);
    if (duplicateReason) throw new Error(duplicateReason);
    const entry = byPort.get(port) || { ownIds: [], hostIds: new Set<number>() };
    entry.ownIds.push(...ownIds);
    for (const hostId of pending) entry.hostIds.add(hostId);
    byPort.set(port, entry);
  }
  // Who else holds the port does not depend on the domain: check each pending
  // entrance once per port. This group's own SNI rules share the port by design.
  for (const [port, { ownIds, hostIds }] of byPort) {
    const usage = await db.loadHostPortUsage([...hostIds], [port]);
    for (const hostId of hostIds) {
      const host = hostById.get(hostId);
      const state = await db.getForwardGroupSniEntryPortState({ groupId, sourcePort: port, entryHostIds: [hostId], excludeRuleIds: ownIds });
      if (state.plainRule) {
        throw new Error(`入口端口 ${port} 已被普通转发规则 ${forwardRuleConflictLabel(state.plainRule)} 占用，无法创建 SNI 分流规则`);
      }
      if (state.otherGroupSniRule && !state.shareableRuleIds.includes(Number(state.otherGroupSniRule.id))) throw new Error(`入口 ${host.name} 的端口 ${port} 已被其他资源的 SNI 规则占用`);
      if (db.hostPortUsedIn(usage, hostId, port, { excludeRuleIds: [...ownIds, ...state.shareableRuleIds] })) {
        throw new Error(`入口 ${host.name} 的端口 ${port} 已被占用`);
      }
    }
  }
  // Ownership checks do not depend on the entrance; run them once per owner.
  if (enabledMembers.length === 0) return;
  const owners = new Map<number, { permitted: boolean; range: any } | null>();
  for (const template of templates) {
    const port = Number(template.sourcePort);
    const sni = normalizeSniValue(template.sni);
    const ownerId = Number(template.userId);
    if (!owners.has(ownerId)) {
      const owner = await db.getUserById(ownerId);
      owners.set(ownerId, !owner || owner.role === "admin" ? null : {
        permitted: await db.checkUserForwardGroupPermission(ownerId, groupId),
        range: await db.getUserForwardGroupPlanPortRange(ownerId, groupId),
      });
    }
    const access = owners.get(ownerId);
    if (!access) continue;
    if (!access.permitted) throw new Error(`规则 ${sni} 的归属用户无权使用该转发组`);
    if (access.range && !db.isPortAllowedByUserPlanRange(port, access.range)) throw new Error(`规则 ${sni} 的端口不在归属用户套餐范围内`);
  }
}

export function assertSniEntryPortCanUsePlain(state: SniEntryPortState, sourcePort: number) {
  if (state?.anySniRule) {
    throw new Error(`入口端口 ${sourcePort} 已被 SNI 分流规则 ${forwardRuleConflictLabel(state.anySniRule)} 占用，无法创建普通转发规则`);
  }
}

export function assertDirectTunnelSniEntryPortUse(
  state: DirectTunnelSniEntryPortState,
  sourcePort: number,
  normalizedSni: string | null,
) {
  if (normalizedSni) {
    const duplicateReason = sniDomainDuplicateReason(state.duplicateRule, normalizedSni);
    if (duplicateReason) {
      throw new Error(duplicateReason);
    }
    if (state.plainRule) {
      throw new Error(`入口端口 ${sourcePort} 已被普通转发规则 ${forwardRuleConflictLabel(state.plainRule)} 占用，无法创建 SNI 分流规则`);
    }
    if (state.otherResourceSniRule) {
      throw new Error(`入口端口 ${sourcePort} 已被其它链路资源的 SNI 分流规则 ${forwardRuleConflictLabel(state.otherResourceSniRule)} 占用`);
    }
    return;
  }
  if (state.anySniRule) {
    throw new Error(`入口端口 ${sourcePort} 已被 SNI 分流规则 ${forwardRuleConflictLabel(state.anySniRule)} 占用，无法创建普通转发规则`);
  }
}

/**
 * The port-check query wants a reason, not an exception. Running the same
 * assertions keeps the two paths from drifting apart.
 */
export function sniEntryPortConflictReason(check: () => void) {
  try {
    check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "入口端口已被其它规则占用";
  }
}
