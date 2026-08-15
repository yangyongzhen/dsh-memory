/**
 * dsh-memory render — turn stored entries into the session-start injection
 * text under a strict UTF-8 byte budget.
 *
 * Entries are rendered in order: preferences, facts, summaries, knowledge;
 * within each kind by importance then recency. The block is assembled
 * greedily line-by-line: a section header is emitted only when its first
 * entry fits, and entries that do not fit are skipped rather than dropping
 * a whole section. Oversized single entries are truncated with an ellipsis.
 * When the budget cannot fit even the preamble+epilogue, an empty string is
 * returned and no injection happens.
 *
 * @module dsh-memory/render
 */
import type { MemoryEntry, MemoryType } from './store.js';
/** Order entries of mixed kinds are rendered in. */
declare const KIND_ORDER: MemoryType[];
declare function utf8Length(text: string): number;
/**
 * Render global + project entries into one injection block.
 *
 * @param globalEntries - global-scope entries.
 * @param projectEntries - project-scope entries (may be empty).
 * @param projectSlug - project slug used as a section header; omitted hides the section.
 * @param maxBytes - hard UTF-8 byte cap for the whole render.
 * @param maxEntryBytes - per-entry content cap before the whole-render cap applies.
 */
export declare function renderMemoryBlock(globalEntries: readonly MemoryEntry[], projectEntries: readonly MemoryEntry[], projectSlug: string | undefined, maxBytes: number, maxEntryBytes?: number): string;
export { KIND_ORDER, utf8Length };
