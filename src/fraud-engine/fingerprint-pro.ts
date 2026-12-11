/**
 * Fingerprint Pro device capture.
 *
 * Runs beside the open-source fingerprint in `./fingerprint.ts`, which is
 * unchanged. The browser decides nothing here: it asks Fingerprint for an
 * identification event and sends only the event id to the fraud engine. The
 * engine then reads the visitor ID and Smart Signals from Fingerprint's
 * Server API with its secret key, so a modified client can't invent a device.
 *
 * Fire-and-forget and fail-open: nothing here is awaited before an order is
 * placed, and no error escapes. Whether to capture, the public key, region,
 * proxy endpoints and which actions to capture on all come from the engine
 * (`GET /fingerprint-pro/config`), so they change without an SDK release.
 * The one exception is where the agent's script may load from: only the
 * hosts in `ENDPOINT_HOSTS`, fixed here.
 */

import type { Agent, StartOptions } from "@fingerprint/agent";
import { type Logger, noopLogger } from "../lib";
import { getSignedHeaders } from "./signing";
import type { CaptureDeviceParams, DeviceCaptureResult, DeviceCheckConfig } from "./types";

const CONFIG_TIMEOUT_MS = 4_000;
/** Same as the engine's Cache-Control, so switching capture off reaches
 * open tabs and long-running app webviews within 5 minutes. */
const CONFIG_TTL_MS = 5 * 60_000;
const IDENTIFY_TIMEOUT_MS = 10_000;
/** How long a capture waits for the screening's activity log id. */
const LINK_WAIT_MS = 8_000;
/**
 * How long a capture waits for the screening's signature. Nothing is billed
 * while it waits and the engine accepts the signature for 5 minutes, so a
 * slow network or a wallet prompt that takes a while never loses the capture.
 */
const SIGNATURE_WAIT_MS = 60_000;

/**
 * Our Fingerprint proxy subdomains, the only hosts the agent may use as
 * endpoints. The agent imports its script from its endpoints and runs it in
 * the page, so the engine's config must never decide where an app loads
 * JavaScript from. An endpoint anywhere else is ignored, and the agent falls
 * back to Fingerprint's own hosts. Adding a host takes an SDK release.
 */
const ENDPOINT_HOSTS: ReadonlySet<string> = new Set([
	"edge.p2p.me",
	"edge.p2p.lol",
	"edge.coins.me",
	"edge.payqr.pro",
]);

/** The engine's endpoints that are plain https URLs on `ENDPOINT_HOSTS`. */
function allowedEndpoints(endpoints: unknown): string[] {
	if (!Array.isArray(endpoints)) return [];
	return endpoints.filter((endpoint): endpoint is string => {
		if (typeof endpoint !== "string") return false;
		try {
			const url = new URL(endpoint);
			return (
				url.protocol === "https:" &&
				url.port === "" &&
				url.username === "" &&
				url.password === "" &&
				ENDPOINT_HOSTS.has(url.hostname)
			);
		} catch {
			return false;
		}
	});
}

const configs = new Map<
	string,
	{ readonly value: Promise<DeviceCheckConfig | null>; readonly expiresAt: number }
>();
const agents = new Map<string, Promise<Agent | null>>();

function isBrowser(): boolean {
	return typeof window !== "undefined" && typeof document !== "undefined";
}

function trimSlash(url: string): string {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

function pageHost(): string {
	return isBrowser() ? window.location?.hostname || "" : "";
}

function settleWithin<T>(value: T | PromiseLike<T>, ms: number, fallback: T): Promise<T> {
	return new Promise<T>((resolve) => {
		const timer = setTimeout(() => resolve(fallback), ms);
		Promise.resolve(value).then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			() => {
				clearTimeout(timer);
				resolve(fallback);
			},
		);
	});
}

/**
 * Ask the fraud engine whether, and how, this page should capture.
 * Cached for 5 minutes; a failed lookup is not cached.
 */
export function loadDeviceCheckConfig(apiUrl: string): Promise<DeviceCheckConfig | null> {
	const base = trimSlash(apiUrl);
	const cached = configs.get(base);
	if (cached && cached.expiresAt > Date.now()) return cached.value;

	const pending = (async (): Promise<DeviceCheckConfig | null> => {
		if (!isBrowser()) return null;
		const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
		const timer = setTimeout(() => controller?.abort(), CONFIG_TIMEOUT_MS);
		try {
			const url = `${base}/fingerprint-pro/config?domain=${encodeURIComponent(pageHost())}`;
			const res = await fetch(url, { signal: controller?.signal });
			if (!res.ok) return null;
			const body = (await res.json()) as DeviceCheckConfig;
			return body && typeof body === "object" ? body : null;
		} finally {
			clearTimeout(timer);
		}
	})().catch(() => null);

	configs.set(base, { value: pending, expiresAt: Date.now() + CONFIG_TTL_MS });
	void pending.then((config) => {
		if (config === null && configs.get(base)?.value === pending) configs.delete(base);
	});
	return pending;
}

function agentKey(config: DeviceCheckConfig): string {
	return [
		config.public_key,
		config.region ?? "",
		allowedEndpoints(config.endpoints).join(","),
	].join("|");
}

/**
 * Start Fingerprint's agent, once per config. Only `captureDevice` calls
 * this, right before `get()`: `start()` begins loading Fingerprint's script,
 * and if that load fails (ad blocker, network, outage) before a `get()` is
 * waiting on it, the agent leaves an unhandled promise rejection behind,
 * which the apps' Sentry would report on every page load.
 */
