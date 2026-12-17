import {
	AutoProcessor,
	AutoTokenizer,
	CLIPTextModelWithProjection,
	CLIPVisionModelWithProjection,
	type PreTrainedModel,
	type PreTrainedTokenizer,
	type Processor,
	RawImage,
	SiglipTextModel,
	SiglipVisionModel,
	type Tensor,
} from "@huggingface/transformers";
import {
	LOCAL_MATCH_DTYPE,
	LOCAL_MATCH_MODELS,
	type LocalMatchModelKey,
} from "../config";

/*
 * Image and text embeddings with Transformers.js. The same code runs in the
 * browser's worker and in Bun for the eval; only how images are read differs.
 */

export interface Embedder {
	model: LocalMatchModelKey;
	/** Unit-length vectors, one per image. */
	embedImages(images: RawImage[]): Promise<number[][]>;
	/** Unit-length vectors, one per text. */
	embedTexts(texts: string[]): Promise<number[][]>;
}

export interface LoadOptions {
	device?: "webgpu" | "wasm" | "cpu" | "auto";
	onProgress?: (info: {
		status?: string;
		file?: string;
		loaded?: number;
		total?: number;
	}) => void;
}

function rows(tensor: Tensor): number[][] {
	const [count, size] = tensor.dims;
	const data = tensor.data as Float32Array;
	return Array.from({ length: count }, (_, row) => {
		const vector = Array.from(data.subarray(row * size, (row + 1) * size));
		const length = Math.hypot(...vector);
		return length > 0 ? vector.map((x) => x / length) : vector;
	});
}

export async function loadEmbedder(
	key: LocalMatchModelKey,
	{ device = "auto", onProgress }: LoadOptions = {},
): Promise<Embedder> {
	const spec = LOCAL_MATCH_MODELS[key];
	const options = {
		dtype: LOCAL_MATCH_DTYPE,
		device,
		progress_callback: onProgress,
	} as Record<string, unknown>;
	const isClip = spec.kind === "clip";
	const [tokenizer, processor, textModel, visionModel] = (await Promise.all([
		AutoTokenizer.from_pretrained(spec.id, {
			progress_callback: onProgress,
		}),
		AutoProcessor.from_pretrained(spec.id, { progress_callback: onProgress }),
		(isClip ? CLIPTextModelWithProjection : SiglipTextModel).from_pretrained(
			spec.id,
			options,
		),
		(isClip
			? CLIPVisionModelWithProjection
			: SiglipVisionModel
		).from_pretrained(spec.id, options),
	])) as [PreTrainedTokenizer, Processor, PreTrainedModel, PreTrainedModel];

	// Small batches keep memory low on a phone.
	const BATCH = 4;

	return {
		model: key,
		async embedImages(images) {
			const out: number[][] = [];
			for (let i = 0; i < images.length; i += BATCH) {
				const inputs = await processor(images.slice(i, i + BATCH));
				const result = (await visionModel(inputs)) as Record<string, Tensor>;
				out.push(...rows(isClip ? result.image_embeds : result.pooler_output));
			}
			return out;
		},
		async embedTexts(texts) {
			const out: number[][] = [];
			for (let i = 0; i < texts.length; i += BATCH * 4) {
				// SigLIP was trained on text padded to 64 tokens.
				const inputs = tokenizer(texts.slice(i, i + BATCH * 4), {
					padding: isClip ? true : "max_length",
					truncation: true,
					...(isClip ? {} : { max_length: 64 }),
				});
				const result = (await textModel(inputs)) as Record<string, Tensor>;
				out.push(...rows(isClip ? result.text_embeds : result.pooler_output));
			}
			return out;
		},
	};
}

export { RawImage };
