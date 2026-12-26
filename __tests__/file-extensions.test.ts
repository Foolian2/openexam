import { describe, expect, it } from "vitest"
import {
  configSchemaByType,
  validateQuestionUpdate,
} from "@/lib/validators/question"

const parse = (allowedExtensions: string[]) =>
  configSchemaByType.FILE_UPLOAD.safeParse({
    allowedExtensions,
    maxFileSizeMB: 10,
    instructions: "",
  })

describe("FILE_UPLOAD allowed extensions", () => {
  it.each([
    [["PDF"], [".pdf"]],
    [["pdf"], [".pdf"]],
    [[".PDF"], [".pdf"]],
    [[" .Docx "], [".docx"]],
    [[".pdf, docx"], [".pdf", ".docx"]],
    [["pdf;xlsx zip"], [".pdf", ".xlsx", ".zip"]],
    [["pdf", ".PDF", ""], [".pdf"]],
    [[".tar.gz"], [".tar.gz"]],
  ])("normalises %j to %j", (entered, stored) => {
    const r = parse(entered)
    expect(r.success && r.data.allowedExtensions).toEqual(stored)
  })

  it.each(["*.pdf", ".c++", "a/b", ".", "pdf.", `.${"x".repeat(17)}`])(
    "rejects %j, which no upload can ever match",
    (entry) => {
      const r = parse([".pdf", entry])
      expect(r.success).toBe(false)
      expect(!r.success && r.error.issues[0].message).toContain(
        "ist keine gültige Dateiendung"
      )
    }
  )

  it.each([[[]], [[""]], [[" , "]]])("rejects %j as empty", (entries) => {
    const r = parse(entries)
    expect(!r.success && r.error.issues[0].message).toBe(
      "Mindestens eine Dateierweiterung erforderlich"
    )
  })

  it("repairs a stored config instead of failing an edit that carries it", () => {
    const r = validateQuestionUpdate("FILE_UPLOAD", {
      title: "New title",
      config: {
        allowedExtensions: ["PDF", "pdf, docx"],
        maxFileSizeMB: 10,
        instructions: "",
      },
    })
    expect(r.success).toBe(true)
  })
})
