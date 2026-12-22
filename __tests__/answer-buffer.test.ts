import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createAnswerBuffer,
  clearSessionAnswers,
  createLocalAnswerBuffer,
  type AnswerBufferStorage,
} from "@/lib/answer-buffer"

const STORAGE_KEY = "openexam:pending:s1"

class FakeStorage implements AnswerBufferStorage {
  private map = new Map<string, string>()

  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  read(key: string): unknown {
    const raw = this.map.get(key)
    return raw === undefined ? null : JSON.parse(raw)
  }
}

class ThrowingStorage implements AnswerBufferStorage {
  getItem(): string | null {
    return null
  }

  setItem(): void {
    throw new Error("QuotaExceededError")
  }

  removeItem(): void {}
}

function freeText(text: string) {
  return { type: "FREE_TEXT", text }
}

/** Edits in the order they are typed. */
let lastSeq = 0
const nextSeq = () => ++lastSeq

/** An answer as it is kept in localStorage, with the place of its edit. */
const stored = (content: object) => ({
  ...content,
  editSeq: expect.any(Number),
})

describe("createAnswerBuffer", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("persists an enqueued answer to storage after the debounce and removes the key once empty", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    const content = freeText("hello")

    buffer.enqueue("q1", content, nextSeq())
    expect(storage.getItem(STORAGE_KEY)).toBeNull()

    await vi.advanceTimersByTimeAsync(800)
    expect(storage.read(STORAGE_KEY)).toEqual({ q1: stored(content) })

    buffer.discardIfMatch("q1", content)
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
  })

  it("restarts the debounce when the same question is edited again", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })

    buffer.enqueue("q1", freeText("first"), nextSeq())
    await vi.advanceTimersByTimeAsync(400)
    buffer.enqueue("q1", freeText("second"), nextSeq())
    await vi.advanceTimersByTimeAsync(400)
    expect(storage.getItem(STORAGE_KEY)).toBeNull()

    await vi.advanceTimersByTimeAsync(400)
    expect(storage.read(STORAGE_KEY)).toEqual({
      q1: stored(freeText("second")),
    })
  })

  it("replays pending answers over the server copy and exposes them for re-attempt", async () => {
    const storage = new FakeStorage()
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        q1: freeText("pending"),
        q3: freeText("crashed-before-save"),
      })
    )
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    const serverAnswers: Record<string, unknown> = {
      q1: freeText("server"),
      q2: freeText("server"),
    }
    const attempted: Array<[string, unknown]> = []

    buffer.replay((pending) => {
      for (const [qId, content] of pending) serverAnswers[qId] = content
    })
    expect(serverAnswers.q1).toEqual(freeText("pending"))
    expect(serverAnswers.q2).toEqual(freeText("server"))
    expect(serverAnswers.q3).toEqual(freeText("crashed-before-save"))

    for (const [qId, content] of buffer.entries())
      attempted.push([qId, content])
    expect(attempted).toEqual([
      ["q1", freeText("pending")],
      ["q3", freeText("crashed-before-save")],
    ])
  })

  it("retries failing entries on each interval and discards them once saved", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      retryIntervalMs: 10_000,
      // Pins the retry jitter to the middle of its range, i.e. exactly
      // retryIntervalMs, so the fake-timer advances below stay exact.
      random: () => 0.5,
    })
    const c1 = freeText("one")
    const c2 = freeText("two")
    const results = new Map<string, boolean>([
      ["q1", false],
      ["q2", false],
    ])
    const attempt = vi.fn(
      async (questionId: string) => results.get(questionId) ?? false
    )

    buffer.enqueue("q1", c1, nextSeq())
    buffer.enqueue("q2", c2, nextSeq())
    buffer.startRetryLoop(attempt)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempt).toHaveBeenCalledTimes(2)
    expect(buffer.get("q1")).toBe(c1)
    expect(buffer.get("q2")).toBe(c2)

    results.set("q1", true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(buffer.get("q1")).toBeUndefined()
    expect(buffer.get("q2")).toBe(c2)

    buffer.stopRetryLoop()
    const calls = attempt.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(attempt.mock.calls.length).toBe(calls)
  })

  it("scatters the retry period so a cohort's retries don't stay in lockstep", async () => {
    const storage = new FakeStorage()
    // random() === 0 is the bottom of the jitter range: 25% early.
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      retryIntervalMs: 10_000,
      random: () => 0,
    })
    const attempt = vi.fn(async () => false)

    buffer.enqueue("q1", freeText("one"), nextSeq())
    buffer.startRetryLoop(attempt)

    await vi.advanceTimersByTimeAsync(7_400)
    expect(attempt).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(attempt).toHaveBeenCalledTimes(1)

    buffer.stopRetryLoop()
  })

  it("stops retrying after maxRetries consecutive failed cycles and resets on a clean cycle", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      retryIntervalMs: 1_000,
      maxRetries: 2,
      random: () => 0.5,
    })
    let fail = true
    const attempt = vi.fn(async () => !fail)

    buffer.enqueue("q1", freeText("one"), nextSeq())
    buffer.startRetryLoop(attempt)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(attempt).toHaveBeenCalledTimes(1)

    fail = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(buffer.get("q1")).toBeUndefined()

    fail = true
    const c2 = freeText("two")
    buffer.enqueue("q2", c2, nextSeq())
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(attempt).toHaveBeenCalledTimes(4)

    const calls = attempt.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempt.mock.calls.length).toBe(calls)
    expect(buffer.get("q2")).toBe(c2)
  })

  it("keeps retrying after an attempt that never settles", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      retryIntervalMs: 1_000,
      attemptTimeoutMs: 5_000,
      random: () => 0.5,
    })
    // First attempt hangs forever (a fetch on a half-open connection), the
    // next one succeeds.
    const attempt = vi
      .fn<(questionId: string, content: unknown) => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>(() => {}))
      .mockResolvedValue(true)

    buffer.enqueue("q1", freeText("one"), nextSeq())
    buffer.startRetryLoop(attempt)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(attempt).toHaveBeenCalledTimes(1)
    // Still waiting on the hung attempt: no second cycle yet.
    await vi.advanceTimersByTimeAsync(4_000)
    expect(attempt).toHaveBeenCalledTimes(1)

    // Timed out at 5s; the next cycle runs one interval later and saves.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(attempt).toHaveBeenCalledTimes(2)
    expect(buffer.get("q1")).toBeUndefined()
    buffer.destroy()
  })

  it("flushes all entries and keeps the ones that failed", async () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    const c1 = freeText("one")
    const c2 = freeText("two")
    const attempt = vi.fn(async (questionId: string) => questionId !== "q2")

    buffer.enqueue("q1", c1, nextSeq())
    buffer.enqueue("q2", c2, nextSeq())
    const results = await buffer.flush(attempt)

    expect(results).toEqual([
      ["q1", true],
      ["q2", false],
    ])
    expect(buffer.get("q1")).toBeUndefined()
    expect(buffer.get("q2")).toBe(c2)
  })

  it("does not clear an entry when a newer edit arrived (identity check)", () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    const oldContent = freeText("old")

    buffer.enqueue("q1", oldContent, nextSeq())
    const newer = freeText("newer")
    buffer.enqueue("q1", newer, nextSeq())

    buffer.discardIfMatch("q1", oldContent)
    expect(buffer.get("q1")).toBe(newer)

    buffer.discard("q1")
    expect(buffer.get("q1")).toBeUndefined()
  })

  it("keeps working in memory when storage writes throw", async () => {
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage: new ThrowingStorage(),
    })
    const content = freeText("one")

    buffer.enqueue("q1", content, nextSeq())
    await vi.advanceTimersByTimeAsync(800)
    expect(buffer.get("q1")).toBe(content)

    const results = await buffer.flush(vi.fn(async () => true))
    expect(results).toEqual([["q1", true]])
    expect(buffer.get("q1")).toBeUndefined()
  })

  it("treats a corrupted or non-object stored record as empty", () => {
    const storage = new FakeStorage()
    storage.setItem(STORAGE_KEY, "{definitely not json")
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    let seen: Array<[string, unknown]> | null = null

    buffer.replay((pending) => {
      seen = pending
    })
    expect(seen).toEqual([])

    const arrayStorage = new FakeStorage()
    arrayStorage.setItem(STORAGE_KEY, JSON.stringify(["not", "a", "record"]))
    const arrayBuffer = createAnswerBuffer({
      sessionId: "s1",
      storage: arrayStorage,
    })
    let arraySeen: Array<[string, unknown]> | null = null
    arrayBuffer.replay((pending) => {
      arraySeen = pending
    })
    expect(arraySeen).toEqual([])
  })

  it("persistNow writes the current record immediately without waiting for the debounce", () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({ sessionId: "s1", storage })
    const content = freeText("one")

    buffer.enqueue("q1", content, nextSeq())
    buffer.persistNow()
    expect(storage.read(STORAGE_KEY)).toEqual({ q1: stored(content) })

    buffer.clearAll()
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    expect(buffer.entries()).toEqual([])
  })

  it("uses a custom keyPrefix when configured", () => {
    const storage = new FakeStorage()
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      keyPrefix: "custom:prefix",
    })
    buffer.enqueue("q1", freeText("one"), nextSeq())
    buffer.persistNow()
    expect(storage.read("custom:prefix:s1")).toEqual({
      q1: stored(freeText("one")),
    })
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
  })
})

