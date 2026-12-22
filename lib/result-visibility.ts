import type { ExamStatus } from "@/generated/prisma/client"

interface GradingState {
  status: ExamStatus | string
  statusBeforeArchive?: ExamStatus | string | null
}

/**
 * Whether the exam's grading is finished. Archiving does not finish it: an
 * exam archived while still CLOSED keeps its partial grades. Rows archived
 * before `statusBeforeArchive` was recorded (null) count as graded.
 */
export function isGradingFinished(exam: GradingState): boolean {
  return (
    exam.status === "GRADED" ||
    (exam.status === "ARCHIVED" && exam.statusBeforeArchive !== "CLOSED")
  )
}

/** The one rule for whether students may see their score and feedback. */
export function areResultsVisible(
  exam: GradingState & { showResults: boolean }
): boolean {
  return exam.showResults && isGradingFinished(exam)
}
