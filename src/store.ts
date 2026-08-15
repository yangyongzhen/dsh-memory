/**
 * dsh-memory store — durable long-term memory on disk.
 *
 * Layout under a configurable root (default `$DSH_HOME/memory`):
 *
 *   <root>/global.json            user-global entries (preferences, knowledge)
 *   <root>/projects/<slug>.json   per-project entries (facts, summaries)
 *
 * Each unit file is a JSON array of {@link MemoryEntry}. Writes are atomic
 * (temp file + rename) so a crash never leaves a torn unit. Reads are lazy
 * and cached by file mtime: an external edit (another dsh process) is picked
 * up on the next access; a failed parse keeps the last good snapshot instead
 * of silently dropping memory.
 *
 * @module dsh-memory/store
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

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
export type PutMemoryEntry = NewMemoryEntry & { id?: string };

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

/** Unit file shapes handled by the store. */
type UnitDocument = { version: 1; entries: MemoryEntry[] };

const UNIT_VERSION = 1;

function slugify(value: string): string {
	const slug = value
		.replace(/\\/g, '/')
		.trim()
		.replace(/^[a-zA-Z]:\//, '')
		.replace(/^\/+|\/+$/g, '')
		.split('/')
		.filter((part) => part.length > 0)
		.map((part) => part.replace(/[^a-zA-Z0-9._-]/g, '_'))
		.join('__')
		.replace(/__+$/, '');
	return slug.length > 0 ? slug : 'root';
}

/** Derive a stable project slug from a working directory. */
export function projectSlug(cwd: string): string {
	let parts = cwd.split(/[\\/]/).filter((part) => part.length > 0);
	if (parts.length === 0) return 'root';
	// Drop a drive-letter segment ("C:") so drive roots resolve to 'root'.
	if (parts.length === 1 && /^[a-zA-Z]:$/.test(parts[0])) return 'root';
	if (parts[0]?.endsWith(':')) parts = parts.slice(1);
	if (parts.length === 0) return 'root';
	// Last two path segments usually identify a project uniquely enough,
	// and keep the slug short. Collisions are acceptable: the unit is still
	// per-cwd-file, the slug only names the file.
	return slugify(parts.slice(-2).join('/'));
}

function nowIso(): string {
	return new Date().toISOString();
}

function isEntry(value: unknown): value is MemoryEntry {
	if (typeof value !== 'object' || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.id === 'string' &&
		typeof entry.type === 'string' &&
		(entry.type === 'preference' ||
			entry.type === 'fact' ||
			entry.type === 'summary' ||
			entry.type === 'knowledge') &&
		typeof entry.scope === 'string' &&
		(entry.scope === 'global' || entry.scope === 'project') &&
		typeof entry.content === 'string'
	);
}

/** Parse and validate one unit file; returns entries or undefined when unreadable. */
function parseUnit(text: string): MemoryEntry[] | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== 'object' || parsed === null) return undefined;
		const doc = parsed as Partial<UnitDocument>;
		if (doc.version !== UNIT_VERSION || !Array.isArray(doc.entries)) return undefined;
		return doc.entries.filter(isEntry);
	} catch {
		return undefined;
	}
}

/**
 * On-disk memory store. Safe to share across sessions in one process; a
 * concurrent external edit is reconciled on the next read because each unit
 * is re-read from disk when its in-memory copy is absent or stale.
 */
export class MemoryStore {
	private readonly root: string;
	private readonly units = new Map<string, MemoryEntry[]>();
	private readonly mtimes = new Map<string, number>();
	private readonly loaded = new Set<string>();

	constructor(root: string) {
		this.root = root;
	}

	/** Unit file path for a scope/project pair. */
	private unitPath(scope: MemoryScope, project?: string): string {
		if (scope === 'global') return join(this.root, 'global.json');
		return join(this.root, 'projects', `${slugify(project ?? 'root')}.json`);
	}

	/**
	 * Read one unit, re-reading from disk whenever the file changed since the
	 * last read (mtime compare) so a concurrent external edit — another dsh
	 * process, e.g. web + headless — is reconciled on the next access.
	 * A missing file is an empty unit; an unparsable file keeps the last good
	 * snapshot instead of silently dropping memory.
	 */
	private readUnit(path: string): MemoryEntry[] {
		let mtime = 0;
		let statFailed = false;
		try {
			mtime = statSync(path).mtimeMs;
		} catch {
			statFailed = true;
		}
		if (!this.loaded.has(path) || this.mtimes.get(path) !== mtime) {
			if (statFailed) {
				// File vanished since we last saw it (external delete).
				this.units.delete(path);
				this.loaded.add(path);
				this.mtimes.set(path, 0);
			} else {
				try {
					const text = readFileSync(path, 'utf8');
					const entries = parseUnit(text);
					if (entries !== undefined) {
						this.units.set(path, entries);
						this.loaded.add(path);
						this.mtimes.set(path, mtime);
					}
					// parse failure: keep the last good snapshot; do not rewrite
					// the file (a concurrent writer may be mid-edit).
				} catch {
					// unreadable: keep the last good snapshot
				}
			}
		}
		return this.units.get(path) ?? [];
	}

