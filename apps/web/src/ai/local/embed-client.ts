import type { LocalMatchModelKey } from "../config";
import type { EmbedRequest, EmbedResponse } from "./embed-worker";

/*
 * Promise wrapper around the embedding worker. One worker for the page; the
 * model stays loaded between drafts.
 */

type Pending = {
	resolve: (response: Extract<EmbedResponse, { type: "done" }>) => void;
	reject: (error: Error) => void;
	onProgress?: (loaded: number, total: number) => void;
};

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
	if (worker) return worker;
	worker = new Worker(new URL("./embed-worker.ts", import.meta.url), {
		type: "module",
	});
	worker.onmessage = (event: MessageEvent<EmbedResponse>) => {
		const message = event.data;
		const waiting = pending.get(message.id);
		if (!waiting) return;
		if (message.type === "progress") {
			waiting.onProgress?.(message.loaded, message.total);
			return;
		}
		pending.delete(message.id);
		if (message.type === "error") waiting.reject(new Error(message.message));
		else waiting.resolve(message);
	};
	worker.onerror = (event) => {
		const error = new Error(event.message || "The matching model crashed.");
		for (const waiting of pending.values()) waiting.reject(error);
		pending.clear();
		worker?.terminate();
		worker = null;
	};
	return worker;
}

type RequestBody = EmbedRequest extends infer R
	? R extends { id: number }
		? Omit<R, "id">
		: never
	: never;

function send(
	body: RequestBody,
	onProgress?: (loaded: number, total: number) => void,
): Promise<Extract<EmbedResponse, { type: "done" }>> {
	const id = nextId++;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, onProgress });
		getWorker().postMessage({ ...body, id } as EmbedRequest);
	});
}

/** Loads the model, downloading it the first time. Returns the device used. */
export async function loadMatchModel(
	model: LocalMatchModelKey,
	onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
	const response = await send({ type: "load", model }, onProgress);
	return response.device ?? "wasm";
}

export async function embedJpegs(jpegs: Blob[]): Promise<number[][]> {
	if (jpegs.length === 0) return [];
	return (await send({ type: "images", jpegs })).vectors ?? [];
}

export async function embedTexts(texts: string[]): Promise<number[][]> {
	if (texts.length === 0) return [];
	return (await send({ type: "texts", texts })).vectors ?? [];
}
