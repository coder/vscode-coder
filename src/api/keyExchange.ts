import followRedirects, { type FollowOptions } from "follow-redirects";
import tls from "node:tls";

import type { AxiosRequestConfig } from "axios";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

/**
 * Electron 44+ offers this list by default. Delete this module once the
 * minimum supported VS Code ships Electron 44.
 */
const PREFERRED_ECDH_CURVE = "X25519MLKEM768:X25519:P-256:P-384";

/** The cached probe result; unset until `getEcdhCurve` first runs. */
let probed: { ecdhCurve: string | undefined } | undefined;

/**
 * The TLS key exchange groups to offer, or undefined for the runtime default.
 * An unsupported group name makes every TLS connection throw, so the list is
 * probed once before it is used.
 */
export function getEcdhCurve(): string | undefined {
	if (!probed) {
		try {
			tls.createSecureContext({ ecdhCurve: PREFERRED_ECDH_CURVE });
			probed = { ecdhCurve: PREFERRED_ECDH_CURVE };
		} catch {
			probed = { ecdhCurve: undefined };
		}
	}
	return probed.ecdhCurve;
}

type TransportOptions = RequestOptions &
	FollowOptions<RequestOptions> & {
		beforeRedirects: Record<string, AxiosRequestConfig["beforeRedirect"]>;
	};

/**
 * An axios transport that puts `ecdhCurve` on each request, since axios has
 * no per-request TLS options and VS Code's proxy support replaces our agent.
 * Returns undefined, keeping the axios transport, when there is nothing to add.
 */
export function createKeyExchangeTransport(
	config: Pick<AxiosRequestConfig, "beforeRedirect" | "maxRedirects">,
	ecdhCurve: string | undefined,
) {
	// Without redirects axios uses its native transport, which this would replace.
	if (!ecdhCurve || config.maxRedirects === 0) {
		return undefined;
	}
	return {
		request(
			options: TransportOptions,
			callback: (res: IncomingMessage) => void,
		) {
			options.ecdhCurve = ecdhCurve;
			// Axios wires these into follow-redirects only for its own transport.
			// It also wires `auth` and `sensitiveHeaders`, which we don't use;
			// mirror them here if that changes.
			const maxRedirects = own(config, "maxRedirects");
			if (maxRedirects) {
				options.maxRedirects = maxRedirects;
			}
			options.beforeRedirects.config = own(config, "beforeRedirect");
			const scheme =
				options.protocol === "https:"
					? followRedirects.https
					: followRedirects.http;
			return scheme.request(options, callback);
		},
	};
}

/** Reads an own property only, as axios does, so a polluted prototype can't supply it. */
function own<K extends keyof AxiosRequestConfig>(
	config: Pick<AxiosRequestConfig, K>,
	key: K,
): AxiosRequestConfig[K] | undefined {
	return Object.hasOwn(config, key) ? config[key] : undefined;
}
