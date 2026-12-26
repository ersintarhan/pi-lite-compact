/**
 * pi-lite-compact: pi's native compaction, summarized by a model of your choice.
 *
 * - session_before_compact: run pi's own `compact()` (same prompt, cut point, split-turn
 *   handling, file lists) with the configured model, or the first of several that works.
 *   If all fail it returns nothing, so pi falls back to native compaction with the session model.
 *   With "anchors": true, anchors.ts first tries to build the summary without any model.
 * - agent_settled (optional): request a compaction once context crosses thresholdPercent.
 *
 * Config: ~/.pi/agent/lite-compact.json  { "model": "provider/modelId", "thresholdPercent": 60 }
 *         "model" may also be a list, tried in order.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	compact,
	type ContextUsage,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { compactFromAnchors, fileLists, olderSummaries, withoutFooter, withoutOlderSummaries } from "./anchors";
import { checkHashes } from "./hashes";

export interface Config {
	/** "provider/modelId" that writes summaries, or several to try in order. Unset or empty: native compaction, untouched. */
	model?: string | string[];
	/** Compact when an idle session's context reaches this percent. Unset: pi's own trigger only. */
	thresholdPercent?: number;
	/** Give up on a summary model after this long and move on to the next. Default: 600. */
	timeoutSeconds?: number;
	/** Build the summary from the session's anchors, without a model, when they cover it. Default: false. */
	anchors?: boolean;
}

// Real mid-run compactions of ~385K tokens took up to 5 minutes, so 5 would cut off working models.
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 86_400;

export interface Deps {
	compact: typeof compact;
	configPath: string;
}

/** Missing file = empty config. Invalid content throws, so a typo is reported instead of ignored. */
export function loadConfig(path: string): Config {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	let cfg: Config;
	try {
		cfg = JSON.parse(raw) as Config;
	} catch (e) {
		throw new Error(`invalid JSON: ${errMsg(e)}`);
	}
	for (const ref of modelRefs(cfg)) {
		if (!parseModelRef(ref)) throw new Error(`model must be "provider/modelId", got ${JSON.stringify(ref)}`);
	}
	const t = cfg.thresholdPercent;
	if (t !== undefined && (typeof t !== "number" || !(t > 0 && t <= 100))) {
		throw new Error(`thresholdPercent must be a number in (0, 100], got ${JSON.stringify(t)}`);
	}
	if (cfg.anchors !== undefined && typeof cfg.anchors !== "boolean") {
		throw new Error(`anchors must be true or false, got ${JSON.stringify(cfg.anchors)}`);
	}
	const s = cfg.timeoutSeconds;
	if (s !== undefined && (typeof s !== "number" || !(s > 0 && s <= MAX_TIMEOUT_SECONDS))) {
		throw new Error(`timeoutSeconds must be a number in (0, ${MAX_TIMEOUT_SECONDS}], got ${JSON.stringify(s)}`);
	}
	return cfg;
}

const modelRefs = (cfg: Config | undefined): string[] => (cfg?.model === undefined ? [] : [cfg.model].flat());

/** Splits on the first "/": model ids may contain slashes themselves. */
export function parseModelRef(ref: unknown): [provider: string, id: string] | undefined {
	if (typeof ref !== "string") return undefined;
	const i = ref.indexOf("/");
	if (i <= 0 || i === ref.length - 1) return undefined;
	return [ref.slice(0, i), ref.slice(i + 1)];
}

/**
 * Pi's update prompt says to preserve everything, so a long session's summary only ever grows. This goes
 * after that prompt and overrides it.
 */
const SIZE_RULES = `the user's current goal and open work.

SIZE LIMIT. This overrides "PRESERVE all existing information" and "preserve all previous" above. The whole summary must stay under 24,000 characters (about 3,500 words), even when the previous summary is longer. Rewrite and condense the previous summary, do not copy it:
- Done: one short line per finished topic, at most 25 lines. Merge related work. Keep an ID (PR, commit, version) only if open work still refers to it. Call something done only if the user confirmed it or a result shows it.
- Standing instructions, limits and things the user asked never to do or write down: carry over every single one, shortened to one line but never left out.
- Keep complete: open work, blockers, questions waiting for an answer and from whom.
- Decisions: keep every one that is still in force, above all the user's own, in one line each with the reason in a few words. Being old is no reason to drop one, only being replaced is.
- Leave out what was replaced or no longer matters, and details that can be read again from a file, PR or document. Name where to find them instead.`;

