import { setTimeout } from "node:timers/promises";

const ATTEMPTS = 4;

/** Retries a download, waiting 5s, 10s and then 20s, before giving up. */
export async function retry(download) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await download();
		} catch (error) {
			if (attempt === ATTEMPTS) {
				throw error;
			}
			const seconds = 5 * 2 ** (attempt - 1);
			console.warn(error, `\nRetrying in ${seconds}s...`);
			await setTimeout(seconds * 1000);
		}
	}
}
