/**
 * Turbopack loader: turns a text file (the runtime prompts) into a module
 * whose default export is the file's contents.
 */
module.exports = function textLoader(source) {
	return `export default ${JSON.stringify(source)};`;
};
