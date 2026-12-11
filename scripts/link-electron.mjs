import {
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// .vscode/settings.json runs Vitest with dist/electron, the binary on Linux and
// Windows. macOS keeps it inside Electron.app, so link it there.
if (process.platform === "darwin") {
	const require = createRequire(import.meta.url);
	const electronDir = dirname(require.resolve("electron/package.json"));
	const pathFile = join(electronDir, "path.txt");
	const linkPath = join(electronDir, "dist", "electron");

	// path.txt is missing when the binary download was skipped.
	const target = existsSync(pathFile)
		? readFileSync(pathFile, "utf8").trim()
		: undefined;
	const current = lstatSync(linkPath, { throwIfNoEntry: false })
		? readlinkSync(linkPath)
		: undefined;
	if (target !== current) {
		rmSync(linkPath, { force: true });
		if (target) {
			symlinkSync(target, linkPath);
		}
	}
}
