import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/api-auth"
import { prisma } from "@/lib/prisma"
import {
  buildQuestionBankOrderBy,
  buildQuestionBankWhere,
  isQuestionType,
  QuestionBankFilters,
} from "@/lib/question-bank-query"
import { validationError } from "@/lib/api-response"
import { parsePage } from "@/lib/pagination"

/**
 * Paginated export of the caller's bank items honoring the same filters as
 * the list endpoint, but including `config` so the output round-trips through
 * POST /api/question-bank/import.
 */
export async function GET(request: NextRequest) {
  const authed = await requireStaff(request)
  if (authed instanceof NextResponse) return authed
  const session = authed

  const params = request.nextUrl.searchParams
  const page = parsePage(params.get("page"))
  const type = params.get("type") || undefined
  if (type && !isQuestionType(type)) {
    return validationError("Ungültiger Fragetyp")
  }
  const limit = 100

  const where = buildQuestionBankWhere({
    creatorId: session.user.id,
    type,
    folderId: params.get("folderId") ?? undefined,
    q: params.get("q") ?? undefined,
  } satisfies QuestionBankFilters)

  const [items, total] = await Promise.all([
    prisma.questionBankItem.findMany({
      where,
      select: {
        id: true,
        type: true,
        title: true,
        points: true,
        required: true,
        config: true,
      },
      orderBy: buildQuestionBankOrderBy(),
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.questionBankItem.count({ where }),
  ])

  return NextResponse.json({ items, total, page, limit })
}
