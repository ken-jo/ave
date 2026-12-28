/**
 * The derived retrieval index over `memories/*.md`: SQLite FTS5 (BM25) over normalized terms, plus optional float32
 * note vectors for hybrid ranking. The note files stay the source of truth. The index is reconciled against the
 * directory listing (names, sizes and mtimes, no file opens) before every query, updated directly when Ave itself writes
 * or deletes a note, and rebuilt from the files when it is missing, corrupt, or built by another normalizer or schema.
 *
 * Visibility is not decided here: the caller passes the same predicate it applies to notes read from disk, and re-checks
 * every selected note after reading it.
 */
import { errorMessage } from "../../shared/error-message.js";
import { budgetTokens, estimateTokens } from "../../shared/token-estimate.js";
import { createRequire } from "node:module";
import { chmodSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { createLogger } from "../../lib/logger.js";
import { isMissingPathError, PRIVATE_FILE_MODE } from "../../lib/atomic-file.js";
import type { TextNormalizer } from "./text-normalizer.js";
import { memoryConcepts } from "./memory-concepts.js";
import { TOPIC_TERMS } from "./topic-terms.js";
import { balanceBilingualMatches } from "./bilingual-ranking.js";
import { isTroubleshootingRequest, shouldSkipAutomaticMemory } from "./memory-intent.js";
import { embeddingQueryText, vectorOnlyFloor } from "./long-memory-query.js";
import {
  cosineSimilarity,
  decodeVector,
  encodeVector,
  reciprocalRankFusion,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingPurpose,
  type MemoryEmbeddingsOption,
} from "./embedding-provider.js";

const log = createLogger("memory-index");

const SCHEMA_VERSION = 1;
/** Title terms weigh more than body terms, as the title is the note's own summary. */
const TITLE_WEIGHT = 3;
const BODY_WEIGHT = 1;
/** A lexical hit scoring under this share of the best hit is dropped as noise from common words. */
const MIN_RELATIVE_SCORE = 0.3;
const MAX_QUERY_TERMS = 64;
/** How many nearest notes the vector ranking contributes to the fusion; the selection itself holds at most 6. */
const SEMANTIC_TOP_K = 6;
/** The previous turns the query carries besides the current message (the owner's 3-turn query). */
const MEMORY_QUERY_PREVIOUS_TURNS = 2;
const MAX_EMBEDDING_TEXT_CHARS = 2_000;
const QUERY_VECTOR_CACHE_SIZE = 8;
/**
 * The longest a turn waits for its query vector. The app embeds in a fresh inference child per request (start, verified
 * model delivery, model load), so a slow or stuck child must not hold the turn: past this the request is aborted and the
 * turn ranks by BM25 alone.
 */
export const QUERY_EMBEDDING_DEADLINE_MS = 3_000;
/** Notes embedded per inference request during the background backfill. */
const BACKFILL_BATCH = 32;

let sqliteCtor: typeof BetterSqlite3 | null = null;
function loadSqlite(): typeof BetterSqlite3 {
  sqliteCtor ??= createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
  return sqliteCtor;
}

/** What the index keeps per note to decide visibility and order without opening the file. */
export interface IndexedNoteMeta {
  filename: string;
  topics?: { title: string[]; body: string[]; korean: boolean };
  id?: string;
  projectRoot?: string;
  projectName?: string;
  derived: boolean;
  pinned: boolean;
  expiresAt?: string;
  updatedAt: string;
}

export interface IndexedNote extends IndexedNoteMeta {
  title: string;
  body: string;
}

export interface MemoryRetrievalQuery {
  query: string;
  /** Earlier turns, oldest first; only the last `MEMORY_QUERY_PREVIOUS_TURNS` are used. */
  previousTurns?: readonly string[];
}

export interface RankOptions {
  visible: (meta: IndexedNoteMeta) => boolean;
  includeUnmatchedPinned: boolean;
  /** Drop lexical hits far below the best one: right for injection, where every note costs tokens, not for search. */
  pruneWeakMatches: boolean;
  /**
   * Also return notes whose folded title or text contains one of `terms` or the whole `phrase` as a substring, after the
   * ranked hits: part of a word, a suffix, or a 2-syllable Korean fragment that no whole-word or prefix match reaches.
   * Strings are compared after NFKC and lowercasing. For explicit search, so nothing a substring search found goes missing.
   */
  substring?: { terms: readonly string[]; phrase: string };
}

export class MemoryIndexUnavailableError extends Error {
  constructor(readonly reason: string, options?: { cause?: unknown }) {
    super(`memory index unavailable: ${reason}`, options);
    this.name = "MemoryIndexUnavailableError";
  }
}

interface MemoryRetrievalIndexOptions {
  dbPath: string;
  memoryDir: string;
  normalizer: TextNormalizer;
  /** Create the index directory through the Ave home authority (a refused home must not be created here). */
  ensureDir: (dir: string) => void;
  /** Which directory entries are notes (`.md`, not the MEMORY.md index). */
  isNoteFilename: (filename: string) => boolean;
  /** Read and parse one note file; `null` when it is missing or not a valid note. */
  readNote: (filename: string) => IndexedNote | null;
  /**
   * A cheap signature of everything besides a note's own bytes that decides whether `readNote` admits it (the provenance
   * manifest). When it changes, the next query re-reads every note instead of trusting size and mtime.
   */
  admissionSignature: () => string;
  embeddings?: MemoryEmbeddingsOption;
}

interface NoteRow {
  rowid: number;
  filename: string;
  size: number;
  mtimeMs: number;
}

function isCorruption(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT"));
}

// Remove question filler before stemming ("where" also indexes "wher").
// Keep uppercase abbreviations such as CAN and WHO intact.
const FUNCTION_WORDS = new Set(
  "am an are be been being can could did do does had has have how is it its should that the these this those to was were what when where which who why will would".split(" "),
);

function withoutQuestionFiller(text: string): string {
  return text.replace(/[\p{L}\p{N}\p{M}_]+/gu, (word) =>
    FUNCTION_WORDS.has(word.toLowerCase()) && word !== word.toUpperCase() ? " " : word);
}

// A troubleshooting request may have many incidental matches in note bodies.
// Look for the heading, the opening subject in the body, or equivalent
// concepts across scripts. Later words often describe generic symptoms.
function hasTroubleshootingEvidence(
  db: BetterSqlite3.Database,
  query: string,
  terms: readonly string[],
  ranked: readonly string[],
  metas: ReadonlyMap<string, IndexedNoteMeta>,
): boolean {
  const topics = memoryConcepts(query);
  if (topics.length && ranked.some(key => {
    const note = metas.get(key)?.topics;
    return note && topics.every(topic => note.title.includes(topic) || note.body.includes(topic));
  })) return true;
  const match = ftsQuery(terms);
  if (!match) return false;
  const subject = ftsQuery(terms.slice(0, 2));
  return !!db.prepare(`SELECT 1 FROM notes_fts f JOIN notes n ON n.rowid = f.rowid
    WHERE notes_fts MATCH ? AND n.filename IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get(`title_terms : (${match}) OR body_terms : (${subject})`, JSON.stringify(ranked));
}

/** Reconsider only a weak, ambiguous page. A translated subject can
 * replace a speculative tail, never the first result or a pinned note. */
function refinePage(
  db: BetterSqlite3.Database, metas: ReadonlyMap<string, IndexedNoteMeta>, normalizer: TextNormalizer,
  query: string, selection: string[], translations: string[], weakAgreement: boolean, literalCount: number,
): string[] {
  const first = selection[0];
  if (!first || query.length > 512 || (!weakAgreement && (selection.length < 3 || !translations.length))) return selection;
  if (selection.some(key => metas.get(key)?.pinned)) return selection;
  const requested = memoryConcepts(query);
  const covers = (key: string, topic: string) => {
    const topics = metas.get(key)?.topics;
    return topics?.title.includes(topic) || topics?.body.includes(topic);
  };
  // A weak hit for a destination or event doesn't identify the object
  // requested by "which <noun>". Only use unambiguous, known subjects.
  if (weakAgreement && requested.length > 1) {
    const noun = /^which\s+([a-z]+)\b/i.exec(query)?.[1];
    const subject = noun && memoryConcepts(noun)[0];
    if (subject && requested.includes(subject) && !selection.some(key => covers(key, subject))) return [];
  }
  if (requested.some(topic => selection.some(key => covers(key, topic)))) return selection;
  // The lexical and vector rankings can agree on a lone body word
  // (e.g. a day of the week) without matching the requested subject.
  if (weakAgreement) {
    // A rare literal can be the entire subject, even under a generic heading.
    if (!requested.length && literalCount <= SEMANTIC_TOP_K) return selection;
    const words = new Set(normalizer.terms(withoutQuestionFiller(query).replace(/\b(?:you|my|our|and|but|for|from|with|over|in|of|on|at|up|out|we|to|by)\b/gi, " ")));
    if (words.size < 2) return selection;
    const rows = db.prepare(`SELECT title_terms, body_terms FROM notes_fts WHERE rowid IN
      (SELECT rowid FROM notes WHERE filename IN (SELECT value FROM json_each(?)))
      AND length(CAST(body_terms AS BLOB)) <= 4096`).all(JSON.stringify(selection)) as Array<{ title_terms: string; body_terms: string }>;
    if (rows.length === selection.length && !rows.some(row => row.title_terms.split(" ").some(w => words.has(w))
      || new Set(row.body_terms.split(" ").filter(w => words.has(w))).size > 1)) return [];
    return selection;
  }
  const candidate = requested.length && translations.find(key => requested.every(topic => covers(key, topic)));
  if (!candidate || metas.get(candidate)?.pinned) return selection;
  // Only compare short, complete sections. Bound reads from the derived
  // index and require savings under both token measures before swapping.
  const rows = db.prepare(`SELECT n.filename, f.title, f.body FROM notes n JOIN notes_fts f ON f.rowid = n.rowid
    WHERE n.filename IN (SELECT value FROM json_each(?)) AND length(CAST(f.title || f.body AS BLOB)) <= 512`)
    .all(JSON.stringify([...selection, candidate])) as Array<{ filename: string; title: string; body: string }>;
  if (rows.length !== selection.length + 1) return selection;
  const sections = new Map(rows.map(row => [row.filename, `### ${row.title}\n${row.body}`]));
  const context = (keys: string[]) => keys.map(key => sections.get(key)).join("\n\n---\n\n");
  const replacement = [first, candidate];
  const before = context(selection);
  const after = context(replacement);
  return budgetTokens(after) < budgetTokens(before) && estimateTokens(after) < estimateTokens(before) ? replacement : selection;
}

function ftsQuery(terms: readonly string[]): string | undefined {
  const unique = [...new Set(terms)].slice(0, MAX_QUERY_TERMS);
  // Each term is one quoted FTS string, so quotes, `*`, `:` and operator words in user text stay literal.
  return unique.length === 0 ? undefined : unique.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

function retrievalText(input: MemoryRetrievalQuery): { current: string; context: string } {
  const previous = (input.previousTurns ?? []).slice(-MEMORY_QUERY_PREVIOUS_TURNS);
  return { current: input.query, context: [...previous, input.query].join("\n") };
}

/** Resolve a specific topic across languages. Never expand a broad or ambiguous match. */
function focusOnSubject(query: string, ranked: string[], metas: ReadonlyMap<string, IndexedNoteMeta>, hasContext: boolean, hasCurrentHit: boolean): string[] {
  const topics = new Set(memoryConcepts(query));
  if (topics.size === 0) return ranked;
  const korean = /[가-힣]/u.test(query);
  const general = !hasContext && [...topics].some((topic) => Object.hasOwn(TOPIC_TERMS, topic));
  const candidates = new Set<string>();
  let best: { score: number; overlap: number; local: boolean; heading: boolean; repeated: boolean } | undefined;
  for (const meta of metas.values()) {
    if (!meta.topics) continue;
    const { title, body } = meta.topics;
    let overlap = 0;
    let heading = false;
    for (const topic of topics) {
      if (title.includes(topic)) heading = true;
      else if (!body.includes(topic)) continue;
      overlap++;
    }
    if (overlap * 2 < topics.size) continue;
    // Break ties on broad everyday topics by script, title, then independent
    // confirmation in the body. None can outweigh another shared concept.
    const local = general && meta.topics.korean === korean;
    const repeated = general && heading && title.some((topic) => topics.has(topic) && body.includes(topic));
    const score = overlap * 8 + Number(local) * 4 + Number(heading) * 2 + Number(repeated);
    if (best && score < best.score) continue;
    if (!best || score > best.score) {
      candidates.clear();
      best = { score, overlap, local, heading, repeated };
    }
    candidates.add(meta.filename);
  }
  if (!best) return ranked;
  if (general) {
    if (candidates.size > 3) return ranked;
    // Do not add speculative neighbors when the leading literal already
    // covers the subject, even if another note repeats it in the body.
    const leader = ranked[0];
    if (leader && candidates.has(leader)) return ranked;
    const first = leader && metas.get(leader)?.topics;
    if (first && [...topics].every((t) => first.title.includes(t) || first.body.includes(t))
      && !ranked.some((key) => candidates.has(key))) return ranked.slice(0, 1);
    if (ranked.length && best.overlap === 1 && !best.repeated) {
      if (!best.heading && !best.local) return ranked;
      if (ranked.some((key) => candidates.has(key))) return ranked;
    }
    // A translated subject can lack literal evidence in the query's script.
    // Only suppress a group of ambiguous suggestions in the same script.
    if (ranked.length && best.local && !best.repeated && candidates.size > 1) return ranked.slice(0, 1);
    if (best.local && best.repeated && best.overlap > 1 && candidates.size === 1) return [...candidates];
    const literal = ranked.slice(0, !best.local && best.overlap > 1 ? 2 : 1);
    return [...new Set([...literal, ...[...candidates].sort()])];
  }
  if (candidates.size > 2) {
    if (hasContext || ranked.some((key) => candidates.has(key))) return ranked;
    // Language can break a broad tie. Do not discard the only translation
    // when there are just two candidates.
    for (const key of candidates) if (metas.get(key)?.topics?.korean !== korean) candidates.delete(key);
    if (!candidates.size || candidates.size > 2) return ranked;
  }
  // Prefer literal matches on the same subject. Keep the leading literal result
  // even when its wording is outside the vocabulary.
  const focused = ranked.filter((key) => candidates.has(key));
  if (hasContext && hasCurrentHit && !focused.length) return ranked;
  const preferred = (key: string) => Number(metas.get(key)?.topics?.korean === korean);
  const subjects = [...candidates].sort((a, b) => preferred(b) - preferred(a) || a.localeCompare(b));
  if (hasContext && !hasCurrentHit && !focused.length) return subjects;
  return [...new Set([...focused, ...ranked.slice(0, 1), ...subjects])];
}

function unmatchedPins(metas: ReadonlyMap<string, IndexedNoteMeta>, matched: readonly string[]) {
  const seen = new Set(matched);
  return [...metas.values()]
    .filter((meta) => meta.pinned && !seen.has(meta.filename))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.filename.localeCompare(right.filename))
    .map((meta) => meta.filename);
}

// A standalone question can name a saved fact verbatim. Require the entire
// subject to match a multi-word title. An incidental keyword is insufficient.
function namedFacts(db: BetterSqlite3.Database, current: string, metas: ReadonlyMap<string, IndexedNoteMeta>, normalizer: MemoryRetrievalIndexOptions["normalizer"]) {
  const words = withoutQuestionFiller(current).toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu);
  if (!words || words.length < 2) return [];
  const subject = words.join(" ");
  const match = ftsQuery(normalizer.terms(subject));
  if (!match) return [];
  const rows = db.prepare(`SELECT n.filename, f.title FROM notes_fts f JOIN notes n ON n.rowid = f.rowid
    WHERE title_terms MATCH ? ORDER BY n.filename`).all(match) as { filename: string; title: string }[];
  return rows.filter(({ filename, title }) => metas.has(filename) && title.trim().toLowerCase() === subject)
    .map(({ filename }) => filename);
}

export class MemoryRetrievalIndex {
  private readonly options: MemoryRetrievalIndexOptions;
  private provider: Promise<MemoryEmbeddingProvider> | undefined;
  /** The provider the cached query vectors came from; its floor applies to them. */
  private queryProvider: MemoryEmbeddingProvider | undefined;
  private embeddings: MemoryEmbeddingsOption | undefined;
  private backfill: Promise<void> | undefined;
  private backfillController: AbortController | undefined;
  private backfillFailure: string | undefined;
  private readonly queryVectors = new Map<string, Float32Array>();
  /**
   * The admission signature the index was last fully checked against; `undefined` until the first full pass. Whether a note
   * is held out depends on the provenance manifest as well as on the note's bytes, and the manifest can change while the note
   * does not (a replaced or deleted manifest at boot, an approval or removal in the trust review, the one-shot re-admission),
   * so a changed signature makes the next query re-read every note.
   */
  private checkedSignature: string | undefined;

  constructor(options: MemoryRetrievalIndexOptions) {
    this.options = options;
    this.embeddings = options.embeddings;
  }

  /**
   * Note filenames for the query, best first, among notes `visible` accepts: BM25 over the current message, BM25 over
   * the 3-turn query when earlier turns exist, and cosine over note vectors when embeddings are on and the query vector
   * was prepared, fused by reciprocal rank. Unmatched pinned notes follow when asked for.
   */
  rank(input: MemoryRetrievalQuery, options: RankOptions): string[] {
    // A new profile has nothing to rank or purge. Do not load SQLite or
    // create a database on its first turn. Never cache an empty listing.
    if (this.checkedSignature === undefined) {
      try {
        if (!statSync(this.options.dbPath, { throwIfNoEntry: false })
          && !readdirSync(this.options.memoryDir).some(this.options.isNoteFilename)) return [];
      } catch (error) {
        if (isMissingPathError(error)) return [];
        throw this.unavailable(error);
      }
    }
    return this.withDb((db) => {
      const names = this.reconcile(db);
      const metas = this.visibleMetas(db, options.visible);
      const { current, context } = retrievalText(input);
      if (options.pruneWeakMatches && shouldSkipAutomaticMemory(current)) {
        const exact = namedFacts(db, current, metas, this.options.normalizer);
        return options.includeUnmatchedPinned ? [...exact, ...unmatchedPins(metas, exact)] : exact;
      }
      const vectorText = this.queryProvider?.languageMargin === undefined ? context : embeddingQueryText(current, context, MAX_EMBEDDING_TEXT_CHARS);
      const queryVector = this.embeddings?.isEnabled() ? this.queryVectors.get(vectorText) : undefined;
      // A cached local query shares this fresh directory and admission check with
      // backfill. Check the whole index, including notes outside the current scope.
      if (queryVector && this.queryProvider?.languageMargin !== undefined && !this.backfill) {
        this.syncEmbedder(db, this.queryProvider);
        if (db.prepare(`SELECT 1 FROM notes n LEFT JOIN note_vectors v ON v.filename = n.filename
          WHERE n.indexed = 1 AND v.filename IS NULL LIMIT 1`).get()) void this.startBackfill();
      }
      // Leave explicit search untouched. For very long standalone inputs,
      // function words can otherwise occupy the entire lexical window.
      const terms = (text: string) => this.options.normalizer.terms(
        options.pruneWeakMatches && !queryVector ? withoutQuestionFiller(text) : text,
      );
      const troubleshooting = options.pruneWeakMatches && current === context && isTroubleshootingRequest(current);
      let currentTerms = troubleshooting
        ? this.options.normalizer.terms(withoutQuestionFiller(current).replace(/\b(?:you|my|our|and|but|for|from|with|over|in|of|on|at|up|out|try|check|first|explain|fix|debug|troubleshoot|won|isn|doesn|can)\b/gi, " "))
        : terms(current);
      const longStandalone = options.pruneWeakMatches && !!queryVector && this.queryProvider?.languageMargin !== undefined
        && current === context && currentTerms.length > MAX_QUERY_TERMS;
      if (longStandalone) currentTerms = this.options.normalizer.terms(withoutQuestionFiller(current));
      const rankings: Array<{ keys: string[] }> = [];
      const currentHits = this.lexical(db, currentTerms, metas, options.pruneWeakMatches, !queryVector && context === current);
      if (currentTerms.length > 0) rankings.push({ keys: currentHits });
      if (context !== current) {
        const contextTerms = terms(context);
        if (contextTerms.length > 0) rankings.push({ keys: this.lexical(db, contextTerms, metas, options.pruneWeakMatches) });
      }
      let fused: string[];
      if (queryVector && this.queryProvider && rankings.length > 0) {
        const { minSimilarity, maxSimilarityGap, languageMargin } = this.queryProvider;
        const scores = this.semantic(db, queryVector, metas, names.length);
        const vectors = scores.slice(0, SEMANTIC_TOP_K).filter((hit) => hit.score >= minSimilarity);
        fused = reciprocalRankFusion([...rankings, { keys: vectors.map((hit) => hit.filename) }]);
        if (options.pruneWeakMatches && maxSimilarityGap !== undefined && vectors[0]) {
          // Fuse first. A weak vector can still corroborate a literal match.
          const floor = vectorOnlyFloor(vectors[0].score, minSimilarity, maxSimilarityGap, context !== vectorText);
          const weak = new Set(vectors.filter((hit) => hit.score < floor).map((hit) => hit.filename));
          fused = fused.filter((key) => !weak.has(key) || rankings.some(({ keys }) => keys.includes(key)));
        }
        if (options.pruneWeakMatches && languageMargin !== undefined && scores.length === metas.size) {
          const best = vectors[0];
          if (longStandalone && !currentHits.length && (!best || best.score < minSimilarity + languageMargin / 2)) {
            fused = [];
          } else if (context !== vectorText && best && currentHits[0] === best.filename) {
            // Old turns can dominate the literal tail. If both independent
            // rankings agree on the new question, keep that match and pins.
            fused = [best.filename];
          } else if (current === context && context === vectorText) {
            const weakAgreement = currentHits[0] === scores[0]?.filename && (!best || best.score < minSimilarity + languageMargin / 2);
            fused = balanceBilingualMatches(fused, currentHits, scores, (key) => metas.get(key)?.topics?.korean === true,
              minSimilarity, languageMargin, current, troubleshooting ? undefined : (keys, translations) =>
                refinePage(db, metas, this.options.normalizer, current, keys, translations, weakAgreement, currentHits.length));
          }
        }
      } else {
        fused = rankings.length === 1 ? rankings[0]?.keys ?? [] : reciprocalRankFusion(rankings);
        if (options.pruneWeakMatches && currentTerms.length <= MAX_QUERY_TERMS) {
          fused = focusOnSubject(current, fused, metas, context !== current, currentHits.length > 0);
        }
      }
      if (troubleshooting && fused.length && !hasTroubleshootingEvidence(db, current, currentTerms, fused, metas)) fused = [];
      const matched = options.substring ? [...fused, ...this.substringMatches(db, options.substring, metas, new Set(fused), names.length)] : fused;
      if (!options.includeUnmatchedPinned) return matched;
      return [...matched, ...unmatchedPins(metas, matched)];
    });
  }

  /**
   * Re-read one note after Ave wrote, updated, restored or deleted it. Writers outside Ave are picked up by the next
   * query's reconcile; this keeps Ave's own writes exact even when size and mtime did not change.
   */
  noteChanged(filename: string): void {
    this.withDb((db) => {
      const row = db.prepare("SELECT rowid FROM notes WHERE filename = ?").get(filename) as Pick<NoteRow, "rowid"> | undefined;
      const stat = this.statNote(filename);
      if (!stat) {
        if (row) this.removeRow(db, row.rowid, filename);
        return;
      }
      this.indexFile(db, filename, stat, row?.rowid);
    });
  }

  /** Re-read every note at the next query, for a provenance change that left the note files as they were. */
  recheckAllNotes(): void {
    this.checkedSignature = undefined;
  }

  /** Attach, replace or remove the embeddings source; a different source drops the loaded provider. */
  setEmbeddings(embeddings: MemoryEmbeddingsOption | undefined): void {
    if (embeddings === this.embeddings) return;
    this.resetProvider();
    this.embeddings = embeddings;
  }

  /**
   * With embeddings on, start embedding the notes that have no current vector, in the background and one at a time per
   * process; a turn never waits for it. Without embeddings, or with them switched off, nothing is loaded.
   */
  startBackfill(): Promise<void> {
    if (!this.embeddings?.isEnabled()) return Promise.resolve();
    if (this.backfill) return this.backfill;
    const controller = new AbortController();
    this.backfillController = controller;
    this.backfill = this.runBackfill(controller.signal).then(() => {
      this.backfillFailure = undefined;
    }, (error: unknown) => {
      if (controller.signal.aborted) {
        log.debug("memory note embedding stopped by request");
        return;
      }
      // The same failure on every turn (no model, no inference route) is logged once, until it changes or clears.
      const reason = errorMessage(error);
      if (reason === this.backfillFailure) log.debug({ err: error }, "memory note embedding stopped again");
      else log.warn({ err: error }, "memory note embedding stopped; notes without a vector rank lexically until the next attempt");
      this.backfillFailure = reason;
    }).finally(() => {
      if (this.backfillController === controller) {
        this.backfill = undefined;
        this.backfillController = undefined;
      }
    });
    return this.backfill;
  }

  /** Abort the backfill and let the embeddings source release what it holds; the next use starts again. */
  stopEmbeddings(): void {
    this.resetProvider();
    this.embeddings?.release?.();
  }

  /** Detach pending work before another source or a re-enabled provider starts. */
  private resetProvider(): void {
    this.backfillController?.abort(new Error("memory note embedding stopped"));
    this.backfillController = undefined;
    this.backfill = undefined;
    this.provider = undefined;
    this.queryProvider = undefined;
    this.queryVectors.clear();
  }

  /**
   * With embeddings on, embed the query (the 3-turn text) so that `rank` for the same query adds a cosine ranking, and
   * start the note backfill without waiting for it. With embeddings off this returns at once and never loads the provider.
   */
  async prepareQuery(input: MemoryRetrievalQuery, signal?: AbortSignal): Promise<void> {
    if (!this.embeddings?.isEnabled()) return;
    const loading = this.loadProvider();
    const provider = await loading;
    if (this.provider !== loading || !this.embeddings?.isEnabled()) return;
    const { current, context } = retrievalText(input);
    const key = provider.languageMargin === undefined ? context : embeddingQueryText(current, context, MAX_EMBEDDING_TEXT_CHARS);
    // Only the deterministic local provider opts into script-relative ranking.
    // Reuse its vector, never its results. Each rank still checks scope, files and provenance.
    if (!signal?.aborted && provider.languageMargin !== undefined && this.queryProvider === provider && this.queryVectors.has(key)) return;
    void this.startBackfill();
    const deadline = new AbortController();
    const abort = () => deadline.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => deadline.abort(new Error(`memory query embedding took longer than ${QUERY_EMBEDDING_DEADLINE_MS} ms`)), QUERY_EMBEDDING_DEADLINE_MS);
    let queryVector: Float32Array | undefined;
    try {
      // Raced against the deadline as well as passed to it, so a provider that ignores the signal cannot hold the turn.
      [queryVector] = await Promise.race([
        this.embedChecked(provider, [key.slice(0, MAX_EMBEDDING_TEXT_CHARS)], deadline.signal, "query"),
        new Promise<never>((_, reject) => {
          const fail = () => reject(deadline.signal.reason);
          if (deadline.signal.aborted) fail();
          else deadline.signal.addEventListener("abort", fail, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    // A late response from a replaced provider cannot be mixed with the new note vectors.
    if (this.provider !== loading || !this.embeddings?.isEnabled()) return;
    if (!queryVector) throw new Error("memory embedder returned no query vector");
    if (this.queryProvider !== provider) this.queryVectors.clear();
    this.queryProvider = provider;
    this.queryVectors.delete(key);
    this.queryVectors.set(key, queryVector);
    while (this.queryVectors.size > QUERY_VECTOR_CACHE_SIZE) {
      const oldest = this.queryVectors.keys().next().value;
      if (oldest === undefined) break;
      this.queryVectors.delete(oldest);
    }
  }

  private async runBackfill(signal: AbortSignal): Promise<void> {
    const provider = await this.loadProvider();
    let after = "";
    let listed: Set<string> | undefined;
    for (;;) {
      signal.throwIfAborted();
      if (!this.embeddings?.isEnabled()) return;
      const pending = this.withDb((db) => {
        this.syncEmbedder(db, provider);
        const select = db.prepare(`SELECT n.filename, n.size, n.mtimeMs, f.title, f.body FROM notes n JOIN notes_fts f ON f.rowid = n.rowid
          LEFT JOIN note_vectors v ON v.filename = n.filename WHERE n.filename > ? AND n.indexed = 1 AND v.filename IS NULL
          ORDER BY n.filename LIMIT ?`);
        const batch = (cursor: string) => select.all(cursor, BACKFILL_BATCH) as Array<{
          filename: string; size: number; mtimeMs: number; title: string; body: string;
        }>;
        // Between batches only the next inputs need fresh stats. A changed
        // manifest or file forces full reconciliation. Always finish with
        // a complete pass to pick up edits or additions behind the cursor.
        const known = listed;
        if (known && this.checkedSignature === this.options.admissionSignature()) {
          const next = batch(after);
          if (next.length && next.every((row) => {
            const stat = known.has(row.filename) && this.statNote(row.filename);
            return stat && stat.size === row.size && stat.mtimeMs === row.mtimeMs;
          })) return next;
        }
        listed = new Set(this.reconcile(db));
        return batch("");
      });
      if (pending.length === 0) return;
      after = pending.at(-1)?.filename ?? "";
      const vectors = await this.embedChecked(provider, pending.map((note) => `${note.title}\n${note.body}`.slice(0, MAX_EMBEDDING_TEXT_CHARS)), signal, "backfill");
      signal.throwIfAborted();
      this.withDb((db) => {
        this.syncEmbedder(db, provider);
        const insert = db.prepare("INSERT OR REPLACE INTO note_vectors (filename, vector) VALUES (?, ?)");
        // Only a note still indexed with the text that was embedded keeps the vector; a note changed meanwhile is re-embedded.
        const current = db.prepare("SELECT 1 FROM notes n JOIN notes_fts f ON f.rowid = n.rowid WHERE n.filename = ? AND n.indexed = 1 AND f.title = ? AND f.body = ?");
        db.transaction(() => {
          pending.forEach((note, index) => {
            const vector = vectors[index];
            if (vector && current.get(note.filename, note.title, note.body)) insert.run(note.filename, encodeVector(vector));
          });
        })();
      });
    }
  }

  private async embedChecked(provider: MemoryEmbeddingProvider, texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<Float32Array[]> {
    const vectors = await provider.embed(texts, signal, purpose);
    if (vectors.length !== texts.length) throw new Error(`memory embedder returned ${vectors.length} vectors for ${texts.length} texts`);
    for (const vector of vectors) {
      if (vector.length !== provider.dimensions) throw new Error(`memory embedder returned ${vector.length} dimensions, expected ${provider.dimensions}`);
    }
    return vectors;
  }

  private loadProvider(): Promise<MemoryEmbeddingProvider> {
    const embeddings = this.embeddings;
    if (!embeddings?.isEnabled()) throw new Error("memory embeddings are off");
    if (this.provider) return this.provider;
    const loading = embeddings.load().catch((error: unknown) => {
      if (this.provider === loading) this.provider = undefined;
      throw error;
    });
    this.provider ??= loading;
    return this.provider;
  }

  private lexical(db: BetterSqlite3.Database, terms: readonly string[], metas: ReadonlyMap<string, IndexedNoteMeta>, prune: boolean, focus = false): string[] {
    const match = ftsQuery(terms);
    if (match === undefined) return [];
    const hits = (db.prepare(`SELECT n.rowid AS rowid, n.filename AS filename, ${prune && focus ? "title_terms" : "NULL"} AS titleTerms, -bm25(notes_fts, 0, 0, ${TITLE_WEIGHT}, ${BODY_WEIGHT}) AS score
      FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid WHERE notes_fts MATCH ?`).all(match) as Array<{ rowid: number; filename: string; titleTerms: string | null; score: number }>)
      .flatMap((hit) => {
        const meta = metas.get(hit.filename);
        return meta ? [{ ...hit, meta }] : [];
      });
    const sorted = hits
      .sort((left, right) =>
        right.score - left.score
        || Number(right.meta.pinned) - Number(left.meta.pinned)
        || right.meta.updatedAt.localeCompare(left.meta.updatedAt)
        || left.filename.localeCompare(right.filename));
    const best = sorted[0];
    if (!best) return [];
    // A weaker heading matching just a subset of the winning heading's
    // query words adds noise. Preserve ties and headings with distinct evidence.
    const requested = new Set(best.titleTerms ? [...new Set(terms)].slice(0, MAX_QUERY_TERMS) : []);
    const shared = new Set(best.titleTerms?.split(" ").filter((term) => requested.has(term)));
    const korean = terms.some((term) => /[가-힣]/u.test(term));
    // With no title evidence, a single shared English body term is weak evidence.
    // Korean particles can leave just one matching word in a relevant note.
    // Preserve ties, pins and any stronger match. Check only bounded rows.
    if (requested.size >= 2 && terms.length <= MAX_QUERY_TERMS && terms.every((word) => /^[a-z]+$/i.test(word))
      && sorted.length > 1 && sorted.length <= MAX_QUERY_TERMS
      && !sorted.some((hit) => hit.titleTerms?.split(" ").some((term) => requested.has(term)))) {
      const bodies = db.prepare(`SELECT body_terms AS words FROM notes_fts
        WHERE rowid IN (SELECT value FROM json_each(?)) AND length(CAST(body_terms AS BLOB)) <= 4096`)
        .all(JSON.stringify(sorted.map((hit) => hit.rowid))) as Array<{ words: string }>;
      const evidence = new Set<string>();
      for (const { words } of bodies) {
        for (const word of words.split(" ")) if (requested.has(word)) evidence.add(word);
        if (evidence.size > 1) break;
      }
      if (bodies.length === sorted.length && evidence.size === 1) {
        return sorted.filter((hit) => hit.score === best.score || hit.meta.pinned).map((hit) => hit.filename);
      }
    }
    return sorted
      .filter((hit) => hit.score > 0 && (!prune || hit.score >= best.score * MIN_RELATIVE_SCORE))
      .filter((hit) => {
        if (shared.size < 2 || hit.score >= best.score) return true;
        // Shared names and acronyms may be the only literal bridge to a
        // translation. Compare coverage only within the query's script.
        if (hit.meta.topics?.korean !== korean || best.meta.topics?.korean !== korean) return true;
        const words = new Set(hit.titleTerms?.split(" ").filter((term) => requested.has(term)));
        return !words.size || words.size >= shared.size || [...words].some((word) => !shared.has(word));
      })
      .map((hit) => hit.filename);
  }

  /** Notes not already ranked whose stored text contains a term or the phrase; title hits weigh more, as in plain search. */
  private substringMatches(
    db: BetterSqlite3.Database,
    substring: NonNullable<RankOptions["substring"]>,
    metas: ReadonlyMap<string, IndexedNoteMeta>,
    ranked: ReadonlySet<string>,
    noteCount: number,
  ): string[] {
    if (ranked.size === metas.size) return [];
    const fold = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
    const phrase = substring.phrase.length >= 2 ? substring.phrase : undefined;
    // Restrict narrow searches before reading note bodies. Order the IDs, not
    // the text, to preserve scan order for filenames that collate equally.
    const select = "SELECT n.filename AS filename, f.title AS title, f.body AS body FROM notes n JOIN notes_fts f ON f.rowid = n.rowid WHERE n.indexed = 1";
    const rows = ((metas.size - ranked.size) * 2 < noteCount
      ? db.prepare(`${select} AND n.rowid IN (
          SELECT v.rowid FROM json_each(?) AS candidates JOIN notes v ON v.filename = candidates.value
        ) ORDER BY n.rowid`).all(JSON.stringify([...metas.keys()].filter((key) => !ranked.has(key))))
      : db.prepare(select).all()) as Array<{ filename: string; title: string; body: string }>;
    return rows
      .flatMap((row) => {
        const meta = metas.get(row.filename);
        if (!meta || ranked.has(row.filename)) return [];
        const title = fold(row.title);
        const text = `${title}\n${fold(row.body)}`;
        let score = 0;
        for (const term of substring.terms) score += (title.includes(term) ? 18 : 0) + (text.includes(term) ? 5 : 0);
        if (phrase) score += (title.includes(phrase) ? 12 : 0) + (text.includes(phrase) ? 4 : 0);
        return score > 0 ? [{ filename: row.filename, meta, score }] : [];
      })
      .sort((left, right) =>
        right.score - left.score
        || Number(right.meta.pinned) - Number(left.meta.pinned)
        || right.meta.updatedAt.localeCompare(left.meta.updatedAt)
        || left.filename.localeCompare(right.filename))
      .map((hit) => hit.filename);
  }

  private semantic(db: BetterSqlite3.Database, queryVector: Float32Array, metas: ReadonlyMap<string, IndexedNoteMeta>, noteCount: number) {
    const dimensions = queryVector.length;
    // For a narrow scope, avoid copying other projects' vectors into JS.
    // Collect row IDs first so SQLite never sorts vector blobs. Keep the
    // scan order for equal scores whose filenames also collate equally.
    const rows = (metas.size * 2 < noteCount
      ? db.prepare(`SELECT filename, vector FROM note_vectors WHERE rowid IN (
          SELECT v.rowid FROM json_each(?) AS visible JOIN note_vectors v ON v.filename = visible.value
        ) ORDER BY rowid`).all(JSON.stringify([...metas.keys()]))
      : db.prepare("SELECT filename, vector FROM note_vectors").all()) as Array<{ filename: string; vector: Buffer }>;
    return rows
      .filter((row) => metas.has(row.filename) && row.vector.byteLength === dimensions * 4)
      .map((row) => ({ filename: row.filename, score: cosineSimilarity(queryVector, decodeVector(row.vector, dimensions)) }))
      .sort((left, right) => right.score - left.score || left.filename.localeCompare(right.filename));
  }

  private visibleMetas(db: BetterSqlite3.Database, visible: RankOptions["visible"]): Map<string, IndexedNoteMeta> {
    const metas = new Map<string, IndexedNoteMeta>();
    for (const row of db.prepare("SELECT meta FROM notes WHERE indexed = 1").all() as Array<{ meta: string }>) {
      const meta = JSON.parse(row.meta) as IndexedNoteMeta;
      if (visible(meta)) metas.set(meta.filename, meta);
    }
    return metas;
  }

  /** Bring the index in line with the directory: index new and changed files, drop rows of deleted ones. */
  private reconcile(db: BetterSqlite3.Database): string[] {
    const rows = new Map((db.prepare("SELECT rowid, filename, size, mtimeMs FROM notes").all() as NoteRow[])
      .map((row) => [row.filename, row]));
    let names: string[];
    try {
      names = readdirSync(this.options.memoryDir).filter(this.options.isNoteFilename);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      names = [];
    }
    const signature = this.options.admissionSignature();
    const trustListing = this.checkedSignature === signature;
    db.transaction(() => {
      for (const filename of names) {
        const row = rows.get(filename);
        rows.delete(filename);
        const stat = this.statNote(filename);
        if (!stat) {
          if (row) this.removeRow(db, row.rowid, filename);
          continue;
        }
        if (trustListing && row && row.size === stat.size && row.mtimeMs === stat.mtimeMs) continue;
        this.indexFile(db, filename, stat, row?.rowid);
      }
      for (const row of rows.values()) this.removeRow(db, row.rowid, row.filename);
    })();
    this.checkedSignature = signature;
    return names;
  }

  private statNote(filename: string): { size: number; mtimeMs: number } | null {
    try {
      const stat = statSync(join(this.options.memoryDir, filename));
      return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
  }

  private indexFile(db: BetterSqlite3.Database, filename: string, stat: { size: number; mtimeMs: number }, rowid: number | undefined): void {
    const note = this.options.readNote(filename);
    const { title = "", body = "", ...meta } = note ?? {};
    const topics = note && { title: memoryConcepts(title), body: memoryConcepts(body), korean: /[가-힣]/u.test(title) };
    const metaJson = note ? JSON.stringify({ ...meta, topics }) : "{}";
    if (rowid !== undefined) {
      // A manifest change or restart requires a fresh admission decision for
      // every file. Only reuse work after readNote admitted the exact text
      // again. Scope, pins and expiry still come from the fresh metadata.
      if (note && db.prepare(`SELECT 1 FROM notes n JOIN notes_fts f ON f.rowid = n.rowid
        WHERE n.rowid = ? AND n.indexed = 1 AND f.title = ? AND f.body = ?`).get(rowid, title, body)) {
        db.prepare("UPDATE notes SET size = ?, mtimeMs = ?, meta = ? WHERE rowid = ?")
          .run(stat.size, stat.mtimeMs, metaJson, rowid);
        return;
      }
      db.prepare("DELETE FROM notes_fts WHERE rowid = ?").run(rowid);
      db.prepare("DELETE FROM note_vectors WHERE filename = ?").run(filename);
      db.prepare("UPDATE notes SET size = ?, mtimeMs = ?, indexed = ?, meta = ? WHERE rowid = ?")
        .run(stat.size, stat.mtimeMs, note ? 1 : 0, metaJson, rowid);
    } else {
      rowid = Number(db.prepare("INSERT INTO notes (filename, size, mtimeMs, indexed, meta) VALUES (?, ?, ?, ?, ?)")
        .run(filename, stat.size, stat.mtimeMs, note ? 1 : 0, metaJson).lastInsertRowid);
    }
    // A file that is not a valid note keeps a row (so it is not re-read until it changes) but no searchable text.
    if (!note) return;
    const normalizer = this.options.normalizer;
    db.prepare("INSERT INTO notes_fts (rowid, title, body, title_terms, body_terms) VALUES (?, ?, ?, ?, ?)")
      .run(rowid, title, body, normalizer.terms(title).join(" "), normalizer.terms(body).join(" "));
  }

  private removeRow(db: BetterSqlite3.Database, rowid: number, filename: string): void {
    db.prepare("DELETE FROM notes_fts WHERE rowid = ?").run(rowid);
    db.prepare("DELETE FROM note_vectors WHERE filename = ?").run(filename);
    db.prepare("DELETE FROM notes WHERE rowid = ?").run(rowid);
  }

  private syncEmbedder(db: BetterSqlite3.Database, provider: MemoryEmbeddingProvider): void {
    const wanted = `${provider.id}:${provider.dimensions}`;
    const stored = (db.prepare("SELECT value FROM meta WHERE key = 'embedder'").get() as { value: string } | undefined)?.value;
    if (stored === wanted) return;
    if (stored !== undefined) log.info({ from: stored, to: wanted }, "memory index: embedder changed, dropping stored note vectors");
    db.transaction(() => {
      db.prepare("DELETE FROM note_vectors").run();
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embedder', ?)").run(wanted);
    })();
  }

  /**
   * Open, run, close. The database is opened per operation so no handle outlives the call (a held handle would block
   * deleting the Ave home on Windows). A corrupt file is discarded and rebuilt once; any other failure is reported as
   * `MemoryIndexUnavailableError`.
   */
  private withDb<T>(work: (db: BetterSqlite3.Database) => T): T {
    try {
      return this.openAndRun(work);
    } catch (error) {
      if (!isCorruption(error)) throw this.unavailable(error);
      log.warn({ dbPath: this.options.dbPath, code: (error as { code?: string }).code }, "memory index is corrupt; discarding it and rebuilding from the note files");
      this.discard();
      try {
        return this.openAndRun(work);
      } catch (retryError) {
        throw this.unavailable(retryError);
      }
    }
  }

  private unavailable(error: unknown): Error {
    if (error instanceof MemoryIndexUnavailableError) return error;
    const code = (error as { code?: unknown } | null)?.code;
    // Only database and file-system failures mean the index is unavailable; a bug in the caller's callbacks stays itself.
    if (typeof code === "string" && (code.startsWith("SQLITE_") || /^E[A-Z]+$/.test(code))) {
      return new MemoryIndexUnavailableError(code, { cause: error });
    }
    if (/better-sqlite3|NODE_MODULE_VERSION|dlopen|was compiled against/i.test((error as Error)?.message ?? "")) {
      return new MemoryIndexUnavailableError("native-load-failed", { cause: error });
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  private openAndRun<T>(work: (db: BetterSqlite3.Database) => T): T {
    const dbPath = this.options.dbPath;
    try {
      this.options.ensureDir(dirname(dbPath));
    } catch (error) {
      throw new MemoryIndexUnavailableError("home-withheld", { cause: error });
    }
    const Database = loadSqlite();
    const db = new Database(dbPath);
    try {
      // Freed pages are zeroed, so a deleted note's text does not linger in the file.
      db.pragma("secure_delete = ON");
      this.ensureSchema(db);
      try { chmodSync(dbPath, PRIVATE_FILE_MODE); } catch { /* mode bits are best effort; Windows ignores them */ }
      return work(db);
    } finally {
      db.close();
    }
  }

  private ensureSchema(db: BetterSqlite3.Database): void {
    const normalizer = this.options.normalizer;
    const wanted = { schema: String(SCHEMA_VERSION), normalizer: `${normalizer.id}@${normalizer.version}` };
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
    const stored = hasMeta
      ? Object.fromEntries((db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]))
      : {};
    if (hasMeta && stored.schema === wanted.schema && stored.normalizer === wanted.normalizer) return;
    if (!hasMeta) log.info({ dbPath: this.options.dbPath }, "memory index missing; building it from the note files");
    else log.info({ from: stored, to: wanted }, "memory index was built by another schema or normalizer; rebuilding it from the note files");
    // Keep the virtual table, secure-delete setting and version markers in one
    // commit. A failed rebuild must leave the previous index intact.
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS notes_fts;
        DROP TABLE IF EXISTS note_vectors;
        DROP TABLE IF EXISTS notes;
        DROP TABLE IF EXISTS meta;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE notes (rowid INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mtimeMs REAL NOT NULL, indexed INTEGER NOT NULL, meta TEXT NOT NULL);
        CREATE TABLE note_vectors (filename TEXT PRIMARY KEY, vector BLOB NOT NULL);
        CREATE VIRTUAL TABLE notes_fts USING fts5(title UNINDEXED, body UNINDEXED, title_terms, body_terms, tokenize = 'unicode61 remove_diacritics 0');
        INSERT INTO notes_fts (notes_fts, rank) VALUES ('secure-delete', 1);
      `);
      const insert = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
      insert.run("schema", wanted.schema);
      insert.run("normalizer", wanted.normalizer);
    })();
  }

  private discard(): void {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try {
        unlinkSync(`${this.options.dbPath}${suffix}`);
      } catch (error) {
        if (!isMissingPathError(error)) throw this.unavailable(error);
      }
    }
  }
}
