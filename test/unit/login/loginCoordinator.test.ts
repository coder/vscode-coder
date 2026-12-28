import axios, { type CreateAxiosDefaults } from "axios";
import { describe, expect, it, vi, type Mock } from "vitest";
import * as vscode from "vscode";

import { HttpStatusCode } from "@/api/httpStatusCode";
import { toSafeHost } from "@/common/url";
import { CrossOriginRedirectError } from "@/error/crossOriginRedirectError";
import { getHeaders } from "@/headers";
import { AuthTelemetry } from "@/instrumentation/auth";
import { LoginCoordinator, type LoginMethod } from "@/login/loginCoordinator";
import { OAuthAuthorizer } from "@/oauth/authorizer";
import { OAuthCallback } from "@/oauth/oauthCallback";
import { revokeOAuthTokens } from "@/oauth/revocation";
import { MementoManager } from "@/storage/mementoManager";
import { SecretsManager, type SessionAuth } from "@/storage/secretsManager";
import { maybeAskAuthMethod, maybeAskUrl } from "@/ui/prompts";

import { createTestTelemetryService, TestSink } from "../../mocks/telemetry";
import {
	createAxiosError,
	createMockCliCredentialManager,
	createMockLogger,
	createMockUser,
	InMemoryMemento,
	InMemorySecretStorage,
	MockConfigurationProvider,
	MockProgressReporter,
	MockUserInteraction,
} from "../../mocks/testHelpers";
import {
	createMockClientRegistration,
	createMockTokenResponse,
} from "../oauth/testUtils";

import type { User } from "coder/site/src/api/typesGenerated";

import type { TelemetryService } from "@/telemetry/service";

// Hoisted mock adapter implementation
const mockAxiosAdapterImpl = vi.hoisted(
	() => (config: Record<string, unknown>) =>
		Promise.resolve({
			data: config.data || "{}",
			status: 200,
			statusText: "OK",
			headers: {},
			config,
		}),
);

vi.mock("axios", async () => {
	const actual = await vi.importActual<typeof import("axios")>("axios");
	const mockAdapter = vi.fn();
	return {
		...actual,
		default: {
			...actual.default,
			create: vi.fn((config: CreateAxiosDefaults) =>
				actual.default.create({ ...config, adapter: mockAdapter }),
			),
			__mockAdapter: mockAdapter,
		},
	};
});

vi.mock("@/headers", () => ({
	getHeaders: vi.fn().mockResolvedValue({}),
	getHeaderCommand: vi.fn(),
}));

vi.mock("@/api/httpAgent", async () => {
	const actual =
		await vi.importActual<typeof import("@/api/httpAgent")>("@/api/httpAgent");
	return { ...actual, createHttpAgent: vi.fn() };
});

vi.mock("@/ui/prompts", () => ({
	maybeAskAuthMethod: vi.fn().mockResolvedValue("legacy"),
	maybeAskUrl: vi.fn(),
}));

vi.mock("@/oauth/revocation", () => ({ revokeOAuthTokens: vi.fn() }));

// Mock CoderApi to control getAuthenticatedUser behavior; it receives the
// client's current session token.
const mockGetAuthenticatedUser = vi.hoisted(() => vi.fn());
const mockGetBuildInfo = vi.hoisted(() => vi.fn());
vi.mock("@/api/coderApi", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/api/coderApi")>();
	return {
		...original,
		CoderApi: Object.assign({}, original.CoderApi, {
			create: vi.fn((_url: string, initialToken: string) => {
				let token = initialToken;
				return {
					getAxiosInstance: () => ({
						defaults: { baseURL: "https://coder.example.com" },
					}),
					setSessionToken: vi.fn((value: string) => {
						token = value;
					}),
					getAuthenticatedUser: () => mockGetAuthenticatedUser(token),
					getBuildInfo: mockGetBuildInfo,
					dispose: vi.fn(),
				};
			}),
		}),
	};
});

// Type for axios with our mock adapter
type MockedAxios = typeof axios & {
	__mockAdapter: Mock<(config: Record<string, unknown>) => Promise<unknown>>;
};

const TEST_URL = "https://coder.example.com";
const TEST_HOSTNAME = "coder.example.com";

/**
 * Creates a fresh test context with all dependencies.
 */
function createTestContext(telemetry?: TelemetryService) {
	vi.resetAllMocks();

	const mockAdapter = (axios as MockedAxios).__mockAdapter;
	mockAdapter.mockImplementation(mockAxiosAdapterImpl);
	vi.mocked(getHeaders).mockResolvedValue({});
	vi.mocked(maybeAskAuthMethod).mockResolvedValue("legacy");
	mockGetBuildInfo.mockResolvedValue({ version: "2.34.0" });

	const config = new MockConfigurationProvider();
	// MockUserInteraction sets up vscode.window dialogs and input boxes
	const userInteraction = new MockUserInteraction();
	// MockProgressReporter sets up vscode.window.withProgress to execute callbacks
	new MockProgressReporter();

	const secretStorage = new InMemorySecretStorage();
	const memento = new InMemoryMemento();
	const logger = createMockLogger();
	const mementoManager = new MementoManager(memento);
	const secretsManager = new SecretsManager(
		secretStorage,
		mementoManager,
		logger,
	);
	const oauthCallback = new OAuthCallback(secretStorage, logger);

	const mockCredentialManager = createMockCliCredentialManager();
	const authTelemetry = new AuthTelemetry(
		telemetry ?? createTestTelemetryService(),
	);
	const coordinator = new LoginCoordinator(
		secretsManager,
		mementoManager,
		logger,
		mockCredentialManager,
		authTelemetry,
		oauthCallback,
		"coder.coder-remote",
	);

	/** A deployment that accepts any non-empty token. */
	const mockSuccessfulAuth = (user = createMockUser()) => {
		// Configure both the axios adapter (for tests that bypass CoderApi mock)
		// and mockGetAuthenticatedUser (for tests that use the CoderApi mock)
		mockAdapter.mockResolvedValue({
			data: user,
			status: 200,
			statusText: "OK",
			headers: {},
			config: {},
		});
		mockGetAuthenticatedUser.mockImplementation((token: string) =>
			token
				? Promise.resolve(user)
				: Promise.reject(
						createAxiosError(HttpStatusCode.UNAUTHORIZED, "Unauthorized"),
					),
		);
		return user;
	};

	/** A deployment that needs no token since it uses mTLS. */
	const mockTokenlessAuth = (user = createMockUser()) => {
		config.set("coder.tlsCertFile", "/cert.pem");
		mockGetAuthenticatedUser.mockResolvedValue(user);
		return user;
	};

	const mockAuthFailure = (message = "Unauthorized") => {
		mockAdapter.mockRejectedValue(
			createAxiosError(HttpStatusCode.UNAUTHORIZED, message),
		);
		mockGetAuthenticatedUser.mockRejectedValue(
			createAxiosError(HttpStatusCode.UNAUTHORIZED, message),
		);
	};

	return {
		config,
		mockAdapter,
		mockGetAuthenticatedUser,
		userInteraction,
		logger,
		secretsManager,
		oauthCallback,
		mementoManager,
		mockCredentialManager,
		coordinator,
		mockSuccessfulAuth,
		mockTokenlessAuth,
		mockAuthFailure,
	};
}

