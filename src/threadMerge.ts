import type { App, TFile } from 'obsidian';
import type { TaskEntry } from './fuzzyFinder';
import { buildStitchLink, generateBlockId, hasStitchLink, stitchInstanceRegex } from './blockRef';
import { cleanEntryText, stripLeadingTag } from './continuationRanking';
import { extractDateToken } from './recurrence';

/**
 * Merging same-named threads ("#1-1 Mitch" started fresh on several dates) into one.
 *
 * The earliest root becomes canonical. Every other root is rewritten into a continuation of
 * it, and the continuations that hung off those roots are repointed at it too, because the
 * tree-of-thought view only follows direct back-references and would otherwise drop them.
 *
 * Lines that cite an old root mid-sentence keep their link: they refer to that specific
 * meeting, and the old root keeps its anchor, so the citation still resolves.
 */

/** Trailing `^anchor` on a root line. End-anchored so a `[[x#^y]]` in the title is ignored. */
const TRAILING_ANCHOR = /\s\^([A-Za-z0-9-]+)\s*$/;

/** Bullet marker plus optional checkbox: what a stitch link is inserted after. */
const BULLET_PREFIX = /^(\s*[-+*]\s+(?:\[.\]\s+)?)/;

/** Normalized title used to decide two roots are "the same thread". Empty means untitled. */
export function threadTitle(entry: Pick<TaskEntry, 'text'>): string {
    return stripLeadingTag(cleanEntryText(entry.text ?? '')).toLowerCase();
}

/** Sort key: the date in the note's path, else the file's creation day. */
export function rootDate(entry: TaskEntry): string {
    const fromPath = extractDateToken(entry.path ?? entry.file?.path ?? '');
    if (fromPath) return fromPath;
    const ctime = entry.file?.stat?.ctime;
    return typeof ctime === 'number' ? new Date(ctime).toISOString().slice(0, 10) : '9999-99-99';
}

/**
 * Every root in `entries` sharing `task`'s title, `task` included, earliest first.
 * Fewer than two means there is nothing to merge.
 */
export function findSameNameRoots(entries: TaskEntry[], task: TaskEntry): TaskEntry[] {
    const title = threadTitle(task);
    if (!title) return [];

    const seen = new Set<string>();
    const roots = entries.filter(entry => {
        if (threadTitle(entry) !== title) return false;
        const id = `${entry.path ?? entry.file?.path}:${entry.line}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });

    return roots.sort((a, b) =>
        rootDate(a).localeCompare(rootDate(b)) || (a.line ?? 0) - (b.line ?? 0)
    );
}

export function trailingAnchor(line: string): string | null {
    return line.match(TRAILING_ANCHOR)?.[1] ?? null;
}

/** `- #1-1 Mitch ^abc` → `- [[C#^cid|‹]] #1-1 Mitch ^abc`. Null when the line is not a bullet. */
export function rewriteRootLine(line: string, link: string): string | null {
    const prefix = line.match(BULLET_PREFIX)?.[1];
    if (!prefix) return null;
    return `${prefix}${link} ${line.slice(prefix.length)}`;
}

/** Swaps the leading back-reference to `oldId` for `link`. Null when the line is not a continuation of it. */
export function repointContinuation(line: string, oldId: string, link: string): string | null {
    if (!stitchInstanceRegex(oldId).test(line)) return null;
    const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return line.replace(new RegExp(`\\[\\[[^\\]]*#\\^${escaped}(?:\\|[^\\]]*)?\\]\\]`), link);
}

export interface MergeResult {
    canonical: TaskEntry;
    rootsMerged: number;
    continuationsRepointed: number;
    skipped: string[];
}

function entryFile(app: App, entry: TaskEntry): TFile | null {
    const path = entry.path ?? entry.file?.path;
    const file = path ? app.vault.getFileByPath(path) : null;
    return file ?? null;
}

/**
 * Applies the merge. `roots` comes from `findSameNameRoots`, earliest first.
 *
 * Each root line is re-verified against the file before it is touched (title present, no
 * stitch link yet), so a cache that went stale since the scan skips that root instead of
 * rewriting whatever now sits on its line number.
 */
export async function mergeThreads(app: App, roots: TaskEntry[]): Promise<MergeResult> {
    const [canonical, ...others] = roots;
    const result: MergeResult = { canonical, rootsMerged: 0, continuationsRepointed: 0, skipped: [] };

    const canonicalFile = entryFile(app, canonical);
    if (!canonicalFile) throw new Error('Canonical thread note not found');

    const title = threadTitle(canonical);
    const isRootLine = (line: string | undefined) =>
        !!line && !hasStitchLink(line) && line.toLowerCase().includes(title);

    let canonicalId: string | null = null;
    await app.vault.process(canonicalFile, data => {
        const lines = data.split('\n');
        const line = lines[canonical.line];
        if (!isRootLine(line)) return data;
        canonicalId = trailingAnchor(line);
        if (canonicalId) return data;
        canonicalId = generateBlockId();
        lines[canonical.line] = `${line.trimEnd()} ^${canonicalId}`;
        return lines.join('\n');
    });
    if (!canonicalId) throw new Error(`Canonical line moved in ${canonicalFile.path}; rescan and retry`);
    const cid: string = canonicalId;
    const linkFrom = (sourcePath: string) => buildStitchLink(app, canonicalFile, cid, sourcePath);

    // Rewrite the other roots, remembering the anchor of each so its continuations can follow.
    const oldIds: { id: string; file: TFile }[] = [];
    for (const root of others) {
        const file = entryFile(app, root);
        const label = `${root.path ?? root.file?.path}:${root.line + 1}`;
        if (!file) {
            result.skipped.push(label);
            continue;
        }
        let merged = false;
        await app.vault.process(file, data => {
            const lines = data.split('\n');
            const line = lines[root.line];
            if (!isRootLine(line)) return data;
            const rewritten = rewriteRootLine(line, linkFrom(file.path));
            if (!rewritten) return data;
            const id = trailingAnchor(line);
            if (id) oldIds.push({ id, file });
            lines[root.line] = rewritten;
            merged = true;
            return lines.join('\n');
        });
        if (merged) result.rootsMerged++;
        else result.skipped.push(label);
    }

    // Repoint continuations of the old roots. Only notes that link to an old root's note can
    // hold one, plus that note itself.
    for (const { id, file } of oldIds) {
        const backlinks = (app.metadataCache as any).getBacklinksForFile?.(file)?.data ?? {};
        const paths = new Set<string>([file.path, ...Object.keys(backlinks)]);
        for (const path of paths) {
            const source = app.vault.getFileByPath(path);
            if (!source) continue;
            await app.vault.process(source, data => {
                const link = linkFrom(source.path);
                let changed = false;
                const lines = data.split('\n').map(line => {
                    const next = repointContinuation(line, id, link);
                    if (next === null) return line;
                    changed = true;
                    result.continuationsRepointed++;
                    return next;
                });
                return changed ? lines.join('\n') : data;
            });
        }
    }

    return result;
}
