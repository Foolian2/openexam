import { getLocalStorage } from "@/lib/safe-storage"
import { ANSWER_BUFFER_KEY_PREFIX } from "@/lib/storage-keys"

export type AnswerContent =
  | { type: "MULTIPLE_CHOICE"; selectedOptionIds: string[] }
  | { type: "FREE_TEXT"; text: string }
  | { type: "FILL_IN_THE_BLANK"; blanks: { id: string; value: string }[] }
  | { type: "FILE_UPLOAD"; fileKey: string; fileName: string }
  | { type: "MATCHING"; matches: { leftId: string; rightId: string }[] }
  | { type: "CODE"; code: string; language: string }
  | { type: "TRUE_FALSE"; selected: boolean }
  | { type: "SHORT_ANSWER"; text: string }
  | { type: "ORDERING"; orderedIds: string[] }

export interface AnswerBufferStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  /** Key enumeration, as on Web Storage; needed to adopt other tabs' records. */
  readonly length?: number
  key?(index: number): string | null
}

export interface AnswerBufferOptions {
  sessionId: string
  storage: AnswerBufferStorage
  /**
   * Scopes the record to one browser tab (lib/exam-tab.ts). Tabs of the same
   * session must not share a record: each persist rewrites the whole record,
   * and a tab replaced by another one would otherwise replay its stale edits
   * over the owner's answers. See hydrate() for how records of tabs that are
   * gone (a crash, a closed tab) are still recovered.
   */
  tabId?: string | (() => string)
  keyPrefix?: string
  debounceMs?: number
  retryIntervalMs?: number
  maxRetries?: number
  now?: () => number
  /** Injectable for tests; production uses Math.random. See RETRY_JITTER. */
  random?: () => number
  /**
   * Longest a single retry attempt is waited on before the loop counts it as
   * failed and moves on. Defaults to 3x retryIntervalMs.
   */
  attemptTimeoutMs?: number
}

export interface AnswerBuffer<T = unknown> {
  /**
   * `editSeq` orders this edit against saved answers and other tabs' edits;
   * take it from the sequence that numbers the saves (lib/answer-seq.ts).
   */
  enqueue(questionId: string, content: T, editSeq: number): void
  /**
   * The place of a pending edit in the save order, or undefined if `content`
   * is not pending (any more) or comes from a record without one. Every save
   * of an edit, retries included, must carry this number: a later one would
   * let an old edit outrank an answer given after it.
   */
  editSeqOf(questionId: string, content: T): number | undefined
  entries(): Array<[string, T]>
  get(questionId: string): T | undefined
  discardIfMatch(questionId: string, content: T): void
  discard(questionId: string): void
  persistNow(): void
  clearAll(): void
  /**
   * For a confirmed submission: removes this session's detached records and
   * replaced markers, which nothing can deliver any more. Base records stay.
   * Does nothing in a replaced tab.
   */
  discardDetached(): void
  /**
   * Loads the stored edits. An edit older than the answer the server holds
   * (`savedSeqs`: clientSeq by question) is dropped: that question was
   * answered again since, in another tab or on another device.
   */
  replay(
    load: (pending: Array<[string, T]>) => void,
    savedSeqs?: ReadonlyMap<string, number>
  ): void
  /**
   * Flags this tab as replaced. From then on its edits persist under a
   * detached key, so the base record keeps exactly the pre-takeover edits
   * that the new owner may adopt, while later edits can never overwrite the
   * owner's answers. Cleared by clearReplaced() once this tab claims the
   * session back.
   */
  markReplaced(): void
  clearReplaced(): void
  startRetryLoop(
    attempt: (questionId: string, content: T) => Promise<boolean>
  ): () => void
  stopRetryLoop(): void
  flush(
    attempt: (questionId: string, content: T) => Promise<boolean>
  ): Promise<Array<[string, boolean]>>
  destroy(): void
}

const REPLACED_SUFFIX = ":replaced"
// After a tab is replaced, its further edits are persisted under this suffix
// instead of the record key: the record then holds only pre-takeover edits,
// which the new owner may still adopt, while post-takeover edits never
// overwrite the owner's answers.
const DETACHED_SUFFIX = ":detached"

// Stored inside an answer's content, and removed again when it is read. Not a
// record entry of its own: an older version of this code would replay that as
// the answer to a question, while an unknown content field is ignored.
const EDIT_SEQ_FIELD = "editSeq"

