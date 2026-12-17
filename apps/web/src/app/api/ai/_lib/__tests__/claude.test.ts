import { afterEach, describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { AI_MODEL } from "@/ai/config";
import { callStructured, setClaudeClient } from "../claude";
import { clipAliases, editPlanningContent, fromAliasedPlan } from "../messages";
import { clip, plan, shot, standardContext } from "@/ai/__tests__/helpers";

const Schema = z.object({ answer: z.string() });
const prompt = { version: "test.v1", text: "You answer." };

/** A fake client whose parse() runs the real format's parse on `text`. */
function fakeClient(reply: {
	text?: string;
	stop_reason: string;
	model?: string;
	category?: string;
}) {
	// biome-ignore lint/suspicious/noExplicitAny: the test inspects the raw request body
	const requests: any[] = [];
	// biome-ignore lint/suspicious/noExplicitAny: the test inspects the raw request body
	const parse = async (params: any) => {
		requests.push(params);
		const content =
			reply.text === undefined ? [] : [{ type: "text", text: reply.text }];
		return {
			model: reply.model ?? AI_MODEL,
			stop_reason: reply.stop_reason,
			stop_details: reply.category
				? { type: "refusal", category: reply.category }
				: null,
			usage: {
				input_tokens: 1000,
				output_tokens: 200,
				cache_read_input_tokens: 500,
				cache_creation_input_tokens: null,
			},
			content,
			parsed_output:
				reply.text === undefined
					? null
					: params.output_config.format.parse(reply.text),
		};
	};
	setClaudeClient({ beta: { messages: { parse } } } as unknown as Anthropic);
	return requests;
}

const call = () =>
	callStructured({
		step: "clip-analysis",
		prompt,
		content: [{ type: "text", text: "hi" }],
		schema: Schema,
		effort: "low",
		maxTokens: 100,
	});

afterEach(() => setClaudeClient(null));

describe("callStructured", () => {
	test("sends the cached system prompt, effort, schema and refusal fallback", async () => {
		const requests = fakeClient({
			text: '{"answer":"yes"}',
			stop_reason: "end_turn",
		});
		const result = await call();
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data).toEqual({ answer: "yes" });
		const params = requests[0];
		expect(params.model).toBe("claude-opus-5-5");
		expect(params.system).toEqual([
			{
				type: "text",
				text: "You answer.",
				cache_control: { type: "ephemeral" },
			},
		]);
		expect(params.output_config.effort).toBe("low");
		expect(params.output_config.format.type).toBe("json_schema");
		expect(params.output_config.format.schema.properties.answer.type).toBe(
			"string",
		);
		expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
		expect(params.fallbacks).toBe("default");
		expect(params.temperature).toBeUndefined();
		expect(params.messages).toHaveLength(1);
		expect(params.messages[0].role).toBe("user");
	});

	test("reports usage and an estimated cost", async () => {
		fakeClient({
			text: '{"answer":"yes"}',
			stop_reason: "end_turn",
			model: "claude-opus-4-8",
		});
		const result = await call();
		const usage = result.usage;
		if (!usage) throw new Error("expected usage");
		expect(usage.servedBy).toBe("claude-opus-4-8");
		expect(usage.cacheReadTokens).toBe(500);
		expect(usage.cacheWriteTokens).toBe(0);
		// 1000 * $4 + 200 * $20 + 500 * $0.20, per million
		expect(usage.costUsd).toBeCloseTo(0.0081, 6);
	});

	test("checks stop_reason before the content", async () => {
		fakeClient({
			text: '{"answer":',
			stop_reason: "refusal",
			category: "cyber",
		});
		const refused = await call();
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.kind).toBe("refusal");
			expect(refused.reason).toContain("cyber");
		}

		fakeClient({ text: '{"ans', stop_reason: "max_tokens" });
		const cut = await call();
		expect(!cut.ok && cut.kind).toBe("truncated");

		fakeClient({ text: '{"wrong":1}', stop_reason: "end_turn" });
		const invalid = await call();
		expect(!invalid.ok && invalid.kind).toBe("invalid");

		fakeClient({ stop_reason: "refusal" });
		const empty = await call();
		expect(!empty.ok && empty.kind).toBe("refusal");
	});

	test("turns missing credentials into a not-configured result", async () => {
		const parse = async () => {
			const Anthropic = (await import("@anthropic-ai/sdk")).default;
			throw new Anthropic.AuthenticationError(
				401,
				{ error: { message: "invalid x-api-key" } },
				"invalid x-api-key",
				new Headers(),
			);
		};
		setClaudeClient({ beta: { messages: { parse } } } as unknown as Anthropic);
		const result = await call();
		expect(!result.ok && result.kind).toBe("not-configured");
	});
});

describe("edit planning messages", () => {
	test("uses short clip aliases and maps them back", () => {
		const ctx = standardContext();
		const content = editPlanningContent({
			transcript: ctx.transcript,
			catalog: ctx.catalog,
			previous: null,
		});
		const text = (content[0] as { text: string }).text;
		expect(text).toContain("c1 (8.00 s");
		expect(text).not.toContain("laptop (");
		expect(text).toContain('S1 0.00-1.50: "Shipped the dashboard today."');
		expect(text).toContain("must run from 0.00 to 6.10 s");
		const back = fromAliasedPlan(
			plan([shot(0, 1.75, "c1"), shot(1.75, 6.1, "c3"), shot(1, 2, "zz")]),
			ctx.catalog,
		);
		expect(back.shots.map((s) => s.clipId)).toEqual(["laptop", "climb", "zz"]);
		expect(clipAliases([clip("x", 1)]).toAlias.get("x")).toBe("c1");
	});

	test("the retry carries the previous plan (aliased) and the problems", () => {
		const ctx = standardContext();
		const content = editPlanningContent({
			transcript: ctx.transcript,
			catalog: ctx.catalog,
			previous: {
				output: plan([shot(0, 6.1, "coffee")]),
				problems: ["Shot 1 is too long."],
			},
		});
		expect(content).toHaveLength(2);
		const retry = (content[1] as { text: string }).text;
		expect(retry).toContain('"clipId":"c2"');
		expect(retry).toContain("- Shot 1 is too long.");
	});
});
