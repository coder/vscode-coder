import { z } from "zod";

import { isValidDeploymentUrl } from "../common/validation";

import type { Memento } from "vscode";

/** Maximum number of recent URLs to store. */
const MAX_URLS = 10;

const DEPLOYMENT_ACCESS_PREFIX = "coder.access.";
const SURFACED_BANNERS_PREFIX = "coder.surfacedBanners.";
const DISMISSED_SSH_OPTIONS_PREFIX = "coder.dismissedSshOptions.";
const FORWARD_AGENT_CONSENT_PREFIX = "coder.forwardAgentConsent.";
const CONNECTION_FAILURE_PREFIX = "coder.connectionFailure.";
const REMOTE_SSH_MISSING_SHOWN_KEY = "coder.remoteSshMissingShown";

const KeysSchema = z.array(z.string());

const CONNECTION_FAILURE_TTL_MS = 24 * 60 * 60 * 1000;

/** Pending values expire after this duration to guard against stale
 * state from crashes or interrupted reloads. */
const PENDING_TTL_MS = 5 * 60 * 1000;

/**
 * Describes the startup intent when the extension connects to a workspace.
 * - "none":    No explicit intent; ask before starting a stopped workspace.
 * - "start":   User-initiated open/restart; auto-start without prompting.
 * - "update":  User-initiated restart + update; use `coder update` to apply
 *              the latest template version, auto-starting without prompting.
 */
export type StartupMode = "none" | "start" | "update";

interface Stamped<T> {
	value: T;
	setAt: number;
}

export class MementoManager {
	constructor(private readonly memento: Memento) {}

	/**
	 * Add a URL to the history of recently accessed URLs.
	 * Used by the URL picker to show recent deployments.
	 */
	public async addToUrlHistory(url: string): Promise<void> {
		if (url) {
			const history = this.withUrlHistory(url);
			await this.memento.update("urlHistory", history);
		}
	}

	/**
	 * Get the most recently accessed URLs (oldest to newest) with the provided
	 * values appended. Duplicates will be removed.
	 */
	public withUrlHistory(...append: Array<string | undefined>): string[] {
		const val = this.memento.get<string[]>("urlHistory");
		// Drop invalid URLs stored by older versions; sign-in rejects them.
		const urls = new Set(
			Array.isArray(val) ? val.filter(isValidDeploymentUrl) : [],
		);
		for (const url of append) {
			if (url) {
				// It might exist; delete first so it gets appended.
				urls.delete(url);
				urls.add(url);
			}
		}
		// Slice off the head if the list is too large.
		return urls.size > MAX_URLS
			? Array.from(urls).slice(urls.size - MAX_URLS, urls.size)
			: Array.from(urls);
	}

	/** Set the startup mode for the next workspace connection. */
	public async setStartupMode(mode: StartupMode): Promise<void> {
		await this.setStamped("startupMode", mode);
	}

	/**
	 * Read and clear the startup mode.
	 * Returns "none" (the default) when no mode was explicitly set.
	 */
	public async getAndClearStartupMode(): Promise<StartupMode> {
		const value = this.getStamped<StartupMode>("startupMode", PENDING_TTL_MS);
		if (value !== undefined) {
			await this.memento.update("startupMode", undefined);
		}
		return value ?? "none";
	}

	/** Record when a deployment was last accessed, for most-recently-used ordering. */
	public async updateDeploymentAccess(safeHostname: string): Promise<void> {
		await this.memento.update(
			`${DEPLOYMENT_ACCESS_PREFIX}${safeHostname}`,
			new Date().toISOString(),
		);
	}

	public getDeploymentAccess(safeHostname: string): string | undefined {
		return this.memento.get<string>(
			`${DEPLOYMENT_ACCESS_PREFIX}${safeHostname}`,
		);
	}

	/** The pre-multi-deployment URL key, read during legacy migration. */
	public getLegacyUrl(): string | undefined {
		return this.memento.get<string>("url");
	}

	public async clearLegacyUrl(): Promise<void> {
		await this.memento.update("url", undefined);
	}

	/** Whether the missing Remote SSH extension warning was already shown. */
	public hasShownRemoteSshMissing(): boolean {
		return this.memento.get<boolean>(REMOTE_SSH_MISSING_SHOWN_KEY) === true;
	}

