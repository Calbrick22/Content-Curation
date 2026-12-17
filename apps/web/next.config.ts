import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	compiler: {
		// Keep server logs that matter: AI usage is logged with console.info.
		removeConsole:
			process.env.NODE_ENV === "production"
				? { exclude: ["error", "warn", "info"] }
				: false,
	},
	turbopack: {
		rules: {
			// Runtime prompts (src/ai/prompts/*.md) are bundled as strings.
			"*.md": {
				loaders: ["./scripts/text-loader.cjs"],
				as: "*.js",
			},
		},
	},
	reactStrictMode: true,
	productionBrowserSourceMaps: true,
	output: "standalone",
	images: {
		remotePatterns: [
			{ protocol: "https", hostname: "api.iconify.design" },
			{ protocol: "https", hostname: "api.simplesvg.com" },
			{ protocol: "https", hostname: "api.unisvg.com" },
			{ protocol: "https", hostname: "cdn.brandfetch.io" },
		],
	},
};

export default nextConfig;
