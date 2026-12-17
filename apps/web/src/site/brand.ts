// On Vercel, fall back to the project's production address so links in the
// page metadata point at the live site without any setup.
const vercelHost = process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;

export const SITE_URL =
	process.env.NEXT_PUBLIC_SITE_URL ??
	(vercelHost ? `https://${vercelHost}` : "http://localhost:3000");

export const SITE_INFO = {
	title: "Daily Cut",
	description:
		"Turn today's clips and a voiceover into a short video. Built on OpenCut.",
	url: SITE_URL,
	favicon: "/favicon.ico",
};

export const DEFAULT_LOGO_URL = "/logos/daily-cut/logo.svg";
