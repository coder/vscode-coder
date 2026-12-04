import fs from "node:fs/promises";
import https from "node:https";
import tls from "node:tls";
import { ProxyAgent } from "proxy-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";

import { CoderApi } from "@/api/coderApi";
import { createHttpAgent } from "@/api/httpAgent";
import { CrossOriginRedirectError } from "@/error/crossOriginRedirectError";

import { startRecordingServer } from "../../mocks/recordingServer";
import {
	clearProxyEnv,
	config,
	createMockLogger,
	MockConfigurationProvider,
} from "../../mocks/testHelpers";
import { getFixturePath } from "../../utils/fixtures";

import type { AddressInfo } from "node:net";

/**
 * Electron 44 already offers the preferred groups by default, so the
 * handshakes below request P-521, which BoringSSL never offers on its own.
 */
const TEST_ECDH_CURVE = "P-521";

vi.mock("@/api/keyExchange", async (importActual) => ({
	...(await importActual<typeof import("@/api/keyExchange")>()),
	getEcdhCurve: vi.fn(() => TEST_ECDH_CURVE),
}));

// Stands in for the agent VS Code swaps in under `http.proxySupport: override`,
// which keeps only `ca` from our TLS options.
vi.mock("@/api/httpAgent", async (importActual) => ({
	...(await importActual<typeof import("@/api/httpAgent")>()),
	createHttpAgent: vi.fn(),
}));

describe("TLS key exchange", () => {
	const certPath = getFixturePath("tls", "self-signed.crt");

	/**
	 * Serves HTTPS and WebSocket with only the test groups. `redirects` maps a
	 * path to a 302 location; every other path answers 200.
	 */
	async function setup(redirects: Record<string, string> = {}) {
		const ca = await fs.readFile(certPath);
		vi.mocked(createHttpAgent).mockResolvedValue(
			new ProxyAgent({ ca, getProxyForUrl: () => "" }),
		);
		const server = https.createServer(
			{
				key: await fs.readFile(getFixturePath("tls", "self-signed.key")),
				cert: ca,
				ecdhCurve: TEST_ECDH_CURVE,
			},
			(req, res) => {
				const location = redirects[req.url ?? ""];
				if (location) {
					res.writeHead(302, { location });
				}
				res.end();
			},
		);
		new WebSocketServer({ server }).on("connection", (ws) => ws.close());
		onTestFinished(
			() => new Promise<void>((resolve) => server.close(() => resolve())),
		);
		// The fixture certificate is issued for localhost.
		await new Promise<void>((resolve) =>
			server.listen(0, "localhost", resolve),
		);
		const origin = `https://localhost:${(server.address() as AddressInfo).port}`;

		const get = (options: https.RequestOptions) =>
			new Promise<number | undefined>((resolve, reject) =>
				https
					.get(`${origin}/`, options, (res) => resolve(res.statusCode))
					.on("error", reject),
			);
		const createApi = () => {
			new MockConfigurationProvider();
			const api = CoderApi.create(origin, "token", createMockLogger());
			onTestFinished(() => api.dispose());
			return api;
		};
		return { ca, get, createApi };
	}

	it("fails the handshake without the requested groups", async () => {
		const { ca, get } = await setup();

		await expect(get({ ca })).rejects.toThrow(/HANDSHAKE_FAILURE/);
	});

	it("offers the groups on REST requests, across redirects", async () => {
		const { createApi } = await setup({ "/old": "/new" });

		const response = await createApi().getAxiosInstance().get("/old");

		expect(response.status).toBe(200);
	});

	it("refuses REST redirects to another origin", async () => {
		const elsewhere = await startRecordingServer();
		const { createApi } = await setup({ "/moved": `${elsewhere.origin}/api` });

		await expect(
			createApi().getAxiosInstance().get("/moved"),
		).rejects.toBeInstanceOf(CrossOriginRedirectError);
		expect(elsewhere.requests).toHaveLength(0);
	});

	it("offers the groups on WebSocket connections", async () => {
		const { createApi } = await setup();

		const socket = await createApi().watchBuildLogsByBuildId("build", []);

		await expect(socket.opened).resolves.toBeUndefined();
	});

	it("offers the groups from our own agent", async () => {
		clearProxyEnv();
		const { get } = await setup();
		const { createHttpAgent: createRealAgent } =
			await vi.importActual<typeof import("@/api/httpAgent")>(
				"@/api/httpAgent",
			);
		const agent = await createRealAgent(
			config({ "coder.tlsCaFile": certPath }),
		);

		await expect(get({ agent })).resolves.toBe(200);
	});
});

describe("getEcdhCurve", () => {
	// Re-imported so each test runs the probe, bypassing the mock above.
	async function probe(): Promise<string | undefined> {
		vi.resetModules();
		const actual =
			await vi.importActual<typeof import("@/api/keyExchange")>(
				"@/api/keyExchange",
			);
		return actual.getEcdhCurve();
	}

	it("prefers the post-quantum hybrid group when the runtime supports it", async () => {
		await expect(probe()).resolves.toBe("X25519MLKEM768:X25519:P-256:P-384");
	});

	it("keeps the runtime default when the runtime rejects the groups", async () => {
		vi.spyOn(tls, "createSecureContext").mockImplementationOnce(() => {
			throw new Error("Failed to set ECDH curve");
		});

		await expect(probe()).resolves.toBeUndefined();
	});
});
