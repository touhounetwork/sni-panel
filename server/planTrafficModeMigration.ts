import { executeRaw, queryRaw, rawAffectedRows, withDatabaseTransaction } from "./dbRuntime";
import { quoteIdentifier } from "./dbCompat";
import { setSetting } from "./repositories/settingsRepository";

export const PLAN_TRAFFIC_MODE_MIGRATION_KEY = "planTrafficModeMigratedV2";

/** Returns the snapshot text with only an explicit "both" rewritten, or null when it must stay untouched. */
export function migratePlanSnapshotTrafficMode(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const snapshot = parsed as Record<string, unknown>;
  if (snapshot.trafficMode !== "both") return null;
  snapshot.trafficMode = "inbound_outbound";
  return JSON.stringify(snapshot);
}

/**
 * Whether a migration snapshot already stores plan traffic modes with the v3.12
 * meaning ("both" = 2x). Local panels switched at 3.12.0, upstream ForwardX at
 * 2.3.305. A snapshot carrying the migration marker is also current. Anything
 * older or unknown is treated as legacy so imports never start charging double.
 */
export function snapshotUsesCurrentPlanTrafficModes(snapshot: { appVersion?: unknown; tables?: Record<string, Record<string, any>[]> }) {
  const settings = snapshot.tables?.system_settings;
  if (Array.isArray(settings) && settings.some((row) => String(row?.key || "") === PLAN_TRAFFIC_MODE_MIGRATION_KEY && row?.value)) return true;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(snapshot.appVersion || "").trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major === 2) return minor > 3 || (minor === 3 && patch >= 305);
  return major > 3 || (major === 3 && minor >= 12);
}

/** Rewrites legacy "both" in snapshot plans and subscription snapshots in place, before rows are imported. */
export function convertLegacySnapshotPlanTrafficModes(snapshot: { appVersion?: unknown; tables?: Record<string, Record<string, any>[]> }) {
  if (!snapshot.tables || snapshotUsesCurrentPlanTrafficModes(snapshot)) return { plans: 0, snapshots: 0 };
  let plans = 0;
  let snapshots = 0;
  for (const row of snapshot.tables.subscription_plans || []) {
    if (row?.trafficMode === "both") { row.trafficMode = "inbound_outbound"; plans += 1; }
  }
  for (const row of snapshot.tables.user_subscriptions || []) {
    const next = migratePlanSnapshotTrafficMode(row?.planSnapshot);
    if (next !== null) { row.planSnapshot = next; snapshots += 1; }
  }
  return { plans, snapshots };
}

/**
 * Before v3.12 "both" charged inbound + outbound once. That charge is now named
 * "inbound_outbound" and "both" doubles it. Rewrite existing plans and explicit
 * snapshot values once so users keep their actual deduction. Empty, invalid or
 * field-less snapshots are untouched: they already resolve to the 1x default
 * (or to the migrated plan) and must not become resource-less valid snapshots.
 * Runs after schema ensure and before Agent traffic is accepted; any failure
 * rolls back everything, including the marker, and aborts initialization.
 */
export async function migratePlanTrafficModesOnce() {
  const q = quoteIdentifier;
  return withDatabaseTransaction(async () => {
    const [marker] = await queryRaw<{ value: string | null }>(
      `SELECT value FROM ${q("system_settings")} WHERE ${q("key")} = ? LIMIT 1`, [PLAN_TRAFFIC_MODE_MIGRATION_KEY],
    );
    if (marker?.value) return { migrated: false, plans: 0, snapshots: 0 };
    const planResult = await executeRaw(
      `UPDATE ${q("subscription_plans")} SET ${q("trafficMode")} = ? WHERE ${q("trafficMode")} = ?`, ["inbound_outbound", "both"],
    );
    const plans = rawAffectedRows(planResult);
    let snapshots = 0;
    let lastId = 0;
    for (;;) {
      const rows = await queryRaw<{ id: number; planSnapshot: string | null }>(
        `SELECT ${q("id")}, ${q("planSnapshot")} FROM ${q("user_subscriptions")}
          WHERE ${q("id")} > ? AND ${q("planSnapshot")} LIKE ? ORDER BY ${q("id")} LIMIT 500`,
        [lastId, "%both%"],
      );
      if (!rows.length) break;
      for (const row of rows) {
        lastId = Number(row.id);
        const next = migratePlanSnapshotTrafficMode(row.planSnapshot);
        if (next === null) continue;
        await executeRaw(`UPDATE ${q("user_subscriptions")} SET ${q("planSnapshot")} = ? WHERE ${q("id")} = ?`, [next, lastId]);
        snapshots += 1;
      }
    }
    await setSetting(PLAN_TRAFFIC_MODE_MIGRATION_KEY, String(Math.floor(Date.now() / 1000)));
    console.log(`[Database] Migrated plan traffic mode both -> inbound_outbound plans=${plans} snapshots=${snapshots}`);
    return { migrated: true, plans, snapshots };
  });
}
