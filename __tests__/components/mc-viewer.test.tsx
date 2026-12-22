// @vitest-environment happy-dom
import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { MCViewer } from "@/components/questions/viewer/mc-viewer"

// A duplicated question keeps its option ids, so both copies render together.
const config = {
  multiSelect: false,
  options: [
    { id: "o1", text: "Bern", isCorrect: true },
    { id: "o2", text: "Basel", isCorrect: false },
  ],
}

describe.each([false, true])(
  "MC duplicates (multiSelect=%s)",
  (multiSelect) => {
    it("answers the question whose option text was clicked", () => {
      const original = vi.fn()
      const copy = vi.fn()
      render(
        <>
          <MCViewer config={{ ...config, multiSelect }} onChange={original} />
          <section aria-label="Kopie">
            <MCViewer config={{ ...config, multiSelect }} onChange={copy} />
          </section>
        </>
      )
      fireEvent.click(
        within(screen.getByRole("region", { name: "Kopie" })).getByText("Basel")
      )
      expect(copy).toHaveBeenCalledExactlyOnceWith({
        selectedOptionIds: ["o2"],
      })
      expect(original).not.toHaveBeenCalled()
    })

    it("renders no duplicate DOM ids", () => {
      const { container } = render(
        <>
          <MCViewer config={{ ...config, multiSelect }} />
          <MCViewer config={{ ...config, multiSelect }} />
        </>
      )
      const ids = [...container.querySelectorAll("[id]")].map((el) => el.id)
      expect(new Set(ids).size).toBe(ids.length)
    })
  }
)
