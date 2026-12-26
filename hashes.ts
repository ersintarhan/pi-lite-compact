/**
 * Checks the commit hashes in a model's summary against the session, without a model.
 *
 * Models miscopy long hex strings now and then, and later summaries repeat the mistake. A hash that is
 * nowhere in the session is corrected when its first characters identify one that is, and marked otherwise.
 * Full hashes are shortened: the next summary then has less to miscopy. Asking the model for short ones
 * instead worked only part of the time.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Git's usual short length. A match this long is no coincidence within one session. */
const PREFIX = 7;
const FULL = 40;
const SHORT = 8;
/** At least one letter and one digit, so words and plain numbers stay out. Parts of UUIDs and longer names do too. */
const HASH = /(?<![\w-])(?=\d*[a-f])(?=[a-f]*\d)([0-9a-f]{7,40})(?![\w-])(`?)/g;
const UNKNOWN = "[check: hash not found in this session]";

export function checkHashes(summary: string, entries: SessionEntry[], previousSummary = ""): string {
	if (summary.search(HASH) < 0) return summary;
	const known = hexRuns(entries);
	const all = [...known].join(" ");
	return summary.replace(HASH, (match, hash: string, tick: string) => {
		const right = all.includes(hash) ? hash : sameStart(hash, known);
		if (right) return (right.length === FULL ? right.slice(0, SHORT) : right) + tick;
		// Already marked, or from before a fork: the entries cannot tell.
		return previousSummary.includes(hash) ? match : `${match} ${UNKNOWN}`;
	});
}

/** Summaries are left out: they are where the mistakes are. */
function hexRuns(entries: SessionEntry[]): Set<string> {
	const runs = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "compaction") continue;
		const text = JSON.stringify(entry, (key, value) => (key === "data" && typeof value === "string" ? undefined : value));
		for (const run of text.match(/[0-9a-f]{7,}/g) ?? []) runs.add(run);
	}
	return runs;
}

/** The one hash that starts like this one. The session may hold it in several lengths; two different ones are no answer. */
function sameStart(hash: string, known: Set<string>): string | undefined {
	const found = [...known].filter((k) => k.length <= FULL && k.startsWith(hash.slice(0, PREFIX)));
	const longest = found.reduce((a, b) => (b.length > a.length ? b : a), "");
	return found.every((k) => longest.startsWith(k)) ? longest : undefined;
}
