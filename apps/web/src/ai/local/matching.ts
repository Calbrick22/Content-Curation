/*
 * How well each clip fits each sentence, from image and text embeddings made
 * on the phone. Pure functions: the embedding model runs elsewhere.
 */

/** One sampled frame of a clip and its image embedding (unit length). */
export interface FrameEmbedding {
	timeSec: number;
	vector: number[];
}

export interface ClipEmbeddings {
	clipId: string;
	durationSec: number;
	frames: FrameEmbedding[];
}

/** How one clip fits one sentence. */
export interface ClipFit {
	clipId: string;
	/** Best cosine similarity over the clip's frames. */
	similarity: number;
	/** Share of the sentence's match given to this clip (all clips sum to 1). */
	share: number;
	/** Similarity of each frame, in frame order, for choosing the footage. */
	frameSimilarity: number[];
}

export interface SentenceFit {
	/** Clips best first. */
	fits: ClipFit[];
	/** True when no clip stands out, e.g. "today was rough". */
	unsure: boolean;
}

export function dot(a: number[], b: number[]): number {
	let sum = 0;
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) sum += a[i] * b[i];
	return sum;
}

export function normalize(vector: number[]): number[] {
	const length = Math.sqrt(dot(vector, vector));
	return length > 0 ? vector.map((x) => x / length) : vector;
}

export function softmax(values: number[], scale: number): number[] {
	if (values.length === 0) return [];
	const max = Math.max(...values);
	const exps = values.map((v) => Math.exp((v - max) * scale));
	const total = exps.reduce((sum, v) => sum + v, 0);
	return exps.map((v) => v / total);
}

export interface FitOptions {
	/** Softmax sharpness; the model's own logit scale is a good start. */
	logitScale: number;
	/**
	 * A sentence is unsure when its best clip's share is below this, or
	 * barely ahead of the runner-up.
	 */
	unsureShare: number;
	unsureMargin: number;
	/**
	 * Also ask "which sentence is this clip most about?" and combine both
	 * directions (dual softmax). Stops one clip that looks vaguely like
	 * everything from winning every sentence.
	 */
	dualSoftmax: boolean;
}

/**
 * Scores every clip against every sentence. `sentenceVectors` are unit-length
 * text embeddings, one per sentence.
 */
export function fitSentences(
	sentenceVectors: number[][],
	clips: ClipEmbeddings[],
	options: FitOptions,
): SentenceFit[] {
	const raw = sentenceVectors.map((text) =>
		clips.map((clip) => {
			const frameSimilarity = clip.frames.map((frame) =>
				dot(text, frame.vector),
			);
			return {
				clipId: clip.clipId,
				similarity: frameSimilarity.length ? Math.max(...frameSimilarity) : -1,
				frameSimilarity,
			};
		}),
	);
	const rowShares = raw.map((row) =>
		softmax(
			row.map((fit) => fit.similarity),
			options.logitScale,
		),
	);
	// Per clip, how its similarity is spread over the sentences.
	const columnShares = clips.map((_, c) =>
		softmax(
			raw.map((row) => row[c].similarity),
			options.logitScale,
		),
	);
	return raw.map((row, j) => {
		let shares = rowShares[j];
		if (options.dualSoftmax && raw.length > 1) {
			const combined = row.map((_, c) => rowShares[j][c] * columnShares[c][j]);
			const total = combined.reduce((sum, v) => sum + v, 0);
			shares = total > 0 ? combined.map((v) => v / total) : shares;
		}
		const fits = row
			.map((fit, c) => ({ ...fit, share: shares[c] }))
			.sort((a, b) => b.share - a.share);
		const [best, second] = fits;
		const unsure =
			!best ||
			best.share < options.unsureShare ||
			(second !== undefined &&
				best.share - second.share < options.unsureMargin);
		return { fits, unsure };
	});
}

/**
 * Mixes in the neighbouring sentences' scores. A voiceover stays on a topic
 * for a few sentences, so "my hands are wrecked" after "I finally sent the
 * climb" should lean towards the climbing clips.
 */
export function smoothShares(
	fits: SentenceFit[],
	neighbourWeight: number,
): Array<Map<string, number>> {
	const asMaps = fits.map(
		(fit) => new Map(fit.fits.map((clip) => [clip.clipId, clip.share])),
	);
	return asMaps.map((own, index) => {
		const neighbours = [asMaps[index - 1], asMaps[index + 1]].filter(
			(map): map is Map<string, number> => map !== undefined,
		);
		// Only an unsure sentence borrows from its neighbours: in testing,
		// mixing in neighbours for clear sentences made matches worse.
		const weight = fits[index].unsure ? neighbourWeight : 0;
		const mixed = new Map<string, number>();
		for (const [clipId, share] of own) {
			const around =
				neighbours.length > 0
					? neighbours.reduce((sum, map) => sum + (map.get(clipId) ?? 0), 0) /
						neighbours.length
					: share;
			mixed.set(clipId, (1 - weight) * share + weight * around);
		}
		return mixed;
	});
}
