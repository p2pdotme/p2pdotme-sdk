/**
 * PAY order — linear walkthrough.
 *
 *   bun run example/make-pay-order.ts
 *
 * The PAY user journey (you pay someone else in fiat, the merchant fronts it):
 *   1. Place the order on-chain — no USDC moves yet.
 *   2. Approve the exact USDC the Diamond will pull (`order.actualUsdcAmount`,
 *      which includes the small-order fee) via orders.approveUsdc.
 *   3. Wait for a merchant to accept.
 *   4. Send the merchant the ECIES-encrypted payee destination via
 *      setSellOrderUpiWithFiat — this is where the USDC is pulled into escrow.
 *   5. Merchant pays the payee off-chain, then marks the order completed.
 *
 * Edit the CONFIG block below before running. Use a funded account — this
 * targets Base mainnet.
 */

import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createOrders } from "@p2p-foundation/sdk/orders";
import type { Order, OrderStatus, OrdersClient } from "@p2p-foundation/sdk/orders";

// ── CONFIG (edit these) ─────────────────────────────────────────────────
const RPC_URL = "https://mainnet.base.org";
const CHAIN = base;
const DIAMOND_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const USDC_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const SUBGRAPH_URL = "https://example.com/subgraph";
const PRIVATE_KEY = "0x0000000000000000000000000000000000000000000000000000000000000000" as const; // fund this account; runs on mainnet
const CURRENCY = "INR";
const USDC_AMOUNT = parseUnits("1", 6);
const FIAT_AMOUNT = parseUnits("85", 6);
const FIAT_AMOUNT_LIMIT = 0n;
const POLL_INTERVAL_MS = 2000;
/** Payee's plaintext destination to encrypt for the merchant. */
const PAYEE_ADDRESS = "payee@upi";
// ────────────────────────────────────────────────────────────────────────

// Tiny helpers (copy-paste-safe; no external helper file)
const step = (n: number, title: string) =>
	console.log(`\n── ${n}. ${title} ${"─".repeat(Math.max(0, 60 - title.length - 4))}`);
