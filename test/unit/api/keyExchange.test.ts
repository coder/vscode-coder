import fs from "node:fs/promises";
import https from "node:https";
import tls from "node:tls";
import { ProxyAgent } from "proxy-agent";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { WebSocketServer } from "ws";

import { CoderApi } from "@/api/coderApi";
import { createHttpAgent } from "@/api/httpAgent";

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
	let ca: Buffer;
	let origin: string;
	let server: https.Server;

	beforeAll(async () => {
		ca = await fs.readFile(certPath);
		vi.mocked(createHttpAgent).mockResolvedValue(
			new ProxyAgent({ ca, getProxyForUrl: () => "" }),
		);
		server = https.createServer(
			{
				key: await fs.readFile(getFixturePath("tls", "self-signed.key")),
				cert: ca,
				ecdhCurve: TEST_ECDH_CURVE,
			},
			(req, res) => {
				if (req.url === "/old") {
					res.writeHead(302, { location: "/new" });
				}
				res.end();
			},
		);
		new WebSocketServer({ server }).on("connection", (ws) => ws.close());
		// The fixture certificate is issued for localhost.
		await new Promise<void>((resolve) =>
			server.listen(0, "localhost", resolve),
		);
		origin = `https://localhost:${(server.address() as AddressInfo).port}`;
	});

	afterAll(() => server.close());

	function get(options: https.RequestOptions): Promise<number | undefined> {
		return new Promise((resolve, reject) =>
			https
				.get(`${origin}/`, options, (res) => resolve(res.statusCode))
				.on("error", reject),
		);
	}

	function createApi(): CoderApi {
		new MockConfigurationProvider();
		const api = CoderApi.create(origin, "token", createMockLogger());
		onTestFinished(() => api.dispose());
		return api;
	}

	it("fails the handshake without the requested groups", async () => {
		await expect(get({ ca })).rejects.toThrow(/HANDSHAKE_FAILURE/);
	});

	it("offers the groups on REST requests, across redirects", async () => {
		const response = await createApi().getAxiosInstance().get("/old");

		expect(response.status).toBe(200);
	});

	it("offers the groups on WebSocket connections", async () => {
		const socket = await createApi().watchBuildLogsByBuildId("build", []);

		await expect(socket.opened).resolves.toBeUndefined();
	});

	it("offers the groups from our own agent", async () => {
		clearProxyEnv();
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
