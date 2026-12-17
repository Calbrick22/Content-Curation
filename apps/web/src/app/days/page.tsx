"use client";

import dynamic from "next/dynamic";

// Reads IndexedDB, so it renders on the client only.
const DaysScreen = dynamic(
	() => import("@/daily/components/days-screen").then((m) => m.DaysScreen),
	{ ssr: false },
);

export default function DaysPage() {
	return <DaysScreen />;
}
