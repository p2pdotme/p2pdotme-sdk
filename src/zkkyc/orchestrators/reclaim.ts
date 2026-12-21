import { ResultAsync } from "neverthrow";
import { validate } from "../../validation";
import { ZkkycError, type ZkkycErrorCode } from "../errors";
import { ZodReclaimApiSchema } from "../validation";
import type { ReclaimFlowParams, ReclaimProofResult, ReclaimSession } from "./types";
import { SOCIAL_PLATFORM_NAMES } from "./types";

const RECLAIM_SESSION_API = "https://api.reclaimprotocol.org/api/sdk/session";

/** Shape returned by reclaim-session-service's POST /v1/reclaim/sessions. */
interface SessionServiceResponse {
	/** `ReclaimProofRequest.toJsonString()` — carries the signature, never the app secret. */
	config: string;
	sessionId: string;
}

/** Shape returned by reclaim-session-service's POST /v2/reclaim/sessions. */
interface BuilderSessionResponse {
	sessionId: string;
	/** Builder's verification link, with the app's redirectUrl (plus sessionId) already on it. */
	verificationUrl: string;
	expiresAt?: string;
}

/** Shape returned by reclaim-session-service's GET /v2/reclaim/sessions/:sessionId. */
interface BuilderStatusResponse {
	sessionId: string;
	status: string;
	socialPlatform?: string;
	/** Legacy Reclaim proofs, present when status is "success". */
	proofs?: unknown[];
	reason?: string;
}

/** Terminal v2 statuses other than success, and the error each one ends the flow with. */
const BUILDER_FAILURES = new Map<string, { code: ZkkycErrorCode; message: string }>([
	[
		"rejected",
		{ code: "RECLAIM_VERIFICATION_REJECTED", message: "Reclaim verification was rejected" },
	],
	["error", { code: "RECLAIM_PROOF_GENERATION_FAILED", message: "Reclaim verification failed" }],
	[
		"cancelled",
		{ code: "RECLAIM_VERIFICATION_CANCELLED", message: "Reclaim verification was cancelled" },
	],
	["expired", { code: "RECLAIM_SESSION_EXPIRED", message: "Reclaim session expired" }],
]);

/** Builder sessions are polled no faster than this; the service budgets polls per session. */
const BUILDER_MIN_POLL_MS = 4000;
/** How long the service may stay unreachable (network errors, 5xx) before polling gives up. */
const BUILDER_MAX_UNREACHABLE_MS = 2 * 60 * 1000;
/** Grace past the session's `expiresAt`, so a result that lands just in time is still read. */
const BUILDER_EXPIRY_MARGIN_MS = 2 * 60 * 1000;

type TransformForOnchain = (proof: unknown) => unknown;

type BuilderPoll =
	| { kind: "proofs"; proofs: unknown[] }
	| { kind: "pending" }
	| { kind: "unreachable"; waitMs: number }
	| { kind: "rate_limited"; waitMs: number };

/**
 * Initializes a Reclaim social verification flow and returns a session. The
 * proof request is minted by reclaim-session-service (which holds the app
 * secret) and rebuilt here with `fromJsonString`, so the secret never reaches
 * the browser. That network call runs eagerly, so call this on page load; the
 * returned session's `start()` triggers the in-app flow and polls for the proof,
 * so call that on user action. With `api: "v2"` the service runs a Reclaim
 * Builder session instead: `start()` navigates to its verification URL and
 * polls the service for the proof.
 */
