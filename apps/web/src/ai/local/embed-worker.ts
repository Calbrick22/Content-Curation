/// <reference lib="webworker" />
import type { LocalMatchModelKey } from "../config";
import { type Embedder, loadEmbedder, RawImage } from "./embedder";

/*
 * Runs the matching model off the main thread. The model downloads once
 * (Transformers.js keeps it in the browser's cache) and then works offline.
 */

export type EmbedRequest =
	| { id: number; type: "load"; model: LocalMatchModelKey }
	| { id: number; type: "images"; jpegs: Blob[] }
	| { id: number; type: "texts"; texts: string[] };

export type EmbedResponse =
	| { id: number; type: "progress"; loaded: number; total: number }
	| { id: number; type: "done"; vectors?: number[][]; device?: string }
	| { id: number; type: "error"; message: string };

let embedder: Promise<Embedder> | null = null;
let loadedModel: LocalMatchModelKey | null = null;
let device = "wasm";
const fileBytes = new Map<string, { loaded: number; total: number }>();

function post(message: EmbedResponse) {
	self.postMessage(message);
}

async function load(id: number, model: LocalMatchModelKey): Promise<Embedder> {
	if (embedder && loadedModel === model) return embedder;
	loadedModel = model;
	const hasWebGpu =
		typeof navigator !== "undefined" &&
		"gpu" in navigator &&
		Boolean(
			await (
				navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }
			).gpu
				.requestAdapter()
				.catch(() => null),
		);
	device = hasWebGpu ? "webgpu" : "wasm";
	embedder = loadEmbedder(model, {
		device: hasWebGpu ? "webgpu" : "wasm",
		onProgress: (info) => {
			if (!info.file || info.total === undefined) return;
			fileBytes.set(info.file, {
				loaded: info.loaded ?? 0,
				total: info.total,
			});
			let loaded = 0;
			let total = 0;
			for (const bytes of fileBytes.values()) {
				loaded += bytes.loaded;
				total += bytes.total;
			}
			post({ id, type: "progress", loaded, total });
		},
	}).catch((error) => {
		embedder = null;
		throw error;
	});
	return embedder;
}

self.onmessage = async (event: MessageEvent<EmbedRequest>) => {
	const request = event.data;
	try {
		if (request.type === "load") {
			await load(request.id, request.model);
			post({ id: request.id, type: "done", device });
			return;
		}
		if (!embedder) throw new Error("Model not loaded.");
		const model = await embedder;
		if (request.type === "images") {
			const images = await Promise.all(
				request.jpegs.map((jpeg) => RawImage.fromBlob(jpeg)),
			);
			post({
				id: request.id,
				type: "done",
				vectors: await model.embedImages(images),
			});
		} else {
			post({
				id: request.id,
				type: "done",
				vectors: await model.embedTexts(request.texts),
			});
		}
	} catch (error) {
		post({
			id: request.id,
			type: "error",
			message: error instanceof Error ? error.message : String(error),
		});
	}
};