	public async setShownRemoteSshMissing(): Promise<void> {
		await this.memento.update(REMOTE_SSH_MISSING_SHOWN_KEY, true);
	}

	public getSurfacedBanners(safeHostname: string): string[] {
		return this.getKeys(SURFACED_BANNERS_PREFIX + safeHostname);
	}

	public addSurfacedBanners(
		safeHostname: string,
		bannerKeys: readonly string[],
	): Promise<void> {
		return this.addKeys(SURFACED_BANNERS_PREFIX + safeHostname, bannerKeys);
	}

	public getDismissedSshOptions(safeHostname: string): string[] {
		return this.getKeys(DISMISSED_SSH_OPTIONS_PREFIX + safeHostname);
	}

	public addDismissedSshOptions(
		safeHostname: string,
		options: readonly string[],
	): Promise<void> {
		return this.addKeys(DISMISSED_SSH_OPTIONS_PREFIX + safeHostname, options);
	}

	/** Whether the user let this deployment enable SSH agent forwarding. */
	public getForwardAgentConsent(safeHostname: string): boolean | undefined {
		const value = this.memento.get<unknown>(
			FORWARD_AGENT_CONSENT_PREFIX + safeHostname,
		);
		return typeof value === "boolean" ? value : undefined;
	}

	public async setForwardAgentConsent(
		safeHostname: string,
		allowed: boolean,
	): Promise<void> {
		await this.memento.update(
			FORWARD_AGENT_CONSENT_PREFIX + safeHostname,
			allowed,
		);
	}

	/** Clear all per-deployment state (access timestamp, stored key sets, connection failure). */
	public async clearDeploymentData(safeHostname: string): Promise<void> {
		await Promise.all(
			[
				DEPLOYMENT_ACCESS_PREFIX,
				SURFACED_BANNERS_PREFIX,
				DISMISSED_SSH_OPTIONS_PREFIX,
				FORWARD_AGENT_CONSENT_PREFIX,
				CONNECTION_FAILURE_PREFIX,
			].map((prefix) => this.memento.update(prefix + safeHostname, undefined)),
		);
	}

	/** Record a failed connection so the next activation offers a support bundle. */
	public async setConnectionFailure(
		safeHostname: string,
		remoteAuthority: string,
	): Promise<void> {
		await this.setStamped(
			CONNECTION_FAILURE_PREFIX + safeHostname,
			remoteAuthority,
		);
	}

	/** The remote authority whose connection failed within the last day. */
	public getConnectionFailure(safeHostname: string): string | undefined {
		return this.getStamped<string>(
			CONNECTION_FAILURE_PREFIX + safeHostname,
			CONNECTION_FAILURE_TTL_MS,
		);
	}

	public async clearConnectionFailure(safeHostname: string): Promise<void> {
		await this.memento.update(
			CONNECTION_FAILURE_PREFIX + safeHostname,
			undefined,
		);
	}

	private getKeys(key: string): string[] {
		const result = KeysSchema.safeParse(this.memento.get<unknown>(key));
		return result.success ? result.data : [];
	}

	/**
	 * Merge keys into a stored set. The read-modify-write lives here so a
	 * future atomic Memento update can be adopted in one place.
	 */
	private async addKeys(key: string, keys: readonly string[]): Promise<void> {
		const existing = this.getKeys(key);
		const merged = new Set([...existing, ...keys]);
		if (merged.size > existing.length) {
			await this.memento.update(key, [...merged]);
		}
	}

	private async setStamped<T>(key: string, value: T): Promise<void> {
		await this.memento.update(key, { value, setAt: Date.now() });
	}

	private getStamped<T>(key: string, ttlMs: number): T | undefined {
		const raw = this.memento.get<Stamped<T>>(key);
		if (raw?.setAt !== undefined && Date.now() - raw.setAt <= ttlMs) {
			return raw.value;
		}
		// Expired or legacy, clean up. Best effort: the value is ignored either way.
		if (raw !== undefined) {
			void this.memento.update(key, undefined).then(undefined, () => undefined);
		}
		return undefined;
	}
}
