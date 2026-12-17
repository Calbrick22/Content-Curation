/**
 * Lets Bun (tests and the eval harness) import .md files as strings, the same
 * way the Next.js build does with raw-loader.
 */
import { plugin } from "bun";

plugin({
	name: "markdown-as-text",
	setup(build) {
		build.onLoad({ filter: /\.md$/ }, async ({ path }) => ({
			contents: `export default ${JSON.stringify(await Bun.file(path).text())};`,
			loader: "js",
		}));
	},
});