/** Test context plus shorthands for a sign-in that `prompt` may guard. */
function createSignInTestContext(
	prompt: string,
	detail: (username: string) => string,
) {
	const ctx = createTestContext();
	return {
		...ctx,
		/** Queue one getAuthenticatedUser result per expected call, in order. */
		authSequence: (...results: Array<User | "unauthorized">) => {
			for (const result of results) {
				if (result === "unauthorized") {
					mockGetAuthenticatedUser.mockRejectedValueOnce(
						createAxiosError(HttpStatusCode.UNAUTHORIZED, "Unauthorized"),
					);
				} else {
					mockGetAuthenticatedUser.mockResolvedValueOnce(result);
				}
			}
		},
		storeSession: (auth: { token: string; username?: string; url?: string }) =>
			ctx.secretsManager.setSessionAuth(toSafeHost(auth.url ?? TEST_URL), {
				url: TEST_URL,
				...auth,
			}),
		confirmSignIn: () => ctx.userInteraction.setResponse(prompt, "Sign In"),
		dismissSignIn: () => ctx.userInteraction.setResponse(prompt, undefined),
		storedToken: async () =>
			(await ctx.secretsManager.getSessionAuth(TEST_HOSTNAME))?.token,
		/** Assert the prompt named the user and the session it replaces. */
		expectSignInPrompt: (username: string, replaces?: string) =>
			expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
				prompt,
				expect.objectContaining({
					detail: `${TEST_URL}\n\n${detail(username)}${replaces ? `, replacing your ${replaces}` : ""}.`,
				}),
				"Sign In",
			),
		expectNoPrompt: () =>
			expect(vscode.window.showWarningMessage).not.toHaveBeenCalled(),
	};
}

