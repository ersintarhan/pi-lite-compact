import { expect, test } from "bun:test";
import { compactFromAnchors, fileLists } from "./anchors";

// --- fakes -------------------------------------------------------------------------------

let ids = 0;
const entry = (message: object): any => ({ type: "message", id: `e${ids++}`, message });
const user = (content: unknown) => entry({ role: "user", content });
const work = (chars = 40) => entry({ role: "assistant", content: [{ type: "text", text: "w".repeat(chars) }] });
/** The call and its result, shaped like pi-toolkit's `context` tool (or codemode around it). */
const anchor = (name: string, summary = `${name} done`) => {
	const id = `call-${name}`;
	return [
		entry({ role: "assistant", content: [{ type: "toolCall", id, name: "context", arguments: {} }] }),
		entry({ role: "toolResult", toolCallId: id, toolName: "context", content: [], details: { anchor: { name, targetId: "", summary } } }),
	];
};
const run = (branch: any[], firstKept: any, over: any = {}) =>
	compactFromAnchors({
		branchEntries: branch,
		customInstructions: over.customInstructions,
		preparation: {
			firstKeptEntryId: firstKept.id,
			tokensBefore: 200_000,
			settings: { keepRecentTokens: 20_000 },
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			...over,
		},
	} as any);

// --- tests -------------------------------------------------------------------------------

test("keeps user messages and anchors in order, and drops the rest", () => {
	const tail = work();
	const branch = [user("Build it"), work(), ...anchor("a"), user([{ type: "text", text: "Use Bun" }, { type: "image" }]), ...anchor("b"), ...anchor("c"), tail];
	const read = new Set(["r.ts", "m.ts"]);
	const res = run(branch, tail, { fileOps: { read, written: new Set(["n.ts"]), edited: new Set(["m.ts"]) } })!;
	expect(res.summary).toBe(
		[
			"## User message\nBuild it",
			"## Checkpoint: a\na done",
			"## User message\nUse Bun\n[image]",
			"## Checkpoint: b\nb done",
			"<read-files>\nr.ts\n</read-files>",
			"<modified-files>\nm.ts\nn.ts\n</modified-files>",
		].join("\n\n"),
	);
	// c is the last anchor before pi's cut: its call and result stay raw, so later work has its context
	expect(res.firstKeptEntryId).toBe(branch[branch.length - 3].id);
	expect(res).toMatchObject({ tokensBefore: 200_000, anchorCount: 3, details: { readFiles: ["r.ts"], modifiedFiles: ["m.ts", "n.ts"] } });
});

test("an anchor inside pi's own tail leaves the cut where it is", () => {
	const cut = work();
	const res = run([user("go"), ...anchor("a"), ...anchor("b"), work(), cut, ...anchor("c"), work()], cut)!;
	expect(res.firstKeptEntryId).toBe(cut.id);
	expect(res.summary).toContain("b done");
	expect(res.summary).not.toContain("c done");
});

test("appends to the previous summary and starts at its kept messages", () => {
	const kept = work();
	const tail = work();
	const branch = [
		user("old task"), ...anchor("old"), kept, ...anchor("a"),
		{ type: "compaction", id: "cmp", summary: "x", firstKeptEntryId: kept.id } as any,
		...anchor("b"), ...anchor("c"), tail,
	];
	const previousSummary = "OLD\n\n<read-files>\nr.ts\n</read-files>\n\n<modified-files>\nm.ts\n</modified-files>";
	const first = run(branch, tail, { previousSummary })!.summary;
	expect(first).toStartWith("OLD\n\nThe entries below are newer");
	expect(first).toEndWith("## Checkpoint: a\na done\n\n## Checkpoint: b\nb done");
	const second = run(branch, tail, { previousSummary: first })!.summary;
	expect(second.match(/entries below are newer/g)).toHaveLength(1);
});

test("long user messages are cut, anchors never", () => {
	const tail = work();
	const long = "s".repeat(9_000);
	const { summary } = run([user("u".repeat(5_000)), ...anchor("a", long), ...anchor("b"), ...anchor("c"), tail], tail)!;
	expect(summary).toContain("(1000 more characters not shown)");
	expect(summary).toContain(long);
});

