import * as fs from "node:fs/promises";

import { isEnoent } from "../common/fs";

/** Logs grow a few lines at a time, so a read rarely comes close. */
const MAX_BYTES_PER_READ = 1024 * 1024;

/**
 * Reads the lines appended to a log file. A file that shrank was rotated,
 * so reading starts over from its beginning.
 */
export class LogFileReader {
	/** Undefined until the first read, which skips the existing content. */
	private offset: number | undefined;
	private pendingRead: Promise<unknown> = Promise.resolve();

	public constructor(private readonly logPath: string) {}

	/** Lines completed since the last call. Concurrent calls run in turn. */
	public readNewLines(): Promise<string[]> {
		const read = this.pendingRead.then(() => this.readFromOffset());
		this.pendingRead = read.catch(() => undefined);
		return read;
	}

	private async readFromOffset(): Promise<string[]> {
		const size = await this.getFileSize();
		if (this.offset === undefined) {
			this.offset = size;
			return [];
		}
		if (size < this.offset) {
			this.offset = 0;
		}
		const length = Math.min(size - this.offset, MAX_BYTES_PER_READ);
		if (length === 0) {
			return [];
		}
		const bytes = await this.readBytes(this.offset, length);
		const end = bytes.lastIndexOf("\n") + 1;
		// Leave a partial line for the next read, unless it fills the whole read.
		this.offset +=
			end === 0 && bytes.length === MAX_BYTES_PER_READ ? bytes.length : end;
		return bytes.toString("utf8", 0, end).split(/\r?\n/).slice(0, -1);
	}

	/**
	 * Opens the file only for the read. On Windows, Node opens files with
	 * FILE_SHARE_DELETE, so the handle never blocks a rotation's rename:
	 * https://github.com/libuv/libuv/blob/38a2ba80088ef38d968cfbf05455adcedd35919f/src/win/fs.c#L510
	 */
	private async readBytes(position: number, length: number): Promise<Buffer> {
		const handle = await fs.open(this.logPath, "r");
		try {
			const buffer = Buffer.alloc(length);
			const { bytesRead } = await handle.read(buffer, 0, length, position);
			return buffer.subarray(0, bytesRead);
		} finally {
			await handle.close();
		}
	}

	/**
	 * A missing file (not created yet, or mid-rotation) has size 0. Other
	 * errors, like EBUSY on Windows, throw so the offset is kept.
	 */
	private async getFileSize(): Promise<number> {
		try {
			return (await fs.stat(this.logPath)).size;
		} catch (error) {
			if (isEnoent(error)) {
				return 0;
			}
			throw error;
		}
	}
}