describe("LoginCoordinator", () => {
	it.each(["2.33.11", "2.34.0-rc.1"])(
		"rejects server %s before authentication or credential persistence",
		async (version) => {
			const {
				coordinator,
				secretsManager,
				mementoManager,
				mockCredentialManager,
				mockSuccessfulAuth,
			} = createTestContext();
			mockSuccessfulAuth();
			mockGetBuildInfo.mockResolvedValue({ version });
			const history = vi.spyOn(mementoManager, "addToUrlHistory");

			await expect(
				coordinator.ensureLoggedIn({
					url: TEST_URL,
					safeHostname: TEST_HOSTNAME,
					token: "provided-token",
					tokenSignInConfirmed: true,
				}),
			).resolves.toEqual({ success: false, reason: "auth_failed" });
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
				"Failed to log in to Coder server",
				expect.objectContaining({
					detail: `Your Coder server is version ${version}. This extension requires Coder server 2.34.0 or newer. Upgrade your deployment to continue.`,
					modal: true,
				}),
			);
			expect(mockGetAuthenticatedUser).not.toHaveBeenCalled();
			expect(mockCredentialManager.readToken).not.toHaveBeenCalled();
			expect(mockCredentialManager.storeToken).not.toHaveBeenCalled();
			expect(
				await secretsManager.getSessionAuth(TEST_HOSTNAME),
			).toBeUndefined();
			expect(history).not.toHaveBeenCalled();
		},
	);

	describe("token authentication", () => {
		it.each(["2.34.0", "0.0.0-devel+abc123"])(
			"authenticates with a stored token on server %s",
			async (version) => {
				const { secretsManager, coordinator, mockSuccessfulAuth } =
					createTestContext();
				mockGetBuildInfo.mockResolvedValue({ version });
				const user = mockSuccessfulAuth();
				await secretsManager.setSessionAuth(TEST_HOSTNAME, {
					url: TEST_URL,
					token: "stored-token",
				});

				const result = await coordinator.ensureLoggedIn({
					url: TEST_URL,
					safeHostname: TEST_HOSTNAME,
				});

				expect(result).toEqual({
					success: true,
					method: "stored_token",
					user,
					token: "stored-token",
				});
			},
		);

		it("authenticates with CLI credential token on success", async () => {
			const {
				mockCredentialManager,
				secretsManager,
				coordinator,
				mockSuccessfulAuth,
			} = createTestContext();
			const user = mockSuccessfulAuth();
			vi.mocked(mockCredentialManager.readToken).mockResolvedValueOnce(
				"cli-credential-token",
			);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "cli_token",
				user,
				token: "cli-credential-token",
			});
			expect(vscode.window.showInputBox).not.toHaveBeenCalled();

			const auth = await secretsManager.getSessionAuth(TEST_HOSTNAME);
			expect(auth?.token).toBe("cli-credential-token");
		});

		it("prompts for token when no stored auth exists", async () => {
			const {
				userInteraction,
				secretsManager,
				coordinator,
				mockSuccessfulAuth,
			} = createTestContext();
			const user = mockSuccessfulAuth();

			// User enters a new token in the input box
			vi.mocked(maybeAskAuthMethod).mockResolvedValue("legacy");
			userInteraction.setInputBoxValue("new-token");

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "cli_token",
				user,
				token: "new-token",
			});
			expect(mockGetAuthenticatedUser).not.toHaveBeenCalledWith("");

			// Verify new token was persisted
			const auth = await secretsManager.getSessionAuth(TEST_HOSTNAME);
			expect(auth?.token).toBe("new-token");
		});

		it("returns success false when user cancels input", async () => {
			const { userInteraction, coordinator, mockAuthFailure } =
				createTestContext();
			mockAuthFailure();
			userInteraction.setInputBoxValue(undefined);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result.success).toBe(false);
		});
	});

	describe("same-window guard", () => {
		it("prevents duplicate login calls for same hostname", async () => {
			const { userInteraction, coordinator, mockSuccessfulAuth } =
				createTestContext();
			mockSuccessfulAuth();

			// User enters a token in the input box
			vi.mocked(maybeAskAuthMethod).mockResolvedValue("legacy");
			userInteraction.setInputBoxValue("new-token");

			// Start first login
			const login1 = coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			// Start second login immediately (same hostname)
			const login2 = coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			const [result1, result2] = await Promise.all([login1, login2]);
			expect(result1).toMatchObject({
				success: true,
				method: "cli_token",
				token: "new-token",
			});
			expect(result2).toMatchObject({
				success: true,
				method: "stored_token",
				token: "new-token",
			});

			// Input box should only be shown once (guard prevents duplicate prompts)
			expect(vscode.window.showInputBox).toHaveBeenCalledTimes(1);
		});
	});

	describe("token prompt", () => {
		it.each([
			{ name: "cleared", submitted: "" },
			{ name: "changed", submitted: "other-token" },
			{ name: "dismissed", submitted: undefined },
		])(
			"does not sign in when a validated token is $name",
			async ({ submitted }) => {
				const { coordinator, mockSuccessfulAuth } = createTestContext();
				mockSuccessfulAuth();
				vi.mocked(vscode.window.showInputBox).mockImplementationOnce(
					async (options) => {
						await options?.validateInput?.("valid-token");
						return submitted;
					},
				);

				const result = await coordinator.ensureLoggedIn({
					url: TEST_URL,
					safeHostname: TEST_HOSTNAME,
				});

				expect(result).toMatchObject({ success: false });
			},
		);

		it("signs in with an empty token only once it is submitted", async () => {
			const { coordinator, userInteraction } = createTestContext();
			const user = createMockUser();
			mockGetAuthenticatedUser.mockResolvedValue(user);
			userInteraction.setInputBoxValue("");

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "empty_token",
				user,
				token: "",
			});
			expect(mockGetAuthenticatedUser).toHaveBeenCalledExactlyOnceWith("");
		});

		it("reopens with the error when a submitted empty token is rejected", async () => {
			const { coordinator, mockSuccessfulAuth } = createTestContext();
			mockSuccessfulAuth();
			let reopenedError: unknown;
			vi.mocked(vscode.window.showInputBox)
				.mockResolvedValueOnce("")
				.mockImplementationOnce(async (options) => {
					reopenedError = await options?.validateInput?.("");
					return undefined;
				});

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toMatchObject({ success: false });
			expect(reopenedError).toMatchObject({
				message: expect.stringContaining("Failed to authenticate"),
			});
			expect(mockGetAuthenticatedUser).toHaveBeenCalledExactlyOnceWith("");
		});

		it("does not resend an empty token the login already tried", async () => {
			const { coordinator, config, mockSuccessfulAuth } = createTestContext();
			mockSuccessfulAuth();
			config.set("coder.tlsCertFile", "/cert.pem");
			let prompt: string | undefined;
			let emptyError: unknown;
			vi.mocked(vscode.window.showInputBox).mockImplementationOnce(
				async (options) => {
					prompt = options?.prompt;
					emptyError = await options?.validateInput?.("");
					return undefined;
				},
			);

			await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			const message = "Signing in without a token was already tried.";
			expect(prompt).toBe(message);
			expect(emptyError).toMatchObject({ message });
			expect(mockGetAuthenticatedUser).toHaveBeenCalledExactlyOnceWith("");
		});
	});

	describe("empty-token authentication", () => {
		it("is not tried without a client certificate", async () => {
			const { coordinator, userInteraction } = createTestContext();
			mockGetAuthenticatedUser.mockResolvedValue(createMockUser());
			userInteraction.setInputBoxValue(undefined);

			await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(mockGetAuthenticatedUser).not.toHaveBeenCalled();
			expect(maybeAskAuthMethod).toHaveBeenCalled();
		});

		it("re-checks a stored empty token without a client certificate", async () => {
			const { secretsManager, coordinator } = createTestContext();
			mockGetAuthenticatedUser.mockResolvedValue(createMockUser());
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toMatchObject({ success: true, method: "empty_token" });
			expect(maybeAskAuthMethod).not.toHaveBeenCalled();
		});

		it("signs in with an empty token when no session is stored", async () => {
			const { secretsManager, coordinator, mockTokenlessAuth } =
				createTestContext();
			const user = mockTokenlessAuth();

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "empty_token",
				user,
				token: "",
			});
			expect((await secretsManager.getSessionAuth(TEST_HOSTNAME))?.token).toBe(
				"",
			);
			expect(maybeAskAuthMethod).not.toHaveBeenCalled();
		});

		it("succeeds without prompt and persists the session", async () => {
			const { secretsManager, coordinator, mockTokenlessAuth } =
				createTestContext();
			const user = mockTokenlessAuth();
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "empty_token",
				user,
				token: "",
			});
			expect((await secretsManager.getSessionAuth(TEST_HOSTNAME))?.token).toBe(
				"",
			);
			expect(vscode.window.showInputBox).not.toHaveBeenCalled();
		});

		it("keeps a session another window stores while the empty token is checked", async () => {
			const { secretsManager, coordinator, mockTokenlessAuth } =
				createTestContext();
			const user = mockTokenlessAuth();
			const other = { url: TEST_URL, token: "other-token", username: "other" };
			mockGetAuthenticatedUser.mockImplementationOnce(async () => {
				await secretsManager.setSessionAuth(TEST_HOSTNAME, other);
				return user;
			});

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toMatchObject({ method: "empty_token" });
			expect(await secretsManager.getSessionAuth(TEST_HOSTNAME)).toEqual(other);
		});

		it.each([
			{ request: "build info", mockRequest: mockGetBuildInfo },
			{ request: "authentication", mockRequest: mockGetAuthenticatedUser },
		])(
			"offers to sign in at the URL the $request request redirected to",
			async ({ mockRequest }) => {
				const { secretsManager, userInteraction, coordinator } =
					createTestContext();
				await secretsManager.setSessionAuth(TEST_HOSTNAME, {
					url: TEST_URL,
					token: "",
				});
				mockRequest.mockRejectedValue(
					new CrossOriginRedirectError("https://dogfood.cdr.dev/api"),
				);
				userInteraction.setResponse(
					"Failed to log in to Coder server",
					"Sign In to https://dogfood.cdr.dev",
				);

				await coordinator.ensureLoggedIn({
					url: TEST_URL,
					safeHostname: TEST_HOSTNAME,
				});

				expect(userInteraction.getMessageCalls()).toContainEqual(
					expect.objectContaining({
						message: "Failed to log in to Coder server",
						items: ["Sign In to https://dogfood.cdr.dev"],
					}),
				);
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
					"coder.login",
					{ url: "https://dogfood.cdr.dev" },
				);
			},
		);

		it("shows OAuth errors only in a modal's plain detail", async () => {
			const { coordinator, mockAuthFailure } = createTestContext();
			mockAuthFailure();
			const payload = "[Retry](command:workbench.action.terminal.new)";
			vi.mocked(maybeAskAuthMethod).mockResolvedValue("oauth");
			vi.spyOn(OAuthAuthorizer.prototype, "login").mockRejectedValue(
				new Error(`OAuth error: ${payload}`),
			);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result.success).toBe(false);
			expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
				"OAuth authentication failed",
				expect.objectContaining({
					modal: true,
					detail: `OAuth error: ${payload}`,
				}),
			);
		});

		it("stays quiet when the user cancels OAuth", async () => {
			const { coordinator, mockAuthFailure } = createTestContext();
			mockAuthFailure();
			vi.mocked(maybeAskAuthMethod).mockResolvedValue("oauth");
			vi.spyOn(OAuthAuthorizer.prototype, "login").mockRejectedValue(
				Object.assign(new Error("OAuth flow cancelled by user"), {
					name: "AbortError",
				}),
			);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toMatchObject({
				success: false,
				reason: "user_dismissed",
			});
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
		});

		it("falls back to token authentication on 401", async () => {
			const {
				secretsManager,
				coordinator,
				userInteraction,
				mockSuccessfulAuth,
			} = createTestContext();
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});
			mockGetAuthenticatedUser.mockRejectedValueOnce(
				createAxiosError(HttpStatusCode.UNAUTHORIZED, "Unauthorized"),
			);
			const user = mockSuccessfulAuth();
			userInteraction.setInputBoxValue("new-token");

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(result).toEqual({
				success: true,
				method: "cli_token",
				user,
				token: "new-token",
			});
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
		});

		it("falls through to the token prompt during autoLogin after a 401", async () => {
			const { secretsManager, coordinator, mockAuthFailure, userInteraction } =
				createTestContext();
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});
			mockAuthFailure();
			userInteraction.setInputBoxValue(undefined);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
				autoLogin: true,
			});

			expect(result).toEqual({
				success: false,
				method: "cli_token",
				reason: "user_dismissed",
			});
			expect(vscode.window.showInputBox).toHaveBeenCalledOnce();
		});

		it("logs a warning instead of showing a dialog for autoLogin", async () => {
			const { secretsManager, logger, coordinator } = createTestContext();
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "stored-token",
			});
			mockGetAuthenticatedUser.mockRejectedValue(
				createAxiosError(HttpStatusCode.INTERNAL_SERVER_ERROR, "Server error"),
			);

			const result = await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
				autoLogin: true,
			});

			expect(result.success).toBe(false);
			expect(logger.warn).toHaveBeenCalled();
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
		});
	});

	describe("ensureLoggedInWithDialog", () => {
		it("returns success false when user dismisses dialog", async () => {
			const { userInteraction, coordinator } = createTestContext();
			// User dismisses dialog (returns undefined instead of "Login")
			userInteraction.setResponse("Authentication Required", undefined);

			const result = await coordinator.ensureLoggedInWithDialog({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
				trigger: "auth_required",
			});

			expect(result.success).toBe(false);
		});

		it("refuses another origin of the hostname without signing in", async () => {
			const { userInteraction, coordinator, mockSuccessfulAuth } =
				createTestContext();
			mockSuccessfulAuth();
			vi.mocked(maybeAskUrl).mockResolvedValue("http://coder.example.com");
			userInteraction.setResponse("Authentication Required", "Login");

			const result = await coordinator.ensureLoggedInWithDialog({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
				trigger: "auth_required",
			});

			expect(result).toEqual({ success: false, reason: "no_url_provided" });
			expect(mockGetAuthenticatedUser).not.toHaveBeenCalled();
		});

		it("accepts an empty-token session signed in from another window", async () => {
			const { secretsManager, coordinator, mockTokenlessAuth } =
				createTestContext();
			const user = mockTokenlessAuth();
			vi.mocked(vscode.window.showErrorMessage).mockReturnValueOnce(
				new Promise(() => {}),
			);

			const result = coordinator.ensureLoggedInWithDialog({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
				trigger: "auth_required",
			});
			await vi.waitFor(() =>
				expect(vscode.window.showErrorMessage).toHaveBeenCalled(),
			);
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});

			await expect(result).resolves.toEqual({
				success: true,
				token: "",
				user,
			});
		});
	});

	describe("token fallback order", () => {
		const SIGN_IN_PROMPT = "Sign in with the token from the link?";
		const LINK_TOKEN = "provided-token";
		const DISMISSED = { success: false, reason: "user_dismissed" };

		/** The result of a successful login, by the source of the token. */
		const signedIn = (method: LoginMethod, user: User, token: string) => ({
			success: true,
			method,
			user,
			token,
		});

		function createLinkTestContext() {
			const ctx = createSignInTestContext(
				SIGN_IN_PROMPT,
				(username) =>
					`The link contains a token that signs you in as "${username}"`,
			);
			return {
				...ctx,
				login: (options?: { token?: string; tokenSignInConfirmed?: boolean }) =>
					ctx.coordinator.ensureLoggedIn({
						url: TEST_URL,
						safeHostname: TEST_HOSTNAME,
						token: LINK_TOKEN,
						...options,
					}),
			};
		}

		it("signs in with the provided token over an expired session, after confirmation", async () => {
			const t = createLinkTestContext();
			const user = createMockUser();
			t.authSequence(user, "unauthorized"); // link token, then stored token
			await t.storeSession({ token: "expired-stored-token" });
			t.confirmSignIn();

			expect(await t.login()).toEqual(
				signedIn("provided_token", user, LINK_TOKEN),
			);
			t.expectSignInPrompt(user.username, "expired session");
		});

		it("skips confirmation when the link signs in the same user on the same origin", async () => {
			const t = createLinkTestContext();
			const user = createMockUser();
			t.authSequence(user);
			await t.storeSession({
				token: "stored-token",
				username: user.username,
			});

			expect(await t.login()).toEqual(
				signedIn("provided_token", user, LINK_TOKEN),
			);
			t.expectNoPrompt();
			// The stored token is never checked; the link token is the intent.
			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
		});

		it("still asks for confirmation when the same user is on a different origin", async () => {
			const t = createLinkTestContext();
			const user = createMockUser();
			t.authSequence(user); // only the link token is checked
			await t.storeSession({
				url: "http://coder.example.com",
				token: "stored-token-for-other-origin",
				username: user.username,
			});
			t.dismissSignIn();

			expect(await t.login()).toEqual(DISMISSED);
			// The stored token is never sent to a different origin.
			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
			// Another origin's session is not the one being replaced.
			t.expectSignInPrompt(user.username);
		});

		it("confirms a first-time link sign-in, naming the user", async () => {
			const t = createLinkTestContext();
			const user = t.mockSuccessfulAuth();
			t.confirmSignIn();

			expect(await t.login()).toEqual(
				signedIn("provided_token", user, LINK_TOKEN),
			);
			t.expectSignInPrompt(user.username);
		});

		it("switches to the link user after confirmation while the stored session is valid", async () => {
			const t = createLinkTestContext();
			const userA = createMockUser({ username: "user-a" });
			const userB = createMockUser({ username: "user-b" });
			// The link token authenticates as user B, the stored token as user A.
			t.authSequence(userB, userA);
			await t.storeSession({ token: "valid-stored-token", username: "user-a" });
			t.confirmSignIn();

			expect(await t.login()).toEqual(
				signedIn("provided_token", userB, LINK_TOKEN),
			);
			t.expectSignInPrompt("user-b", 'current session for "user-a"');
			expect(
				await t.secretsManager.getSessionAuth(TEST_HOSTNAME),
			).toMatchObject({ token: LINK_TOKEN, username: "user-b" });
		});

		it("fails the login when the link token is invalid, keeping the stored session", async () => {
			const t = createLinkTestContext();
			t.authSequence("unauthorized");
			await t.storeSession({ token: "valid-stored-token" });

			expect(await t.login({ token: "invalid-provided-token" })).toEqual({
				success: false,
				method: "provided_token",
				reason: "auth_failed",
			});
			t.expectNoPrompt();
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
				"Failed to log in to Coder server",
				expect.objectContaining({ modal: true }),
			);
			// The stored session stays untouched.
			expect(await t.storedToken()).toBe("valid-stored-token");
			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
		});

		it("skips the confirmation when the sign-in was already confirmed", async () => {
			const t = createLinkTestContext();
			const user = t.mockSuccessfulAuth();

			expect(await t.login({ tokenSignInConfirmed: true })).toEqual(
				signedIn("provided_token", user, LINK_TOKEN),
			);
			t.expectNoPrompt();
		});

		interface DismissedCase {
			name: string;
			/** The link token's result, then the stored token's (prompt wording). */
			auth: Array<User | "unauthorized">;
			session?: { url?: string; token: string; username?: string };
			/** The trust prompt already disclosed the sign-in. */
			preConfirmed?: boolean;
		}

		it.each<DismissedCase>([
			{
				name: "signs in for the first time",
				auth: [createMockUser()],
			},
			{
				name: "replaces an expired session",
				auth: [createMockUser(), "unauthorized"],
				session: { token: "expired-stored-token" },
			},
			{
				name: "signs in a different user over an expired session",
				auth: [createMockUser(), "unauthorized"],
				session: { token: "expired-stored-token", username: "someone-else" },
			},
			{
				name: "switches accounts over a valid session",
				auth: [
					createMockUser({ username: "user-b" }),
					createMockUser({ username: "user-a" }),
				],
				session: { token: "valid-stored-token", username: "user-a" },
			},
			{
				name: "was pre-confirmed but replaces an expired session",
				auth: [createMockUser(), "unauthorized"],
				session: { token: "expired-stored-token", username: "someone-else" },
				preConfirmed: true,
			},
			{
				name: "was pre-confirmed but switches accounts",
				auth: [
					createMockUser({ username: "user-b" }),
					createMockUser({ username: "user-a" }),
				],
				session: { token: "valid-stored-token", username: "user-a" },
				preConfirmed: true,
			},
		])(
			"cancels a dismissed sign-in that $name, keeping the stored session",
			async ({ auth, session, preConfirmed }) => {
				const t = createLinkTestContext();
				t.authSequence(...auth);
				if (session) {
					await t.storeSession(session);
				}
				t.dismissSignIn();

				expect(await t.login({ tokenSignInConfirmed: preConfirmed })).toEqual(
					DISMISSED,
				);
				expect(await t.storedToken()).toBe(session?.token);
			},
		);

		it("does not fall back to other credentials when the link token is invalid", async () => {
			const t = createLinkTestContext();
			t.authSequence("unauthorized");
			await t.storeSession({ token: "expired-stored-token" });
			t.userInteraction.setInputBoxValue("user-entered-token");

			expect(await t.login({ token: "invalid-provided-token" })).toEqual({
				success: false,
				method: "provided_token",
				reason: "auth_failed",
			});
			// Neither the stored token, CLI credentials, nor a manual prompt runs.
			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
			expect(vscode.window.showInputBox).not.toHaveBeenCalled();
		});

		it("fails the login when the link repeats the stored token and it expired", async () => {
			const t = createLinkTestContext();
			t.authSequence("unauthorized");
			await t.storeSession({ token: "same-token" });

			expect(await t.login({ token: "same-token" })).toEqual({
				success: false,
				method: "provided_token",
				reason: "auth_failed",
			});
			// The shared token is checked once; no other source is tried.
			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
		});
	});

	describe("keyring storage at login", () => {
		async function loginWithStoredToken() {
			const ctx = createTestContext();
			const user = ctx.mockSuccessfulAuth();
			await ctx.secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "stored-token",
			});
			const login = async () => {
				const result = await ctx.coordinator.ensureLoggedIn({
					url: TEST_URL,
					safeHostname: TEST_HOSTNAME,
				});
				// Flush the fire-and-forget storeToken promise
				await Promise.resolve();
				return result;
			};
			return { ...ctx, user, login };
		}

		it("calls storeToken after successful login", async () => {
			const { mockCredentialManager, login } = await loginWithStoredToken();

			await login();

			expect(mockCredentialManager.storeToken).toHaveBeenCalledWith(
				TEST_URL,
				"stored-token",
				expect.anything(),
			);
		});

		it("passes an empty token to the CLI after successful login", async () => {
			const {
				secretsManager,
				coordinator,
				mockCredentialManager,
				mockTokenlessAuth,
			} = createTestContext();
			await secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "",
			});
			mockTokenlessAuth();

			await coordinator.ensureLoggedIn({
				url: TEST_URL,
				safeHostname: TEST_HOSTNAME,
			});

			expect(mockCredentialManager.storeToken).toHaveBeenCalledWith(
				TEST_URL,
				"",
				expect.anything(),
			);
		});

		it("login succeeds even when CLI credential synchronization fails", async () => {
			const { mockCredentialManager, user, login } =
				await loginWithStoredToken();

			vi.mocked(mockCredentialManager.storeToken).mockRejectedValueOnce(
				new Error("binary unavailable"),
			);

			const result = await login();

			expect(result).toEqual({
				success: true,
				method: "stored_token",
				user,
				token: "stored-token",
			});
			await vi.waitFor(() =>
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
					expect.stringContaining("binary unavailable"),
				),
			);
		});
	});

	describe("empty token after a stored token fails", () => {
		const EMPTY_PROMPT = "Sign in without a session token?";

		function createEmptyTokenTestContext() {
			const ctx = createSignInTestContext(
				EMPTY_PROMPT,
				(username) =>
					`The deployment signs you in as "${username}" without a token`,
			);
			ctx.config.set("coder.tlsCertFile", "/cert.pem");
			return {
				...ctx,
				login: () =>
					ctx.coordinator.ensureLoggedIn({
						url: TEST_URL,
						safeHostname: TEST_HOSTNAME,
					}),
			};
		}

		it("signs in without a prompt when it is the same user", async () => {
			const t = createEmptyTokenTestContext();
			await t.storeSession({ token: "expired-token", username: "same-user" });
			t.authSequence("unauthorized", createMockUser({ username: "same-user" }));

			expect(await t.login()).toMatchObject({
				method: "empty_token",
				token: "",
			});
			t.expectNoPrompt();
			expect(await t.storedToken()).toBe("");
		});

		it("asks before signing in as a different user, naming both", async () => {
			const t = createEmptyTokenTestContext();
			await t.storeSession({ token: "expired-token", username: "old-user" });
			t.authSequence("unauthorized", createMockUser({ username: "cert-user" }));
			t.confirmSignIn();

			expect(await t.login()).toMatchObject({ method: "empty_token" });
			t.expectSignInPrompt("cert-user", 'expired session for "old-user"');
			expect(await t.storedToken()).toBe("");
		});

		it("falls back to asking for a token when declined", async () => {
			const t = createEmptyTokenTestContext();
			await t.storeSession({ token: "expired-token", username: "old-user" });
			t.authSequence(
				"unauthorized",
				createMockUser({ username: "cert-user" }),
				createMockUser({ username: "new-user" }),
			);
			t.dismissSignIn();
			t.userInteraction.setInputBoxValue("new-token");

			expect(await t.login()).toMatchObject({ token: "new-token" });
			expect(await t.storedToken()).toBe("new-token");
		});

		it("asks nothing when the stored session is the empty token", async () => {
			const t = createEmptyTokenTestContext();
			await t.storeSession({ token: "", username: "old-user" });
			t.authSequence(createMockUser({ username: "cert-user" }));

			expect(await t.login()).toMatchObject({ method: "empty_token" });
			t.expectNoPrompt();
		});
	});

	describe("CLI session confirmation", () => {
		const CLI_PROMPT = "Sign in with the Coder CLI's session?";

		function createCliTestContext() {
			const ctx = createSignInTestContext(
				CLI_PROMPT,
				(username) => `The Coder CLI's session signs you in as "${username}"`,
			);
			return {
				...ctx,
				cliToken: (token: string) =>
					vi
						.mocked(ctx.mockCredentialManager.readToken)
						.mockResolvedValueOnce(token),
				login: () =>
					ctx.coordinator.ensureLoggedIn({
						url: TEST_URL,
						safeHostname: TEST_HOSTNAME,
					}),
			};
		}

		it("adopts the CLI session without a prompt when there is no previous session", async () => {
			const t = createCliTestContext();
			const user = t.mockSuccessfulAuth(
				createMockUser({ username: "cli-user" }),
			);
			t.cliToken("cli-token");

			expect(await t.login()).toMatchObject({
				method: "cli_token",
				user,
			});
			t.expectNoPrompt();
		});

		it("adopts the CLI session without a prompt when it belongs to the same user", async () => {
			const t = createCliTestContext();
			await t.storeSession({ token: "expired-token", username: "same-user" });
			t.authSequence("unauthorized", createMockUser({ username: "same-user" }));
			t.cliToken("cli-token");

			expect(await t.login()).toMatchObject({ token: "cli-token" });
			t.expectNoPrompt();
		});

		it("does not retry the stored token when the CLI holds it too", async () => {
			const t = createCliTestContext();
			await t.storeSession({ token: "expired-token" });
			t.authSequence("unauthorized");
			t.cliToken("expired-token");
			t.userInteraction.setInputBoxValue(undefined);

			await t.login();

			expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
		});

		it("asks before adopting a CLI session for a different user, naming both", async () => {
			const t = createCliTestContext();
			await t.storeSession({ token: "expired-token", username: "old-user" });
			t.authSequence("unauthorized", createMockUser({ username: "cli-user" }));
			t.cliToken("cli-token");
			t.confirmSignIn();

			expect(await t.login()).toMatchObject({
				token: "cli-token",
			});
			t.expectSignInPrompt("cli-user", 'expired session for "old-user"');
		});

		it("falls back to asking for a token when the CLI session is declined", async () => {
			const t = createCliTestContext();
			await t.storeSession({ token: "expired-token", username: "old-user" });
			t.authSequence(
				"unauthorized",
				createMockUser({ username: "cli-user" }),
				createMockUser({ username: "new-user" }),
			);
			t.cliToken("cli-token");
			t.dismissSignIn();
			t.userInteraction.setInputBoxValue("new-token");

			expect(await t.login()).toMatchObject({
				token: "new-token",
			});
			expect(await t.storedToken()).toBe("new-token");
		});
	});

	describe("replacing an OAuth session", () => {
		const registration = createMockClientRegistration();
		const oldSession: SessionAuth = {
			url: TEST_URL,
			token: "old-token",
			username: createMockUser().username,
			oauth: {
				refresh_token: "old-refresh-token",
				scope: "coder:all",
				expiry_timestamp: Date.now() + 60 * 60 * 1000,
			},
		};

		async function setup() {
			const ctx = createTestContext();
			const user = ctx.mockSuccessfulAuth();
			await ctx.secretsManager.setSessionAuth(TEST_HOSTNAME, oldSession);
			await ctx.secretsManager.setOAuthClientRegistration(
				TEST_HOSTNAME,
				registration,
			);
			return {
				...ctx,
				user,
				login: (token?: string) =>
					ctx.coordinator.ensureLoggedIn({
						url: TEST_URL,
						safeHostname: TEST_HOSTNAME,
						token,
					}),
				stored: () => ctx.secretsManager.getSessionAuth(TEST_HOSTNAME),
			};
		}

		it.each([undefined, "old-token"])(
			"keeps the OAuth data of a reused session (provided token: %s)",
			async (token) => {
				const t = await setup();

				expect(await t.login(token)).toMatchObject({ success: true });
				expect(await t.stored()).toEqual(oldSession);
				expect(revokeOAuthTokens).not.toHaveBeenCalled();
			},
		);

		it.each<{
			name: string;
			token: string | undefined;
			method: "legacy" | "oauth";
		}>([
			{ name: "a manual token", token: undefined, method: "legacy" },
			{ name: "a provided token", token: "new-token", method: "legacy" },
			{ name: "an OAuth login", token: undefined, method: "oauth" },
		])(
			"revokes the session replaced by $name, after saving it",
			async ({ token, method }) => {
				const t = await setup();
				const rotated = { ...oldSession, token: "rotated-token" };
				// While the first token is checked, a refresh rotates the session
				// and a different client registers; the stored token has expired.
				t.mockGetAuthenticatedUser.mockImplementationOnce(async () => {
					await t.secretsManager.setSessionAuth(TEST_HOSTNAME, rotated);
					await t.secretsManager.setOAuthClientRegistration(
						TEST_HOSTNAME,
						createMockClientRegistration({ client_id: "other-client" }),
					);
					if (!token) {
						throw createAxiosError(HttpStatusCode.UNAUTHORIZED, "Expired");
					}
					return t.user;
				});
				vi.mocked(maybeAskAuthMethod).mockResolvedValue(method);
				t.userInteraction.setInputBoxValue("new-token");
				vi.spyOn(OAuthAuthorizer.prototype, "login").mockResolvedValue({
					tokenResponse: createMockTokenResponse({ access_token: "new-token" }),
					user: t.user,
					registration: createMockClientRegistration({
						client_id: "new-client",
					}),
				});
				let storedAtRevoke: Promise<SessionAuth | undefined> | undefined;
				vi.mocked(revokeOAuthTokens).mockImplementation(() => {
					storedAtRevoke = t.stored();
					return Promise.resolve();
				});

				expect(await t.login(token)).toMatchObject({ token: "new-token" });
				expect((await storedAtRevoke)?.token).toBe("new-token");
				expect(revokeOAuthTokens).toHaveBeenCalledExactlyOnceWith(
					rotated,
					registration,
					t.logger,
				);
			},
		);

		it("keeps a session a refresh rotates while its stored token is checked", async () => {
			const t = await setup();
			const rotated = { ...oldSession, token: "rotated-token" };
			t.mockGetAuthenticatedUser.mockImplementationOnce(async () => {
				await t.secretsManager.setSessionAuth(TEST_HOSTNAME, rotated);
				return t.user;
			});

			expect(await t.login()).toMatchObject({ method: "stored_token" });
			expect(await t.stored()).toEqual(rotated);
			expect(revokeOAuthTokens).not.toHaveBeenCalled();
		});

		it.each([
			{ name: "the provided token is invalid", token: "bad-token" },
			{ name: "the manual token prompt is cancelled", token: undefined },
		])("keeps the old session when $name", async ({ token }) => {
			const t = await setup();
			t.mockAuthFailure();

			expect(await t.login(token)).toMatchObject({ success: false });
			expect(await t.stored()).toEqual(oldSession);
			expect(revokeOAuthTokens).not.toHaveBeenCalled();
		});
	});

	describe("telemetry", () => {
		const dialogOptions = (trigger: "auth_required" | "missing_session") => ({
			url: TEST_URL,
			safeHostname: TEST_HOSTNAME,
			trigger,
		});

		const storeSession = async (ctx: ReturnType<typeof createTestContext>) =>
			await ctx.secretsManager.setSessionAuth(TEST_HOSTNAME, {
				url: TEST_URL,
				token: "stored-token",
			});

		interface PromptCase {
			name: string;
			arrange: (
				ctx: ReturnType<typeof createTestContext>,
			) => void | Promise<void>;
			trigger: "auth_required" | "missing_session";
			expected: {
				result: "success" | "aborted" | "error";
				reason?: "user_dismissed" | "no_url_provided";
				"error.type"?: "auth_failed";
			};
		}

		it.each<PromptCase>([
			{
				name: "user dismisses the dialog: aborted + user_dismissed",
				arrange: (ctx) => {
					ctx.userInteraction.setResponse("Authentication Required", undefined);
				},
				trigger: "missing_session",
				expected: { result: "aborted", reason: "user_dismissed" },
			},
			{
				name: "authentication fails: error + auth_failed",
				arrange: async (ctx) => {
					await storeSession(ctx);
					mockGetAuthenticatedUser.mockRejectedValue(
						createAxiosError(
							HttpStatusCode.INTERNAL_SERVER_ERROR,
							"Server error",
						),
					);
					vi.mocked(maybeAskUrl).mockResolvedValue(TEST_URL);
					ctx.userInteraction.setResponse("Authentication Required", "Login");
				},
				trigger: "auth_required",
				expected: { result: "error", "error.type": "auth_failed" },
			},
			{
				name: "user cancels URL prompt: aborted + no_url_provided",
				arrange: (ctx) => {
					vi.mocked(maybeAskUrl).mockResolvedValue(undefined);
					ctx.userInteraction.setResponse("Authentication Required", "Login");
				},
				trigger: "auth_required",
				expected: { result: "aborted", reason: "no_url_provided" },
			},
			{
				name: "happy path: success and no reason",
				arrange: async (ctx) => {
					await storeSession(ctx);
					ctx.mockSuccessfulAuth();
					vi.mocked(maybeAskUrl).mockResolvedValue(TEST_URL);
					ctx.userInteraction.setResponse("Authentication Required", "Login");
				},
				trigger: "auth_required",
				expected: { result: "success" },
			},
		])("$name", async ({ arrange, trigger, expected }) => {
			const sink = new TestSink();
			const ctx = createTestContext(createTestTelemetryService(sink));
			await arrange(ctx);

			await ctx.coordinator.ensureLoggedInWithDialog(dialogOptions(trigger));

			const event = sink.expectOne("auth.login_prompted");
			expect(event.properties).toMatchObject({ trigger, ...expected });
			if (expected.reason === undefined) {
				expect(event.properties.reason).toBeUndefined();
			}
			expect(event.error).toBeUndefined();
		});

		it("includes durationMs on the prompt span", async () => {
			const sink = new TestSink();
			const { userInteraction, coordinator } = createTestContext(
				createTestTelemetryService(sink),
			);
			userInteraction.setResponse("Authentication Required", undefined);

			await coordinator.ensureLoggedInWithDialog(
				dialogOptions("missing_session"),
			);

			expect(
				sink.expectOne("auth.login_prompted").measurements.durationMs,
			).toEqual(expect.any(Number));
		});
	});
});
