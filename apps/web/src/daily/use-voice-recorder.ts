"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createAudioContext } from "@/media/audio";
import type { VoiceRecording } from "./day-session";

export type RecorderStatus = "idle" | "requesting" | "recording" | "error";

// Chrome and Firefox record Opus in WebM; Safari (including iOS) records
// AAC in MP4. Each browser decodes what it records, which is all we need.
const MIME_TYPE_PREFERENCE = [
	"audio/webm;codecs=opus",
	"audio/webm",
	"audio/mp4;codecs=mp4a.40.2",
	"audio/mp4",
];

function pickMimeType(): string | undefined {
	if (typeof MediaRecorder === "undefined") return undefined;
	return MIME_TYPE_PREFERENCE.find((type) =>
		MediaRecorder.isTypeSupported(type),
	);
}

function describeMicrophoneError(error: unknown): string {
	if (!window.isSecureContext) {
		return "Recording needs a secure (https) connection.";
	}
	if (error instanceof DOMException) {
		if (error.name === "NotAllowedError" || error.name === "SecurityError") {
			return "Microphone access is blocked. Allow it for this site in your browser settings, then try again.";
		}
		if (
			error.name === "NotFoundError" ||
			error.name === "OverconstrainedError"
		) {
			return "No microphone was found.";
		}
		if (error.name === "NotReadableError") {
			return "The microphone is being used by another app. Close it and try again.";
		}
	}
	return error instanceof Error ? error.message : "Couldn't start recording.";
}

interface WakeLockSentinelLike {
	release: () => Promise<void>;
}

export function useVoiceRecorder({
	maxDurationSec,
	onRecorded,
}: {
	maxDurationSec: number;
	onRecorded: (recording: VoiceRecording) => void;
}) {
	const [status, setStatus] = useState<RecorderStatus>("idle");
	const [error, setError] = useState<string | null>(null);
	const [elapsedSec, setElapsedSec] = useState(0);
	const [level, setLevel] = useState(0);

	const recorderRef = useRef<MediaRecorder | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const audioContextRef = useRef<AudioContext | null>(null);
	const frameRef = useRef<number | null>(null);
	const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
	const onRecordedRef = useRef(onRecorded);
	onRecordedRef.current = onRecorded;

	const releaseResources = useCallback(() => {
		if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
		frameRef.current = null;
		for (const track of streamRef.current?.getTracks() ?? []) track.stop();
		streamRef.current = null;
		void audioContextRef.current?.close().catch(() => {});
		audioContextRef.current = null;
		void wakeLockRef.current?.release().catch(() => {});
		wakeLockRef.current = null;
		setLevel(0);
	}, []);

	useEffect(() => {
		return () => {
			if (recorderRef.current?.state === "recording") {
				recorderRef.current.onstop = null;
				recorderRef.current.stop();
			}
			releaseResources();
		};
	}, [releaseResources]);

	const stop = useCallback(() => {
		if (recorderRef.current?.state === "recording") recorderRef.current.stop();
	}, []);

	const start = useCallback(async () => {
		if (status === "recording" || status === "requesting") return;
		setError(null);
		setElapsedSec(0);

		if (
			!navigator.mediaDevices?.getUserMedia ||
			typeof MediaRecorder === "undefined"
		) {
			setStatus("error");
			setError(
				window.isSecureContext
					? "This browser can't record audio."
					: "Recording needs a secure (https) connection.",
			);
			return;
		}

		// Created inside the tap so iOS lets it run.
		const audioContext = createAudioContext();
		audioContextRef.current = audioContext;
		setStatus("requesting");

		let stream: MediaStream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					channelCount: 1,
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
				},
			});
		} catch (err) {
			releaseResources();
			setStatus("error");
			setError(describeMicrophoneError(err));
			return;
		}
		streamRef.current = stream;

		const mimeType = pickMimeType();
		let recorder: MediaRecorder;
		try {
			recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
		} catch (err) {
			releaseResources();
			setStatus("error");
			setError(describeMicrophoneError(err));
			return;
		}
		recorderRef.current = recorder;

		const chunks: Blob[] = [];
		recorder.ondataavailable = (event) => {
			if (event.data.size > 0) chunks.push(event.data);
		};
		recorder.onstop = () => {
			const type = recorder.mimeType || mimeType || "audio/webm";
			releaseResources();
			setStatus("idle");
			recorderRef.current = null;
			if (chunks.length === 0) {
				setError("Nothing was recorded. Try again.");
				return;
			}
			onRecordedRef.current({
				blob: new Blob(chunks, { type }),
				mimeType: type,
			});
		};

		// Level meter and timer.
		await audioContext.resume().catch(() => {});
		const analyser = audioContext.createAnalyser();
		analyser.fftSize = 1024;
		audioContext.createMediaStreamSource(stream).connect(analyser);
		const samples = new Float32Array(analyser.fftSize);
		const startedAt = performance.now();
		const tick = () => {
			analyser.getFloatTimeDomainData(samples);
			let sum = 0;
			for (const sample of samples) sum += sample * sample;
			const rms = Math.sqrt(sum / samples.length);
			setLevel(Math.min(1, rms * 4));
			const elapsed = (performance.now() - startedAt) / 1000;
			setElapsedSec(elapsed);
			if (elapsed >= maxDurationSec) {
				stop();
				return;
			}
			frameRef.current = requestAnimationFrame(tick);
		};
		frameRef.current = requestAnimationFrame(tick);

		// Keep the screen on while talking, where supported.
		const wakeLock = (
			navigator as Navigator & {
				wakeLock?: {
					request: (type: "screen") => Promise<WakeLockSentinelLike>;
				};
			}
		).wakeLock;
		wakeLock
			?.request("screen")
			.then((sentinel) => {
				wakeLockRef.current = sentinel;
			})
			.catch(() => {});

		recorder.start(1000);
		setStatus("recording");
	}, [maxDurationSec, releaseResources, status, stop]);

	return { status, error, elapsedSec, level, start, stop };
}
