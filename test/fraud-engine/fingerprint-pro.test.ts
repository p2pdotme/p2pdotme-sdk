import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Module mocks (hoisted) ──────────────────────────────────────────────

const agentGet = vi.fn();
const agentStart = vi.fn(() => ({ get: agentGet, collect: vi.fn() }));
vi.mock("@fingerprint/agent", () => ({
	start: agentStart,
	default: { start: agentStart },
}));

// The buy flow's other collectors, so processBuyOrder can run in node.
// `seonGate.wait`, when set, holds SEON's session until the test releases it.
const seonGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
vi.mock("../../src/fraud-engine/seon", () => ({
	initSeon: vi.fn(),
	getSeonSession: vi.fn(async () => {
		if (seonGate.wait) await seonGate.wait;
		return "seon-session";
	}),
	cleanupSeonStorage: vi.fn(),
}));
vi.mock("../../src/fraud-engine/device", () => ({
	getDeviceDetails: vi.fn(async () => ({ userAgent: "test" })),
	getBasicDeviceDetails: vi.fn(() => ({ userAgent: "test" })),
	fetchIpAddress: vi.fn(async () => undefined),
}));
vi.mock("../../src/fraud-engine/fingerprint", () => ({
	loadFingerprintAgent: vi.fn(async () => {}),
	getFingerprint: vi.fn(async () => null),
}));

// ── Fixtures ────────────────────────────────────────────────────────────

const API = "https://fe.example/api/v1";
const WALLET = "0x2240BE4196be8F91f1981d5B3D4086C601612310";
const WALLET_LC = WALLET.toLowerCase();
const EVENT_ID = "1762862400000.AbCdEf";

const signer = {
	address: WALLET,
	signMessage: vi.fn(async (message: string) => `0xsig:${message}`),
};

