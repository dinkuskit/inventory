// Compile against the tarball entry, not a service source alias.
import {
	InventoryPool, type CheckoutHoldPinResult, type CommandPrincipal, type DelegationReceipt,
	type FrozenHandoffPart, type StoreWorkerPort,
} from "@dinkuskit/inventory/store-worker";

export { InventoryPool };
export async function connect(pools: DurableObjectNamespace<InventoryPool>, poolId: string,
	parts: FrozenHandoffPart[], principal: CommandPrincipal) {
	const store: StoreWorkerPort = pools.getByName(poolId);
	const receipt: DelegationReceipt = await store.importHandoff(parts);
	await store.checkoutHoldCapabilities(receipt, { protocolVersion: 1 });
	const result: CheckoutHoldPinResult = await store.pinCheckoutHold(receipt,
		{ orderId: "order", generation: 1, operationKey: "pin" }, principal);
	return result;
}
