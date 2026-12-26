import { expect, test } from "bun:test";
import { checkHashes } from "./hashes";

const FULL = "8f49b71f05728caa8e58bb673f42a83bad0304f2";
const says = (text: string) => ({ type: "message", id: "m", message: { role: "user", content: [{ type: "text", text }] } }) as any;
const MARK = "[check: hash not found in this session]";

test("a hash the session knows is right: a full one is shortened, the rest stays as written", () => {
	const text = `merged \`${FULL}\`, head 8f49b71f, short 8f49b71, trace ${FULL.slice(0, 32)}`;
	expect(checkHashes(text, [says(`commit ${FULL}\n`)])).toBe(text.replace(FULL, "8f49b71f"));
});

test("a miscopied hash is corrected from its start", () => {
	const wrong = FULL.replace("caa8e", "caa4e");
	expect(checkHashes(`merge \`${wrong}\`.`, [says(`8f49b71 and ${FULL}`)])).toBe("merge `8f49b71f`.");
	expect(checkHashes(`merge ${FULL}`, [says("only 8f49b71 was shown")])).toBe("merge 8f49b71");
});

test("no match, or two different ones, is marked", () => {
	expect(checkHashes("fix `29c81f8` done", [says("29c91f8")])).toBe(`fix \`29c81f8\` ${MARK} done`);
	expect(checkHashes("at 8f49b71aa", [says("8f49b71f0 8f49b71e0")])).toBe(`at 8f49b71aa ${MARK}`);
});

test("summaries are no proof, but a hash carried over from one is not marked", () => {
	const old = { type: "compaction", id: "c", summary: "bad 8f49b71f0572aaaa, 29c81f8" } as any;
	const entries = [old, says(FULL)];
	expect(checkHashes("8f49b71f0572aaaa and 29c81f8", entries, old.summary)).toBe("8f49b71f and 29c81f8");
});

test("numbers, words, UUIDs, digests and image data are left alone", () => {
	const text = "20261226 defaced deadbeef-1234567a fef1068c-3555-4b83-891d-f976e515a23b " + "a1".repeat(32);
	expect(checkHashes(text, [])).toBe(text);
	const image = { type: "message", id: "i", message: { role: "user", content: [{ type: "image", data: "29c81f8" }] } } as any;
	expect(checkHashes("29c81f8", [image])).toBe(`29c81f8 ${MARK}`);
});
