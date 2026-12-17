import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { RENDER_CONSTRAINTS } from "@/ai/config";
import { groupSentences } from "@/ai/cuts";
import type {
	AnalyzeClipRequest,
	ClipDescription,
	EditPlanOutput,
	TimedTranscript,
} from "@/ai/schemas";

/*
 * The per-request half of each prompt: everything after the cached system
 * prompt. Layout changes here are logged in src/ai/prompts/CHANGELOG.md.
 */

const s2 = (n: number) => n.toFixed(2);

export function clipAnalysisContent(
	request: AnalyzeClipRequest,
): BetaContentBlockParam[] {
	const content: BetaContentBlockParam[] = [];
	const frames = [...request.frames].sort((a, b) => a.timeSec - b.timeSec);
	frames.forEach((frame, index) => {
		content.push({
			type: "text",
			text: `Frame ${index + 1} of ${frames.length}, at ${s2(frame.timeSec)} s`,
		});
		content.push({
			type: "image",
			source: {
				type: "base64",
				media_type: "image/jpeg",
				data: frame.jpegBase64,
			},
		});
	});
	content.push({
		type: "text",
		text: [
			`The clip is ${s2(request.durationSec)} s long.`,
			`Give segment times in seconds between 0 and ${s2(request.durationSec)}, in order, together covering the whole clip.`,
		].join(" "),
	});
	return content;
}

/** Short IDs (c1, c2, ...) for the model, so it never has to copy a UUID. */
export function clipAliases(catalog: ClipDescription[]): {
	toAlias: Map<string, string>;
	fromAlias: Map<string, string>;
} {
	const toAlias = new Map<string, string>();
	const fromAlias = new Map<string, string>();
	catalog.forEach((clip, index) => {
		const alias = `c${index + 1}`;
		toAlias.set(clip.clipId, alias);
		fromAlias.set(alias, clip.clipId);
	});
	return { toAlias, fromAlias };
}

function describeFlags(
	flags: ClipDescription["segments"][number]["flags"],
): string {
	const names: string[] = [];
	if (flags.faceVisible) names.push("FACE VISIBLE");
	if (flags.shaky) names.push("shaky");
	if (flags.dark) names.push("dark");
	if (flags.blurry) names.push("blurry");
	if (flags.static) names.push("static");
	return names.length ? ` [${names.join(", ")}]` : "";
}

function catalogText(
	catalog: ClipDescription[],
	toAlias: Map<string, string>,
): string {
	return catalog
		.map((clip) => {
			const lines = [
				`${toAlias.get(clip.clipId)} (${s2(clip.durationSec)} s, confidence ${clip.confidence}): ${clip.summary}`,
				`  setting: ${clip.setting}; activity: ${clip.activity}${clip.mood ? `; mood: ${clip.mood}` : ""}`,
			];
			if (clip.visibleText.length) {
				lines.push(
					`  on-screen text: ${clip.visibleText.map((t) => JSON.stringify(t)).join(", ")}`,
				);
			}
			lines.push(`  tags: ${clip.tags.join(", ")}`);
			lines.push("  segments:");
			for (const segment of clip.segments) {
				lines.push(
					`    ${s2(segment.startSec)}-${s2(segment.endSec)} ${segment.usability}${describeFlags(segment.flags)}: ${segment.description}`,
				);
			}
			return lines.join("\n");
		})
		.join("\n\n");
}

function transcriptText(transcript: TimedTranscript): string {
	const sentences = groupSentences(transcript.words);
	if (sentences.length === 0) return "(no words: the voiceover is silent)";
	return sentences
		.map((sentence) => {
			const words = sentence.words
				.map((word) => `${word.text.trim()} ${s2(word.start)}-${s2(word.end)}`)
				.join(" | ");
			return `S${sentence.index + 1} ${s2(sentence.start)}-${s2(sentence.end)}: "${sentence.text}"\n  ${words}`;
		})
		.join("\n");
}

export function editPlanningContent({
	transcript,
	catalog,
	previous,
}: {
	transcript: TimedTranscript;
	catalog: ClipDescription[];
	previous: { output: EditPlanOutput | null; problems: string[] } | null;
}): BetaContentBlockParam[] {
	const { toAlias } = clipAliases(catalog);
	const c = RENDER_CONSTRAINTS;
	const duration = s2(transcript.durationSec);
	const blocks: BetaContentBlockParam[] = [
		{
			type: "text",
			text: [
				"<render_constraints>",
				`Aspect ${c.aspect}. Shot length: at least ${c.minShotSec} s, at most ${c.maxShotSec} s, usually ${c.typicalShotSec[0]}-${c.typicalShotSec[1]} s.`,
				`Up to ${c.maxOverlays} overlays of at most ${c.maxOverlayWords} words. Title at most ${c.maxTitleWords} words.`,
				`The voiceover lasts ${duration} s. The shots must run from 0.00 to ${duration} s with no gaps or overlaps, including any silence before the first word or after the last.`,
				"</render_constraints>",
				"",
				"<clip_catalog>",
				catalogText(catalog, toAlias),
				"</clip_catalog>",
				"",
				`<transcript duration_sec="${duration}">`,
				"Sentences with their time range, then each word with its start and end in seconds.",
				transcriptText(transcript),
				"</transcript>",
				"",
				"Plan the edit. Use the clip IDs exactly as given (c1, c2, ...).",
			].join("\n"),
		},
	];
	if (previous) {
		const previousJson = previous.output
			? JSON.stringify(toAliasedPlan(previous.output, toAlias))
			: null;
		blocks.push({
			type: "text",
			text: [
				previousJson
					? `<previous_attempt>\n${previousJson}\n</previous_attempt>\n`
					: "",
				"<problems>",
				...previous.problems.map((p) => `- ${p}`),
				"</problems>",
				"",
				previousJson
					? "Your previous plan had the problems above. Return a corrected, complete plan."
					: "Your previous answer couldn't be used, for the reason above. Return a complete plan.",
			].join("\n"),
		});
	}
	return blocks;
}

function toAliasedPlan(
	plan: EditPlanOutput,
	toAlias: Map<string, string>,
): EditPlanOutput {
	return {
		...plan,
		shots: plan.shots.map((shot) => ({
			...shot,
			clipId: toAlias.get(shot.clipId) ?? shot.clipId,
		})),
	};
}

/** Maps the model's c1, c2... back to real clip IDs. Unknown IDs are kept. */
export function fromAliasedPlan(
	plan: EditPlanOutput,
	catalog: ClipDescription[],
): EditPlanOutput {
	const { fromAlias } = clipAliases(catalog);
	return {
		...plan,
		shots: plan.shots.map((shot) => ({
			...shot,
			clipId: fromAlias.get(shot.clipId.trim()) ?? shot.clipId,
		})),
	};
}
