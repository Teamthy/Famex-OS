import type { InventoryAsset, InventoryMovement } from "@prisma/client";
import { z } from "zod";
import { toModuleRecord, type ModuleRecord } from "@/lib/module-record";
import { prisma } from "@/lib/prisma";

/**
 * Asset register and its movement log.
 *
 * Stored in Postgres (`InventoryAsset`, `InventoryMovement`) since migration
 * 20261210090000; before that, JSON files inside the container. The API
 * envelope is unchanged (lib/module-record.ts).
 */
export const AssetSchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(60).optional().nullable(),
  code: z.string().trim().max(60).optional().nullable(),
  location: z.string().trim().max(80).optional().nullable(),
  assignedTo: z.string().trim().max(120).optional().nullable(),
  condition: z.enum(["GOOD", "FAIR", "DAMAGED", "DISPOSED"]).default("GOOD"),
  purchaseDate: z.string().optional().nullable(),
  // `.max`: the column is a whole-naira INT4, like the fee documents.
  valueNaira: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
  notes: z.string().trim().max(500).optional().nullable(),
});
export type Asset = z.infer<typeof AssetSchema>;

function assetRecord(row: InventoryAsset): ModuleRecord<Asset> {
  return toModuleRecord(row, {
    name: row.name,
    category: row.category,
    code: row.code,
    location: row.location,
    assignedTo: row.assignedTo,
    condition: row.condition as Asset["condition"],
    purchaseDate: row.purchaseDate,
    valueNaira: row.valueNaira,
    notes: row.notes,
  });
}

export async function listAssets(schoolId: string) {
  const rows = await prisma.inventoryAsset.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(assetRecord);
}

export async function addAsset(schoolId: string, data: unknown) {
  const asset = AssetSchema.parse(data);
  const row = await prisma.inventoryAsset.create({
    data: {
      schoolId,
      name: asset.name,
      category: asset.category ?? null,
      code: asset.code ?? null,
      location: asset.location ?? null,
      assignedTo: asset.assignedTo ?? null,
      condition: asset.condition,
      purchaseDate: asset.purchaseDate ?? null,
      valueNaira: asset.valueNaira,
      notes: asset.notes ?? null,
    },
  });
  return assetRecord(row);
}

const MovementSchema = z.object({
  assetId: z.string().min(1),
  action: z.enum(["ASSIGN", "RETURN", "REPAIR", "DISPOSE", "AUDIT"]),
  note: z.string().trim().max(300).optional().nullable(),
  actorName: z.string().min(1),
});
export type Movement = z.infer<typeof MovementSchema>;

function movementRecord(row: InventoryMovement): ModuleRecord<Movement> {
  return toModuleRecord(row, {
    assetId: row.assetId,
    action: row.action as Movement["action"],
    note: row.note,
    actorName: row.actorName,
  });
}

/** The condition an action leaves the asset in, when it changes it at all. */
function conditionAfter(action: Movement["action"]): Asset["condition"] | null {
  if (action === "DISPOSE") return "DISPOSED";
  if (action === "REPAIR") return "DAMAGED";
  return null;
}

/**
 * Log a movement and apply the condition it implies, in ONE transaction.
 *
 * The route used to write the log line and then update the asset in a second
 * step whose failure it swallowed, so a disposal could be logged against an
 * asset still shown as GOOD — or against an asset that did not exist.
 */
export async function addMovement(schoolId: string, data: unknown) {
  const movement = MovementSchema.parse(data);
  const row = await prisma.$transaction(async (tx) => {
    const asset = await tx.inventoryAsset.findFirst({
      where: { id: movement.assetId, schoolId },
      select: { id: true },
    });
    if (!asset) throw new Error("That asset is not on this school's register.");
    const created = await tx.inventoryMovement.create({
      data: {
        schoolId,
        assetId: asset.id,
        action: movement.action,
        note: movement.note ?? null,
        actorName: movement.actorName,
      },
    });
    const condition = conditionAfter(movement.action);
    if (condition) {
      await tx.inventoryAsset.update({ where: { id: asset.id }, data: { condition } });
    }
    return created;
  });
  return movementRecord(row);
}

export async function listMovements(schoolId: string) {
  const rows = await prisma.inventoryMovement.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(movementRecord);
}

export function assetStats(assets: Array<{ data: Asset }>) {
  const totalValue = assets.reduce((s, a) => s + (a.data.valueNaira || 0), 0);
  const byCondition = { GOOD: 0, FAIR: 0, DAMAGED: 0, DISPOSED: 0 } as Record<string, number>;
  for (const a of assets) byCondition[a.data.condition] = (byCondition[a.data.condition] || 0) + 1;
  return { total: assets.length, totalValue, byCondition };
}
