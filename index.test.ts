import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Deps, loadConfig, overThreshold, parseModelRef, register } from "./index";

// --- fakes -------------------------------------------------------------------------------

type Handler = (event: any, ctx: any) => unknown;

const dir = mkdtempSync(join(tmpdir(), "plc-"));
const cfgPath = join(dir, "lite-compact.json");
const writeCfg = (cfg: unknown) => writeFileSync(cfgPath, typeof cfg === "string" ? cfg : JSON.stringify(cfg));

const fileOps = () => ({ read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() });
const prep = () => ({ firstKeptEntryId: "e9", tokensBefore: 1000, fileOps: fileOps() }) as any;
const MODEL = { provider: "minimax", id: "MiniMax-M3", baseUrl: "https://orig" };

let compactCalls: unknown[][];
let compactImpl: (...a: unknown[]) => Promise<unknown>;
let notes: string[];

function setup(auth: any = { ok: true, apiKey: "k", headers: { a: "1", gone: null }, env: { E: "1" } }) {
	const handlers: Record<string, Handler> = {};
	const pi = { on: (name: string, h: Handler) => (handlers[name] = h) } as any;
	const deps: Deps = {
		configPath: cfgPath,
		compact: ((...a: unknown[]) => {
			compactCalls.push(a);
			return compactImpl(...a);
		}) as any,
	};
	register(pi, deps);
	const ctx = {
		ui: { notify: (m: string) => notes.push(m) },
		modelRegistry: {
			find: (p: string, id: string) => (p === MODEL.provider && id === MODEL.id ? MODEL : undefined),
			getApiKeyAndHeaders: async () => auth,
		},
		sessionManager: { getSessionFile: () => "/s.jsonl" as string | undefined },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 70, contextWindow: 100, percent: 70 }),
		compact: (o: any) => ctx.compactOpts.push(o),
		compactOpts: [] as any[],
	};
	const event = (over: object = {}) => ({
		preparation: prep(),
		branchEntries: [],
		customInstructions: "focus auth",
		signal: new AbortController().signal,
		...over,
	});
	return { handlers, ctx, event };
}

beforeEach(() => {
	compactCalls = [];
	compactImpl = async () => ({ summary: "S", firstKeptEntryId: "e9", tokensBefore: 1000 });
	notes = [];
	writeCfg({});
});

// --- pure helpers ------------------------------------------------------------------------

test("parseModelRef", () => {
	expect(parseModelRef("minimax/MiniMax-M3")).toEqual(["minimax", "MiniMax-M3"]);
	expect(parseModelRef("openrouter/qwen/qwen3")).toEqual(["openrouter", "qwen/qwen3"]);
	for (const bad of ["nomodel", "/x", "x/", "", 42, undefined]) expect(parseModelRef(bad)).toBeUndefined();
});

test("loadConfig: missing file, valid, invalid", () => {
	expect(loadConfig(join(dir, "nope.json"))).toEqual({});
	writeCfg({ model: "a/b", thresholdPercent: 60 });
	expect(loadConfig(cfgPath)).toEqual({ model: "a/b", thresholdPercent: 60 });
	writeCfg("{oops");
	expect(() => loadConfig(cfgPath)).toThrow("invalid JSON");
	writeCfg({ model: "noslash" });
	expect(() => loadConfig(cfgPath)).toThrow("provider/modelId");
	writeCfg({ model: ["a/b", "c/d/e"] });
	expect(loadConfig(cfgPath)).toEqual({ model: ["a/b", "c/d/e"] });
	for (const bad of [["a/b", "noslash"], ["a/b", 7], [["a/b"]], null]) {
		writeCfg({ model: bad });
		expect(() => loadConfig(cfgPath)).toThrow("provider/modelId");
	}
	writeCfg({ thresholdPercent: 0 });
	expect(() => loadConfig(cfgPath)).toThrow("thresholdPercent");
	writeCfg({ anchors: "yes" });
	expect(() => loadConfig(cfgPath)).toThrow("anchors must be");
	for (const bad of [0, -1, "600", null, 1e9]) {
		writeCfg({ timeoutSeconds: bad });
		expect(() => loadConfig(cfgPath)).toThrow("timeoutSeconds");
	}
	writeCfg({ thresholdPercent: "60" });
	expect(() => loadConfig(cfgPath)).toThrow("thresholdPercent");
});