function json(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

const ON = {
	enabled: true,
	public_key: "pk_test",
	region: "ap",
	endpoints: ["https://edge.p2p.me"],
	triggers: ["buy_order", "b2b_buy_order"],
};

async function loadModule() {
	vi.resetModules();
	return import("../../src/fraud-engine/fingerprint-pro");
}

function bodyOf(call: unknown[] | undefined): Record<string, unknown> {
	const init = call?.[1] as RequestInit | undefined;
	return JSON.parse(String(init?.body));
}

beforeEach(() => {
	vi.stubGlobal("window", { location: { hostname: "app.p2p.me" } });
	vi.stubGlobal("document", {});
	agentGet.mockReset();
	agentStart.mockClear();
	signer.signMessage.mockClear();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

// ── captureDevice ───────────────────────────────────────────────────────

describe("captureDevice", () => {
	it("does nothing when the engine has capture off", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({ enabled: false }));
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(result).toEqual({ status: "disabled" });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${API}/fingerprint-pro/config?domain=app.p2p.me`);
		expect(agentStart).not.toHaveBeenCalled();
		expect(agentGet).not.toHaveBeenCalled();
	});

	it("identifies with the wallet as linkedId and sends only the event id", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(json(ON))
			.mockResolvedValueOnce(json({ accepted: true }));
		agentGet.mockResolvedValueOnce({
			event_id: EVENT_ID,
			visitor_id: "client-side-visitor-id",
			sealed_result: null,
		});
		const { captureDevice } = await loadModule();

		const result = await captureDevice({
			apiUrl: `${API}/`,
			signer,
			trigger: "buy_order",
			source: "https://app.p2p.me",
			activityLogId: Promise.resolve(42),
		});

		expect(result).toEqual({ status: "sent", eventId: EVENT_ID });
		expect(agentStart).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "pk_test",
				region: "ap",
				endpoints: ["https://edge.p2p.me"],
				urlHashing: { path: true, query: true, fragment: true },
			}),
		);
		expect(agentGet).toHaveBeenCalledWith({
			linkedId: WALLET_LC,
			tags: { trigger: "buy_order", source: "https://app.p2p.me" },
			timeout: 10_000,
		});

		const post = fetchSpy.mock.calls[1];
		expect(post?.[0]).toBe(`${API}/fingerprint-pro`);
		const body = bodyOf(post);
		expect(body).toEqual({
			user_address: WALLET_LC,
			request_id: EVENT_ID,
			trigger: "buy_order",
			source: "https://app.p2p.me",
			domain: "app.p2p.me",
			activity_log_id: 42,
		});
		// The browser's own visitor id is never trusted or forwarded.
		expect(JSON.stringify(body)).not.toContain("client-side-visitor-id");

		const headers = (post?.[1] as RequestInit).headers as Record<string, string>;
		expect(headers["X-Signer-Address"]).toBe(WALLET_LC);
		expect(signer.signMessage).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`^fingerprint-pro:${WALLET_LC}:${WALLET_LC}:\\d+$`)),
		);
	});

	it("skips triggers the engine didn't ask for, so nothing is billed", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({ ...ON, triggers: ["buy_order"] }));
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "b2b_buy_order" });

		expect(result).toEqual({ status: "skipped", reason: "trigger_off" });
		expect(agentGet).not.toHaveBeenCalled();
	});

	it("reports an ad blocker or CSP block without throwing or posting", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(ON));
		agentGet.mockRejectedValueOnce(Object.assign(new Error("blocked"), { code: "csp_block" }));
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(result).toEqual({ status: "unavailable", reason: "csp_block" });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("sends without the activity log id if the screening never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(json(ON))
			.mockResolvedValueOnce(json({ accepted: true }));
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const { captureDevice } = await loadModule();

		const pending = captureDevice({
			apiUrl: API,
			signer,
			trigger: "buy_order",
			activityLogId: new Promise<number>(() => {}),
		});
		await vi.advanceTimersByTimeAsync(8_000);
		const result = await pending;

		expect(result.status).toBe("sent");
		expect(bodyOf(fetchSpy.mock.calls[1]).activity_log_id).toBeUndefined();
	});

	it("waits past 8 seconds for a slow screening signature", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(json(ON))
			.mockResolvedValueOnce(json({ accepted: true }));
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const headers = { "X-Signer-Address": WALLET_LC, "X-Signature": "0xslow", "X-Timestamp": "1" };
		let sign: (h: Record<string, string>) => void = () => {};
		const { captureDevice } = await loadModule();

		const pending = captureDevice({
			apiUrl: API,
			signer,
			trigger: "buy_order",
			signedHeaders: new Promise((resolve) => {
				sign = resolve;
			}),
		});
		await vi.advanceTimersByTimeAsync(30_000);
		expect(agentGet).not.toHaveBeenCalled();
		sign(headers);
		const result = await pending;

		expect(result.status).toBe("sent");
		const sent = (fetchSpy.mock.calls[1]?.[1] as RequestInit).headers as Record<string, string>;
		expect(sent["X-Signature"]).toBe("0xslow");
		expect(signer.signMessage).not.toHaveBeenCalled();
	});

	it("gives up on a signature that never comes, after a minute and before identifying", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(ON));
		const { captureDevice } = await loadModule();

		const pending = captureDevice({
			apiUrl: API,
			signer,
			trigger: "buy_order",
			signedHeaders: new Promise(() => {}),
		});
		await vi.advanceTimersByTimeAsync(60_000);

		expect(await pending).toEqual({ status: "skipped", reason: "no_screening_signature" });
		expect(agentGet).not.toHaveBeenCalled();
	});

	it("asks for the config again after a failed lookup", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new TypeError("network down"))
			.mockResolvedValueOnce(json({ enabled: false }));
		const { captureDevice } = await loadModule();

		expect(await captureDevice({ apiUrl: API, signer, trigger: "buy_order" })).toEqual({
			status: "disabled",
		});
		await Promise.resolve();
		expect(await captureDevice({ apiUrl: API, signer, trigger: "buy_order" })).toEqual({
			status: "disabled",
		});
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("skips before identifying when the screening never signed", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(ON));
		const { captureDevice } = await loadModule();

		const result = await captureDevice({
			apiUrl: API,
			signer,
			trigger: "buy_order",
			signedHeaders: Promise.resolve(null),
		});

		expect(result).toEqual({ status: "skipped", reason: "no_screening_signature" });
		expect(agentGet).not.toHaveBeenCalled();
		expect(signer.signMessage).not.toHaveBeenCalled();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("refreshes the config after five minutes", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(json(ON))
			.mockResolvedValueOnce(json({ enabled: false }));
		const { loadDeviceCheckConfig } = await loadModule();

		expect((await loadDeviceCheckConfig(API))?.enabled).toBe(true);
		expect((await loadDeviceCheckConfig(API))?.enabled).toBe(true);
		vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
		expect((await loadDeviceCheckConfig(API))?.enabled).toBe(false);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("caches a good config and starts the agent once", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
			String(input).includes("/config") ? json(ON) : json({ accepted: true }),
		);
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });
		const { captureDevice } = await loadModule();

		await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });
		await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		const configCalls = vi.mocked(globalThis.fetch).mock.calls.filter((c) => String(c[0]).includes("/config"));
		expect(configCalls).toHaveLength(1);
		expect(agentStart).toHaveBeenCalledTimes(1);
		expect(agentGet).toHaveBeenCalledTimes(2);
	});

	it("loads Fingerprint's script only from our own edge hosts", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
			String(input).includes("/config")
				? json({
						...ON,
						endpoints: [
							"https://evil.example",
							"http://edge.p2p.me",
							"https://edge.p2p.me:8443",
							"https://user@edge.coins.me",
							"https://edge.payqr.pro.evil.example",
							"//edge.p2p.me",
							42,
							"https://edge.p2p.lol",
						],
					})
				: json({ accepted: true }),
		);
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order", logger });

		expect(result).toEqual({ status: "sent", eventId: EVENT_ID });
		expect(agentStart).toHaveBeenCalledWith(expect.objectContaining({ endpoints: ["https://edge.p2p.lol"] }));
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("endpoints ignored"), { ignored: 7 });
	});

	it("falls back to Fingerprint's own hosts when no endpoint is allowed", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
			String(input).includes("/config")
				? json({ ...ON, endpoints: ["https://cdn.evil.example/fp"] })
				: json({ accepted: true }),
		);
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(result).toEqual({ status: "sent", eventId: EVENT_ID });
		expect(agentStart).toHaveBeenCalledTimes(1);
		expect(agentStart).toHaveBeenCalledWith(expect.not.objectContaining({ endpoints: expect.anything() }));
	});

	it("starts a fresh agent after a failed identification", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
			String(input).includes("/config") ? json(ON) : json({ accepted: true }),
		);
		agentGet
			.mockRejectedValueOnce(Object.assign(new Error("blocked"), { code: "script_load_fail" }))
			.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const { captureDevice } = await loadModule();

		const first = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });
		const second = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(first).toEqual({ status: "unavailable", reason: "script_load_fail" });
		expect(second).toEqual({ status: "sent", eventId: EVENT_ID });
		expect(agentStart).toHaveBeenCalledTimes(2);
	});

	it("never throws, even if signing fails", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(ON));
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const failingSigner = {
			address: WALLET,
			signMessage: vi.fn(async () => {
				throw new Error("user closed wallet");
			}),
		};
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer: failingSigner, trigger: "buy_order" });

		expect(result).toEqual({ status: "failed", reason: "error" });
	});

	it("reports an engine refusal", async () => {
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(json(ON))
			.mockResolvedValueOnce(json({ accepted: false, reason: "duplicate" }));
		agentGet.mockResolvedValueOnce({ event_id: EVENT_ID, sealed_result: null });
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(result).toEqual({ status: "failed", eventId: EVENT_ID, reason: "duplicate" });
	});

	it("does nothing outside a browser (SSR)", async () => {
		vi.unstubAllGlobals();
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const { captureDevice } = await loadModule();

		const result = await captureDevice({ apiUrl: API, signer, trigger: "buy_order" });

		expect(result).toEqual({ status: "unavailable", reason: "no_browser" });
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

// ── Buy flow ────────────────────────────────────────────────────────────

describe("prepareDeviceCheck", () => {
	it("fetches the config but never starts Fingerprint's agent", async () => {
		// start() begins loading Fingerprint's script; if that fails with no
		// get() waiting, the agent leaves an unhandled rejection on every page
		// load. So the warm-up must not call it.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(ON));
		const { prepareDeviceCheck, loadDeviceCheckConfig } = await loadModule();

		prepareDeviceCheck(API);
		await loadDeviceCheckConfig(API);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(agentStart).not.toHaveBeenCalled();
		expect(agentGet).not.toHaveBeenCalled();
	});
});

describe("processBuyOrder with Fingerprint Pro", () => {
	const orderDetails = {
		cryptoAmount: 10,
		fiatAmount: 900,
		currency: "INR",
		recipientAddress: WALLET,
		fee: 0.1,
		amountAfterFee: 9.9,
	};

	function routeFetch(screening: unknown) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/fingerprint-pro/config")) return json(ON);
			if (url.endsWith("/activity-logs")) return json(screening);
			if (url.endsWith("/activity-logs/link-order")) return json({ success: true, message: "ok" });
			if (url.endsWith("/fingerprint-pro")) return json({ accepted: true });
			throw new Error(`unexpected fetch ${url}`);
		});
	}

	async function engine() {
		vi.resetModules();
		const { createFraudEngine } = await import("../../src/fraud-engine/client");
		return createFraudEngine({ apiUrl: API, encryptionKey: "11".repeat(32) });
	}

	it("places the order without waiting for the device capture", async () => {
		routeFetch({ success: true, approved: true, activity_log_id: 7, message: "ok" });
		agentGet.mockReturnValue(new Promise(() => {})); // identification hangs
		const placeOrder = vi.fn(async () => "854999");

		const fe = await engine();
		const result = await fe.processBuyOrder({ signer, orderDetails, placeOrder });

		expect(result._unsafeUnwrap()).toEqual({ status: "placed", orderId: "854999" });
		expect(placeOrder).toHaveBeenCalledTimes(1);
	});

	it("joins the capture to the screening's activity log", async () => {
		const fetchSpy = routeFetch({ success: true, approved: true, activity_log_id: 7, message: "ok" });
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });

		const fe = await engine();
		await fe.processBuyOrder({
			signer,
			orderDetails,
			orderSource: "https://app.p2p.me",
			placeOrder: async () => "854999",
		});
		await vi.waitFor(() => {
			const post = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/fingerprint-pro"));
			expect(post).toBeDefined();
			expect(bodyOf(post)).toMatchObject({
				request_id: EVENT_ID,
				trigger: "buy_order",
				activity_log_id: 7,
				source: "https://app.p2p.me",
			});
		});
	});

	it("never asks the wallet for a second signature", async () => {
		const fetchSpy = routeFetch({ success: true, approved: true, activity_log_id: 7, message: "ok" });
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });

		const fe = await engine();
		await fe.processBuyOrder({ signer, orderDetails, placeOrder: async () => "854999" });
		await vi.waitFor(() => {
			expect(fetchSpy.mock.calls.some((c) => String(c[0]).endsWith("/fingerprint-pro"))).toBe(true);
		});

		// One signature for the whole buy: the screening's (link-order signs
		// separately, as before; this test's placeOrder returns before it runs).
		const messages = signer.signMessage.mock.calls.map((c) => String(c[0]));
		expect(messages.filter((m) => m.startsWith("fingerprint-pro:"))).toEqual([]);
		const screeningHeaders = (
			fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/activity-logs"))?.[1] as RequestInit
		).headers as Record<string, string>;
		const captureHeaders = (
			fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/fingerprint-pro"))?.[1] as RequestInit
		).headers as Record<string, string>;
		expect(captureHeaders["X-Signature"]).toBe(screeningHeaders["X-Signature"]);
		expect(captureHeaders["X-Timestamp"]).toBe(screeningHeaders["X-Timestamp"]);
	});

	it("hands the signature to the capture without waiting for SEON", async () => {
		const fetchSpy = routeFetch({ success: true, approved: true, activity_log_id: 7, message: "ok" });
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });
		let release: () => void = () => {};
		seonGate.wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const fe = await engine();
			const buy = fe.processBuyOrder({ signer, orderDetails, placeOrder: async () => "854999" });

			// SEON still pending, so the screening hasn't gone out, yet the
			// capture already has the screening's signature and has identified.
			await vi.waitFor(() => expect(agentGet).toHaveBeenCalledTimes(1));
			expect(fetchSpy.mock.calls.some((c) => String(c[0]).endsWith("/activity-logs"))).toBe(false);

			release();
			expect((await buy)._unsafeUnwrap()).toEqual({ status: "placed", orderId: "854999" });
			await vi.waitFor(() => {
				const post = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/fingerprint-pro"));
				expect(bodyOf(post)).toMatchObject({ activity_log_id: 7 });
			});
			expect(signer.signMessage.mock.calls.map((c) => String(c[0]))).not.toContainEqual(
				expect.stringMatching(/^fingerprint-pro:/),
			);
		} finally {
			seonGate.wait = null;
			release();
		}
	});

	it("still captures when the screening rejects the order", async () => {
		const fetchSpy = routeFetch({ success: true, approved: false, activity_log_id: 8, message: "no" });
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });
		const placeOrder = vi.fn(async () => "1");

		const fe = await engine();
		const result = await fe.processBuyOrder({ signer, orderDetails, placeOrder });

		expect(result._unsafeUnwrap()).toEqual({ status: "rejected", message: "no" });
		expect(placeOrder).not.toHaveBeenCalled();
		await vi.waitFor(() => {
			const post = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/fingerprint-pro"));
			expect(bodyOf(post)).toMatchObject({ activity_log_id: 8 });
		});
	});

	it("captureDevice on the instance covers a buy placed without processBuyOrder", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input) =>
				String(input).includes("/config") ? json(ON) : json({ accepted: true }),
			);
		agentGet.mockResolvedValue({ event_id: EVENT_ID, sealed_result: null });

		const fe = await engine();
		const result = await fe.captureDevice({ signer, trigger: "buy_order", source: "my-app" });

		expect(result).toEqual({ status: "sent", eventId: EVENT_ID });
		const post = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/fingerprint-pro"));
		expect(bodyOf(post)).toMatchObject({ trigger: "buy_order", source: "my-app" });
	});
});
