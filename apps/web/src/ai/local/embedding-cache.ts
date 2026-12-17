import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import type { LocalMatchModelKey } from "../config";
import type { FrameEmbedding } from "./matching";

/*
 * Frame embeddings cached on the device by the clip's content and the model,
 * so rebuilding a draft only embeds new clips.
 */

interface CachedClip {
	durationSec: number;
	frames: FrameEmbedding[];
}

const store = new IndexedDBAdapter<CachedClip>({
	dbName: "daily-cut-on-device",
	storeName: "clip-embeddings",
	version: 1,
});

function cacheKey(hash: string, model: LocalMatchModelKey): string {
	return `${hash}|${model}`;
}

export async function getCachedEmbeddings(
	hash: string,
	model: LocalMatchModelKey,
): Promise<CachedClip | null> {
	const cached = await store.get(cacheKey(hash, model)).catch(() => null);
	if (
		!cached ||
		!Array.isArray(cached.frames) ||
		cached.frames.length === 0 ||
		!(cached.durationSec > 0)
	) {
		return null;
	}
	return cached;
}

export async function cacheEmbeddings(
	hash: string,
	model: LocalMatchModelKey,
	value: CachedClip,
): Promise<void> {
	await store.set({ key: cacheKey(hash, model), value }).catch(() => {});
}