// The exam runner builds its buffer with the lazy-ref idiom, which runs while
// the component renders — and Next.js renders "use client" components on the
// server too. Reading localStorage there threw and broke SSR of the exam page
// entirely, so this helper always returns a working buffer: when localStorage
// is missing or unusable it falls back to a no-op storage and keeps pending
// answers in memory.
describe("createLocalAnswerBuffer", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")

  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  it("retains pending answers in memory when localStorage is absent", () => {
    delete (globalThis as { localStorage?: unknown }).localStorage
    const buffer = createLocalAnswerBuffer("s1")
    buffer.enqueue("q1", freeText("pending"), nextSeq())
    expect(buffer.entries()).toEqual([["q1", freeText("pending")]])
    buffer.persistNow()
    buffer.destroy()
  })

  it("retains pending answers in memory when storage access throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage is disabled")
      },
    })
    const buffer = createLocalAnswerBuffer("s1")
    buffer.enqueue("q1", freeText("pending"), nextSeq())
    expect(buffer.entries()).toEqual([["q1", freeText("pending")]])
    buffer.persistNow()
    buffer.destroy()
  })

  it("returns a working buffer when localStorage is available", () => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    })
    const buffer = createLocalAnswerBuffer("s1")
    buffer.enqueue("q1", freeText("one"), nextSeq())
    buffer.persistNow()
    expect(JSON.parse(store.get(STORAGE_KEY) ?? "null")).toEqual({
      q1: stored(freeText("one")),
    })
  })
})