export function overThreshold(usage: ContextUsage | undefined, thresholdPercent: number): boolean {
	return usage?.percent != null && usage.percent >= thresholdPercent;
}

const warn = (ctx: ExtensionContext, msg: string) => ctx.ui.notify(`lite-compact: ${msg}`, "warning");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function readConfig(ctx: ExtensionContext, path: string): Config | undefined {
	try {
		return loadConfig(path);
	} catch (e) {
		warn(ctx, `bad config ${path}: ${errMsg(e)}`);
		return undefined;
	}
}

export function register(pi: ExtensionAPI, deps: Deps): void {
	pi.on("session_before_compact", async (event, ctx) => {
		const cfg = readConfig(ctx, deps.configPath);
		if (cfg?.anchors) {
			const result = compactFromAnchors(event);
			if (result) {
				const { anchorCount, ...compaction } = result;
				ctx.ui.notify(`lite-compact: compacted from ${anchorCount} anchors, no model call`, "info");
				return { compaction };
			}
		}
		const refs = modelRefs(cfg);
		const seconds = cfg?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
		for (const [i, name] of refs.entries()) {
			const timeout = AbortSignal.timeout(Math.ceil(seconds * 1000));
			try {
				return { compaction: await compactWith(name, event, ctx, AbortSignal.any([event.signal, timeout])) };
			} catch (e) {
				if (event.signal.aborted) return;
				const next = refs[i + 1];
				const reason = timeout.aborted ? `timed out after ${seconds}s` : errMsg(e);
				warn(ctx, `${name}: ${reason}, ${next ? `trying ${next}` : "using native compaction"}`);
			}
		}
	});

	/** Throws on any failure, so the caller can move on to the next model. */
	async function compactWith(
		name: string,
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
		signal: AbortSignal,
	) {
		const ref = parseModelRef(name);
		const model = ref && ctx.modelRegistry.find(...ref);
		if (!model) throw new Error("model not found");
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) throw new Error(auth.error);

		const prep = event.preparation;
		const focus = event.customInstructions?.trim();
		const headers = auth.headers
			? Object.fromEntries(Object.entries(auth.headers).filter((h): h is [string, string] => h[1] !== null))
			: undefined;
		const result = await deps.compact(
			{ ...prep, previousSummary: prep.previousSummary && withoutOlderSummaries(withoutFooter(prep.previousSummary)) },
			auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
			auth.apiKey,
			headers,
			focus ? `${focus}\n\nAlso: ${SIZE_RULES}` : SIZE_RULES,
			signal,
			undefined,
			undefined,
			auth.env,
		);
		// Pi's compact() can resolve with an empty summary when its request is aborted. Using it would erase the history.
		signal.throwIfAborted();
		const written = withoutOlderSummaries(withoutFooter(result.summary));
		if (!written) throw new Error("empty summary");
		const summary = checkHashes(written, event.branchEntries, prep.previousSummary);
		const { readFiles, modifiedFiles, blocks } = fileLists(prep.fileOps);
		const session = prep.previousSummary && ctx.sessionManager.getSessionFile();
		const older = session ? [olderSummaries(session)] : [];
		return { ...result, summary: [summary, ...older, ...blocks].join("\n\n"), details: { readFiles, modifiedFiles } };
	}

	// ponytail: a failing compaction is retried on every settle; add a cooldown if that gets noisy.
	let compacting = false;
	pi.on("agent_settled", (_event, ctx) => {
		const threshold = readConfig(ctx, deps.configPath)?.thresholdPercent;
		if (!threshold || compacting || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		if (!overThreshold(ctx.getContextUsage(), threshold)) return;
		compacting = true;
		ctx.compact({
			onComplete: () => {
				compacting = false;
			},
			onError: (e) => {
				compacting = false;
				warn(ctx, `auto compaction failed: ${e.message}`);
			},
		});
	});
}

export default function (pi: ExtensionAPI) {
	register(pi, { compact, configPath: join(getAgentDir(), "lite-compact.json") });
}
