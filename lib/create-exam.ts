import { generateAccessCode } from "@/lib/access-code"
import { prisma } from "@/lib/prisma"
import { Prisma, type Exam } from "@/generated/prisma/client"

const MAX_ATTEMPTS = 5

/** Creates an exam, drawing a new access code when the first one is taken. */
export async function createExamWithAccessCode(
  data: Omit<Prisma.ExamUncheckedCreateInput, "accessCode">
): Promise<Exam> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.exam.create({
        data: { ...data, accessCode: generateAccessCode() },
      })
    } catch (e) {
      const codeTaken =
        e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
      if (!codeTaken || attempt === MAX_ATTEMPTS) throw e
    }
  }
}