describe("tab-scoped records", () => {
  class EnumerableStorage extends FakeStorage {
    keys = new Set<string>()
    get length() {
      return this.keys.size
    }
    key(index: number): string | null {
      return Array.from(this.keys)[index] ?? null
    }
    override setItem(key: string, value: string): void {
      this.keys.add(key)
      super.setItem(key, value)
    }
    override removeItem(key: string): void {
      this.keys.delete(key)
      super.removeItem(key)
    }
  }

  const text = (t: string) => ({ type: "FREE_TEXT", text: t })

  function bufferFor(storage: EnumerableStorage, tabId: string) {
    return createAnswerBuffer({ sessionId: "s1", storage, tabId })
  }

  function replayed(storage: EnumerableStorage, tabId: string) {
    let pending: Array<[string, unknown]> = []
    bufferFor(storage, tabId).replay((p) => (pending = p))
    return Object.fromEntries(pending)
  }

  it("keeps each tab's edits under its own key", () => {
    const storage = new EnumerableStorage()
    const a = bufferFor(storage, "tab-a")
    const b = bufferFor(storage, "tab-b")
    a.enqueue("q1", text("from a"), nextSeq())
    b.enqueue("q2", text("from b"), nextSeq())
    a.persistNow()
    b.persistNow()
    expect(storage.read(`${STORAGE_KEY}:tab-a`)).toEqual({
      q1: stored(text("from a")),
    })
    expect(storage.read(`${STORAGE_KEY}:tab-b`)).toEqual({
      q2: stored(text("from b")),
    })
  })

  it("adopts only the pre-takeover edits of a replaced tab, never its detached ones", () => {
    const storage = new EnumerableStorage()
    const replacedTab = bufferFor(storage, "tab-a")
    replacedTab.enqueue("q1", text("pre-takeover"), nextSeq())
    replacedTab.persistNow()
    replacedTab.markReplaced()
    // Edits after the takeover land under the detached key.
    replacedTab.enqueue("q2", text("post-takeover"), nextSeq())
    replacedTab.persistNow()

    // The new owner adopts the pre-takeover record (unsaved answers are not
    // lost) but never the detached post-takeover edits.
    expect(replayed(storage, "tab-b")).toEqual({ q1: text("pre-takeover") })
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:detached`)).not.toBeNull()
  })

  it("recovers all of a reclaimed tab's own edits on reload", () => {
    const storage = new EnumerableStorage()
    const replacedTab = bufferFor(storage, "tab-a")
    replacedTab.enqueue("q1", text("pre-takeover"), nextSeq())
    replacedTab.persistNow()
    replacedTab.markReplaced()
    replacedTab.enqueue("q2", text("post-takeover"), nextSeq())
    replacedTab.persistNow()

    // Reclaim clears the marker, so the tab's own replay adopts its detached
    // record again alongside its base record.
    const reclaimed = bufferFor(storage, "tab-a")
    reclaimed.clearReplaced()
    expect(replayed(storage, "tab-a")).toEqual({
      q1: text("pre-takeover"),
      q2: text("post-takeover"),
    })
  })

  it("never replays a replaced tab's detached record over the owner's answers", async () => {
    const storage = new EnumerableStorage()
    const replacedTab = bufferFor(storage, "tab-a")
    replacedTab.enqueue("q1", text("stale"), nextSeq())
    replacedTab.persistNow()
    replacedTab.markReplaced()

    // The owner adopts, saves and then writes a newer answer.
    const owner = bufferFor(storage, "tab-b")
    owner.replay(() => {})
    owner.enqueue("q1", text("newest"), nextSeq())
    await owner.flush(async () => true)

    // Closing the replaced tab persists its still-unsaved answer.
    replacedTab.persistNow()
    expect(replayed(storage, "tab-b")).toEqual({})
    // ... on every later load too, not only the first.
    expect(replayed(storage, "tab-b")).toEqual({})

    // Only the tab's own reclaim lifts the marker.
    const reclaimed = bufferFor(storage, "tab-a")
    reclaimed.clearReplaced()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).toBeNull()
  })

  it("prefers a reclaimed tab's detached edit over its older record", () => {
    const storage = new EnumerableStorage()
    const replacedTab = bufferFor(storage, "tab-a")
    replacedTab.enqueue("q1", text("half"), nextSeq())
    replacedTab.persistNow()
    // Typed while the save that reports the takeover was still in flight.
    replacedTab.enqueue("q1", text("half, then finished"), nextSeq())
    replacedTab.markReplaced()
    replacedTab.persistNow()

    const reclaimed = bufferFor(storage, "tab-a")
    reclaimed.clearReplaced()
    expect(replayed(storage, "tab-a")).toEqual({
      q1: text("half, then finished"),
    })
  })

  it("never writes detached edits without the replaced marker", () => {
    const storage = new EnumerableStorage()
    const replacedTab = bufferFor(storage, "tab-a")
    const setItem = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    replacedTab.markReplaced()
    setItem.mockRestore()

    // Space was freed again before the tab closed.
    replacedTab.enqueue("q1", text("stale"), nextSeq())
    replacedTab.persistNow()
    expect(replayed(storage, "tab-b")).toEqual({})
  })

  // A replaced tab "tab-a" with an unsaved edit in each of its two records.
  function replacedWithBothRecords(storage: EnumerableStorage) {
    const replacedTab = bufferFor(storage, "tab-a")
    replacedTab.enqueue("q1", text("pre-takeover"), nextSeq())
    replacedTab.persistNow()
    replacedTab.markReplaced()
    replacedTab.enqueue("q2", text("post-takeover"), nextSeq())
    replacedTab.persistNow()
    return replacedTab
  }

  it("discards this session's detached records and markers, keeping base records", () => {
    const storage = new EnumerableStorage()
    replacedWithBothRecords(storage)
    storage.setItem("openexam:pending:s10:x:detached", "{}")
    storage.setItem("openexam:pending:s10:x:replaced", "1")

    bufferFor(storage, "tab-b").discardDetached()

    expect(storage.getItem(`${STORAGE_KEY}:tab-a:detached`)).toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).toBeNull()
    expect(storage.read(`${STORAGE_KEY}:tab-a`)).toEqual({
      q1: stored(text("pre-takeover")),
    })
    expect(storage.getItem("openexam:pending:s10:x:detached")).not.toBeNull()
    expect(storage.getItem("openexam:pending:s10:x:replaced")).not.toBeNull()
  })

  it("writes nothing when the old tab is closed only after the submission", () => {
    const storage = new EnumerableStorage()
    const replacedTab = replacedWithBothRecords(storage)
    bufferFor(storage, "tab-b").clearAll()

    replacedTab.persistNow()
    expect([...storage.keys]).toEqual([])
  })

  it("keeps stored answers when the page goes away before they were loaded", () => {
    const storage = new EnumerableStorage()
    replacedWithBothRecords(storage)
    const before = [...storage.keys].map((k) => [k, storage.getItem(k)])

    // The claim or the load failed, or the page was reloaded meanwhile.
    bufferFor(storage, "tab-a").persistNow()
    const stillReplaced = bufferFor(storage, "tab-a")
    stillReplaced.markReplaced()
    stillReplaced.persistNow()

    expect([...storage.keys].map((k) => [k, storage.getItem(k)])).toEqual(
      before
    )
  })

  it("drops a pending edit older than the answer the server holds", () => {
    const storage = new EnumerableStorage()
    const tab = bufferFor(storage, "tab-a")
    tab.enqueue("older", text("a"), 100)
    tab.enqueue("newer", text("b"), 300)
    tab.enqueue("unsaved", text("c"), 100)
    tab.persistNow()
    // Written by a version that did not store the order yet.
    const key = `${STORAGE_KEY}:tab-a`
    storage.setItem(
      key,
      JSON.stringify({ ...(storage.read(key) as object), unordered: text("d") })
    )

    const reloaded = bufferFor(storage, "tab-a")
    let pending: Array<[string, unknown]> = []
    reloaded.replay(
      (p) => (pending = p),
      new Map([
        ["older", 200],
        ["newer", 200],
        ["unordered", 200],
      ])
    )
    // Exactly the content that was typed: the order is not part of it.
    expect(Object.fromEntries(pending)).toEqual({
      newer: text("b"),
      unsaved: text("c"),
      unordered: text("d"),
    })
    expect(
      Object.keys(storage.read(`${STORAGE_KEY}:tab-a`) as object)
    ).not.toContain("older")
  })

  it("prefers another tab's later edit over this tab's own older one", () => {
    const storage = new EnumerableStorage()
    const own = bufferFor(storage, "tab-a")
    own.enqueue("q1", text("old"), 100)
    own.enqueue("q2", text("own is newer"), 300)
    own.persistNow()
    const other = bufferFor(storage, "tab-b")
    other.enqueue("q1", text("improved"), 200)
    other.enqueue("q2", text("older"), 200)
    other.persistNow()

    expect(replayed(storage, "tab-a")).toEqual({
      q1: text("improved"),
      q2: text("own is newer"),
    })
  })

  it("never lets a record without an order replace an ordered edit", () => {
    const storage = new EnumerableStorage()
    const other = bufferFor(storage, "tab-b")
    other.enqueue("q1", text("ordered"), 100)
    other.persistNow()
    storage.setItem(
      `${STORAGE_KEY}:tab-a`,
      JSON.stringify({ q1: text("older version") })
    )
    expect(replayed(storage, "tab-a")).toEqual({ q1: text("ordered") })
  })

  it("knows the order of an adopted edit, until it is replaced or delivered", () => {
    const storage = new EnumerableStorage()
    const gone = bufferFor(storage, "tab-b")
    gone.enqueue("q1", text("adopted"), 100)
    gone.persistNow()

    const tab = bufferFor(storage, "tab-a")
    tab.replay(() => {})
    const [[, adopted]] = tab.entries()
    expect(tab.editSeqOf("q1", adopted)).toBe(100)
    const newer = text("newer")
    tab.enqueue("q1", newer, 200)
    expect(tab.editSeqOf("q1", adopted)).toBeUndefined()
    expect(tab.editSeqOf("q1", newer)).toBe(200)
    tab.discardIfMatch("q1", newer)
    expect(tab.editSeqOf("q1", newer)).toBeUndefined()
  })

  it("clearSessionAnswers removes only that session's records", () => {
    const storage = new EnumerableStorage()
    replacedWithBothRecords(storage)
    storage.setItem("openexam:pending:s10:x", "{}")
    vi.stubGlobal("localStorage", storage)
    clearSessionAnswers("s1")
    vi.unstubAllGlobals()
    expect([...storage.keys]).toEqual(["openexam:pending:s10:x"])
  })

  it("leaves those records alone when this tab is itself replaced", () => {
    const storage = new EnumerableStorage()
    const replacedTab = replacedWithBothRecords(storage)
    replacedTab.discardDetached()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:detached`)).not.toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).not.toBeNull()
  })

  it("does not throw when storage fails during that cleanup", () => {
    const storage = new EnumerableStorage()
    replacedWithBothRecords(storage)
    vi.spyOn(storage, "removeItem").mockImplementation(() => {
      throw new Error("SecurityError")
    })
    expect(() => bufferFor(storage, "tab-b").discardDetached()).not.toThrow()
    // The marker stays as long as its detached record may.
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).not.toBeNull()
  })

  it("adopts the record of a tab that is gone, own edits winning", () => {
    const storage = new EnumerableStorage()
    storage.setItem(
      `${STORAGE_KEY}:tab-crashed`,
      JSON.stringify({ q1: text("crashed q1"), q2: text("crashed q2") })
    )
    storage.setItem(
      `${STORAGE_KEY}:tab-b`,
      JSON.stringify({ q2: text("own q2") })
    )
    expect(replayed(storage, "tab-b")).toEqual({
      q1: text("crashed q1"),
      q2: text("own q2"),
    })
    expect(storage.getItem(`${STORAGE_KEY}:tab-crashed`)).toBeNull()
    expect(storage.read(`${STORAGE_KEY}:tab-b`)).toEqual({
      q1: text("crashed q1"),
      q2: text("own q2"),
    })
  })

  it("keeps an adopted record until its answers are stored under this tab", () => {
    const storage = new EnumerableStorage()
    const gone = bufferFor(storage, "gone")
    gone.enqueue("q1", text("essay"), nextSeq())
    gone.persistNow()

    const setItem = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const buffer = bufferFor(storage, "new")
    buffer.replay(() => {})
    // Storage is full: the old record is the only copy that would survive a
    // crash, so it must still be there.
    expect(storage.read(`${STORAGE_KEY}:gone`)).toEqual({
      q1: stored(text("essay")),
    })

    setItem.mockRestore()
    buffer.persistNow()
    expect(storage.read(`${STORAGE_KEY}:new`)).toEqual({
      q1: stored(text("essay")),
    })
    // Gone once it is redundant, or a later load would replay stale answers.
    expect(storage.read(`${STORAGE_KEY}:gone`)).toBeNull()
  })

  it("adopts a record written before records were scoped by tab", () => {
    const storage = new EnumerableStorage()
    storage.setItem(STORAGE_KEY, JSON.stringify({ q1: text("legacy") }))
    // Another session whose id extends this one's is not adopted.
    storage.setItem(`${STORAGE_KEY}0`, JSON.stringify({ q9: text("other") }))
    expect(replayed(storage, "tab-b")).toEqual({ q1: text("legacy") })
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}0`)).not.toBeNull()
  })

  it("resolves a lazy tab identity when the record is first used", () => {
    const storage = new EnumerableStorage()
    let tabId = "tab-copied"
    const buffer = createAnswerBuffer({
      sessionId: "s1",
      storage,
      tabId: () => tabId,
    })
    tabId = "tab-minted"
    buffer.enqueue("q1", text("edit"), nextSeq())
    buffer.persistNow()
    expect(storage.read(`${STORAGE_KEY}:tab-minted`)).toEqual({
      q1: stored(text("edit")),
    })
  })

  it("clears the replaced marker with the record after submit", () => {
    const storage = new EnumerableStorage()
    const buffer = bufferFor(storage, "tab-a")
    buffer.markReplaced()
    buffer.clearAll()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).toBeNull()
  })

  it("clearAll removes every record of the session, including other tabs' and markers", () => {
    const storage = new EnumerableStorage()
    storage.setItem(`${STORAGE_KEY}:tab-a`, JSON.stringify({ q1: text("a") }))
    storage.setItem(`${STORAGE_KEY}:tab-a:replaced`, "1")
    storage.setItem(
      `${STORAGE_KEY}:tab-b:detached`,
      JSON.stringify({ q2: text("b") })
    )
    storage.setItem(STORAGE_KEY, JSON.stringify({ q3: text("legacy") }))
    // A different session whose id merely extends this one's, and an
    // unrelated key, must survive.
    storage.setItem("openexam:pending:s10:x", JSON.stringify({ q9: text("x") }))
    storage.setItem("unrelated", "1")

    const buffer = bufferFor(storage, "tab-c")
    buffer.enqueue("q4", text("own"), nextSeq())
    buffer.persistNow()
    buffer.clearAll()

    expect(storage.getItem(`${STORAGE_KEY}:tab-a`)).toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}:tab-a:replaced`)).toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}:tab-b:detached`)).toBeNull()
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    expect(storage.getItem(`${STORAGE_KEY}:tab-c`)).toBeNull()
    expect(storage.getItem("openexam:pending:s10:x")).not.toBeNull()
    expect(storage.getItem("unrelated")).not.toBeNull()
  })
})
