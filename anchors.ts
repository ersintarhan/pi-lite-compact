/**
 * Compaction without a model call, for sessions that left anchors.
 *
 * An anchor is a tool result carrying `details.anchor = { name, summary }`, as written by the
 * `context` tool of @ersintarhan/pi-toolkit: a checkpoint the model wrote while it still had the
 * full picture. New anchors are appended to the previous summary word for word, so nothing is
 * summarized twice. Older anchors shrink to one line that `recall` can expand again, which keeps the
 * context small. If the result still outgrows its budget, the caller's model condenses it.
 */

import {
	type CompactionResult,
	estimateTokens,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** Fewer checkpoints than this say too little about a whole context window. */
const MIN_ANCHORS = 3;
/** By pi's estimate of 4 characters per token. Claude counts closer to 2.5, so this is about 16K real tokens. */
const MAX_SUMMARY_TOKENS = 10_000;
/** Keeps the summary proportionate on small context windows. */
const MAX_SUMMARY_SHARE = 0.2;
const MAX_USER_CHARS = 4_000;
/** The latest checkpoints describe the work in progress and stay whole. */
const KEEP_FULL = 10;
/** How many of those are still kept whole when space runs out. */
const MIN_FULL = 5;
const SHORT_CHARS = 160;
const MAX_MODIFIED_FILES = 40;
const MAX_READ_FILES = 10;
const SHORTENED =
	"Checkpoints shown as a single line are shortened. Before relying on one, read it in full with context(action='recall', target='<id>').";
const NEWER = "The entries below are newer than the summary above. Where they differ, the latest one is right.";

interface Anchor {
	name: string;
	summary: string;
}

export function anchorOf(entry: SessionEntry): Anchor | undefined {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const a = (entry.message.details as { anchor?: Partial<Anchor> } | undefined)?.anchor;
	return typeof a?.name === "string" && typeof a.summary === "string" && a.summary.trim()
		? { name: a.name, summary: a.summary.trim() }
		: undefined;
}

/** Returns undefined whenever anchors do not cover the history well enough; a model should summarize then. */
export function compactFromAnchors(
	event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries" | "customInstructions">,
	maxTokens = MAX_SUMMARY_TOKENS,
): (CompactionResult & { anchorCount: number }) | undefined {
	const { preparation: prep, branchEntries: branch } = event;
	if (event.customInstructions?.trim()) return undefined; // asked for a specific summary

	const start = liveStart(branch);
	const piCut = branch.findIndex((e) => e.id === prep.firstKeptEntryId);
	if (start < 0 || piCut <= start) return undefined;

	const anchors = branch.flatMap((e, i) => (i >= start && anchorOf(e) ? [i] : []));
	const last = anchors.at(-1);
	if (last === undefined || anchors.length < MIN_ANCHORS) return undefined;

	// Work after the last anchor is described nowhere, so it has to stay raw. Cutting at the call that
	// made the anchor keeps the call and all its results together.
	const cut = last >= piCut ? piCut : callIndex(branch, last, start);
	if (cut <= start) return undefined;
	const extra = branch.slice(cut, piCut).reduce((n, e) => n + (e.type === "message" ? estimateTokens(e.message) : 0), 0);
	if (extra > prep.settings.keepRecentTokens) return undefined;

	const parts = branch.slice(start, cut).flatMap(render);
	const previous = prep.previousSummary && withoutFooter(prep.previousSummary);
	const { readFiles, modifiedFiles, blocks: files } = fileLists(prep.fileOps);
	const body = [
		...(previous ? [previous] : []),
		...(previous && parts.length && !previous.includes(NEWER) ? [NEWER] : []),
		...parts,
	].join("\n\n");
	const budget = Math.min(maxTokens, prep.tokensBefore * MAX_SUMMARY_SHARE) * 4;
	const room = budget - [SHORTENED, ...files].join("\n\n").length - 4;
	const short = shortenOldest(body, branch.slice(0, cut), room);
	const summary = [short, ...(ANY_SHORT.test(short) ? [SHORTENED] : []), ...files].join("\n\n").trim();
	if (!body || summary.length > budget) return undefined;

	return {
		summary,
		firstKeptEntryId: branch[cut]!.id,
		tokensBefore: prep.tokensBefore,
		details: { readFiles, modifiedFiles },
		anchorCount: anchors.length,
	};
}

/** First entry still in context: where the previous compaction started keeping messages. */
function liveStart(branch: SessionEntry[]): number {
	const prev = branch.findLast((e) => e.type === "compaction");
	return prev?.type === "compaction" ? branch.findIndex((e) => e.id === prev.firstKeptEntryId) : 0;
}

function callIndex(branch: SessionEntry[], result: number, start: number): number {
	const entry = branch[result]!;
	const id = entry.type === "message" && entry.message.role === "toolResult" ? entry.message.toolCallId : undefined;
	for (let i = result - 1; i >= start; i--) {
		const e = branch[i]!;
		if (e.type !== "message" || e.message.role !== "assistant") continue;
		if (e.message.content.some((c) => c.type === "toolCall" && c.id === id)) return i;
	}
	return -1;
}

/**
 * Matches the exact text an anchor was rendered to, so it reaches into the previous summary too,
 * and leaves alone whatever a model has rewritten since.
 */
function shortenOldest(text: string, entries: SessionEntry[], room: number): string {
	const anchors = entries.flatMap((e) => {
		const a = anchorOf(e);
		return a ? [{ id: e.id, ...a }] : [];
	});
	for (const [i, a] of anchors.slice(0, -MIN_FULL).entries()) {
		if (i >= anchors.length - KEEP_FULL && text.length <= room) break;
		const line = a.summary.replace(/\s+/g, " ");
		const short = `- Checkpoint ${a.name} [${a.id}]: ${line.slice(0, SHORT_CHARS)}${line.length > SHORT_CHARS ? "…" : ""}`;
		const full = renderAnchor(a);
		if (short.length < full.length) text = text.replace(full, () => short);
	}
	return text;
}

const ANY_SHORT = /^- Checkpoint .+ \[\S+\]: /m;
const renderAnchor = (a: Anchor) => `## Checkpoint: ${a.name}\n${a.summary}`;

function render(entry: SessionEntry): string[] {
	const anchor = anchorOf(entry);
	if (anchor) return [renderAnchor(anchor)];
	if (entry.type === "branch_summary") return [`## Earlier branch\n${entry.summary}`];
	if (entry.type !== "message" || entry.message.role !== "user") return [];
	const { content } = entry.message;
	const text = (typeof content === "string" ? content : content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n")).trim();
	if (!text) return [];
	const rest = text.length - MAX_USER_CHARS;
	return [`## User message\n${rest > 0 ? `${text.slice(0, MAX_USER_CHARS)}\n(${rest} more characters not shown)` : text}`];
}

/**
 * The files touched since the last compaction, latest last. Full lists go in the entry's details; the
 * summary shows a bounded part, without temp files. Git knows better what changed before that.
 */
export function fileLists(ops: SessionBeforeCompactEvent["preparation"]["fileOps"]) {
	const modified = new Set([...ops.edited, ...ops.written]);
	const modifiedFiles = [...modified];
	const readFiles = [...ops.read].filter((f) => !modified.has(f));
	const block = (tag: string, all: string[], max: number) => {
		const files = all.filter((f) => !/^(\/private)?\/tmp\//.test(f));
		const more = files.length - max;
		const lines = [...(more > 0 ? [`(${more} earlier ones not shown)`] : []), ...files.slice(-max)];
		return files.length ? [`<${tag}>\n${lines.join("\n")}\n</${tag}>`] : [];
	};
	return {
		readFiles,
		modifiedFiles,
		blocks: [...block("read-files", readFiles, MAX_READ_FILES), ...block("modified-files", modifiedFiles, MAX_MODIFIED_FILES)],
	};
}

/** Condensing loses some old detail. Every summary stays in the session file, so say how to search them. */
export const olderSummaries = (sessionFile: string) =>
	`Earlier summaries of this session had more detail. Search them with: jq -r 'select(.type=="compaction").summary' '${sessionFile}' | grep -i '<word>'`;

export const withoutOlderSummaries = (text: string) => text.replace(/^Earlier summaries of this session had more detail\..*$/gm, "").trim();

/** The file lists and the shortening note are written anew at the end of every summary, so older copies are only noise. */
export function withoutFooter(summary: string): string {
	const text = summary.replace(/(\s*<(read-files|modified-files)>\n[^<]*\n<\/\2>)+\s*$/, "").trim();
	return text.endsWith(SHORTENED) ? text.slice(0, -SHORTENED.length).trim() : text;
}