const kv = (key: string, value: unknown) =>
	console.log(`   ${key.padEnd(18)} ${String(value)}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function pressEnterToContinue(prompt = "Press Enter to continue…") {
	const rl = createInterface({ input: stdin, output: stdout });
	await rl.question(`\n   ${prompt} `);
	rl.close();
}

/** Polls getOrder every POLL_INTERVAL_MS and prints each status transition. */
async function waitForStatus(
	orders: OrdersClient,
	orderId: bigint,
	target: OrderStatus,
): Promise<Order> {
	let last: OrderStatus | null = null;
	while (true) {
		const res = await orders.getOrder({ orderId });
		if (res.isErr()) {
			console.error(`   getOrder failed (${res.error.code}): ${res.error.message}`);
			await sleep(POLL_INTERVAL_MS);
			continue;
		}
		const order = res.value;
		if (order.status !== last) {
			console.log(`   status: ${last ?? "(initial)"} → ${order.status}`);
			last = order.status;
		}
		if (order.status === target) return order;
		if (order.status === "cancelled") {
			throw new Error(`Order ${orderId} was cancelled while waiting for "${target}"`);
		}
		await sleep(POLL_INTERVAL_MS);
	}
}

async function main(): Promise<void> {
	// ── 1. Setup ──────────────────────────────────────────────────────
	const account = privateKeyToAccount(PRIVATE_KEY);
	const transport = http(RPC_URL);
	const publicClient = createPublicClient({ chain: CHAIN, transport });
	const walletClient = createWalletClient({ chain: CHAIN, transport, account });

	const orders = createOrders({
		publicClient,
		diamondAddress: DIAMOND_ADDRESS,
		usdcAddress: USDC_ADDRESS,
		subgraphUrl: SUBGRAPH_URL,
	});

	step(1, "Configuration");
	kv("Chain", `${CHAIN.name} (${CHAIN.id})`);
	kv("Account", account.address);
	kv("Currency", CURRENCY);
	kv("USDC amount", USDC_AMOUNT.toString());
	kv("Fiat amount", FIAT_AMOUNT.toString());
	kv("Payee address", PAYEE_ADDRESS);

	// ── 2. Place the order ────────────────────────────────────────────
	// No allowance is needed yet: `placeOrder` pulls no USDC. The only
	// `transferFrom` on this path is inside `setSellOrderUpiWithFiat`.
	step(2, "Place PAY order");
	const place = await orders.placeOrder.execute({
		walletClient,
		waitForReceipt: true,
		orderType: 2, // PAY
		currency: CURRENCY,
		user: account.address,
		recipientAddr: account.address,
		amount: USDC_AMOUNT,
		fiatAmount: FIAT_AMOUNT,
		fiatAmountLimit: FIAT_AMOUNT_LIMIT,
	});
	if (place.isErr()) {
		console.error(`   ✖ placeOrder failed (${place.error.code}): ${place.error.message}`);
		process.exit(1);
	}
	const orderId = place.value.meta?.orderId;
	if (orderId === undefined) {
		console.error("   ✖ orderId missing from receipt — aborting");
		process.exit(1);
	}
	kv("place tx", place.value.hash);
	kv("orderId", orderId.toString());
	kv("circleId", place.value.meta?.circleId?.toString() ?? "—");

	// ── 3. Approve the exact amount the Diamond will pull ─────────────
	// `setSellOrderUpiWithFiat` pulls `additionalOrderDetails[orderId].actualUsdtAmount`,
	// which the contract fixed at placement as `amount + smallOrderFixedFeePay`
	// for orders at or below the currency's `smallOrderThreshold`. Read that
	// field rather than recomputing it: approving only `amount` makes the pull
	// revert, and `setSellOrderUpiWithFiat` swallows the revert and CANCELS the order.
	// It is readable as soon as `placeOrder` is mined, so approve now — after
	// acceptance the approve tx would eat into the window before the order expires.
	// `getOrder` reads the Diamond; the subgraph (`getOrders`) reads 0 until indexed.
	step(3, "Approve the exact USDC the Diamond will pull");
	const placed = await orders.getOrder({ orderId });
	if (placed.isErr()) {
		console.error(`   ✖ getOrder failed (${placed.error.code}): ${placed.error.message}`);
		process.exit(1);
	}
	const pull = placed.value.actualUsdcAmount;
	// Guard: never approve less than the order amount. Legacy orders report 0
	// here and `_cancelOrder` zeroes the field, so a short figure means the
	// order is not in a state where approving it makes sense.
	if (pull < USDC_AMOUNT) {
		console.error(
			`   ✖ actualUsdcAmount (${pull}) is below the order amount (${USDC_AMOUNT}) — refusing to approve short`,
		);
		process.exit(1);
	}
	kv("Order amount", USDC_AMOUNT.toString());
	kv("Small-order fee", (pull - USDC_AMOUNT).toString());
	kv("Approve amount", pull.toString());
	const approve = await orders.approveUsdc.execute({
		walletClient,
		waitForReceipt: true,
		amount: pull,
	});
	if (approve.isErr()) {
		console.error(`   ✖ approveUsdc failed (${approve.error.code}): ${approve.error.message}`);
		process.exit(1);
	}
	kv("approve tx", approve.value.hash);

	// ── 4. Wait for merchant to accept ────────────────────────────────
	step(4, "Wait for merchant acceptance");
	const accepted = await waitForStatus(orders, orderId, "accepted");
	console.log();
	kv("Merchant", accepted.acceptedMerchant);
	kv("Accepted at", new Date(Number(accepted.acceptedAt) * 1000).toISOString());
	if (!accepted.pubkey) {
		console.error("   ✖ merchant pubkey missing from accepted order — aborting");
		process.exit(1);
	}
	kv("Merchant pubkey", `${accepted.pubkey.slice(0, 16)}…`);

	// ── 5. Send encrypted payee destination ───────────────────────────
	step(5, "Send encrypted payee destination to merchant (setSellOrderUpiWithFiat)");
	console.log(`   Encrypting "${PAYEE_ADDRESS}" with the merchant's pubkey…`);
	const set = await orders.setSellOrderUpiWithFiat.execute({
		walletClient,
		waitForReceipt: true,
		orderId,
		paymentAddress: PAYEE_ADDRESS,
		merchantPublicKey: accepted.pubkey,
		// Keep this 0n. A non-zero `updatedFiatAmount` makes the contract
		// RE-DERIVE the pull: the USDC at the order's own rate, rounded UP, plus the
		// small-order PAY fee configured NOW if that USDC is at or below the
		// threshold. The `actualUsdcAmount` approved above would then be stale —
		// possibly too low — and the order would be cancelled. If you pin a fiat
		// amount (e.g. read from a merchant QR), approve the re-derived pull
		// instead; src/orders/README.md has the exact formula.
		updatedFiatAmount: 0n,
	});
	if (set.isErr()) {
		console.error(`   ✖ setSellOrderUpiWithFiat failed (${set.error.code}): ${set.error.message}`);
		process.exit(1);
	}
	kv("tx hash", set.value.hash);

	// ── 6. Wait for completion ────────────────────────────────────────
	step(6, "Wait for merchant to pay the payee and complete the order");
	console.log("   The merchant pays the payee off-chain, then calls completeOrder.");
	await pressEnterToContinue("Press Enter to start polling for completion…");

	const final = await waitForStatus(orders, orderId, "completed");

	// ── 7. Done ───────────────────────────────────────────────────────
	step(7, "Done");
	kv("Final status", final.status);
	kv("USDC sent", final.actualUsdcAmount.toString());
	kv("Fiat delivered", final.actualFiatAmount.toString());
	kv("Fee paid", final.fixedFeePaid.toString());
	console.log();
}

main().catch((err) => {
	console.error("Unexpected error:", err);
	process.exit(1);
});
