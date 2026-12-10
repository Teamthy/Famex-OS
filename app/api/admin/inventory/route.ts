import { NextRequest, NextResponse } from "next/server";
import { requireModule } from "@/lib/module-guard";
import { UserRole } from "@prisma/client";
import { INVENTORY_ROLES } from "@/lib/roles";
import { addAsset, addMovement, assetStats, listAssets, listMovements } from "@/lib/inventory";
import { logger } from "@/lib/logger";
import { getClientIp } from "@/lib/requests";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function ctx() {
  // Rule 13: auth → role → module entitlement (Operations owns inventory).
  // B-06: named INVENTORY_ROLES group (lib/roles.ts), shared with the nav row.
  return requireModule(
    "operations",
    INVENTORY_ROLES.map((role) => UserRole[role]),
  );
}

/**
 * The record is already saved when the audit write runs, so an audit failure
 * must not turn a successful save into an error — but it must not vanish
 * either (it used to be `.catch(() => {})`).
 */
function auditFailed(error: unknown) {
  logger.error("Inventory audit log write failed", {
    error: error instanceof Error ? error.message : String(error),
  });
}

export async function GET() {
  const guard = await ctx();
  if (!guard.ok) return guard.response;
  const user = guard.user;
  const [assets, movements] = await Promise.all([
    listAssets(user.schoolId),
    listMovements(user.schoolId),
  ]);
  return NextResponse.json({ assets, movements, stats: assetStats(assets) });
}

export async function POST(req: NextRequest) {
  const guard = await ctx();
  if (!guard.ok) return guard.response;
  const user = guard.user;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  try {
    if (body?.kind === "ASSET") {
      const asset = await addAsset(user.schoolId, body);
      await prisma.auditLog
        .create({
          data: {
            schoolId: user.schoolId,
            actorUserId: user.id,
            action: "INVENTORY_ASSET_ADDED",
            entityType: "Asset",
            entityId: asset.id,
            ipAddress: getClientIp(req),
            metadata: { name: asset.data.name },
          },
        })
        .catch(auditFailed);
      return NextResponse.json({ asset }, { status: 201 });
    }
    if (body?.kind === "MOVEMENT") {
      // The log line and the condition change it implies commit together
      // (lib/inventory.ts) — the follow-up update used to be a second step
      // whose failure was swallowed.
      const mv = await addMovement(user.schoolId, { ...body, actorName: user.name });
      return NextResponse.json({ movement: mv }, { status: 201 });
    }
    return NextResponse.json({ error: "Unknown kind." }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? "Invalid data." }, { status: 400 });
  }
}