test("under pressure only the last five stay whole, also shortening inside the previous summary", () => {
	const tail = work();
	const text = (c: string) => `${c} starts\n${c.repeat(7_000)}`;
	const old = ["a", "b"].flatMap((n) => anchor(n, text(n)));
	const kept = work();
	const branch = [...old, kept, ...["c", "d", "e", "f", "g", "h"].flatMap((n) => anchor(n, text(n))), tail];
	branch.splice(5, 0, { type: "compaction", id: "cmp", summary: "x", firstKeptEntryId: kept.id } as any);
	const previousSummary = `## Checkpoint: a\n${text("a")}\n\n## Checkpoint: b\n${text("b")}`;
	const edited = new Set(["m.ts"]);
	const res = run(branch, tail, { previousSummary, fileOps: { read: new Set(), written: new Set(), edited } })!;
	const s = res.summary;
	expect(s.length).toBeLessThanOrEqual(40_000);
	expect(s).toStartWith(`- Checkpoint a [${old[1].id}]: a starts aaa`);
	expect(s).toContain(`- Checkpoint b [${old[3].id}]: b starts bbb`);
	for (const c of ["c", "d", "e", "f", "g"]) expect(s).toContain(text(c)); // the last five stay whole; h is in the raw tail
	expect(s).toEndWith("target='<id>').\n\n<modified-files>\nm.ts\n</modified-files>");

	// The note is moved, not repeated, and short lines stay short.
	const lines = `${s.split("\n\n## ")[0]}\n\n${s.match(/^Checkpoints shown.*$/m)![0]}\n\n<modified-files>\nm.ts\n</modified-files>`;
	const next = run([user("go"), ...anchor("x"), ...anchor("y"), ...anchor("z"), tail], tail, { previousSummary: lines })!.summary;
	expect(next.match(/are shortened/g)).toHaveLength(1);
	expect(next).toEndWith("## Checkpoint: y\ny done\n\nCheckpoints shown as a single line are shortened. Before relying on one, read it in full with context(action='recall', target='<id>').");
});

test("with room to spare the last ten stay whole and older ones are one line", () => {
	const tail = work();
	const names = [..."abcdefghijklm"]; // m is in the raw tail, so c..l are the last ten summarized
	const branch = [user("go"), ...names.flatMap((n) => anchor(n, `${n} ${"long ".repeat(200)}`)), tail];
	const { summary } = run(branch, tail)!;
	expect(summary.match(/^- Checkpoint \w/gm)).toEqual(["- Checkpoint a", "- Checkpoint b"]);
	expect(summary.match(/^## Checkpoint: \w/gm)).toHaveLength(10);
	expect(run(branch.slice(4 + 1), tail)!.summary).not.toContain("- Checkpoint");
});

test("leaves it to a model when anchors do not cover the history", () => {
	const tail = work();
	const abc = [...anchor("a"), ...anchor("b"), ...anchor("c")];
	expect(run([user("go"), ...abc, tail], tail)).toBeDefined();
	// too few anchors
	expect(run([user("go"), ...anchor("a"), ...anchor("b"), tail], tail)).toBeUndefined();
	// too much work since the last one
	expect(run([user("go"), ...abc, work(100_000), tail], tail)).toBeUndefined();
	// over budget: 10K tokens, or a fifth of a small context
	expect(run([user("go"), ...anchor("big", "x".repeat(41_000)), ...abc, tail], tail)).toBeUndefined();
	expect(run([user("go"), ...anchor("mid", "x".repeat(9_000)), ...abc, tail], tail, { tokensBefore: 10_000 })).toBeUndefined();
	// the user asked for a specific summary
	expect(run([user("go"), ...abc, tail], tail, { customInstructions: "focus auth" })).toBeUndefined();
	// unknown cut point
	expect(run([user("go"), ...abc, tail], { id: "gone" })).toBeUndefined();
});

test("file lists: latest ones, no temp files, full lists for the details", () => {
	const paths = Array.from({ length: 45 }, (_, i) => `f${i}.ts`);
	const res = fileLists({ read: new Set(["f1.ts", "/tmp/a.log"]), written: new Set(["/tmp/x.py"]), edited: new Set(paths) });
	expect(res.modifiedFiles).toHaveLength(46);
	expect(res.readFiles).toEqual(["/tmp/a.log"]);
	expect(res.blocks).toHaveLength(1);
	expect(res.blocks[0]).toStartWith("<modified-files>\n(5 earlier ones not shown)\nf5.ts\n");
	expect(res.blocks[0]).toEndWith("f44.ts\n</modified-files>");
});