	private writeUnit(path: string, entries: MemoryEntry[]): void {
		const dir = path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);
		if (dir.length > 0) mkdirSync(dir, { recursive: true });
		const doc: UnitDocument = { version: UNIT_VERSION, entries };
		const tmp = `${path}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
		renameSync(tmp, path);
		this.units.set(path, entries);
		this.loaded.add(path);
		this.mtimes.set(path, statSync(path).mtimeMs);
	}

	/**
	 * List entries of one scope, newest first.
	 * @param scope - global or project.
	 * @param project - project slug (required for `project` scope).
	 * @param options - optional type filter and limit.
	 */
	list(scope: MemoryScope, project?: string, options: MemoryListOptions = {}): MemoryEntry[] {
		const entries = this.readUnit(this.unitPath(scope, project)).filter(
			(entry) => options.type === undefined || entry.type === options.type
		);
		return sortNewest(entries).slice(0, options.limit);
	}

	/** All global entries plus one project's entries, newest first per scope. */
	listAll(project?: string): { global: MemoryEntry[]; project: MemoryEntry[] } {
		return {
			global: this.list('global'),
			project: project === undefined ? [] : this.list('project', project)
		};
	}

	/**
	 * Search entries across global + one project scope.
	 * Text query matches content and tags case-insensitively; tags filter is
	 * an intersection. Results are scored by importance then recency.
	 */
	search(project: string | undefined, options: MemorySearchOptions = {}): MemoryEntry[] {
		const projectSlug = options.project ?? project;
		const scopes: MemoryScope[] = [];
		if (options.scope === undefined || options.scope === 'global') scopes.push('global');
		if ((options.scope === undefined || options.scope === 'project') && projectSlug !== undefined) {
			scopes.push('project');
		}
		const query = options.query?.trim().toLowerCase();
		const tagSet = options.tags?.map((tag) => tag.toLowerCase()) ?? [];
		const results: MemoryEntry[] = [];
		for (const scope of scopes) {
			const entries = this.readUnit(this.unitPath(scope, projectSlug));
			for (const entry of entries) {
				if (options.type !== undefined && entry.type !== options.type) continue;
				if (tagSet.length > 0) {
					const entryTags = entry.tags.map((tag) => tag.toLowerCase());
					if (!tagSet.every((tag) => entryTags.includes(tag))) continue;
				}
				if (query !== undefined && query.length > 0) {
					const haystack = `${entry.content} ${entry.tags.join(' ')}`.toLowerCase();
					if (!query.split(/\s+/).every((word) => haystack.includes(word))) continue;
				}
				results.push(entry);
			}
		}
		return sortByImportance(results).slice(0, options.limit);
	}

	/**
	 * Insert one entry. When `id` is supplied and already exists, the existing
	 * entry is updated in place (content/tags/type/importance replaced, timestamps
	 * refreshed). Returns the stored entry.
	 */
	put(input: PutMemoryEntry): MemoryEntry {
		const path = this.unitPath(input.scope, input.project);
		const entries = this.readUnit(path);
		const now = nowIso();
		let entry: MemoryEntry;
		const existingIndex = input.id === undefined ? -1 : entries.findIndex((e) => e.id === input.id);
		if (existingIndex >= 0) {
			const previous = entries[existingIndex];
			entry = {
				...previous,
				type: input.type,
				content: input.content,
				tags: input.tags ?? [],
				importance: input.importance,
				updatedAt: now
			};
			entries[existingIndex] = entry;
		} else {
			entry = {
				id: input.id ?? randomUUID(),
				type: input.type,
				scope: input.scope,
				project: input.scope === 'project' ? input.project : undefined,
				content: input.content,
				tags: input.tags ?? [],
				importance: input.importance,
				createdAt: now,
				updatedAt: now
			};
			entries.push(entry);
		}
		this.writeUnit(path, entries);
		return entry;
	}

	/**
	 * Remove one entry by id from a scope. Returns true when it existed.
	 */
	remove(scope: MemoryScope, id: string, project?: string): boolean {
		const path = this.unitPath(scope, project);
		const entries = this.readUnit(path);
		const index = entries.findIndex((entry) => entry.id === id);
		if (index < 0) return false;
		entries.splice(index, 1);
		this.writeUnit(path, entries);
		return true;
	}

	/** Remove every entry of one scope (project may be omitted for global). */
	clear(scope: MemoryScope, project?: string): void {
		this.writeUnit(this.unitPath(scope, project), []);
	}
}

function sortNewest(entries: MemoryEntry[]): MemoryEntry[] {
	return [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function sortByImportance(entries: MemoryEntry[]): MemoryEntry[] {
	return [...entries].sort((a, b) => {
		const ai = a.importance ?? 0;
		const bi = b.importance ?? 0;
		if (bi !== ai) return bi - ai;
		return b.updatedAt.localeCompare(a.updatedAt);
	});
}

export { slugify, sortByImportance, sortNewest };
