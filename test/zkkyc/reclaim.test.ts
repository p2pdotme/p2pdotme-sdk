import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReclaimFlow } from "../../src/zkkyc/orchestrators/reclaim";
import type { ReclaimFlowParams, ReclaimStatus } from "../../src/zkkyc/orchestrators/types";

const reclaim = vi.hoisted(() => {
	const proofRequest = {
		getRequestUrl: vi.fn(async () => "https://share.reclaimprotocol.org/verifier?id=legacy"),
		triggerReclaimFlow: vi.fn(),
	};
	return {
		proofRequest,
		ReclaimProofRequest: { fromJsonString: vi.fn(async () => proofRequest) },
		transformForOnchain: vi.fn((proof: { identifier: string }) => ({ onchain: proof.identifier })),
	};
});

// The js-sdk is an optional peer and is not installed here; the flow only
// needs these three entry points from it.
vi.mock("@reclaimprotocol/js-sdk", () => ({
	ReclaimProofRequest: reclaim.ReclaimProofRequest,
	transformForOnchain: reclaim.transformForOnchain,
}));

const ENDPOINT = "https://reclaim.example.test";
const WALLET = "0x000000000000000000000000000000000000dEaD" as const;
const SESSION_ID = "0b6a7a2e-5c1f-4d3e-9a8b-7c6d5e4f3a21";
const VERIFICATION_URL = `https://build.reclaimprotocol.org/share/verifier-app?session=${SESSION_ID}&api=2&redirectUrl=${encodeURIComponent(
	`https://app.p2p.me/limits?sessionId=${SESSION_ID}&socialPlatform=LinkedIn`,
)}`;
const STATUS_URL = `${ENDPOINT}/v2/reclaim/sessions/${SESSION_ID}`;
const PROOF = {
	identifier: "0xproof",
	claimData: { context: "{}" },
	publicData: { username: "x" },
};

const BASE: ReclaimFlowParams = {
	api: "v2",
	sessionEndpoint: `${ENDPOINT}/`,
	tenant: "p2p",
	platform: "linkedin",
	walletAddress: WALLET,
	redirectUrl: "https://app.p2p.me/limits",
	locale: "en",
	pollingIntervalMs: 1,
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

const created = () =>
	json({
		sessionId: SESSION_ID,
		verificationUrl: VERIFICATION_URL,
		expiresAt: "2026-12-22T12:00:00Z",
	});
const status = (body: Record<string, unknown>) =>
	json({ sessionId: SESSION_ID, socialPlatform: "LinkedIn", ...body });

/** Mocks fetch with one response (or error) per call, in order; the last one repeats. */
function mockFetch(...responses: (Response | Error | (() => Response | Error))[]) {
	let i = 0;
	const fn = vi.fn(async (_url: string, _init?: RequestInit) => {
		const next = responses[Math.min(i++, responses.length - 1)];
		const value = typeof next === "function" ? next() : next;
		if (value instanceof Error) throw value;
		return value.clone();
	});
	vi.stubGlobal("fetch", fn);
	return fn;
}

/** Advances fake time in poll-sized steps until the promise settles. */
async function settle<T>(promise: PromiseLike<T>, stepMs = 1000, maxSteps = 2000): Promise<T> {
	let done = false;
	const settled = Promise.resolve(promise).finally(() => {
		done = true;
	});
	for (let i = 0; i < maxSteps && !done; i++) await vi.advanceTimersByTimeAsync(stepMs);
	return settled;
}

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("createReclaimFlow param validation", () => {
	it.each([["v3"], [2], ["V2"], [null]])("rejects api %j with VALIDATION_ERROR", async (api) => {
		const fetchMock = mockFetch(created());
		const error = (
			await createReclaimFlow({ ...BASE, api: api as unknown as "v2" })
		)._unsafeUnwrapErr();
		expect(error.code).toBe("VALIDATION_ERROR");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["/reclaim"],
		["reclaim.p2p.me"],
		["ftp://reclaim.p2p.me"],
		[""],
	])("v2 rejects sessionEndpoint %j before any request", async (sessionEndpoint) => {
		const fetchMock = mockFetch(created());
		const error = (await createReclaimFlow({ ...BASE, sessionEndpoint }))._unsafeUnwrapErr();
		expect(error.code).toBe("VALIDATION_ERROR");
		expect(fetchMock).not.toHaveBeenCalled();

		const resumed = await createReclaimFlow({ ...BASE, sessionEndpoint, sessionId: SESSION_ID });
		expect(resumed._unsafeUnwrapErr().code).toBe("VALIDATION_ERROR");
	});
});

describe("createReclaimFlow api: v2", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-22T11:50:00Z"));
	});

	it("creates the session with the /v1 body and exposes the verification URL", async () => {
		const fetchMock = mockFetch(created());
		const statuses: ReclaimStatus[] = [];

		const result = await createReclaimFlow({ ...BASE, onStatus: (s) => statuses.push(s) });

		expect(result.isOk()).toBe(true);
		const session = result._unsafeUnwrap();
		expect(session.sessionId).toBe(SESSION_ID);
		expect(session.requestUrl).toBe(VERIFICATION_URL);
		expect(statuses).toEqual([
			{ type: "session_created", sessionId: SESSION_ID, requestUrl: VERIFICATION_URL },
		]);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(`${ENDPOINT}/v2/reclaim/sessions`);
		expect(init?.method).toBe("POST");
		expect(init?.headers).toEqual({ "Content-Type": "application/json" });
		expect(JSON.parse(init?.body as string)).toEqual({
			tenant: "p2p",
			platform: "linkedin",
			walletAddress: WALLET,
			redirectUrl: "https://app.p2p.me/limits",
			locale: "en",
		});
		// No legacy proof request is built for a Builder session.
		expect(reclaim.ReclaimProofRequest.fromJsonString).not.toHaveBeenCalled();
	});

	it("requires redirectUrl to create a session", async () => {
		const fetchMock = mockFetch(created());
		const result = await createReclaimFlow({ ...BASE, redirectUrl: undefined });
		expect(result._unsafeUnwrapErr().code).toBe("VALIDATION_ERROR");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		[400, json({ error: "invalid_request" }, 400)],
		[429, json({ error: "rate_limited" }, 429, { "Retry-After": "30" })],
		[503, json({ error: "unavailable" }, 503)],
	])("fails session creation on %i", async (code, response) => {
		mockFetch(response);
		const error = (await createReclaimFlow(BASE))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
		expect(error.context).toMatchObject({ status: code });
	});

	it.each([
		["no verificationUrl", { sessionId: SESSION_ID }],
		["an empty sessionId", { sessionId: "", verificationUrl: VERIFICATION_URL }],
		["a non-string sessionId", { sessionId: 7, verificationUrl: VERIFICATION_URL }],
		["a relative verificationUrl", { sessionId: SESSION_ID, verificationUrl: "/share/verifier" }],
		[
			"an http verificationUrl off localhost",
			{ sessionId: SESSION_ID, verificationUrl: "http://build.reclaimprotocol.org/share" },
		],
		[
			"a javascript: verificationUrl",
			{ sessionId: SESSION_ID, verificationUrl: "javascript:alert(1)" },
		],
		["a null body", null],
	])("fails session creation on %s", async (_label, body) => {
		mockFetch(json(body));
		const error = (await createReclaimFlow(BASE))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
	});

	it.each([
		["http://localhost:8080/share"],
		["http://127.0.0.1/share"],
	])("accepts a local http verificationUrl (%s)", async (verificationUrl) => {
		mockFetch(json({ sessionId: SESSION_ID, verificationUrl }));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		expect(session.requestUrl).toBe(verificationUrl);
	});

	it("navigates to the verification URL, polls the service, and returns transformed proofs", async () => {
		const assign = vi.fn();
		vi.stubGlobal("window", { location: { assign } });
		const fetchMock = mockFetch(
			created(),
			status({ status: "pending" }),
			status({ status: "success", proofs: [PROOF] }),
		);
		const statuses: string[] = [];

		const session = (
			await createReclaimFlow({ ...BASE, onStatus: (s) => statuses.push(s.type) })
		)._unsafeUnwrap();
		const result = await settle(session.start());

		expect(result._unsafeUnwrap()).toEqual({
			_socialName: "LinkedIn",
			proofs: [{ onchain: "0xproof" }],
			sessionId: SESSION_ID,
		});
		expect(assign).toHaveBeenCalledTimes(1);
		expect(assign).toHaveBeenCalledWith(VERIFICATION_URL);
		expect(reclaim.transformForOnchain).toHaveBeenCalledWith(PROOF);
		expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([STATUS_URL, STATUS_URL]);
		expect(statuses).toEqual([
			"session_created",
			"polling_started",
			"proof_received",
			"proof_transformed",
		]);
		// Polling never touches Reclaim's public session API.
		expect(fetchMock.mock.calls.some(([url]) => url.includes("api.reclaimprotocol.org"))).toBe(
			false,
		);
	});

	it("never polls faster than every 4000 ms", async () => {
		const fetchMock = mockFetch(created(), status({ status: "pending" }));
		const session = (await createReclaimFlow({ ...BASE, pollingIntervalMs: 1 }))._unsafeUnwrap();
		session.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(3999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		session.abort();
	});

	it("keeps a longer requested interval", async () => {
		const fetchMock = mockFetch(created(), status({ status: "pending" }));
		const session = (
			await createReclaimFlow({ ...BASE, pollingIntervalMs: 10_000 })
		)._unsafeUnwrap();
		session.start();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		session.abort();
	});

	it("returns the running poll on a second start(): one loop, one navigation", async () => {
		const assign = vi.fn();
		vi.stubGlobal("window", { location: { assign } });
		const fetchMock = mockFetch(
			created(),
			status({ status: "pending" }),
			status({ status: "success", proofs: [PROOF] }),
		);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const first = session.start();
		const second = session.start();
		expect(second).toBe(first);

		const [a, b] = await settle(Promise.all([first, second]));
		expect(a._unsafeUnwrap()).toEqual(b._unsafeUnwrap());
		expect(assign).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("transforms every proof", async () => {
		mockFetch(
			created(),
			status({ status: "success", proofs: [PROOF, { ...PROOF, identifier: "0xsecond" }] }),
		);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const result = (await settle(session.start()))._unsafeUnwrap();
		expect(result.proofs).toEqual([{ onchain: "0xproof" }, { onchain: "0xsecond" }]);
	});

	it("applies the GitHub empty-publicData check", async () => {
		mockFetch(created(), status({ status: "success", proofs: [{ ...PROOF, publicData: {} }] }));
		const session = (await createReclaimFlow({ ...BASE, platform: "github" }))._unsafeUnwrap();
		expect((await settle(session.start()))._unsafeUnwrapErr().code).toBe("RECLAIM_PROOF_INVALID");
		expect(reclaim.transformForOnchain).not.toHaveBeenCalled();
	});

	it("fails a success that carries no proofs", async () => {
		mockFetch(created(), status({ status: "success", proofs: [] }));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		expect((await settle(session.start()))._unsafeUnwrapErr().code).toBe(
			"RECLAIM_PROOF_GENERATION_FAILED",
		);
	});

	it.each([
		["rejected", "RECLAIM_VERIFICATION_REJECTED"],
		["error", "RECLAIM_PROOF_GENERATION_FAILED"],
		["cancelled", "RECLAIM_VERIFICATION_CANCELLED"],
		["expired", "RECLAIM_SESSION_EXPIRED"],
	])("maps a %s session to %s", async (sessionStatus, code) => {
		mockFetch(
			created(),
			status({ status: "pending" }),
			status({ status: sessionStatus, reason: "why" }),
		);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const error = (await settle(session.start()))._unsafeUnwrapErr();
		expect(error.code).toBe(code);
		expect(error.context).toMatchObject({
			sessionId: SESSION_ID,
			status: sessionStatus,
			reason: "why",
		});
	});

	it.each([404, 400])("maps a %i status read to RECLAIM_SESSION_NOT_FOUND", async (code) => {
		mockFetch(created(), json({ error: "not_found" }, code));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		expect((await settle(session.start()))._unsafeUnwrapErr().code).toBe(
			"RECLAIM_SESSION_NOT_FOUND",
		);
	});

	it("fails on any other 4xx status read", async () => {
		mockFetch(created(), json({ error: "forbidden" }, 403));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const error = (await settle(session.start()))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
		expect(error.context).toMatchObject({ status: 403 });
	});

	it.each([
		["a non-JSON 200 (e.g. an SPA fallback page)", new Response("<html></html>", { status: 200 })],
		["a 200 with no status", json({ sessionId: SESSION_ID })],
		["a 200 with a null body", json(null)],
		["a 200 with an unknown status", status({ status: "verifying" })],
	])("fails fast on %s", async (_label, response) => {
		const fetchMock = mockFetch(created(), response);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const error = (await settle(session.start()))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("keeps polling through 503, 502 and network errors, then succeeds", async () => {
		const fetchMock = mockFetch(
			created(),
			json({ error: "unavailable" }, 503, { "Retry-After": "0" }),
			new Response("<html>Bad gateway</html>", { status: 502 }),
			new TypeError("fetch failed"),
			status({ status: "success", proofs: [PROOF] }),
		);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const result = await settle(session.start());
		expect(result._unsafeUnwrap().proofs).toEqual([{ onchain: "0xproof" }]);
		expect(fetchMock).toHaveBeenCalledTimes(5);
	});

	it("gives up after about two minutes of consecutive network errors and 5xx", async () => {
		const fetchMock = mockFetch(created(), new TypeError("fetch failed"));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const error = (await settle(session.start()))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
		// BASE asks for 1 ms, clamped to 4000: ceil(120000 / 4000) = 30 reads.
		expect(error.context).toMatchObject({ attempts: 30 });
		expect(fetchMock).toHaveBeenCalledTimes(1 + 30);
	});

	it("resets the unreachable count after a good read", async () => {
		const down = (n: number) => Array.from({ length: n }, () => new TypeError("fetch failed"));
		mockFetch(
			created(),
			...down(29),
			status({ status: "pending" }),
			...down(29),
			status({ status: "success", proofs: [PROOF] }),
		);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		expect((await settle(session.start())).isOk()).toBe(true);
	});

	it("waits out Retry-After on a 429, reports it, and does not count it as unreachable", async () => {
		const statuses: ReclaimStatus[] = [];
		const fetchMock = mockFetch(
			created(),
			json({ error: "rate_limited" }, 429, { "Retry-After": "7" }),
			status({ status: "success", proofs: [PROOF] }),
		);
		const session = (
			await createReclaimFlow({ ...BASE, onStatus: (s) => statuses.push(s) })
		)._unsafeUnwrap();
		const pending = session.start();
		await vi.advanceTimersByTimeAsync(6_999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(statuses).toContainEqual({ type: "rate_limited", retryAfterMs: 7000 });
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).isOk()).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("stops with RECLAIM_SESSION_EXPIRED once expiresAt plus the margin has passed", async () => {
		// expiresAt is 12:00:00Z; the clock starts at 11:50:00Z; the margin is 2 minutes.
		mockFetch(created(), status({ status: "pending" }));
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		let settledAt = 0;
		const pending = Promise.resolve(session.start()).finally(() => {
			settledAt = Date.now();
		});
		const error = (await settle(pending))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_EXPIRED");
		expect(settledAt).toBeGreaterThan(Date.parse("2026-12-22T12:02:00Z"));
		expect(settledAt).toBeLessThanOrEqual(Date.parse("2026-12-22T12:02:05Z"));
	});

	it("resumes with sessionId by polling only: no session call, no navigation", async () => {
		const assign = vi.fn();
		vi.stubGlobal("window", { location: { assign } });
		const fetchMock = mockFetch(status({ status: "success", proofs: [PROOF] }));
		const statuses: string[] = [];

		const session = (
			await createReclaimFlow({
				...BASE,
				redirectUrl: undefined,
				sessionId: SESSION_ID,
				onStatus: (s) => statuses.push(s.type),
			})
		)._unsafeUnwrap();
		expect(session.requestUrl).toBe("");
		expect(fetchMock).not.toHaveBeenCalled();

		const result = await settle(session.start());
		expect(result._unsafeUnwrap().sessionId).toBe(SESSION_ID);
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([STATUS_URL]);
		expect(assign).not.toHaveBeenCalled();
		expect(statuses).not.toContain("session_created");
	});

	it("stops at once when the AbortSignal fires mid-wait", async () => {
		const fetchMock = mockFetch(created(), status({ status: "pending" }));
		const controller = new AbortController();
		const session = (
			await createReclaimFlow({ ...BASE, signal: controller.signal, pollingIntervalMs: 60_000 })
		)._unsafeUnwrap();

		const pending = session.start();
		await vi.advanceTimersByTimeAsync(10);
		controller.abort();
		// No timer is advanced: the wait must end on the abort itself.
		const error = (await pending)._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_POLLING_ABORTED");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("stops at once on session.abort() mid-wait", async () => {
		mockFetch(created(), status({ status: "pending" }));
		const session = (
			await createReclaimFlow({ ...BASE, pollingIntervalMs: 60_000 })
		)._unsafeUnwrap();
		const pending = session.start();
		await vi.advanceTimersByTimeAsync(10);
		session.abort();
		expect((await pending)._unsafeUnwrapErr().code).toBe("RECLAIM_POLLING_ABORTED");
	});

	it("aborts an in-flight status read", async () => {
		const fetchMock = vi.fn((url: string, init?: RequestInit) => {
			if (url.endsWith("/v2/reclaim/sessions")) return Promise.resolve(created());
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("The operation was aborted.", "AbortError")),
				);
			});
		});
		vi.stubGlobal("fetch", fetchMock);
		const session = (await createReclaimFlow(BASE))._unsafeUnwrap();
		const pending = session.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		session.abort();
		expect((await pending)._unsafeUnwrapErr().code).toBe("RECLAIM_POLLING_ABORTED");
	});

	it("does not poll at all when the signal is already aborted", async () => {
		const fetchMock = mockFetch(created());
		const controller = new AbortController();
		const session = (
			await createReclaimFlow({ ...BASE, signal: controller.signal })
		)._unsafeUnwrap();
		controller.abort();
		expect((await session.start())._unsafeUnwrapErr().code).toBe("RECLAIM_POLLING_ABORTED");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("createReclaimFlow default (v1) is unchanged", () => {
	const legacyStatus = (body: unknown) => json(body);

	it.each([
		["no api", undefined],
		["api: v1", "v1" as const],
	])("%s: mints via /v1, rebuilds the proof request, polls Reclaim's public API", async (_label, api) => {
		vi.stubGlobal("window", { location: { assign: vi.fn() } });
		const fetchMock = mockFetch(
			json({ config: '{"legacy":true}', sessionId: "legacy-session" }),
			legacyStatus({ session: { proofs: [] } }),
			legacyStatus({ session: { proofs: [PROOF] } }),
		);
		const statuses: ReclaimStatus[] = [];

		const session = (
			await createReclaimFlow({
				...BASE,
				api,
				sessionEndpoint: ENDPOINT,
				onStatus: (s) => statuses.push(s),
			})
		)._unsafeUnwrap();

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(`${ENDPOINT}/v1/reclaim/sessions`);
		expect(JSON.parse(init?.body as string)).toEqual({
			tenant: "p2p",
			platform: "linkedin",
			walletAddress: WALLET,
			redirectUrl: "https://app.p2p.me/limits",
			locale: "en",
		});
		expect(reclaim.ReclaimProofRequest.fromJsonString).toHaveBeenCalledWith('{"legacy":true}');
		expect(session.sessionId).toBe("legacy-session");
		expect(session.requestUrl).toBe("https://share.reclaimprotocol.org/verifier?id=legacy");

		const result = (await session.start())._unsafeUnwrap();
		expect(result).toEqual({
			_socialName: "LinkedIn",
			proofs: [{ onchain: "0xproof" }],
			sessionId: "legacy-session",
		});
		expect(reclaim.proofRequest.triggerReclaimFlow).toHaveBeenCalledWith({
			verificationMode: "app",
		});
		expect(fetchMock.mock.calls.slice(1).map(([u]) => u)).toEqual([
			"https://api.reclaimprotocol.org/api/sdk/session/legacy-session",
			"https://api.reclaimprotocol.org/api/sdk/session/legacy-session",
		]);
		expect(statuses.map((s) => s.type)).toEqual([
			"session_created",
			"polling_started",
			"proof_received",
			"proof_transformed",
		]);
	});

	it("still maps Reclaim's session-not-found and generation failure", async () => {
		mockFetch(legacyStatus({ message: "Session not found" }));
		const notFound = (
			await createReclaimFlow({ ...BASE, api: undefined, sessionId: "gone" })
		)._unsafeUnwrap();
		expect((await notFound.start())._unsafeUnwrapErr().code).toBe("RECLAIM_SESSION_NOT_FOUND");

		mockFetch(legacyStatus({ session: { statusV2: "PROOF_GENERATION_FAILED" } }));
		const failed = (
			await createReclaimFlow({ ...BASE, api: undefined, sessionId: "failed" })
		)._unsafeUnwrap();
		expect((await failed.start())._unsafeUnwrapErr().code).toBe("RECLAIM_PROOF_GENERATION_FAILED");
	});

	it("still fails session creation with RECLAIM_SESSION_ENDPOINT_FAILED", async () => {
		mockFetch(json({ error: "rate_limited" }, 429));
		const error = (await createReclaimFlow({ ...BASE, api: undefined }))._unsafeUnwrapErr();
		expect(error.code).toBe("RECLAIM_SESSION_ENDPOINT_FAILED");
		expect(error.message).toContain("429");
	});
});
