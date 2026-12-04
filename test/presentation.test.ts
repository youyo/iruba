import { describe, expect, it } from "vitest";
import { avatarLetter } from "../web/presentation";

describe("アバターの表示文字", () => {
	it("空白を除いた最初の Unicode 文字を使い、HTML は文字のまま返す", () => {
		expect(avatarLetter("  🤖 協力者")).toBe("🤖");
		expect(avatarLetter("<img src=x>")).toBe("<");
		expect(avatarLetter("  ")).toBe("?");
	});
});
