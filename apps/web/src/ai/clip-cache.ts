import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import { AI_MODEL } from "./config";
import { CLIP_ANALYST_VERSION } from "./prompts/versions";
import { type ClipDescription, ClipDescriptionSchema } from "./schemas";

/*
 * Clip descriptions cached on the device by the clip's content, the prompt
 * version and the model, so re-running a draft never pays for a clip twice
 * and a prompt or model change re-analyses everything.
 */

const store = new IndexedDBAdapter<ClipDescription>({
	dbName: "daily-cut-ai",
	storeName: "clip-descriptions",
	version: 1,
});

const SAMPLE_BYTES = 1024 * 1024;

/**
 * SHA-256 of the file's size and its first, middle and last megabyte.
 * Hashing all of a long phone video would take seconds; this is enough to
 * tell clips apart. Not the MIME type: a clip read back from the browser's
 * storage comes without one, and the same clip must hash the same.
 */
export async function clipContentHash(file: Blob): Promise<string> {
	const parts: BlobPart[] = [`${file.size}:`];
	if (file.size <= SAMPLE_BYTES * 3) {
		parts.push(file);
	} else {
		const middle = Math.floor(file.size / 2 - SAMPLE_BYTES / 2);
		parts.push(
			file.slice(0, SAMPLE_BYTES),
			file.slice(middle, middle + SAMPLE_BYTES),
			file.slice(file.size - SAMPLE_BYTES),
		);
	}
	const bytes = await new Blob(parts).arrayBuffer();
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function cacheKey(hash: string): string {
	return `${hash}|${CLIP_ANALYST_VERSION}|${AI_MODEL}`;
}

export async function getCachedDescription(
	hash: string,
	clipId: string,
): Promise<ClipDescription | null> {
	const cached = await store.get(cacheKey(hash)).catch(() => null);
	const parsed = ClipDescriptionSchema.safeParse(cached);
	// The same file added again gets a new asset ID.
	return parsed.success ? { ...parsed.data, clipId } : null;
}

export async function cacheDescription(
	hash: string,
	description: ClipDescription,
): Promise<void> {
	await store.set({ key: cacheKey(hash), value: description }).catch(() => {});
}
