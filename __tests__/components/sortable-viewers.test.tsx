// @vitest-environment happy-dom
import type { ComponentType } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { OrderingViewer } from "@/components/questions/viewer/ordering-viewer"
import { MatchingViewer } from "@/components/questions/viewer/matching-viewer"

const viewers = [
  {
    name: "ordering",
    handle: "Element 1 verschieben",
    render: () =>
      render(
        <OrderingViewer
          config={{
            shuffle: false,
            items: [
              { id: "a", text: "First item" },
              { id: "b", text: "Second item" },
            ],
          }}
        />
      ),
  },
  {
    name: "matching",
    handle: "Zuordnung 1 verschieben",
    render: () =>
      render(
        <MatchingViewer
          config={{
            shuffleSides: false,
            pairs: [
              { id: "a", left: "One", right: "First item" },
              { id: "b", left: "Two", right: "Second item" },
              { id: "c", left: "Three", right: "Third item" },
            ],
          }}
        />
      ),
  },
]

describe.each(viewers)("$name dragging", (viewer) => {
  it("allows a touch swipe on the row without picking up the item", () => {
    viewer.render()
    const handle = screen.getByRole("button", { name: viewer.handle })
    fireEvent.pointerDown(handle.parentElement!, {
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    })
    expect(handle).not.toHaveAttribute("aria-pressed", "true")
  })

  it("starts a touch drag from the grip icon", () => {
    viewer.render()
    const handle = screen.getByRole("button", { name: viewer.handle })
    fireEvent.pointerDown(handle.querySelector("svg")!, {
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    })
    expect(handle).toHaveAttribute("aria-pressed", "true")
    fireEvent.pointerUp(document)
  })

  it("keeps mouse dragging from the row text", () => {
    viewer.render()
    const handle = screen.getByRole("button", { name: viewer.handle })
    fireEvent.pointerDown(handle.parentElement!, {
      pointerType: "mouse",
      isPrimary: true,
      button: 0,
    })
    expect(handle).toHaveAttribute("aria-pressed", "true")
    fireEvent.pointerUp(document)
  })

  it("lets the keyboard pick up and cancel from the handle", async () => {
    viewer.render()
    const handle = screen.getByRole("button", { name: viewer.handle })
    handle.focus()
    fireEvent.keyDown(handle, { code: "Space" })
    expect(handle).toHaveAttribute("aria-pressed", "true")
    // dnd-kit defers the document key listener until after the pickup key.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    fireEvent.keyDown(document, { code: "Escape" })
    expect(handle).not.toHaveAttribute("aria-pressed", "true")
  })
})

// The server's shuffle may show the correct arrangement already (keyedShuffle
// does not force a change). Then there is nothing to drag, so the student
// needs another way to store what is shown.
describe.each([
  {
    name: "ordering",
    Viewer: OrderingViewer,
    config: {
      shuffle: true,
      items: [
        { id: "a", text: "First item" },
        { id: "b", text: "Second item" },
      ],
    },
    button: "Reihenfolge so übernehmen",
    hint: /Eine unveränderte Reihenfolge zählt erst/,
    shown: { orderedIds: ["a", "b"] },
    empty: { orderedIds: [] },
    stored: { orderedIds: ["b", "a"] },
  },
  {
    name: "matching",
    Viewer: MatchingViewer,
    config: {
      shuffleSides: false,
      left: [
        { id: "l1", text: "One" },
        { id: "l2", text: "Two" },
      ],
      right: [
        { id: "r1", text: "First item" },
        { id: "r2", text: "Second item" },
      ],
    },
    button: "Zuordnung so übernehmen",
    hint: /Eine unveränderte Zuordnung zählt erst/,
    shown: {
      matches: [
        { leftId: "l1", rightId: "r1" },
        { leftId: "l2", rightId: "r2" },
      ],
    },
    empty: { matches: [] },
    stored: {
      matches: [
        { leftId: "l1", rightId: "r2" },
        { leftId: "l2", rightId: "r1" },
      ],
    },
  },
])("$name: confirming the shown arrangement", (c) => {
  const Viewer = c.Viewer as ComponentType<{
    config: unknown
    answer?: unknown
    onChange?: (answer: unknown) => void
    readOnly?: boolean
  }>
  const button = () => screen.queryByRole("button", { name: c.button })

  it("saves nothing on its own", () => {
    const onChange = vi.fn()
    render(<Viewer config={c.config} onChange={onChange} />)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("stores exactly what is shown, and only on click", () => {
    const onChange = vi.fn()
    render(<Viewer config={c.config} onChange={onChange} />)
    expect(screen.getByText(c.hint)).toBeInTheDocument()
    // A native button, so it is reachable and operable by keyboard.
    expect(button()).toHaveAttribute("type", "button")
    expect(button()!.tagName).toBe("BUTTON")
    fireEvent.click(button()!)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(c.shown)
  })

  it("is offered while the stored answer is empty", () => {
    render(<Viewer config={c.config} answer={c.empty} onChange={vi.fn()} />)
    expect(button()).toBeInTheDocument()
  })

  it("disappears once an answer is stored", () => {
    const { rerender } = render(<Viewer config={c.config} onChange={vi.fn()} />)
    rerender(<Viewer config={c.config} answer={c.shown} onChange={vi.fn()} />)
    expect(button()).not.toBeInTheDocument()
    expect(screen.queryByText(c.hint)).not.toBeInTheDocument()
  })

  it("is not offered for an answer restored on load", () => {
    render(<Viewer config={c.config} answer={c.stored} onChange={vi.fn()} />)
    expect(button()).not.toBeInTheDocument()
  })

  it.each([
    ["read-only", { readOnly: true, onChange: vi.fn() }],
    ["without onChange", {}],
  ])("is not offered %s", (_, props) => {
    render(<Viewer config={c.config} {...props} />)
    expect(button()).not.toBeInTheDocument()
  })
})
