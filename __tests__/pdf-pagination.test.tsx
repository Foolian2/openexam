import { afterEach, describe, expect, it, vi } from "vitest"
import { renderToBuffer } from "@react-pdf/renderer"
import { inflateSync } from "node:zlib"
import {
  ExamPrintDocument,
  StudentResultDocument,
} from "@/lib/pdf/exam-document"
import {
  buildAnswerSheets,
  buildExamMeta,
  buildExamQuestions,
  buildStudentPrintData,
  type PrintExamRow,
  type PrintSessionRow,
} from "@/lib/pdf/builders"

/** The text of every glyph run (at most one printed line each), in order. */
function textRuns(pdf: Buffer): string[] {
  const source = pdf.toString("latin1")
  const objects = new Map(
    [...source.matchAll(/(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)].map(
      (match) => [match[1], match[2]]
    )
  )
  // By /Length: compressed data may itself end in what looks like a newline.
  const streamOf = (body: string) => {
    const header = /\/Length (\d+)[\s\S]*?stream\r?\n/.exec(body)
    if (!header) return ""
    const start = header.index + header[0].length
    const data = body.slice(start, start + Number(header[1]))
    return inflateSync(Buffer.from(data, "latin1")).toString("latin1")
  }
  const glyphMaps = new Map<string, string[]>()
  for (const [, name, id] of source.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    // The unused default Helvetica has no map.
    const toUnicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(id)!)
    if (!toUnicode) continue
    const map = /\[([\s\S]*)\]/.exec(streamOf(objects.get(toUnicode[1])!))![1]
    glyphMaps.set(
      name,
      [...map.matchAll(/<([0-9a-f ]*)>/g)].map((entry) =>
        String.fromCharCode(
          ...(entry[1].match(/[0-9a-f]{4}/g) ?? []).map((hex) =>
            parseInt(hex, 16)
          )
        )
      )
    )
  }
  const runs: string[] = []
  for (const body of objects.values()) {
    if (!body.includes("stream")) continue
    let map: string[] = []
    for (const [, font, run] of streamOf(body).matchAll(
      /\/(F\d+) [\d.]+ Tf|\[([^\]]*)\] TJ/g
    )) {
      if (font) map = glyphMaps.get(font)!
      else
        runs.push(
          [...run.matchAll(/<([0-9a-f]+)>/g)]
            .flatMap((chunk) => chunk[1].match(/[0-9a-f]{4}/g)!)
            .map((glyph) => map[parseInt(glyph, 16)])
            .join("")
        )
    }
  }
  return runs
}

