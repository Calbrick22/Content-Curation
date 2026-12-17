export const SITE_URL =
	process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

export const SITE_INFO = {
	title: "Daily Cut",
	description:
		"Turn today's clips and a voiceover into a short video. Built on OpenCut.",
	url: SITE_URL,
	favicon: "/favicon.ico",
};

export const DEFAULT_LOGO_URL = "/logos/daily-cut/logo.svg";