test("overThreshold", () => {
	expect(overThreshold({ tokens: 60, contextWindow: 100, percent: 60 }, 60)).toBe(true);
	expect(overThreshold({ tokens: 59, contextWindow: 100, percent: 59.9 }, 60)).toBe(false);
	expect(overThreshold({ tokens: null, contextWindow: 100, percent: null }, 60)).toBe(false); // right after compaction
	expect(overThreshold(undefined, 60)).toBe(false);
});

// --- session_before_compact ----------------------------------------------------------------

test("no model configured: native compaction untouched", async () => {
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event(), ctx)).toBeUndefined();
	expect(compactCalls).toHaveLength(0);
	expect(notes).toEqual([]);
});

test("configured model: runs pi's compact with that model, auth and instructions", async () => {
	writeCfg({ model: "minimax/MiniMax-M3" });
	const { handlers, ctx, event } = setup({ ok: true, apiKey: "k", headers: { a: "1", gone: null }, baseUrl: "https://proxy", env: { E: "1" } });
	const ev = event();
	const res = await handlers.session_before_compact!(ev, ctx);
	expect(res).toEqual({ compaction: { summary: "S", firstKeptEntryId: "e9", tokensBefore: 1000, details: { readFiles: [], modifiedFiles: [] } } });
	const [p, model, apiKey, headers, instr, signal, , , env] = compactCalls[0]!;
	expect(p).toEqual({ ...ev.preparation, previousSummary: undefined });
	expect(model).toEqual({ ...MODEL, baseUrl: "https://proxy" });
	expect(apiKey).toBe("k");
	expect(headers).toEqual({ a: "1" }); // null = deleted header
	expect(instr).toStartWith("focus auth\n\nAlso: ");
	expect(instr).toContain("SIZE LIMIT");
	expect((signal as AbortSignal).aborted).toBe(false);
	expect(env).toEqual({ E: "1" });
	expect(notes).toEqual([]);
});

test("old file lists stay out of the prompt and only this window's files are listed", async () => {
	writeCfg({ model: "minimax/MiniMax-M3" });
	const old = "OLD\n\nEarlier summaries of this session had more detail. Search them with: x\n\n<modified-files>\nold.ts\n</modified-files>";
	compactImpl = async () => ({ summary: "NEW\n\n<modified-files>\nnew.ts\n</modified-files>" });
	const { handlers, ctx, event } = setup();
	const preparation = { ...prep(), previousSummary: old, fileOps: { ...fileOps(), edited: new Set(["/tmp/x.py", "new.ts"]) } };
	const branchEntries = [{ type: "compaction", fromHook: true, details: { readFiles: [], modifiedFiles: ["old.ts"] } }];
	const run = async () => ((await handlers.session_before_compact!(event({ preparation, branchEntries }), ctx)) as any).compaction;
	const res = await run();
	expect((compactCalls[0]![0] as any).previousSummary).toBe("OLD");
	expect(res.summary).toMatch(/^NEW\n\nEarlier summaries .* '\/s\.jsonl' .*\n\n<modified-files>\nnew\.ts\n<\/modified-files>$/);
	expect(res.details.modifiedFiles).toEqual(["/tmp/x.py", "new.ts"]);

	ctx.sessionManager.getSessionFile = () => undefined; // not saved to disk
	expect((await run()).summary).toBe("NEW\n\n<modified-files>\nnew.ts\n</modified-files>");
});

test("hashes in the summary are checked against the session", async () => {
	writeCfg({ model: "minimax/MiniMax-M3" });
	compactImpl = async () => ({ summary: "merged 8f49b71f0572bbbb" });
	const { handlers, ctx, event } = setup();
	const branchEntries = [{ type: "message", id: "m", message: { role: "user", content: "commit 8f49b71f05728caa" } }];
	const res = (await handlers.session_before_compact!(event({ branchEntries }), ctx)) as any;
	expect(res.compaction.summary).toBe("merged 8f49b71f05728caa");
});

