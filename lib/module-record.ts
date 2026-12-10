/**
 * The envelope the clinic, library and inventory APIs have always answered
 * in: `{ id, schoolId, createdAt, updatedAt, data }`.
 *
 * The records used to be JSON files in the container (the removed
 * lib/module-store.ts); they are Prisma models now (migration
 * 20261210090000). The admin pages still read this envelope, so each module
 * service maps its typed row back into it here rather than every screen
 * changing shape at once.
 */
export type ModuleRecord<T> = {
  id: string;
  schoolId: string;
  createdAt: string;
  updatedAt: string;
  data: T;
};

type Row = { id: string; schoolId: string; createdAt: Date; updatedAt: Date };

export function toModuleRecord<R extends Row, T>(row: R, data: T): ModuleRecord<T> {
  return {
    id: row.id,
    schoolId: row.schoolId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    data,
  };
}

/**
 * Parse a date the desk typed or the browser sent (ISO string or
 * YYYY-MM-DD). Throws instead of storing an Invalid Date: the old file store
 * kept any non-empty string, and a visit "presented at: yesterday" then
 * rendered as "Invalid Date" forever.
 */
export function parseModuleDate(value: string, label: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`${label} is not a valid date.`);
  return parsed;
}
