import { NextRequest, NextResponse } from "next/server"
import { requireStaff } from "@/lib/api-auth"
import { prisma } from "@/lib/prisma"
import {
  buildQuestionBankWhere,
  parseQuestionBankFilters,
} from "@/lib/question-bank-query"
import { validationError } from "@/lib/api-response"

const LIMIT = 100

/**
 * Export of the caller's bank items honoring the same filters as the list
 * endpoint, but including `config` so the output round-trips through
 * POST /api/question-bank/import.
 *
 * Paged by id (`after`, the last id of the previous page), not by offset: an
 * item edited, added or deleted while the pages are fetched would shift an
 * offset, so others would be exported twice or not at all.
 */
export async function GET(request: NextRequest) {
  const authed = await requireStaff(request)
  if (authed instanceof NextResponse) return authed
  const session = authed

  const params = request.nextUrl.searchParams
  const filters = parseQuestionBankFilters(params)
  if (!filters) return validationError("Ungültiger Fragetyp")
  const after = params.get("after")

  const items = await prisma.questionBankItem.findMany({
    where: {
      ...buildQuestionBankWhere({ creatorId: session.user.id, ...filters }),
      ...(after ? { id: { gt: after } } : {}),
    },
    select: {
      id: true,
      type: true,
      title: true,
      points: true,
      required: true,
      config: true,
    },
    orderBy: { id: "asc" },
    take: LIMIT,
  })

  return NextResponse.json({
    items,
    next: items.length === LIMIT ? items[LIMIT - 1].id : null,
  })
}
