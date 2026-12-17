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

/**
 * Lets Bun load the editor's WASM core (`opencut-wasm`), which the Next.js
 * bundler handles natively. Bun's own .wasm import doesn't wire up the
 * wasm-bindgen glue, so tests that touch media time would fail without this.
 */
plugin({
	name: "opencut-wasm",
	setup(build) {
		build.onLoad({ filter: /opencut_wasm_bg\.wasm$/ }, async ({ path }) => {
			const bytes = await Bun.file(path).arrayBuffer();
			const names = WebAssembly.Module.exports(
				new WebAssembly.Module(bytes),
			).map((entry) => entry.name);
			const glue = JSON.stringify(path.replace(/\.wasm$/, ".js"));
			return {
				contents: [
					`import * as glue from ${glue};`,
					`import { readFileSync } from "node:fs";`,
					`const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(${JSON.stringify(path)})), { "./opencut_wasm_bg.js": glue });`,
					...names.map(
						(name) => `export const ${name} = instance.exports.${name};`,
					),
				].join("\n"),
				loader: "js",
			};
		});
	},
});