// Fraction of retryIntervalMs the retry period is scattered over, so
// `random() === 0.5` reproduces the nominal interval exactly.
//
// Without it the whole cohort retries in lockstep: every client whose save
// failed does so because the server was overloaded, so a fixed period aims
// all of their retries at the same instant, every 10 s, for as long as the
// overload lasts. That is the thundering herd the exam-start queue
// (lib/exam-admission.ts) exists to prevent, rebuilt after the fact.
const RETRY_JITTER = 0.25

export function createAnswerBuffer<T = unknown>(
  options: AnswerBufferOptions
): AnswerBuffer<T> {
  const sessionKey = `${options.keyPrefix ?? ANSWER_BUFFER_KEY_PREFIX}:${options.sessionId}`
  // Resolved on each use: a tab can mint a new identity after the buffer is
  // created (lib/exam-tab.ts ensureExclusiveExamTabId), before any edit.
  const tabIdOf = (): string | undefined =>
    typeof options.tabId === "function" ? options.tabId() : options.tabId
  const keyOf = () => {
    const id = tabIdOf()
    return id ? `${sessionKey}:${id}` : sessionKey
  }
  const replacedKeyOf = () => `${keyOf()}${REPLACED_SUFFIX}`
  // Once replaced, this tab writes to a detached record: the base record
  // keeps exactly the pre-takeover edits for the new owner to adopt.
  let replaced = false
  let markerStored = false
  const writeKeyOf = () => (replaced ? `${keyOf()}${DETACHED_SUFFIX}` : keyOf())
  const debounceMs = options.debounceMs ?? 800
  const retryIntervalMs = options.retryIntervalMs ?? 10_000
  const maxRetries = options.maxRetries ?? 0
  const random = options.random ?? Math.random
  const attemptTimeoutMs = options.attemptTimeoutMs ?? retryIntervalMs * 3

  const record = new Map<string, T>()
  const editSeqs = new Map<string, number>()
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let hydrated = false
  let edited = false
  // Records of other tabs whose answers hydrate() took over. Removed only
  // once this tab's own record is written: until then they are the only
  // copies that survive a crash. Removed as soon as it is, because a leftover
  // would replay stale answers over newer ones on a later load.
  let adoptedKeys: string[] = []
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryRunning = false
  let failedCycles = 0

  function setEntry(questionId: string, content: T, editSeq?: number) {
    record.set(questionId, content)
    if (editSeq === undefined) editSeqs.delete(questionId)
    else editSeqs.set(questionId, editSeq)
  }

  function removeEntry(questionId: string): boolean {
    editSeqs.delete(questionId)
    return record.delete(questionId)
  }

  function serialize(): string {
    return JSON.stringify(
      Object.fromEntries(
        Array.from(record, ([questionId, content]) => {
          const editSeq = editSeqs.get(questionId)
          return [
            questionId,
            editSeq === undefined
              ? content
              : { ...content, [EDIT_SEQ_FIELD]: editSeq },
          ]
        })
      )
    )
  }

  function persistNow() {
    // Nothing loaded and nothing edited (the page failed to load, or is left
    // before it did): the stored answers are unknown here, not delivered.
    if (!hydrated && !edited) return
    try {
      // Someone removed this replaced tab's marker: the session is submitted
      // and its records were cleared. Don't leave new ones behind.
      if (
        replaced &&
        markerStored &&
        options.storage.getItem(replacedKeyOf()) === null
      )
        return
      const key = writeKeyOf()
      if (record.size === 0) options.storage.removeItem(key)
      else {
        // Never a detached record without its marker: storage may have been
        // full when markReplaced() tried to write it.
        if (replaced) {
          options.storage.setItem(replacedKeyOf(), "1")
          markerStored = true
        }
        options.storage.setItem(key, serialize())
      }
      // The detached record is no substitute: the new owner can't adopt it.
      if (replaced) return
      // A replaced tab's marker stays: that tab may still be open and write
      // its detached record later. Only its own reclaim lifts the marker.
      for (const adopted of adoptedKeys) options.storage.removeItem(adopted)
      adoptedKeys = []
    } catch {
      // Storage full/unavailable — autosave via network still applies.
    }
  }

  function readRecord(recordKey: string): Array<[string, T, number?]> {
    try {
      const raw = options.storage.getItem(recordKey)
      if (raw === null) return []
      const parsed: unknown = JSON.parse(raw)
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      )
        return Object.entries(parsed).map(([questionId, stored]) => {
          if (typeof stored?.[EDIT_SEQ_FIELD] !== "number")
            return [questionId, stored]
          const { [EDIT_SEQ_FIELD]: editSeq, ...content } = stored
          return [questionId, content, editSeq]
        })
    } catch {
      // Storage inaccessible (disabled, SecurityError in private browsing,
      // etc.) or a corrupt record — degrade to an empty buffer instead of
      // crashing the load.
    }
    return []
  }

  // Every stored key of this session, any tab's; needs key enumeration.
  function sessionKeys(): string[] {
    const { storage } = options
    const keys: string[] = []
    if (storage.key === undefined) return keys
    for (let i = 0; i < (storage.length ?? 0); i++) {
      const k = storage.key(i)
      if (k !== null && (k === sessionKey || k.startsWith(`${sessionKey}:`)))
        keys.push(k)
    }
    return keys
  }

  // Records of this session's other tabs that can be adopted: a tab that
  // crashed or was closed with unsaved edits, a record written before
  // records were scoped by tab, or a REPLACED tab's base record, which holds
  // exactly its pre-takeover edits. That tab's DETACHED record (its
  // post-takeover edits) is adoptable only once the replaced marker is gone —
  // i.e. after the tab reclaimed the session — because until then those edits
  // must not overwrite the owner's answers. This tab's own record is excluded.
  function orphanedKeys(): string[] {
    const { storage } = options
    const key = keyOf()
    if (!tabIdOf() || storage.key === undefined) return []
    const keys: string[] = []
    try {
      for (let i = 0; i < (storage.length ?? 0); i++) {
        const k = storage.key(i)
        if (
          k === null ||
          k === key ||
          (k !== sessionKey && !k.startsWith(`${sessionKey}:`)) ||
          k.endsWith(REPLACED_SUFFIX)
        )
          continue
        if (k.endsWith(DETACHED_SUFFIX)) {
          const base = k.slice(0, -DETACHED_SUFFIX.length)
          if (storage.getItem(`${base}${REPLACED_SUFFIX}`) !== null) continue
        }
        keys.push(k)
      }
    } catch {
      return []
    }
    return keys
  }

  function hydrate() {
    if (hydrated) return
    hydrated = true
    const orphans = orphanedKeys()
    // The latest edit of a question wins. Where a record does not tell, this
    // tab's own do, so they are read last; after a reclaim the detached one is
    // newer than the base.
    const ownDetached = `${keyOf()}${DETACHED_SUFFIX}`
    const sources = [
      ...orphans.filter((k) => k !== ownDetached),
      keyOf(),
      ...orphans.filter((k) => k === ownDetached),
    ]
    for (const source of sources)
      for (const [questionId, content, editSeq] of readRecord(source)) {
        // A record without an order predates the ordered ones.
        const known = editSeqs.get(questionId)
        if (known !== undefined && (editSeq === undefined || editSeq < known))
          continue
        setEntry(questionId, content, editSeq)
      }
    if (orphans.length === 0) return
    adoptedKeys = orphans
    persistNow()
  }

  function schedulePersist(questionId: string) {
    const existing = debounceTimers.get(questionId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      debounceTimers.delete(questionId)
      persistNow()
    }, debounceMs)
    debounceTimers.set(questionId, timer)
  }

  function discardIfMatch(questionId: string, content: T) {
    // A newer edit may have landed in the buffer while the save was in
    // flight — only clear it if it still holds what we just saved.
    if (record.get(questionId) === content) {
      removeEntry(questionId)
      persistNow()
    }
  }

  function stopRetryLoop() {
    retryRunning = false
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  // Runs every attempt concurrently instead of one at a time, so N buffered
  // answers take as long as the slowest single save/WS timeout rather than
  // the sum of all of them. discardIfMatch still guards each entry
  // individually by identity, so a slow/late attempt for one question can
  // never clobber a newer edit that landed for it (or any other question)
  // while the batch was in flight.
  async function runAttempts(
    snapshot: Array<[string, T]>,
    attempt: (questionId: string, content: T) => Promise<boolean>
  ): Promise<Array<[string, boolean]>> {
    return Promise.all(
      snapshot.map(
        async ([questionId, content]): Promise<[string, boolean]> => {
          let ok = false
          try {
            ok = await attempt(questionId, content)
          } catch {
            ok = false
          }
          if (ok) discardIfMatch(questionId, content)
          return [questionId, ok]
        }
      )
    )
  }

  async function runRetryCycle(
    attempt: (questionId: string, content: T) => Promise<boolean>
  ) {
    const snapshot = Array.from(record.entries())
    // The loop only reschedules once this cycle settles, so an attempt that
    // never settles (a fetch stuck on a half-open connection has no timeout
    // of its own) would end retries for the rest of the exam. Give up on it
    // instead; the request itself carries on in the background, exactly as
    // it did under the old setInterval loop.
    const bounded = (questionId: string, content: T) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      return Promise.race([
        attempt(questionId, content),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), attemptTimeoutMs)
        }),
      ]).finally(() => clearTimeout(timer))
    }
    const results = await runAttempts(snapshot, bounded)
    const allSucceeded = results.every(([, ok]) => ok)
    if (allSucceeded) {
      failedCycles = 0
    } else {
      failedCycles += 1
      if (maxRetries > 0 && failedCycles >= maxRetries) stopRetryLoop()
    }
  }

  return {
    enqueue(questionId: string, content: T, editSeq: number) {
      edited = true
      setEntry(questionId, content, editSeq)
      schedulePersist(questionId)
    },
    editSeqOf(questionId: string, content: T) {
      return record.get(questionId) === content
        ? editSeqs.get(questionId)
        : undefined
    },
    entries() {
      return Array.from(record.entries())
    },
    get(questionId: string) {
      return record.get(questionId)
    },
    discardIfMatch,
    discard(questionId: string) {
      if (removeEntry(questionId)) persistNow()
    },
    persistNow,
    clearAll() {
      record.clear()
      editSeqs.clear()
      persistNow()
      // After a confirmed submission no tab of this session ever replays
      // again, so remove EVERY record of the session — this tab's, other
      // tabs' pre-takeover records, detached post-takeover edits and their
      // markers — instead of leaving unsaved answers in localStorage.
      try {
        const { storage } = options
        if (storage.key !== undefined) {
          for (const k of sessionKeys()) storage.removeItem(k)
        } else {
          storage.removeItem(keyOf())
          storage.removeItem(replacedKeyOf())
        }
      } catch {
        // Nothing to clear.
      }
    },
    discardDetached() {
      if (replaced) return
      try {
        const keys = sessionKeys()
        // Records first: a marker must not go while its record may remain.
        for (const suffix of [DETACHED_SUFFIX, REPLACED_SUFFIX])
          for (const k of keys)
            if (k.endsWith(suffix)) options.storage.removeItem(k)
      } catch {
        // Storage unavailable — must not disturb the submission.
      }
    },
    replay(load, savedSeqs) {
      hydrate()
      let dropped = false
      for (const [questionId, editSeq] of editSeqs) {
        const saved = savedSeqs?.get(questionId)
        if (saved !== undefined && saved > editSeq)
          dropped = removeEntry(questionId) || dropped
      }
      if (dropped) persistNow()
      load(Array.from(record.entries()))
    },
    markReplaced() {
      replaced = true
      try {
        options.storage.setItem(replacedKeyOf(), "1")
        markerStored = true
      } catch {
        // The in-memory flag still detaches this tab's writes.
      }
    },
    clearReplaced() {
      replaced = false
      markerStored = false
      try {
        options.storage.removeItem(replacedKeyOf())
      } catch {
        // Nothing to clear.
      }
    },
    startRetryLoop(
      attempt: (questionId: string, content: T) => Promise<boolean>
    ) {
      if (retryRunning) return stopRetryLoop
      retryRunning = true
      failedCycles = 0
      // Self-rescheduling rather than setInterval: the next attempt is timed
      // from the end of the previous one, so a slow or failing server spaces
      // retries out instead of stacking them, and each period picks a fresh
      // jitter (see RETRY_JITTER).
      const schedule = () => {
        const spread = retryIntervalMs * RETRY_JITTER
        retryTimer = setTimeout(
          async () => {
            await runRetryCycle(attempt)
            if (retryRunning) schedule()
          },
          retryIntervalMs - spread + random() * 2 * spread
        )
      }
      schedule()
      return stopRetryLoop
    },
    stopRetryLoop,
    async flush(attempt: (questionId: string, content: T) => Promise<boolean>) {
      const snapshot = Array.from(record.entries())
      return runAttempts(snapshot, attempt)
    },
    destroy() {
      stopRetryLoop()
      for (const timer of debounceTimers.values()) clearTimeout(timer)
      debounceTimers.clear()
    },
  }
}

/** Keep pending answers in memory even if browser persistence is denied. */
export function createLocalAnswerBuffer<T = unknown>(
  sessionId: string,
  // Lazy: the tab identity is browser-only module state, must not be minted
  // during a server render, and can change once before the first edit.
  tabId?: () => string
): AnswerBuffer<T> {
  const storage = getLocalStorage() ?? {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  }
  return createAnswerBuffer<T>({ sessionId, storage, tabId })
}

/** Removes every local record of a submitted session, whichever tab wrote it. */
export function clearSessionAnswers(sessionId: string): void {
  createLocalAnswerBuffer(sessionId).clearAll()
}