export function createReclaimFlow(
	params: ReclaimFlowParams,
): ResultAsync<ReclaimSession, ZkkycError> {
	return ResultAsync.fromPromise(
		(async () => {
			const api = validate(
				ZodReclaimApiSchema,
				params.api,
				(message, cause) =>
					new ZkkycError(`Invalid Reclaim api: ${message}`, { code: "VALIDATION_ERROR", cause }),
			);
			if (api.isErr()) throw api.error;

			// biome-ignore lint/suspicious/noExplicitAny: optional peer dependency
			const mod: any = await import("@reclaimprotocol/js-sdk").catch(() => {
				throw new ZkkycError(
					"Missing peer dependency: @reclaimprotocol/js-sdk. Install it with: npm install @reclaimprotocol/js-sdk",
					{ code: "PEER_DEPENDENCY_MISSING" },
				);
			});
			const { ReclaimProofRequest, transformForOnchain } = mod;

			if (api.value === "v2") return createBuilderSession(params, transformForOnchain);

			const {
				platform,
				sessionId: existingSessionId,
				onStatus,
				signal,
				pollingIntervalMs = 5000,
			} = params;

			// biome-ignore lint/suspicious/noExplicitAny: optional peer dependency
			let reclaimProofRequest: any = null;
			let sessionId: string;
			let requestUrl = "";

			if (existingSessionId) {
				// Resuming after the redirect back: the proof already exists on
				// Reclaim's side, so we only need to poll. No session to mint.
				sessionId = existingSessionId;
			} else {
				// The service maps platform -> providerId, renders the context
				// message, and signs the request with the app secret. It also
				// validates redirectUrl against its own host allowlist.
				const data = (await mintSession(params, "/v1/reclaim/sessions")) as SessionServiceResponse;
				if (!data?.config || !data?.sessionId) {
					throw new ZkkycError("Reclaim session service returned an incomplete response", {
						code: "RECLAIM_SESSION_ENDPOINT_FAILED",
						context: { platform },
					});
				}

				reclaimProofRequest = await ReclaimProofRequest.fromJsonString(data.config);
				sessionId = data.sessionId;

				requestUrl = await reclaimProofRequest.getRequestUrl();

				onStatus?.({ type: "session_created", sessionId, requestUrl });
			}

			let aborted = false;

			const pollForProof = async (): Promise<ReclaimProofResult> => {
				if (reclaimProofRequest && typeof window !== "undefined") {
					reclaimProofRequest.triggerReclaimFlow({ verificationMode: "app" });
				}

				onStatus?.({ type: "polling_started", sessionId });

				while (true) {
					if (aborted || signal?.aborted) {
						throw new ZkkycError("Reclaim polling aborted", {
							code: "RECLAIM_POLLING_ABORTED",
						});
					}

					const response = await fetch(`${RECLAIM_SESSION_API}/${sessionId}`);
					const data = await response.json();

					if (data?.session?.proofs?.length > 0) {
						return finishProofs(params, sessionId, data.session.proofs, transformForOnchain);
					}

					if (data?.message?.includes("Session not found")) {
						throw new ZkkycError("Reclaim session not found", {
							code: "RECLAIM_SESSION_NOT_FOUND",
							context: { sessionId },
						});
					}

					if (data?.session?.statusV2 === "PROOF_GENERATION_FAILED") {
						throw new ZkkycError("Reclaim proof generation failed", {
							code: "RECLAIM_PROOF_GENERATION_FAILED",
							context: { sessionId },
						});
					}

					await new Promise((resolve) => setTimeout(resolve, pollingIntervalMs));
				}
			};

			const session: ReclaimSession = {
				sessionId,
				requestUrl,
				start: () => ResultAsync.fromPromise(pollForProof(), toZkkycError),
				abort: () => {
					aborted = true;
				},
			};

			return session;
		})(),
		toZkkycError,
	);
}

function toZkkycError(error: unknown): ZkkycError {
	if (error instanceof ZkkycError) return error;
	return new ZkkycError("Reclaim verification flow failed", {
		code: "RECLAIM_INIT_FAILED",
		cause: error,
	});
}

function serviceUrl(params: ReclaimFlowParams, path: string): string {
	return `${params.sessionEndpoint.replace(/\/$/, "")}${path}`;
}

async function mintSession(params: ReclaimFlowParams, path: string): Promise<unknown> {
	const { tenant, platform, walletAddress, redirectUrl, locale, signal } = params;
	if (!redirectUrl) {
		throw new ZkkycError("redirectUrl is required to start a Reclaim session", {
			code: "VALIDATION_ERROR",
		});
	}

	const response = await fetch(serviceUrl(params, path), {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ tenant, platform, walletAddress, redirectUrl, locale }),
		signal,
	});

	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new ZkkycError(`Reclaim session creation failed: ${response.status} ${body}`, {
			code: "RECLAIM_SESSION_ENDPOINT_FAILED",
			context: { status: response.status, platform },
		});
	}

	return response.json();
}

