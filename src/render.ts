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
const KIND_ORDER: MemoryType[] = ['preference', 'fact', 'summary', 'knowledge'];

const TYPE_LABEL: Record<MemoryType, string> = {
	preference: 'preference',
	fact: 'fact',
	summary: 'summary',
	knowledge: 'knowledge'
};

const ELLIPSIS = '…';

function utf8Length(text: string): number {
	return Buffer.byteLength(text, 'utf8');
}

function truncateTo(text: string, maxBytes: number): string {
	if (utf8Length(text) <= maxBytes) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.floor((low + high + 1) / 2);
		if (utf8Length(text.slice(0, mid)) <= maxBytes) low = mid;
		else high = mid - 1;
	}
	let end = low;
	// never split a surrogate pair
	while (end > 0 && end < text.length) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end -= 1;
		else break;
	}
	return `${text.slice(0, end)}${ELLIPSIS}`;
}

function renderEntryLine(entry: MemoryEntry, maxEntryBytes: number): string {
	const importance = entry.importance !== undefined ? ` [重要度 ${entry.importance}]` : '';
	const tags = entry.tags.length > 0 ? ` 标签: ${entry.tags.join(', ')}` : '';
	const body = truncateTo(entry.content.replace(/\s+/g, ' ').trim(), maxEntryBytes);
	return `- [${TYPE_LABEL[entry.type]}${importance}] ${body}${tags}`;
}

function ordered(entries: readonly MemoryEntry[]): MemoryEntry[] {
	return [...entries].sort((a, b) => {
		const kindDiff = KIND_ORDER.indexOf(a.type) - KIND_ORDER.indexOf(b.type);
		if (kindDiff !== 0) return kindDiff;
		const ai = a.importance ?? 0;
		const bi = b.importance ?? 0;
		if (bi !== ai) return bi - ai;
		return b.updatedAt.localeCompare(a.updatedAt);
	});
}

/**
 * Render global + project entries into one injection block.
 *
 * @param globalEntries - global-scope entries.
 * @param projectEntries - project-scope entries (may be empty).
 * @param projectSlug - project slug used as a section header; omitted hides the section.
 * @param maxBytes - hard UTF-8 byte cap for the whole render.
 * @param maxEntryBytes - per-entry content cap before the whole-render cap applies.
 */
export function renderMemoryBlock(
	globalEntries: readonly MemoryEntry[],
	projectEntries: readonly MemoryEntry[],
	projectSlug: string | undefined,
	maxBytes: number,
	maxEntryBytes = 512
): string {
	const preamble =
		'<system-reminder>以下是 dsh-memory 长期记忆（跨会话保留）。' +
		'偏好与事实应默认遵守；摘要与知识在相关时参考。' +
		'如需更新记忆，使用 memory_write / memory_delete 工具。\n';
	const epilogue = '</system-reminder>';

	const headBytes = utf8Length(preamble) + utf8Length(epilogue);
	if (headBytes >= maxBytes) return '';

	// Build an ordered block list: section headers + entry lines.
	type Block = { bytes: number; text: string };
	const blocks: Block[] = [];
	const globalOrdered = ordered(globalEntries);
	if (globalOrdered.length > 0) {
		const header = '## 全局记忆';
		blocks.push({ bytes: utf8Length(`\n${header}`), text: `\n${header}` });
		for (const entry of globalOrdered) {
			const line = renderEntryLine(entry, maxEntryBytes);
			blocks.push({ bytes: utf8Length(`\n${line}`), text: `\n${line}` });
		}
	}
	if (projectEntries.length > 0 && projectSlug !== undefined) {
		const projectOrdered = ordered(projectEntries);
		if (projectOrdered.length > 0) {
			const header = `## 项目记忆（${projectSlug}）`;
			blocks.push({ bytes: utf8Length(`\n${header}`), text: `\n${header}` });
			for (const entry of projectOrdered) {
				const line = renderEntryLine(entry, maxEntryBytes);
				blocks.push({ bytes: utf8Length(`\n${line}`), text: `\n${line}` });
			}
		}
	}

	if (blocks.length === 0) return '';

	// Greedy inclusion with a hangover guard: a header is emitted only when at
	// least one of its entries also fits afterwards.
	const included: string[] = [];
	let used = headBytes;
	let pendingHeader: Block | undefined;
	for (const block of blocks) {
		if (used + block.bytes > maxBytes) {
			// The block does not fit: drop a pending section header so we never
			// emit an orphan header, then skip this line and keep trying the rest.
			if (pendingHeader !== undefined) {
				// keep header only if it already had included entries
				pendingHeader = undefined;
			}
			continue;
		}
		if (block.text.startsWith('\n## ')) {
			pendingHeader = block;
			continue;
		}
		// Entry line: if a header is pending, emit it first.
		if (pendingHeader !== undefined) {
			included.push(pendingHeader.text);
			used += pendingHeader.bytes;
			pendingHeader = undefined;
		}
		included.push(block.text);
		used += block.bytes;
	}

	if (included.length === 0) return '';
	return `${preamble}${included.join('')}\n${epilogue}`;
}

export { KIND_ORDER, utf8Length };