test("fallbacks: unknown model, auth failure, compact error, bad config", async () => {
	const run = async (cfg: unknown, auth?: any) => {
		writeCfg(cfg);
		notes = [];
		const { handlers, ctx, event } = setup(auth);
		return handlers.session_before_compact!(event(), ctx);
	};
	expect(await run({ model: "x/y" })).toBeUndefined();
	expect(notes[0]).toContain("x/y: model not found, using native compaction");

	expect(await run({ model: "minimax/MiniMax-M3" }, { ok: false, error: "no key" })).toBeUndefined();
	expect(notes[0]).toContain("no key");

	compactImpl = async () => {
		throw new Error("context too long");
	};
	expect(await run({ model: "minimax/MiniMax-M3" })).toBeUndefined();
	expect(notes[0]).toContain("context too long");

	expect(await run("{oops")).toBeUndefined();
	expect(notes[0]).toContain("bad config");
});

test("model list: tried in order until one works, then native", async () => {
	const models = ["a/one", "b/two", "c/three"];
	writeCfg({ model: ["x/missing", ...models] });
	const run = async (failing: string[], authFails: string[] = []) => {
		compactCalls = [];
		notes = [];
		const { handlers, ctx, event } = setup();
		const name = (m: any) => `${m.provider}/${m.id}`;
		ctx.modelRegistry.find = (provider: string, id: string) =>
			(provider === "x" ? undefined : { provider, id, baseUrl: "https://orig" }) as any;
		ctx.modelRegistry.getApiKeyAndHeaders = (async (m: any) => {
			if (authFails.includes(name(m))) throw new Error("auth broke");
			return { ok: true, apiKey: "k" };
		}) as any;
		compactImpl = async (_p, m) => {
			if (failing.includes(name(m))) throw new Error("quota");
			return { summary: name(m) };
		};
		const res = (await handlers.session_before_compact!(event(), ctx)) as any;
		return { summary: res?.compaction.summary, tried: compactCalls.map((c) => name(c[1])) };
	};

	expect(await run([])).toEqual({ summary: "a/one", tried: ["a/one"] });
	expect(notes).toEqual(["lite-compact: x/missing: model not found, trying a/one"]);

	expect(await run(["b/two"], ["a/one"])).toEqual({ summary: "c/three", tried: ["b/two", "c/three"] });
	expect(notes.slice(1)).toEqual([
		"lite-compact: a/one: auth broke, trying b/two",
		"lite-compact: b/two: quota, trying c/three",
	]);

	expect(await run(models)).toEqual({ summary: undefined, tried: models });
	expect(notes.at(-1)).toBe("lite-compact: c/three: quota, using native compaction");
});

test("a hanging model times out and the next one is tried with its own time", async () => {
	writeCfg({ model: ["minimax/MiniMax-M3", "minimax/MiniMax-M3"], timeoutSeconds: 0.02 });
	compactImpl = async (...a) => {
		const signal = a[5] as AbortSignal;
		if (compactCalls.length > 1) return { summary: signal.aborted ? "already aborted" : "S2" };
		return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
	};
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event(), ctx)).toMatchObject({ compaction: { summary: "S2" } });
	expect(notes).toEqual(["lite-compact: minimax/MiniMax-M3: timed out after 0.02s, trying minimax/MiniMax-M3"]);
});

test("an aborted or empty result is never used as the summary", async () => {
	writeCfg({ model: ["minimax/MiniMax-M3", "minimax/MiniMax-M3"], timeoutSeconds: 0.02 });
	compactImpl = async (...a) => {
		if (compactCalls.length > 1) return { summary: " \n" };
		// pi resolves instead of rejecting here; the file lists make the summary look non-empty
		return new Promise((resolve) =>
			(a[5] as AbortSignal).addEventListener("abort", () => resolve({ summary: "<read-files>a.ts</read-files>" })),
		);
	};
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event(), ctx)).toBeUndefined();
	expect(notes).toEqual([
		"lite-compact: minimax/MiniMax-M3: timed out after 0.02s, trying minimax/MiniMax-M3",
		"lite-compact: minimax/MiniMax-M3: empty summary, using native compaction",
	]);
});