function finishProofs(
	params: ReclaimFlowParams,
	sessionId: string,
	proofs: unknown[],
	transformForOnchain: TransformForOnchain,
): ReclaimProofResult {
	const { platform, onStatus } = params;
	onStatus?.({ type: "proof_received" });

	if (platform === "github" && proofs.length > 0) {
		const first = proofs[0] as { publicData?: Record<string, unknown> };
		if (first?.publicData && Object.keys(first.publicData).length === 0) {
			throw new ZkkycError("GitHub verification eligibility criteria not met", {
				code: "RECLAIM_PROOF_INVALID",
			});
		}
	}

	const transformedProofs = proofs.map((proof) => transformForOnchain(proof));

	onStatus?.({ type: "proof_transformed" });

	return {
		_socialName: SOCIAL_PLATFORM_NAMES[platform],
		proofs: transformedProofs,
		sessionId,
	} as ReclaimProofResult;
}

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

function retryAfterMs(response: Response): number {
	const seconds = Number(response.headers.get("Retry-After"));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function parseUrl(value: unknown): URL | null {
	if (typeof value !== "string") return null;
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

function isLocalhost(url: URL): boolean {
	return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * The /v2 (Reclaim Builder) flow. Builder delivers the proof to the session
 * service, not the browser, so the SDK polls the service. Rate limits are
 * waited out; network errors and 5xx are retried for up to
 * BUILDER_MAX_UNREACHABLE_MS in a row. Polling also ends at the session's
 * expiry (plus a margin), on a terminal status, or on abort.
 */
async function createBuilderSession(
	params: ReclaimFlowParams,
	transformForOnchain: TransformForOnchain,
): Promise<ReclaimSession> {
	const { platform, sessionId: existingSessionId, onStatus, signal } = params;
	const requested = params.pollingIntervalMs ?? 5000;
	const pollingIntervalMs = Number.isFinite(requested)
		? Math.max(requested, BUILDER_MIN_POLL_MS)
		: 5000;
	const maxUnreachable = Math.ceil(BUILDER_MAX_UNREACHABLE_MS / pollingIntervalMs);

	const endpoint = parseUrl(params.sessionEndpoint);
	if (!endpoint || (endpoint.protocol !== "https:" && endpoint.protocol !== "http:")) {
		throw new ZkkycError("sessionEndpoint must be an absolute http(s) URL", {
			code: "VALIDATION_ERROR",
			context: { sessionEndpoint: params.sessionEndpoint },
		});
	}

	let sessionId: string;
	let requestUrl = "";
	let expiresAtMs: number | undefined;

	if (existingSessionId) {
		sessionId = existingSessionId;
	} else {
		const data = (await mintSession(
			params,
			"/v2/reclaim/sessions",
		)) as Partial<BuilderSessionResponse> | null;
		const verificationUrl = parseUrl(data?.verificationUrl);
		const urlOk =
			verificationUrl !== null &&
			(verificationUrl.protocol === "https:" ||
				(verificationUrl.protocol === "http:" && isLocalhost(verificationUrl)));
		if (typeof data?.sessionId !== "string" || data.sessionId === "" || !urlOk) {
			throw new ZkkycError("Reclaim session service returned an invalid session", {
				code: "RECLAIM_SESSION_ENDPOINT_FAILED",
				context: { platform },
			});
		}
		sessionId = data.sessionId;
		requestUrl = data.verificationUrl as string;
		const expiry = typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : Number.NaN;
		if (Number.isFinite(expiry)) expiresAtMs = expiry;
		onStatus?.({ type: "session_created", sessionId, requestUrl });
	}

	const stop = new AbortController();
	const abortedError = () =>
		new ZkkycError("Reclaim polling aborted", { code: "RECLAIM_POLLING_ABORTED" });
	const endpointError = (message: string, context: Record<string, unknown> = {}) =>
		new ZkkycError(message, {
			code: "RECLAIM_SESSION_ENDPOINT_FAILED",
			context: { sessionId, platform, ...context },
		});

	const pollOnce = async (): Promise<BuilderPoll> => {
		let response: Response;
		try {
			response = await fetch(
				serviceUrl(params, `/v2/reclaim/sessions/${encodeURIComponent(sessionId)}`),
				{ signal: stop.signal },
			);
		} catch {
			if (stop.signal.aborted) throw abortedError();
			return { kind: "unreachable", waitMs: pollingIntervalMs };
		}

		// 400 means a malformed id (e.g. a mangled redirect), which can never exist.
		if (response.status === 404 || response.status === 400) {
			throw new ZkkycError("Reclaim session not found", {
				code: "RECLAIM_SESSION_NOT_FOUND",
				context: { sessionId, status: response.status },
			});
		}
		if (response.status === 429) {
			return { kind: "rate_limited", waitMs: Math.max(pollingIntervalMs, retryAfterMs(response)) };
		}
		if (response.status >= 500) {
			return {
				kind: "unreachable",
				waitMs: Math.max(pollingIntervalMs, retryAfterMs(response)),
			};
		}
		if (!response.ok) {
			throw endpointError(`Reclaim session status failed: ${response.status}`, {
				status: response.status,
			});
		}

		let data: BuilderStatusResponse | null;
		try {
			data = (await response.json()) as BuilderStatusResponse | null;
		} catch {
			if (stop.signal.aborted) throw abortedError();
			throw endpointError("Reclaim session status was not JSON");
		}
		if (typeof data?.status !== "string") {
			throw endpointError("Reclaim session status had no status");
		}

		if (data.status === "pending") return { kind: "pending" };
		if (data.status === "success") {
			if (!Array.isArray(data.proofs) || data.proofs.length === 0) {
				throw new ZkkycError("Reclaim session succeeded without proofs", {
					code: "RECLAIM_PROOF_GENERATION_FAILED",
					context: { sessionId, status: data.status },
				});
			}
			return { kind: "proofs", proofs: data.proofs };
		}

		const failure = BUILDER_FAILURES.get(data.status);
		if (failure) {
			throw new ZkkycError(failure.message, {
				code: failure.code,
				context: { sessionId, status: data.status, reason: data.reason },
			});
		}
		throw endpointError(`Reclaim session status is unknown: ${data.status}`, {
			status: data.status,
		});
	};

	let navigated = false;

	const pollForProof = async (): Promise<ReclaimProofResult> => {
		const onAbort = () => stop.abort();
		if (signal?.aborted) stop.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (stop.signal.aborted) throw abortedError();

			// The verification link carries the app's redirectUrl, so the user
			// comes back to the app, which resumes with `sessionId`.
			if (requestUrl && !navigated && typeof window !== "undefined") {
				navigated = true;
				window.location.assign(requestUrl);
			}

			onStatus?.({ type: "polling_started", sessionId });

			let unreachable = 0;
			while (true) {
				if (stop.signal.aborted) throw abortedError();
				const outcome = await pollOnce();
				if (stop.signal.aborted) throw abortedError();
				if (outcome.kind === "proofs") {
					return finishProofs(params, sessionId, outcome.proofs, transformForOnchain);
				}

				if (outcome.kind === "unreachable") {
					unreachable += 1;
					if (unreachable >= maxUnreachable) {
						throw endpointError("Reclaim session service unreachable", { attempts: unreachable });
					}
				} else {
					unreachable = 0;
				}

				if (expiresAtMs !== undefined && Date.now() > expiresAtMs + BUILDER_EXPIRY_MARGIN_MS) {
					throw new ZkkycError("Reclaim session expired", {
						code: "RECLAIM_SESSION_EXPIRED",
						context: { sessionId, expiresAt: new Date(expiresAtMs).toISOString() },
					});
				}

				if (outcome.kind === "pending") {
					await waitUnlessAborted(pollingIntervalMs, stop.signal);
				} else {
					if (outcome.kind === "rate_limited") {
						onStatus?.({ type: "rate_limited", retryAfterMs: outcome.waitMs });
					}
					await waitUnlessAborted(outcome.waitMs, stop.signal);
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	};

	let running: ResultAsync<ReclaimProofResult, ZkkycError> | null = null;

	return {
		sessionId,
		requestUrl,
		start: () => {
			if (!running) {
				running = ResultAsync.fromPromise(
					pollForProof().finally(() => {
						running = null;
					}),
					toZkkycError,
				);
			}
			return running;
		},
		abort: () => stop.abort(),
	};
}
