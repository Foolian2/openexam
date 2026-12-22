import { Prisma, type SessionStatus } from "@/generated/prisma/client"

/**
 * The web side of the lock protocol shared with ws-backend
 * (WithAnswerSaveState and FlushAnswers, internal/store/store.go):
 *
 * - ws-backend holds a FOR SHARE lock on the session row while it accepts an
 *   answer, so a FOR UPDATE lock here waits for every save in flight.
 * - Its flush drops an answer received after `submittedAt`. A submission time
 *   must therefore be read after the lock ({@link databaseNow}); one taken
 *   before would discard answers already acknowledged.
 * - Several sessions are always locked in id order, the flusher's order.
 *   Any other order can deadlock with a flush.
 */

/**
 * Options for a transaction that locks a whole class. Each lock can wait for a
 * save, and a save may hold its lock for 3 s while Redis is slow (saveIOTimeout,
 * internal/hub/saves.go), so Prisma's default of 5 s would fail the close or
 * extension in exactly the load it has to survive. Stays under nginx's 60 s.
 */
export const CLASS_LOCK_TX_OPTIONS = { timeout: 30_000 }

/** Locks the exam's sessions in these statuses until the transaction ends. */
export async function lockExamSessions(
  tx: Prisma.TransactionClient,
  examId: string,
  statuses: SessionStatus[]
): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT "id" FROM "ExamSession"
    WHERE "examId" = ${examId}
      AND "status"::text IN (${Prisma.join(statuses)})
    ORDER BY "id"
    FOR UPDATE
  `)
}

/**
 * The database clock now, not at the start of the transaction. AT TIME ZONE
 * 'UTC' because every timestamp column holds UTC wall clock and
 * @prisma/adapter-pg drops the offset of a timestamptz.
 */
export async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>(
    Prisma.sql`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "now"`
  )
  return now
}
