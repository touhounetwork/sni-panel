import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { hosts } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { getDb } from "../dbRuntime";
import {
  approveMimicArtifact,
  deleteMimicArtifact,
  listMimicArtifacts,
  mimicTokenId,
} from "../mimicBuildCache";

type TokenSource = {
  tokenRecordId: number | null;
  description: string | null;
  hostNames: string[];
};

/**
 * 上传来源按面板核实过的 Token SHA-256 反查：先匹配 Agent Token 记录（描述、ID、
 * 已绑定主机），再匹配主机当前使用的 Token（例如重置后的主机 Token）。
 */
async function loadTokenSources() {
  const sources = new Map<string, TokenSource>();
  const tokens = await db.getAgentTokens();
  for (const token of tokens as any[]) {
    const value = String(token?.token || "").trim();
    if (!value) continue;
    const hostNames = (Array.isArray(token.hosts) ? token.hosts : token.host ? [token.host] : [])
      .map((host: any) => String(host?.name || "").trim())
      .filter(Boolean);
    sources.set(mimicTokenId(value), {
      tokenRecordId: Number(token.id) || null,
      description: token.description ? String(token.description) : null,
      hostNames,
    });
  }
  const database = await getDb();
  if (database) {
    const hostRows = await database.select({ name: hosts.name, agentToken: hosts.agentToken }).from(hosts);
    for (const row of hostRows as any[]) {
      const value = String(row?.agentToken || "").trim();
      if (!value) continue;
      const id = mimicTokenId(value);
      const name = String(row?.name || "").trim();
      const existing = sources.get(id);
      if (existing) {
        if (name && !existing.hostNames.includes(name)) existing.hostNames.push(name);
      } else {
        sources.set(id, { tokenRecordId: null, description: null, hostNames: name ? [name] : [] });
      }
    }
  }
  return sources;
}

export const mimicCacheRouter = router({
  list: adminProcedure.query(async () => {
    const [entries, sources] = await Promise.all([listMimicArtifacts(), loadTokenSources()]);
    return entries.map((entry) => {
      const metadata = entry.metadata;
      const source = metadata ? sources.get(metadata.sourceTokenId) : undefined;
      return {
        id: entry.id,
        status: entry.status,
        kind: metadata?.kind ?? null,
        version: metadata?.version ?? null,
        arch: metadata?.arch ?? null,
        hack: metadata?.hack ?? null,
        kernelRelease: metadata?.kernelRelease || null,
        libc: metadata?.libc || null,
        size: metadata?.size ?? entry.actualSize,
        sha256: metadata?.sha256 || entry.actualSha256 || null,
        actualSha256: entry.actualSha256 || null,
        uploadedAt: metadata?.uploadedAt || null,
        approvedAt: metadata?.approvedAt || null,
        sourceTokenId: metadata?.sourceTokenId || null,
        sourceKnown: !!source,
        sourceTokenRecordId: source?.tokenRecordId ?? null,
        sourceDescription: source?.description ?? null,
        sourceHostNames: source?.hostNames ?? [],
      };
    });
  }),
  approve: adminProcedure
    .input(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }))
    .mutation(async ({ input }) => {
      const result = await approveMimicArtifact(input.id, input.sha256);
      if (!result.ok) {
        if (result.reason === "not-found") throw new TRPCError({ code: "NOT_FOUND", message: "缓存条目不存在" });
        if (result.reason === "changed") throw new TRPCError({ code: "CONFLICT", message: "产物内容已变化，请删除后重新上传" });
        throw new TRPCError({ code: "BAD_REQUEST", message: "缓存条目已损坏，请删除" });
      }
      return { success: true, sha256: result.sha256 };
    }),
  delete: adminProcedure
    .input(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }))
    .mutation(async ({ input }) => {
      await deleteMimicArtifact(input.id);
      return { success: true };
    }),
});
