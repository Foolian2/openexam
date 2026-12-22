// @vitest-environment happy-dom
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { FileUploadViewer } from "@/components/questions/viewer/file-upload-viewer"
import { FileUploadEditor } from "@/components/questions/editor/file-upload-editor"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { FileUploadConfig } from "@/lib/types/questions"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api-mutate", () => ({ apiMutate: api }))

beforeAll(() => {
  // The size slider measures itself; happy-dom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

const config = (allowedExtensions: string[]): FileUploadConfig => ({
  allowedExtensions,
  maxFileSizeMB: 5,
  instructions: "",
})

describe("upload viewer with a stored, unnormalised config", () => {
  it("accepts a matching file and filters the file dialog correctly", () => {
    api.mockReturnValue(new Promise(() => {}))
    render(
      <FileUploadViewer
        config={config(["PDF, docx", ".tar.gz"])}
        sessionId="s"
        questionId="q"
      />
    )
    const input = screen.getByLabelText<HTMLInputElement>("Datei auswählen")
    // Browsers only filter on the last segment reliably.
    expect(input.accept).toBe(".pdf,.docx,.gz")
    expect(screen.getByText(/\.pdf, \.docx, \.tar\.gz/)).toBeInTheDocument()
    for (const name of ["a.DOCX", "a.tar.gz"]) {
      api.mockClear()
      fireEvent.change(input, { target: { files: [new File(["x"], name)] } })
      expect(api).toHaveBeenCalledOnce()
    }
  })

  it("refuses a file that does not match", () => {
    api.mockClear()
    render(
      <FileUploadViewer
        config={config([".tar.gz"])}
        sessionId="s"
        questionId="q"
      />
    )
    fireEvent.change(screen.getByLabelText("Datei auswählen"), {
      target: { files: [new File(["x"], "a.gz")] },
    })
    expect(api).not.toHaveBeenCalled()
    expect(screen.getByText(/Dateityp nicht erlaubt/)).toBeInTheDocument()
  })
})

describe("upload editor", () => {
  function setup(initial: string[]) {
    const changes = vi.fn()
    function Harness() {
      const [value, setValue] = useState(config(initial))
      return (
        <FileUploadEditor
          config={value}
          onChange={(next) => {
            changes(next.allowedExtensions)
            setValue(next)
          }}
        />
      )
    }
    render(<Harness />, { wrapper: TooltipProvider })
    return changes
  }
  const field = () =>
    screen.getByRole("textbox", { name: "Weitere Erweiterung" })
  function enter(text: string) {
    fireEvent.change(field(), { target: { value: text } })
    fireEvent.keyDown(field(), { key: "Enter" })
  }

  it("splits a list on commas, semicolons and spaces", () => {
    const changes = setup([".pdf"])
    enter("PDF, docx; .R ipynb")
    expect(changes).toHaveBeenLastCalledWith([".pdf", ".docx", ".r", ".ipynb"])
    expect(field()).toHaveValue("")
  })

  it("explains an entry it cannot accept and keeps it for correction", () => {
    const changes = setup([".pdf"])
    enter("csv, c++")
    expect(changes).toHaveBeenLastCalledWith([".pdf", ".csv"])
    expect(
      screen.getByText(/«\.c\+\+» ist keine gültige Dateiendung/)
    ).toBeInTheDocument()
    expect(field()).toHaveValue(".c++")
    fireEvent.change(field(), { target: { value: ".cpp" } })
    expect(screen.queryByText(/keine gültige/)).not.toBeInTheDocument()
  })

  it("removes a custom extension, including an invalid stored one", () => {
    const changes = setup([".pdf", ".c++", "CSV"])
    fireEvent.click(screen.getByRole("button", { name: ".c++ entfernen" }))
    expect(changes).toHaveBeenLastCalledWith([".pdf", ".csv"])
    fireEvent.click(screen.getByRole("button", { name: ".csv entfernen" }))
    expect(changes).toHaveBeenLastCalledWith([".pdf"])
  })

  it("shows and unchecks a stored unnormalised common extension", () => {
    const changes = setup(["PDF, docx"])
    const pdf = screen.getByRole("checkbox", { name: ".pdf" })
    expect(pdf).toBeChecked()
    expect(changes).not.toHaveBeenCalled()
    fireEvent.click(pdf)
    expect(changes).toHaveBeenLastCalledWith([".docx"])
  })
})