const words = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}.`)
const unbroken = (prefix: string) => words(prefix, 600).join("")

const exam = (questions: PrintExamRow["questions"]): PrintExamRow => ({
  id: "exam1",
  title: "Klausur",
  description: null,
  accessCode: "ABC123",
  timeLimitMin: 60,
  questions,
})

const freeText = (id: string, title = "Essay") => ({
  id,
  type: "FREE_TEXT",
  title,
  points: 5,
  config: { maxLength: 50000 },
})
const codeQuestion = (starterCode = "", testCases: unknown[] = []) => ({
  id: "code",
  type: "CODE",
  title: "Code",
  points: 5,
  config: { language: "python", starterCode, testCases },
})
const textAnswer = (questionId: string, text: string) => ({
  questionId,
  content: { type: "FREE_TEXT", text },
})
const codeAnswer = (code: string) => ({
  questionId: "code",
  content: { type: "CODE", language: "python", code },
})

async function print(
  questions: PrintExamRow["questions"],
  answers: PrintSessionRow["answers"],
  feedback: string
) {
  const session = {
    id: "s1",
    status: "SUBMITTED",
    submittedAt: null,
    user: { name: "Ada", email: "ada@example.com" },
    answers,
    grades: [
      { questionId: questions[0].id, points: 3, maxPoints: 5, feedback },
    ],
  }
  const row = exam(questions)
  const student = await renderToBuffer(
    <StudentResultDocument
      {...buildStudentPrintData({ ...session, exam: row })}
    />
  )
  const teacher = await renderToBuffer(
    <ExamPrintDocument
      exam={buildExamMeta(row)}
      questions={buildExamQuestions(row, true)}
      answerSheets={buildAnswerSheets(row, [session])}
      withSolutions
    />
  )
  return [student, teacher]
}

const lines = words("line", 200)
const starter = words("starter", 150)
const paragraph = words("word", 1400)
const feedback = words("feedback", 900)
const options = words("option", 80)

const CASES: [string, Parameters<typeof print>, string[]][] = [
  [
    "one very long paragraph",
    [[freeText("q")], [textAnswer("q", paragraph.join(" "))], "ok"],
    paragraph,
  ],
  [
    "many short lines",
    [[freeText("q")], [textAnswer("q", lines.join("\n"))], "ok"],
    lines,
  ],
  [
    "a long code answer",
    [[codeQuestion()], [codeAnswer(lines.join("\n"))], "ok"],
    lines,
  ],
  [
    "strings without any space",
    [
      [freeText("q"), codeQuestion()],
      [textAnswer("q", unbroken("text")), codeAnswer(unbroken("code"))],
      "ok",
    ],
    [unbroken("text"), unbroken("code")],
  ],
  [
    "a long title, starter code, feedback and solution",
    [
      [
        freeText("q", words("title", 700).join(" ")),
        codeQuestion(starter.join("\n")),
        {
          id: "order",
          type: "ORDERING",
          title: "Sortieren",
          points: 1,
          config: { items: options.map((text, i) => ({ id: `i${i}`, text })) },
        },
      ],
      [],
      feedback.join(" "),
    ],
    [...words("title", 700), ...starter, ...feedback, ...options],
  ],
]

afterEach(() => vi.restoreAllMocks())

describe("PDF pagination", () => {
  it.each(CASES)(
    "prints all of %s",
    async (_name, input, expected) => {
      const warn = vi.spyOn(console, "warn")
      for (const pdf of await print(...input)) {
        const runs = textRuns(pdf)
        // Spaces and line-break hyphens differ from the source; the footer
        // sits between the pieces of a text that runs over pages.
        const printed = runs
          .join("")
          .replace(/Klausur — Seite \d+ \/ \d+|[\s-]/g, "")
        expect(expected.filter((part) => !printed.includes(part))).toEqual([])
        // A longer run does not fit between the margins.
        expect(Math.max(...runs.map((run) => run.length))).toBeLessThan(130)
      }
      // react-pdf's warning for a block it cannot split, which it then cuts
      // off or prints over itself.
      expect(warn).not.toHaveBeenCalled()
    },
    60_000
  )

  it("prints a code answer that fits on a page as one block", async () => {
    const [student] = await print(
      [codeQuestion()],
      [codeAnswer(lines.slice(0, 28).join("\n"))],
      "ok"
    )
    const pages = student.toString("latin1").match(/\/Type \/Page\b/g)
    expect(pages).toHaveLength(1)
  }, 60_000)

  // Columns side by side are printed over each other once they run over a
  // page, so a long matching question lists them one after the other.
  it("stacks the columns of a matching question taller than a page", async () => {
    const pairs = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`,
      left: words(`left${i}x`, 40).join(" "),
      right: words(`right${i}x`, 40).join(" "),
    }))
    const question = {
      id: "m",
      type: "MATCHING",
      title: "Zuordnen",
      points: 1,
      config: { pairs },
    }
    const warn = vi.spyOn(console, "warn")
    for (const pdf of await print([question], [], "ok")) {
      const printed = textRuns(pdf).join("").replace(/[\s-]/g, "")
      expect(printed.indexOf("left19x39.")).toBeGreaterThan(-1)
      expect(printed.indexOf("left19x39.")).toBeLessThan(
        printed.indexOf("right0x0.")
      )
    }
    expect(warn).not.toHaveBeenCalled()
  }, 60_000)
})
