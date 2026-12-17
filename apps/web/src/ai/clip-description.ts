import { round3 } from "./cuts";
import type {
	ClipAnalysisOutput,
	ClipDescription,
	ClipSegment,
} from "./schemas";

const MAX_TAGS = 10;

/**
 * Turns the Clip Analyst's output into a stored ClipDescription: segment
 * times clamped inside the clip, in order and without overlaps, tags lower
 * case and de-duplicated. A clip always ends up with at least one segment.
 */
export function normalizeClipAnalysis(
	output: ClipAnalysisOutput,
	{
		clipId,
		durationSec,
		promptVersion,
	}: { clipId: string; durationSec: number; promptVersion: string },
): ClipDescription {
	const segments: ClipSegment[] = [];
	const sorted = [...output.segments]
		.filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec))
		.sort((a, b) => a.startSec - b.startSec);
	for (const segment of sorted) {
		const previousEnd = segments.at(-1)?.endSec ?? 0;
		const start = Math.max(
			0,
			previousEnd,
			Math.min(segment.startSec, durationSec),
		);
		const end = Math.min(durationSec, segment.endSec);
		if (end - start < 0.05) continue;
		segments.push({ ...segment, startSec: round3(start), endSec: round3(end) });
	}
	if (segments.length === 0) {
		segments.push({
			startSec: 0,
			endSec: round3(durationSec),
			description: output.summary,
			usability: "ok",
			flags: {
				faceVisible: false,
				shaky: false,
				dark: false,
				blurry: false,
				static: false,
			},
		});
	}
	// Footage before the first or after the last segment belongs to its neighbour.
	segments[0].startSec = 0;
	segments[segments.length - 1].endSec = round3(durationSec);

	const tags = [
		...new Set(
			output.tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean),
		),
	].slice(0, MAX_TAGS);

	return {
		...output,
		visibleText: output.visibleText.map((t) => t.trim()).filter(Boolean),
		tags,
		segments,
		clipId,
		durationSec: round3(durationSec),
		promptVersion,
	};
}
