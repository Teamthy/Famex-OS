import type { ClinicVisit, MedicalAlert as MedicalAlertRow } from "@prisma/client";
import { z } from "zod";
import { parseModuleDate, toModuleRecord, type ModuleRecord } from "@/lib/module-record";
import { prisma } from "@/lib/prisma";

/**
 * Sick-bay visits and medical alerts.
 *
 * Stored in Postgres (`ClinicVisit`, `MedicalAlert`) — until migration
 * 20261210090000 these were JSON files inside the container, which no backup
 * held and a redeploy emptied. The API envelope is unchanged
 * (lib/module-record.ts).
 */
export const VisitSchema = z.object({
  personType: z.enum(["STUDENT", "STAFF"]),
  personId: z.string().min(1),
  personName: z.string().min(1),
  presentedAt: z.string().min(1),
  complaints: z.string().trim().min(1).max(1000),
  treatment: z.string().trim().max(1000).optional().nullable(),
  medicationGiven: z.string().trim().max(400).optional().nullable(),
  referredOut: z.boolean().default(false),
  parentNotified: z.boolean().default(false),
  notes: z.string().trim().max(1000).optional().nullable(),
  // Medical alerts (allergies, chronic conditions) for the student; updated
  // on the record so admin can carry over to a StudentProfile.medicalAlerts
  // field when a migration adds one.
  alertUpdated: z.string().trim().max(500).optional().nullable(),
});
export type Visit = z.infer<typeof VisitSchema>;

function visitRecord(row: ClinicVisit): ModuleRecord<Visit> {
  return toModuleRecord(row, {
    personType: row.personType as Visit["personType"],
    personId: row.personId,
    personName: row.personName,
    presentedAt: row.presentedAt.toISOString(),
    complaints: row.complaints,
    treatment: row.treatment,
    medicationGiven: row.medicationGiven,
    referredOut: row.referredOut,
    parentNotified: row.parentNotified,
    notes: row.notes,
    alertUpdated: row.alertUpdated,
  });
}

export async function listVisits(schoolId: string) {
  const rows = await prisma.clinicVisit.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(visitRecord);
}

export async function recordVisit(schoolId: string, data: unknown) {
  const visit = VisitSchema.parse(data);
  const row = await prisma.clinicVisit.create({
    data: {
      schoolId,
      personType: visit.personType,
      personId: visit.personId,
      personName: visit.personName,
      presentedAt: parseModuleDate(visit.presentedAt, "Presented at"),
      complaints: visit.complaints,
      treatment: visit.treatment ?? null,
      medicationGiven: visit.medicationGiven ?? null,
      referredOut: visit.referredOut,
      parentNotified: visit.parentNotified,
      notes: visit.notes ?? null,
      alertUpdated: visit.alertUpdated ?? null,
    },
  });
  return visitRecord(row);
}

const AlertSchema = z.object({
  personType: z.enum(["STUDENT", "STAFF"]),
  personId: z.string().min(1),
  personName: z.string().min(1),
  condition: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(500).optional().nullable(),
});
export type MedicalAlert = z.infer<typeof AlertSchema>;

function alertRecord(row: MedicalAlertRow): ModuleRecord<MedicalAlert> {
  return toModuleRecord(row, {
    personType: row.personType as MedicalAlert["personType"],
    personId: row.personId,
    personName: row.personName,
    condition: row.condition,
    notes: row.notes,
  });
}

export async function listAlerts(schoolId: string) {
  const rows = await prisma.medicalAlert.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(alertRecord);
}

export async function addAlert(schoolId: string, data: unknown) {
  const alert = AlertSchema.parse(data);
  const row = await prisma.medicalAlert.create({
    data: {
      schoolId,
      personType: alert.personType,
      personId: alert.personId,
      personName: alert.personName,
      condition: alert.condition,
      notes: alert.notes ?? null,
    },
  });
  return alertRecord(row);
}

export function clinicStats(visits: Array<{ data: Visit }>) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const today = visits.filter((v) => v.data.presentedAt.slice(0, 10) === todayIso).length;
  const referred = visits.filter((v) => v.data.referredOut).length;
  return { total: visits.length, today, referred };
}
