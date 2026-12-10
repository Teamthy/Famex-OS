import type { LibraryBook, LibraryLoan } from "@prisma/client";
import { z } from "zod";
import { parseModuleDate, toModuleRecord, type ModuleRecord } from "@/lib/module-record";
import { prisma } from "@/lib/prisma";

/**
 * Library catalogue and loans.
 *
 * Stored in Postgres (`LibraryBook`, `LibraryLoan`) since migration
 * 20261210090000; before that, JSON files inside the container. The API
 * envelope is unchanged (lib/module-record.ts).
 */
export const BookSchema = z.object({
  title: z.string().trim().min(1).max(200),
  author: z.string().trim().min(1).max(200),
  isbn: z.string().trim().max(30).optional().nullable(),
  category: z.string().trim().max(60).optional().nullable(),
  copiesTotal: z.coerce.number().int().min(0).max(10_000).default(1),
  shelfLocation: z.string().trim().max(40).optional().nullable(),
});
export type Book = z.infer<typeof BookSchema>;

const LoanSchema = z.object({
  bookId: z.string().min(1),
  borrowerType: z.enum(["STUDENT", "STAFF"]),
  borrowerId: z.string().min(1),
  borrowerName: z.string().min(1),
  dueDate: z.string().min(1),
  returnedAt: z.string().nullable().optional(),
});
export type Loan = z.infer<typeof LoanSchema>;

function bookRecord(row: LibraryBook): ModuleRecord<Book> {
  return toModuleRecord(row, {
    title: row.title,
    author: row.author,
    isbn: row.isbn,
    category: row.category,
    copiesTotal: row.copiesTotal,
    shelfLocation: row.shelfLocation,
  });
}

function loanRecord(row: LibraryLoan): ModuleRecord<Loan> {
  return toModuleRecord(row, {
    bookId: row.bookId,
    borrowerType: row.borrowerType as Loan["borrowerType"],
    borrowerId: row.borrowerId,
    borrowerName: row.borrowerName,
    dueDate: row.dueDate.toISOString(),
    returnedAt: row.returnedAt ? row.returnedAt.toISOString() : null,
  });
}

export async function listBooks(schoolId: string) {
  const rows = await prisma.libraryBook.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(bookRecord);
}

export async function addBook(schoolId: string, data: unknown) {
  const book = BookSchema.parse(data);
  const row = await prisma.libraryBook.create({
    data: {
      schoolId,
      title: book.title,
      author: book.author,
      isbn: book.isbn ?? null,
      category: book.category ?? null,
      copiesTotal: book.copiesTotal,
      shelfLocation: book.shelfLocation ?? null,
    },
  });
  return bookRecord(row);
}

export async function listLoans(schoolId: string) {
  const rows = await prisma.libraryLoan.findMany({
    where: { schoolId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(loanRecord);
}

export async function loanBook(schoolId: string, data: unknown) {
  const loan = LoanSchema.parse(data);
  // The loan now references a real catalogue row. The file store accepted any
  // string as a bookId, which is how a loan ended up against "(deleted book)".
  const book = await prisma.libraryBook.findFirst({
    where: { id: loan.bookId, schoolId },
    select: { id: true },
  });
  if (!book) throw new Error("That book is not in this school's catalogue.");
  const row = await prisma.libraryLoan.create({
    data: {
      schoolId,
      bookId: book.id,
      borrowerType: loan.borrowerType,
      borrowerId: loan.borrowerId,
      borrowerName: loan.borrowerName,
      dueDate: parseModuleDate(loan.dueDate, "Due date"),
      returnedAt: loan.returnedAt ? parseModuleDate(loan.returnedAt, "Returned at") : null,
    },
  });
  return loanRecord(row);
}

/** Mark a loan returned. Null when the loan is not this school's. */
export async function returnBook(schoolId: string, id: string) {
  if (typeof id !== "string" || !id) return null;
  // Guarded on `returnedAt: null` so pressing Return twice keeps the first
  // timestamp instead of moving the return date forward.
  await prisma.libraryLoan.updateMany({
    where: { id, schoolId, returnedAt: null },
    data: { returnedAt: new Date() },
  });
  const row = await prisma.libraryLoan.findFirst({ where: { id, schoolId } });
  return row ? loanRecord(row) : null;
}

export function catalogueStats(books: Array<ModuleRecord<Book>>, loans: Array<ModuleRecord<Loan>>) {
  const totalCopies = books.reduce((s, b) => s + (b.data.copiesTotal || 0), 0);
  const outLoans = loans.filter((l) => !l.data.returnedAt).length;
  const overdue = loans.filter((l) => {
    if (l.data.returnedAt) return false;
    return new Date(l.data.dueDate) < new Date();
  }).length;
  return { titles: books.length, totalCopies, outLoans, overdue };
}
