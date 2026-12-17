import { analyseClip } from "@/ai/footage/analyse-clip";
import { EditorCore } from "@/core";

/**
 * Hands the editor to browser checks (Playwright) so they can read the
 * timeline and drive undo. Off unless turned on from the console:
 *   localStorage.setItem("dailyCut.debug", "1")
 */
declare global {
	interface Window {
		__dailyCut?: {
			editor: EditorCore;
			/** Footage analysis (auto-edit v2), for browser checks. */
			analyseClip: typeof analyseClip;
		};
	}
}

export function exposeEditorForChecks(): void {
	if (typeof window === "undefined") return;
	try {
		if (window.localStorage.getItem("dailyCut.debug") !== "1") return;
	} catch {
		return;
	}
	window.__dailyCut = { editor: EditorCore.getInstance(), analyseClip };
}
