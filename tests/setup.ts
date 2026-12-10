/**
 * Vitest global setup.
 *
 * Mocks Prisma and other external dependencies so tests run
 * without a real database connection.
 */
import { vi } from "vitest";
import { DEFAULT_CHART_OF_ACCOUNTS } from "../lib/ledger-accounts";

/** The provisioned chart, with ids, as a freshly-onboarded school would have it. */
const DEFAULT_LEDGER_ACCOUNTS = DEFAULT_CHART_OF_ACCOUNTS.map((account) => ({
  code: account.code,
  name: account.name,
  type: account.type,
  systemKey: account.systemKey,
}));

// Mock Prisma client
const mockPrisma = {
  user: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  mfaRecoveryCode: {
    createMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  securityEvent: {
    create: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  auditLog: {
    create: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  teacherProfile: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
  staffAttendanceEvent: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  dailyAttendanceSession: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
  studentClockEvent: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  studentProfile: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  studentActivationToken: {
    create: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  guardianContactVerificationToken: {
    create: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  parentProfile: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
  userNotification: {
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
  },
  deviceToken: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  notificationJob: {
    count: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    groupBy: vi.fn(),
  },
  notificationPreference: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  communicationConsent: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
    groupBy: vi.fn(),
  },
  whatsAppInboundMessage: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  messageTemplate: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  assignment: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  assignmentSubmission: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    aggregate: vi.fn(),
  },
  virtualClassSession: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  virtualClassJoin: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  academicSession: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
  },
  term: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  attendanceEntry: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  studentEnrolment: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  behaviorRecord: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  messageThread: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  messageParticipant: {
    findMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  message: {
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
  },
  feePayment: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    groupBy: vi.fn(async () => []),
    aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
  },
  feeDiscount: {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(),
    create: vi.fn(async (args: Record<string, unknown>) => ({
      id: "fdisc_1",
      ...(args.data as object),
    })),
    update: vi.fn(async (args: Record<string, unknown>) => ({
      id: "fdisc_1",
      ...(args.data as object),
    })),
    count: vi.fn(async () => 0),
  },
  feeRefund: {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(),
    create: vi.fn(async (args: Record<string, unknown>) => ({
      id: "fref_1",
      ...(args.data as object),
    })),
    update: vi.fn(async (args: Record<string, unknown>) => ({
      id: "fref_1",
      ...(args.data as object),
    })),
    count: vi.fn(async () => 0),
  },
  feeCredit: {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(),
    create: vi.fn(async (args: Record<string, unknown>) => ({
      id: "fcred_1",
      ...(args.data as object),
    })),
    update: vi.fn(async () => ({})),
    count: vi.fn(async () => 0),
  },
  expense: {
    findFirst: vi.fn(),
    findMany: vi.fn(async () => []),
    findUniqueOrThrow: vi.fn(async (args: Record<string, unknown>) => ({
      id: "exp_1",
      ...(args.where as object),
    })),
    create: vi.fn(async (args: Record<string, unknown>) => ({
      id: "exp_1",
      voidedAt: null,
      recordedByUserId: "user_rec",
      ...(args.data as object),
    })),
    update: vi.fn(async (args: Record<string, unknown>) => ({
      id: "exp_1",
      ...(args.data as object),
    })),
    updateMany: vi.fn(async () => ({ count: 1 })),
    aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
    groupBy: vi.fn(async () => []),
  },
  gatewaySettlement: {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(),
    create: vi.fn(async (args: Record<string, unknown>) => ({
      id: "gset_1",
      ...(args.data as object),
    })),
    count: vi.fn(async () => 0),
  },
  feeInvoice: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
    count: vi.fn(),
  },
  feeInstalmentPlan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  feeInstalment: {
    createMany: vi.fn(),
    findMany: vi.fn(),
  },
  reportCard: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  reportCardSubject: {
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  feePaymentAttempt: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(async () => []),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(async () => 0),
  },
  // B-16 retry-safe numbering: by default every draw hands out 1 (the row
  // comes back incremented to 2), matching the old count-mock default of 0.
  documentSequence: {
    update: vi.fn(async () => ({ nextValue: 2 })),
    create: vi.fn(async () => ({ nextValue: 2 })),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
  gradebookEntry: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
  resultCorrectionRequest: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  examAttempt: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  examAnswer: {
    findMany: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  subject: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    count: vi.fn(async () => 0),
  },
  tenantBranding: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
  studentSubject: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  /**
   * ── W3 ledger (F5-08) ────────────────────────────────────────────────────
   * Every money path posts a journal inside its own transaction, so the mock
   * has to behave like a PROVISIONED school: the chart of accounts already
   * exists (nothing is missing, so `ensureLedgerAccounts` is one read) and a
   * journal create returns a real-looking row. Without this, a fee payment
   * test would fail on the posting rather than on the behaviour it is testing.
   *
   * Tests that assert on the posting override these — see
   * tests/lib/ledger.test.ts, tests/lib/ledger-postings.test.ts and
   * tests/lib/fee-payment-service.test.ts.
   */
  ledgerAccount: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
  },
  ledgerJournal: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
  },
  ledgerLine: {
    findMany: vi.fn(),
    groupBy: vi.fn(),
    aggregate: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
  },
  feeStructure: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  feeStructureItem: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
  school: {
    findUnique: vi.fn(async (): Promise<unknown> => ({
      id: "school_1",
      name: "Test School",
      slug: "test-school",
      // `modules: null` resolves to "every module enabled", which is what a
      // school that has never touched its switches gets in production.
      modules: null,
      settings: null,
      address: "1 Test Road",
      phone: "+2340000000000",
      email: null,
      motto: null,
      status: "ACTIVE",
    })),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  stageConfig: {
    findUnique: vi.fn(),
    // Defaults to "no configuration", which every reader must tolerate: a
    // school that has not opened its stage settings yet still gets cards and a
    // promotion list, on the ladder defaults.
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  gradeBand: {
    findMany: vi.fn(),
    count: vi.fn(async () => 0),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    groupBy: vi.fn(async () => []),
  },
  schoolClass: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(async () => 0),
  },
  newsPost: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  newsPostRecipient: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  admissionApplication: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  paymentTransaction: {
    create: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  parentStudentLink: {
    findMany: vi.fn(),
    create: vi.fn(),
  },
  staffInvite: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  idempotencyRecord: {
    findUnique: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  attendanceSession: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn(),
  },
  attendanceAlertJob: {
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    findMany: vi.fn(),
  },
  attendanceCorrectionRequest: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },

  subjectGradebook: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  exam: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  examRetake: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
  teacherClassAssignment: {
    findMany: vi.fn(),
  },
  // ── Term results (result compilation + promotion evidence) ──────────────────
  //
  // The list reads default to EMPTY rather than undefined: compilation and the
  // promotion plan both iterate over these on every call, and a test that cares
  // about only one of them should not have to stub the rest to avoid a crash.
  termResult: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
    groupBy: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn(),
  },
  termResultSubject: {
    findFirst: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  classTermResult: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
  },
  promotionRecord: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
  },
  // Interactive form: hand the callback the same mock so `tx.x` and
  // `prisma.x` are one object. Batch form: real Prisma awaits every promise
  // in the array and resolves to the array of RESULTS — `Promise.resolve(fn)`
  // handed back the unresolved promises instead, so any code reading a value
  // out of a batch saw a Promise. Anything indexing `results[n]` needs this.
  $transaction: vi.fn((fn: any) => {
    if (typeof fn === "function") return fn(mockPrisma);
    if (Array.isArray(fn)) return Promise.all(fn);
    return Promise.resolve(fn);
  }),
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
};

vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}));

// Mock next/headers
//
// `getSession()` reads BOTH transports: the `fis_session` cookie (web) and the
// `Authorization: Bearer` header (mobile / API clients). Both must be mocked or
// the header path throws "No 'headers' export is defined on the next/headers mock".
vi.mock("next/headers", () => ({
  cookies: vi.fn(() =>
    Promise.resolve({
      get: vi.fn(() => undefined),
    }),
  ),
  headers: vi.fn(() =>
    Promise.resolve({
      get: vi.fn(() => null),
    }),
  ),
}));

/**
 * ── Ledger mock defaults ────────────────────────────────────────────────────
 * Set through `mockResolvedValue` (a persistent implementation), because
 * `vi.clearAllMocks()` — which nearly every test file calls in `beforeEach` —
 * clears calls but NOT implementations. Apply them once at load, and again
 * from `resetLedgerMocks()` in a file that overrides them.
 */
function applyLedgerDefaults() {
  mockPrisma.ledgerAccount.findMany.mockResolvedValue(
    DEFAULT_LEDGER_ACCOUNTS.map((account) => ({
      id: `acct_${account.code}`,
      ...account,
      isActive: true,
    })),
  );
  mockPrisma.ledgerAccount.findFirst.mockResolvedValue(null);
  mockPrisma.ledgerAccount.create.mockResolvedValue(null);
  mockPrisma.ledgerAccount.createMany.mockResolvedValue({ count: 0 });
  mockPrisma.ledgerAccount.count.mockResolvedValue(0);
  mockPrisma.ledgerAccount.update.mockResolvedValue({});

  mockPrisma.ledgerJournal.findFirst.mockResolvedValue(null);
  mockPrisma.ledgerJournal.findUnique.mockResolvedValue(null);
  mockPrisma.ledgerJournal.findMany.mockResolvedValue([]);
  mockPrisma.ledgerJournal.count.mockResolvedValue(0);
  mockPrisma.ledgerJournal.create.mockImplementation(
    async (args: { data?: Record<string, unknown> }) => ({
      id: "jrn_1",
      number: "JRN-2026-000001",
      postedAt: new Date("2026-10-14T09:00:00.000Z"),
      description: args?.data?.description ?? "",
      sourceType: args?.data?.sourceType ?? "FEE_PAYMENT",
      sourceId: args?.data?.sourceId ?? null,
    }),
  );

  mockPrisma.ledgerLine.findMany.mockResolvedValue([]);
  mockPrisma.ledgerLine.groupBy.mockResolvedValue([]);
  mockPrisma.ledgerLine.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
  mockPrisma.ledgerLine.count.mockResolvedValue(0);
  mockPrisma.ledgerLine.create.mockResolvedValue({});
  mockPrisma.ledgerLine.createMany.mockResolvedValue({ count: 0 });
}

applyLedgerDefaults();

/** Re-apply the ledger defaults after a test replaced them. */
export function resetLedgerMocks() {
  applyLedgerDefaults();
}

// Export for use in tests
export { mockPrisma };
