/** Entry kinds. */
export type MemoryType = 'preference' | 'fact' | 'summary' | 'knowledge';
/** Scope: global memory applies to every project; project memory is scoped to one slug. */
export type MemoryScope = 'global' | 'project';
/** One durable memory entry. */
export interface MemoryEntry {
    /** Stable unique id. */
    id: string;
    /** Entry kind. */
    type: MemoryType;
    /** Global or project-scoped. */
    scope: MemoryScope;
    /** Project slug; present and meaningful only when `scope === 'project'`. */
    project?: string;
    /** The remembered content (plain text / markdown). */
    content: string;
    /** Optional searchable tags. */
    tags: string[];
    /** Optional importance hint 1..5; injected memories sort by it. */
    importance?: number;
    /** ISO timestamp of first write. */
    createdAt: string;
    /** ISO timestamp of last update. */
    updatedAt: string;
}
/** Fresh entry input (id/time are minted by the store). */
export type NewMemoryEntry = Omit<MemoryEntry, 'id' | 'createdAt' | 'updatedAt'>;
/** Input for {@link MemoryStore.put}: an optional id selects update-in-place. */
export type PutMemoryEntry = NewMemoryEntry & {
    id?: string;
};
/** Search options for {@link MemoryStore.search}. */
export interface MemorySearchOptions {
    scope?: MemoryScope;
    project?: string;
    type?: MemoryType;
    tags?: string[];
    /** Free-text query matched case-insensitively against content and tags. */
    query?: string;
    /** Return at most this many entries (newest first). */
    limit?: number;
}
/** Options for {@link MemoryStore.list}. */
export interface MemoryListOptions {
    type?: MemoryType;
    /** Return at most this many entries (newest first). */
    limit?: number;
}
declare function slugify(value: string): string;
/** Derive a stable project slug from a working directory. */
export declare function projectSlug(cwd: string): string;
/**
 * On-disk memory store. Safe to share across sessions in one process; a
 * concurrent external edit is reconciled on the next read because each unit
 * is re-read from disk when its in-memory copy is absent or stale.
 */
export declare class MemoryStore {
    private readonly root;
    private readonly units;
    private readonly mtimes;
    private readonly loaded;
    constructor(root: string);
    /** Unit file path for a scope/project pair. */
    private unitPath;
    /**
     * Read one unit, re-reading from disk whenever the file changed since the
     * last read (mtime compare) so a concurrent external edit — another dsh
     * process, e.g. web + headless — is reconciled on the next access.
     * A missing file is an empty unit; an unparsable file keeps the last good
     * snapshot instead of silently dropping memory.
     */
    private readUnit;
    private writeUnit;
    /**
     * List entries of one scope, newest first.
     * @param scope - global or project.
     * @param project - project slug (required for `project` scope).
     * @param options - optional type filter and limit.
     */
    list(scope: MemoryScope, project?: string, options?: MemoryListOptions): MemoryEntry[];
    /** All global entries plus one project's entries, newest first per scope. */
    listAll(project?: string): {
        global: MemoryEntry[];
        project: MemoryEntry[];
    };
    /**
     * Search entries across global + one project scope.
     * Text query matches content and tags case-insensitively; tags filter is
     * an intersection. Results are scored by importance then recency.
     */
    search(project: string | undefined, options?: MemorySearchOptions): MemoryEntry[];
    /**
     * Insert one entry. When `id` is supplied and already exists, the existing
     * entry is updated in place (content/tags/type/importance replaced, timestamps
     * refreshed). Returns the stored entry.
     */
    put(input: PutMemoryEntry): MemoryEntry;
    /**
     * Remove one entry by id from a scope. Returns true when it existed.
     */
    remove(scope: MemoryScope, id: string, project?: string): boolean;
    /** Remove every entry of one scope (project may be omitted for global). */
    clear(scope: MemoryScope, project?: string): void;
}
declare function sortNewest(entries: MemoryEntry[]): MemoryEntry[];
declare function sortByImportance(entries: MemoryEntry[]): MemoryEntry[];
export { slugify, sortByImportance, sortNewest };