test("cancelling reaches the running model", async () => {
	writeCfg({ model: "minimax/MiniMax-M3" });
	const ac = new AbortController();
	compactImpl = async (...a) =>
		new Promise((_, reject) => {
			(a[5] as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")));
			ac.abort();
		});
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event({ signal: ac.signal }), ctx)).toBeUndefined();
	expect(notes).toEqual([]);
});

test("anchors: no model call when they cover the history, the model otherwise", async () => {
	const anchors = ["a", "b", "c"].flatMap((name) => [
		{ type: "message", id: `${name}1`, message: { role: "assistant", content: [{ type: "toolCall", id: name, name: "context", arguments: {} }] } },
		{ type: "message", id: `${name}2`, message: { role: "toolResult", toolCallId: name, content: [], details: { anchor: { name, summary: "S" } } } },
	]);
	const branchEntries = [...anchors, { type: "message", id: "e9", message: { role: "assistant", content: [] } }];
	const preparation = { ...prep(), tokensBefore: 100_000, settings: { keepRecentTokens: 1000 } };
	const run = async (cfg: object, over: object = {}) => {
		writeCfg({ model: "minimax/MiniMax-M3", ...cfg });
		compactCalls = [];
		const { handlers, ctx, event } = setup();
		return (await handlers.session_before_compact!(event({ preparation, branchEntries, customInstructions: undefined, ...over }), ctx)) as any;
	};
	const res = await run({ anchors: true });
	expect(Object.keys(res.compaction).sort()).toEqual(["details", "firstKeptEntryId", "summary", "tokensBefore"]);
	expect(res.compaction.firstKeptEntryId).toBe("c1");
	expect(compactCalls).toHaveLength(0);
	expect(notes).toEqual(["lite-compact: compacted from 3 anchors, no model call"]);

	await run({}); // off by default
	expect(compactCalls).toHaveLength(1);
	await run({ anchors: true }, { branchEntries: [] });
	expect(compactCalls).toHaveLength(1);
});

test("empty model list: native compaction untouched", async () => {
	writeCfg({ model: [] });
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event(), ctx)).toBeUndefined();
	expect(notes).toEqual([]);
});

test("aborted compaction fails quietly", async () => {
	writeCfg({ model: ["minimax/MiniMax-M3", "minimax/MiniMax-M3"] }); // the second must not run after an abort
	const ac = new AbortController();
	compactImpl = async () => {
		ac.abort();
		throw new Error("aborted");
	};
	const { handlers, ctx, event } = setup();
	expect(await handlers.session_before_compact!(event({ signal: ac.signal }), ctx)).toBeUndefined();
	expect(compactCalls).toHaveLength(1);
	expect(notes).toEqual([]);
});

// --- agent_settled -----------------------------------------------------------------------

test("settled trigger: off without threshold, fires once over it, rearms after completion", () => {
	const { handlers, ctx } = setup();
	handlers.agent_settled!({}, ctx);
	expect(ctx.compactOpts).toHaveLength(0);

	writeCfg({ thresholdPercent: 60 });
	handlers.agent_settled!({}, ctx);
	handlers.agent_settled!({}, ctx); // in flight: ignored
	expect(ctx.compactOpts).toHaveLength(1);

	ctx.compactOpts[0].onError(new Error("boom"));
	expect(notes[0]).toContain("boom");
	handlers.agent_settled!({}, ctx);
	expect(ctx.compactOpts).toHaveLength(2);
	ctx.compactOpts[1].onComplete({});

	writeCfg({ thresholdPercent: 80 }); // 70% < 80%
	handlers.agent_settled!({}, ctx);
	expect(ctx.compactOpts).toHaveLength(2);
});

test("settled trigger: skips when busy or messages are queued", () => {
	writeCfg({ thresholdPercent: 60 });
	const { handlers, ctx } = setup();
	ctx.isIdle = () => false;
	handlers.agent_settled!({}, ctx);
	ctx.isIdle = () => true;
	ctx.hasPendingMessages = () => true;
	handlers.agent_settled!({}, ctx);
	expect(ctx.compactOpts).toHaveLength(0);
});
