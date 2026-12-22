"use client"

import { useEffect } from "react"
import { clearSessionAnswers } from "@/lib/answer-buffer"

/**
 * Removes the browser's copies of answers of sessions that are submitted. No
 * save is accepted after that, so they would only stay readable for the next
 * person at a shared computer. Pass only sessions the server reports as
 * submitted.
 */
export function ClearSubmittedAnswers({
  sessionIds,
}: {
  sessionIds: string[]
}) {
  useEffect(() => {
    for (const id of sessionIds) clearSessionAnswers(id)
  }, [sessionIds])
  return null
}
