"use client";

import dynamic from "next/dynamic";

// The editor core touches browser-only APIs (IndexedDB, WASM, workers), so
// this screen renders on the client only.
const TodayScreen = dynamic(
	() => import("@/daily/components/today-screen").then((m) => m.TodayScreen),
	{ ssr: false },
);

export default function TodayPage() {
	return <TodayScreen />;
}