function loadAgent(config: DeviceCheckConfig, logger: Logger): Promise<Agent | null> {
	const key = agentKey(config);
	const cached = agents.get(key);
	if (cached) return cached;

	const pending = (async (): Promise<Agent | null> => {
		if (!isBrowser() || !config.public_key) return null;
		const { start } = await import("@fingerprint/agent");
		const options: StartOptions = {
			apiKey: config.public_key,
			region: config.region,
			// The engine only needs the page's host. Hash the rest so payment
			// links, ids or tokens in a URL never reach Fingerprint.
			urlHashing: { path: true, query: true, fragment: true },
			integrationInfo: ["p2pdotme-sdk"],
		};
		const endpoints = allowedEndpoints(config.endpoints);
		const ignored =
			(Array.isArray(config.endpoints) ? config.endpoints.length : 0) - endpoints.length;
		if (ignored > 0) {
			logger.warn("Fingerprint Pro endpoints ignored: not an allowed https host", { ignored });
		}
		if (endpoints.length > 0) {
			options.endpoints = endpoints;
		}
		return start(options);
	})().catch(() => null);

	agents.set(key, pending);
	void pending.then((agent) => {
		if (agent === null) agents.delete(key);
	});
	return pending;
}

/**
 * Warm up at app start: fetch the config and, when capture is on, preload
 * the agent's code (our own bundle chunk, no request to Fingerprint). The
 * agent itself starts only inside `captureDevice` (see `loadAgent`). Costs
 * no identification (only `get()` is billed).
 */
export function prepareDeviceCheck(apiUrl: string): void {
	void loadDeviceCheckConfig(apiUrl).then((config) => {
		if (config?.enabled && config.public_key && isBrowser()) {
			void import("@fingerprint/agent").catch(() => undefined);
		}
	});
}

/**
 * Identify this device with Fingerprint Pro and send the event id to the
 * fraud engine. Never throws and never needs to be awaited.
 *
 * Buy orders only. Call it when the user commits to the buy, not on page
 * load: every successful identification is billed.
 */
export async function captureDevice(params: CaptureDeviceParams): Promise<DeviceCaptureResult> {
	const logger: Logger = params.logger ?? noopLogger;
	try {
		if (!isBrowser()) return { status: "unavailable", reason: "no_browser" };

		const config = await loadDeviceCheckConfig(params.apiUrl);
		if (!config?.enabled || !config.public_key) return { status: "disabled" };
		if (Array.isArray(config.triggers) && !config.triggers.includes(params.trigger)) {
			return { status: "skipped", reason: "trigger_off" };
		}

		// Reuse the buy screening's signature when given, so the wallet is never
		// asked to sign a second message. Waited on first: no screening
		// signature means nothing can be sent, so don't pay to identify.
		let headers: Record<string, string> | null | undefined;
		if (params.signedHeaders !== undefined) {
			headers = await settleWithin(params.signedHeaders, SIGNATURE_WAIT_MS, null);
			if (!headers) return { status: "skipped", reason: "no_screening_signature" };
		}

		const agent = await loadAgent(config, logger);
		if (!agent) return { status: "unavailable", reason: "agent_load_failed" };

		const wallet = params.signer.address.toLowerCase();
		let eventId: string;
		try {
			const result = await agent.get({
				linkedId: wallet,
				tags: params.source
					? { trigger: params.trigger, source: params.source }
					: { trigger: params.trigger },
				timeout: IDENTIFY_TIMEOUT_MS,
			});
			eventId = result.event_id;
		} catch (cause) {
			// Ad blockers, a strict CSP or a timeout. Expected now and then.
			// Forget this agent, so the next capture starts a fresh one
			// instead of reusing one whose script never loaded.
			agents.delete(agentKey(config));
			const code = (cause as { code?: string } | null)?.code ?? "unknown";
			logger.warn("Fingerprint Pro identification failed", { code });
			return { status: "unavailable", reason: code };
		}

		const activityLogId =
			params.activityLogId === undefined
				? undefined
				: await settleWithin(params.activityLogId, LINK_WAIT_MS, undefined);

		if (!headers) headers = await getSignedHeaders(params.signer, "fingerprint-pro");
		const res = await fetch(`${trimSlash(params.apiUrl)}/fingerprint-pro`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({
				user_address: wallet,
				request_id: eventId,
				trigger: params.trigger,
				source: params.source ? params.source.slice(0, 64) : undefined,
				domain: pageHost() || undefined,
				activity_log_id:
					typeof activityLogId === "number" && activityLogId > 0 ? activityLogId : undefined,
				order_id: params.orderId,
			}),
		});
		if (!res.ok) {
			logger.warn("Fingerprint Pro capture not accepted", { status: res.status });
			return { status: "failed", eventId, reason: `http_${res.status}` };
		}
		const data = (await res.json().catch(() => null)) as {
			accepted?: boolean;
			reason?: string;
		} | null;
		if (data && data.accepted === false) {
			return { status: "failed", eventId, reason: data.reason ?? "not_accepted" };
		}
		logger.info("Fingerprint Pro capture sent", { trigger: params.trigger });
		return { status: "sent", eventId };
	} catch (cause) {
		logger.warn("Fingerprint Pro capture failed", { cause: String(cause) });
		return { status: "failed", reason: "error" };
	}
}
