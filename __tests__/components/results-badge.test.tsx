// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react"
import { expect, it } from "vitest"
import { ResultsBadge } from "@/components/exams/results-badge"
import { TooltipProvider } from "@/components/ui/tooltip"

it.each([
  ["GRADED", null, true, /sichtbar$/],
  ["GRADED", null, false, /verborgen/],
  ["ARCHIVED", "GRADED", true, /Schüler:innen sichtbar/],
  // Released, but students see nothing until grading is finished.
  ["CLOSED", null, true, /sobald die Prüfung als bewertet/],
  ["ARCHIVED", "CLOSED", true, /sobald die Prüfung als bewertet/],
] as const)(
  "%s (before archiving: %s) with showResults=%s",
  (status, statusBeforeArchive, showResults, label) => {
    render(
      <ResultsBadge exam={{ status, statusBeforeArchive, showResults }} />,
      {
        wrapper: TooltipProvider,
      }
    )
    expect(screen.getByRole("img", { name: label })).toBeInTheDocument()
  }
)
