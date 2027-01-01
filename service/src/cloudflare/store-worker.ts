import { DurableObject } from "cloudflare:workers";
import { createAdminHandler } from "../admin-handler.ts";
import type { CatalogItem } from "../admin-contract/index.ts";
import type { CommandPrincipal } from "../domain/opening-balance.ts";
import {
	createConsumeCheckoutHold, createPinCheckoutHold, createReleaseCheckoutHold,
	createReserveCheckoutBasket, createReleaseCheckoutBasket, negotiateCheckoutHoldCapabilities, packCheckoutTickets,
	type CheckoutHoldKind, type StockRequest,
} from "../features/checkout-inventory/index.ts";
import {
	createInventoryAdmin, createLocalSingleStoreInventory, type FrozenHandoffPart, type StoreAuthority, type StoreBinding,
} from "../features/local-store/index.ts";
import type { PackAllStockCommandV1, PackStockCommandV1 } from "../features/stock-reservation/index.ts";
import { createCloudflareSqliteInventoryStore } from "../storage/cloudflare-sqlite-inventory-store.ts";
import { assertActive, importFrozenHandoff, initializeStoreAuthority } from "./handoff.ts";
import { initializeCloudflareInventorySchema } from "./schema.ts";

export type { DelegationReceipt, FrozenHandoffPart, StoreAuthority, StoreBinding } from "../features/local-store/index.ts";
export type { CommandPrincipal } from "../domain/opening-balance.ts";
export type { PackAllStockCommandV1, PackStockCommandV1, StockReservationResult } from "../features/stock-reservation/index.ts";
export {
	CHECKOUT_HOLD_PROTOCOL_VERSION, CHECKOUT_HOLD_REF_VERSION, CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_RECEIPT_SCHEMA, formatDeterministicCheckoutHoldRef, parseDeterministicCheckoutHoldRef,
} from "../features/checkout-inventory/index.ts";
export type {
	CheckoutHoldCapabilitiesResponse, CheckoutHoldConsumeResult, CheckoutHoldConsumedReceipt, CheckoutHoldKind,
	CheckoutHoldNotHeldReceipt, CheckoutHoldPinReceipt, CheckoutHoldPinResult, CheckoutHoldReceipt,
	CheckoutHoldRejectionCode, CheckoutHoldReleaseReceipt, CheckoutHoldReleaseResult, CheckoutHoldStatus,
	CheckoutHoldTerminalReceipt, CheckoutInventoryResult, InventoryProviderBinding, StockRequest, StockRequirement,
} from "../features/checkout-inventory/index.ts";

export type StoreWorkerEnv = { INVENTORY_STORE: StoreBinding };
export type CheckoutHoldInput = Readonly<{
	operationKey: string; attemptId?: string | null; kind?: CheckoutHoldKind;
} & ({ orderId: string; generation: number; holdRef?: string } | { holdRef: string })>;
export type CheckoutHoldPinInput = CheckoutHoldInput & { linkedOperationId?: string };
export type StoreWorkerPort = Pick<InventoryPool,
	"importHandoff" | "checkoutHoldCapabilities" | "reserveCheckoutBasket" | "releaseCheckoutBasket" | "pinCheckoutHold" |
	"releaseCheckoutHold" | "consumeCheckoutHold" | "executeCheckoutTicketPack" | "readBalance" | "admin">;

/** Trusted Store Worker RPC only. No hosted provisioning, raw mutations or public fetch routes. */
export class InventoryPool extends DurableObject<StoreWorkerEnv> {
	readonly #binding: StoreBinding;

	constructor(ctx: DurableObjectState, env: StoreWorkerEnv) {
		super(ctx, env);
		const b = env.INVENTORY_STORE;
		if (!b || ctx.id.name !== b.poolId || ![b.poolId, b.siteId, b.locationId, b.returnsId].every(
			id => typeof id === "string" && id.length && id === id.trim()) || b.locationId === b.returnsId ||
			!/^https?:\/\//.test(b.storeId) || new URL(b.storeId).origin !== b.storeId) throw new Error("INVALID_STORE_BINDING");
		this.#binding = b;
		initializeCloudflareInventorySchema(ctx.storage);
		initializeStoreAuthority(ctx.storage);
	}

	async importHandoff(parts: readonly FrozenHandoffPart[]) {
		return importFrozenHandoff(this.ctx.storage, this.#binding, parts);
	}

	#active(authority: StoreAuthority) {
		const { storage } = this.ctx;
		const { siteId, poolId, locationId } = this.#binding;
		const store = createCloudflareSqliteInventoryStore({ storage, poolId,
			assertAuthority: () => assertActive(storage.sql, this.#binding, authority) });
		return {
			store, siteId, poolId, now: () => new Date(), createReceiptId: () => crypto.randomUUID(),
			createReservationId: () => `reservation_${crypto.randomUUID()}`,
			binding: { poolId, providerRef: "dinkuskit.inventory", defaultFulfillmentLocationId: locationId },
		};
	}

	async checkoutHoldCapabilities(authority: StoreAuthority, input: unknown = {}) {
		this.#active(authority);
		return negotiateCheckoutHoldCapabilities(input);
	}

	async reserveCheckoutBasket(authority: StoreAuthority, request: StockRequest, principal: CommandPrincipal) {
		const deps = this.#active(authority);
		return createReserveCheckoutBasket(deps)(request, { siteId: deps.siteId, principal });
	}

	async releaseCheckoutBasket(authority: StoreAuthority, request: StockRequest, principal: CommandPrincipal) {
		const deps = this.#active(authority);
		return createReleaseCheckoutBasket(deps, { unlinkedOnly: true })(request, { siteId: deps.siteId, principal });
	}

	async pinCheckoutHold(authority: StoreAuthority, input: CheckoutHoldPinInput, principal: CommandPrincipal) {
		const deps = this.#active(authority);
		return createPinCheckoutHold(deps)(input, { siteId: deps.siteId, principal });
	}

	async releaseCheckoutHold(authority: StoreAuthority, input: CheckoutHoldInput, principal: CommandPrincipal) {
		const deps = this.#active(authority);
		return createReleaseCheckoutHold(deps)(input, { siteId: deps.siteId, principal });
	}

	async consumeCheckoutHold(authority: StoreAuthority, input: CheckoutHoldInput, principal: CommandPrincipal) {
		const deps = this.#active(authority);
		return createConsumeCheckoutHold(deps)(input, { siteId: deps.siteId, principal });
	}

	async executeCheckoutTicketPack(authority: StoreAuthority, command: PackStockCommandV1 | PackAllStockCommandV1,
		principal: CommandPrincipal) {
		const { store, siteId, poolId } = this.#active(authority);
		if (command.context.siteId !== siteId || command.context.poolId !== poolId) throw new Error("unauthorized_context");
		return packCheckoutTickets(store, command, principal, this.#binding.locationId);
	}

	async readBalance(authority: StoreAuthority, locationId: string, skuId: string) {
		const deps = this.#active(authority);
		return createLocalSingleStoreInventory(deps).readSkuLocationBalance({ poolId: deps.poolId, locationId, skuId });
	}

	/** Host verifies session, role and CSRF before supplying actor and catalog. */
	async admin(authority: StoreAuthority, request: Request, principal: CommandPrincipal, catalog: readonly CatalogItem[]) {
		const { store } = this.#active(authority);
		return createAdminHandler(async () => createInventoryAdmin({ ...this.#binding, store, principal, catalog }))(request);
	}
}
