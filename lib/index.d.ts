import z from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
/** Stable Cordis plugin name. */
declare const name = "memory";
/** Core services required before tools can be registered. */
declare const inject: string[];
/** Plugin configuration after schema validation. */
export interface MemoryConfig {
    enabled: boolean;
    /** Memory root; defaults to $DSH_HOME/memory. */
    root?: string;
    /** Hard UTF-8 byte cap for the session-start injection block. */
    maxBytes: number;
    /** Per-entry content cap inside the injection block. */
    maxEntryBytes: number;
    /** Whether the session-start injection is enabled. */
    injectOnStart: boolean;
    /** Free-text match limit for memory_search. */
    searchLimit: number;
}
declare const Config: z<Schemastery.ObjectS<{
    enabled: z<boolean, boolean>;
    root: z<string, string>;
    maxBytes: z<number, number>;
    maxEntryBytes: z<number, number>;
    injectOnStart: z<boolean, boolean>;
    searchLimit: z<number, number>;
}>, Schemastery.ObjectT<{
    enabled: z<boolean, boolean>;
    root: z<string, string>;
    maxBytes: z<number, number>;
    maxEntryBytes: z<number, number>;
    injectOnStart: z<boolean, boolean>;
    searchLimit: z<number, number>;
}>>;
/**
 * Mount the plugin: build the store, register the four tools, and wire the
 * one-shot session-start injection.
 */
declare function apply(ctx: Context, rawConfig: unknown): void;
export { Config, apply, inject, name };
export { MemoryStore, projectSlug } from './store.js';
export type { MemoryEntry, MemoryScope, MemoryType, NewMemoryEntry, PutMemoryEntry } from './store.js';
export { renderMemoryBlock } from './render.js';
