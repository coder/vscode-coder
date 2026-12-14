import axios, { type AxiosInstance } from "axios";
import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as vscode from "vscode";

import { AuthInterceptor } from "@/api/authInterceptor";
import { SessionStore } from "@/deployment/sessionStore";
import {
	McpServerProvider,
	registerMcpServerProvider,
} from "@/mcp/mcpServerProvider";
import { MementoManager } from "@/storage/mementoManager";
import { SecretsManager } from "@/storage/secretsManager";

import { createMockServiceContainer } from "../../mocks/serviceContainer";
import {
	createMockLogger,
	createMockUser,
	flushPromises,
	InMemoryMemento,
	InMemorySecretStorage,
	MockConfigurationProvider,
	MockOAuthSessionManager,
} from "../../mocks/testHelpers";

import type {
	Experiment,
	OAuth2ProtectedResourceMetadata,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "@/api/coderApi";
import type { OAuthSessionManager } from "@/oauth/sessionManager";

const metadata: OAuth2ProtectedResourceMetadata = {
	resource: "https://coder.example.com/api/experimental/mcp/http",
	authorization_servers: ["https://coder.example.com"],
};

const METADATA_PATH =
	"/.well-known/oauth-protected-resource/api/experimental/mcp/http";

function deployment(host = "coder.example.com") {
	return { url: `https://${host}`, safeHostname: host };
}

function setup() {
	const config = new MockConfigurationProvider();
	const get = vi.fn<(url: string) => Promise<unknown>>();
	get.mockResolvedValue({ status: 200, data: metadata });
	const client = {
		getExperiments: vi.fn<() => Promise<Experiment[]>>(),
		getAxiosInstance: () => ({ get }) as unknown as AxiosInstance,
	};
	client.getExperiments.mockResolvedValue(["mcp-server-http"]);
	const session = new SessionStore();
	const provider = new McpServerProvider(client, session, createMockLogger());
	const onChange = vi.fn();
	provider.onDidChangeMcpServerDefinitions(onChange);
	onTestFinished(() => provider.dispose());
	return { client, config, get, onChange, provider, session };
}

function serverUrls(provider: McpServerProvider): string[] {
	return provider
		.provideMcpServerDefinitions()
		.map((definition) => definition.uri.toString());
}

async function signIn(session: SessionStore, host?: string): Promise<void> {
	session.signIn(deployment(host), createMockUser());
	await flushPromises();
}

describe("McpServerProvider", () => {
	it("offers nothing while signed out", () => {
		const { provider } = setup();

		expect(provider.provideMcpServerDefinitions()).toEqual([]);
	});

	it("offers the deployment's MCP endpoint when both gates pass", async () => {
		const { get, onChange, provider, session } = setup();

		await signIn(session);

		expect(get.mock.calls[0][0]).toBe(METADATA_PATH);
		expect(serverUrls(provider)).toEqual([
			"https://coder.example.com/api/experimental/mcp/http",
		]);
		expect(provider.provideMcpServerDefinitions()[0].label).toBe("Coder");
		expect(onChange).toHaveBeenCalled();
	});

	it("offers nothing without the mcp-server-http experiment", async () => {
		const { client, get, provider, session } = setup();
		client.getExperiments.mockResolvedValue(["oauth2"]);

		await signIn(session);

		expect(get).not.toHaveBeenCalled();
		expect(provider.provideMcpServerDefinitions()).toEqual([]);
	});

	it.each([
		[404, metadata],
		[200, "<html>Sign in</html>"],
		[200, { resource: metadata.resource, authorization_servers: [] }],
		[200, { ...metadata, resource: "not a URL" }],
		[200, { ...metadata, authorization_servers: ["not a URL"] }],
	])(
		"rejects unavailable or malformed metadata (%i, %j)",
		async (status, data) => {
			const { get, provider, session } = setup();
			get.mockResolvedValue({ status, data });
			await signIn(session);
			expect(serverUrls(provider)).toEqual([]);
		},
	);

	it("does not trigger session recovery for a metadata-only 401", async () => {
		const { client, session, provider } = setup();
		const fetch = vi
			.fn()
			.mockResolvedValue(Response.json(metadata, { status: 401 }));
		const instance = axios.create({
			baseURL: deployment().url,
			adapter: "fetch",
			env: { fetch },
		});
		client.getAxiosInstance = () => instance;
		const oauth = new MockOAuthSessionManager();
		const secretsManager = new SecretsManager(
			new InMemorySecretStorage(),
			new MementoManager(new InMemoryMemento()),
			createMockLogger(),
		);
		const interceptor = new AuthInterceptor(
			{
				...client,
				hasAuthConfigChangedSince: () => false,
			} as unknown as CoderApi,
			oauth as unknown as OAuthSessionManager,
			createMockServiceContainer({ secretsManager }),
		);
		onTestFinished(() => interceptor.dispose());

		await signIn(session);
		await setImmediate();
		expect(fetch).toHaveBeenCalledOnce();
		expect(oauth.canRefreshOAuthSession).not.toHaveBeenCalled();
		expect(serverUrls(provider)).toEqual([]);
	});

	it("offers nothing when the experiments request fails", async () => {
		const { client, provider, session } = setup();
		client.getExperiments.mockRejectedValue(new Error("network"));

		await signIn(session);

		expect(provider.provideMcpServerDefinitions()).toEqual([]);
	});

	it("removes the server on sign-out", async () => {
		const { onChange, provider, session } = setup();
		await signIn(session);
		onChange.mockClear();

		session.signOut(deployment());
		await flushPromises();

		expect(provider.provideMcpServerDefinitions()).toEqual([]);
		expect(onChange).toHaveBeenCalledOnce();
	});

	it("switches to the new deployment's endpoint", async () => {
		const { provider, session } = setup();
		await signIn(session, "first.example.com");

		await signIn(session, "second.example.com");

		expect(serverUrls(provider)).toEqual([
			"https://second.example.com/api/experimental/mcp/http",
		]);
	});

	it("ignores a check that a deployment switch superseded", async () => {
		const { client, provider, session } = setup();
		let resolveFirst: (experiments: Experiment[]) => void = () => {};
		client.getExperiments.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveFirst = resolve;
			}),
		);
		session.signIn(deployment("first.example.com"), createMockUser());
		client.getExperiments.mockResolvedValueOnce([]);
		await signIn(session, "second.example.com");

		resolveFirst(["mcp-server-http"]);
		await flushPromises();

		expect(provider.provideMcpServerDefinitions()).toEqual([]);
	});

	it("skips discovery while disabled and retries on enable", async () => {
		const { client, config, get, onChange, provider, session } = setup();
		config.set("coder.mcpServer.enabled", false);
		await signIn(session);
		expect(client.getExperiments).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();

		client.getExperiments.mockRejectedValueOnce(new Error("network"));
		config.set("coder.mcpServer.enabled", true);
		await flushPromises();
		expect(serverUrls(provider)).toEqual([]);

		config.set("coder.mcpServer.enabled", false);
		config.set("coder.mcpServer.enabled", true);
		await flushPromises();
		expect(serverUrls(provider)).toHaveLength(1);
		config.set("coder.mcpServer.enabled", false);
		expect(serverUrls(provider)).toEqual([]);
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it("does not continue stale discovery after a rapid disable and enable", async () => {
		const { client, config, get, provider, session } = setup();
		const first = Promise.withResolvers<Experiment[]>();
		client.getExperiments
			.mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce([]);
		await signIn(session);
		config.set("coder.mcpServer.enabled", false);
		config.set("coder.mcpServer.enabled", true);
		first.resolve(["mcp-server-http"]);
		await flushPromises();
		expect(get).not.toHaveBeenCalled();
		expect(serverUrls(provider)).toEqual([]);
	});

	it("ignores pending metadata after a rapid disable and enable", async () => {
		const { client, config, get, provider, session } = setup();
		const first = Promise.withResolvers<unknown>();
		get.mockReturnValueOnce(first.promise);
		await signIn(session);
		client.getExperiments.mockResolvedValueOnce([]);
		config.set("coder.mcpServer.enabled", false);
		config.set("coder.mcpServer.enabled", true);
		first.resolve({ status: 200, data: metadata });
		await flushPromises();
		expect(serverUrls(provider)).toEqual([]);
	});
});

describe("registerMcpServerProvider", () => {
	beforeEach(() => {
		vi.mocked(vscode.lm.registerMcpServerDefinitionProvider).mockClear();
	});

	it("registers the provider under the contributed id", () => {
		const registration = registerMcpServerProvider(
			{ getExperiments: vi.fn(), getAxiosInstance: vi.fn() },
			new SessionStore(),
			createMockLogger(),
		);
		onTestFinished(() => registration?.dispose());

		expect(registration).toBeDefined();
		expect(vscode.lm.registerMcpServerDefinitionProvider).toHaveBeenCalledWith(
			"coder",
			expect.any(McpServerProvider),
		);
	});

	it("returns undefined when the editor lacks the MCP API", () => {
		vi.mocked(
			vscode.lm.registerMcpServerDefinitionProvider,
		).mockImplementationOnce(() => {
			throw new TypeError("not a function");
		});

		const registration = registerMcpServerProvider(
			{ getExperiments: vi.fn(), getAxiosInstance: vi.fn() },
			new SessionStore(),
			createMockLogger(),
		);

		expect(registration).toBeUndefined();
	});
});
