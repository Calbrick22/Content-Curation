/*
 * The runtime prompts, bundled at build time from the versioned .md files
 * (Turbopack: scripts/text-loader.cjs via next.config.ts; Bun: scripts/bun-text-loader.ts).
 * To change a prompt, add a new version file, point the constant at it and
 * log the change and eval scores in CHANGELOG.md.
 */
import clipAnalystV1 from "./clip-analyst.v1.md";
import editDirectorV1 from "./edit-director.v1.md";
import { CLIP_ANALYST_VERSION, EDIT_DIRECTOR_VERSION } from "./versions";

export interface RuntimePrompt {
	/** Recorded in every saved ClipDescription and EditPlan. */
	version: string;
	text: string;
}

export const CLIP_ANALYST_PROMPT: RuntimePrompt = {
	version: CLIP_ANALYST_VERSION,
	text: clipAnalystV1.trim(),
};

export const EDIT_DIRECTOR_PROMPT: RuntimePrompt = {
	version: EDIT_DIRECTOR_VERSION,
	text: editDirectorV1.trim(),
};
