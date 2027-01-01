// Independent test signer. The private key never enters the plugin context.
export async function signer() {
	const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
	const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
	async function sign(p, issuedAt = Date.now() - 1000, expiresAt = issuedAt + 60_000, actor = "admin") {
		const message = JSON.stringify(["dinkus-inventory/standalone/v1", "inventory_apply_adjustment", actor,
			issuedAt, expiresAt, p.commandId, p.storeId, p.datasetId, p.epoch, p.revision, p.seq, p.skuId,
			p.locationId, p.unit, p.recorded, p.delta, p.onHandBefore, p.onHandAfter, p.note]);
		const bytes = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message));
		return { proposal: p, approval: { issuedAt, expiresAt, signature: Buffer.from(bytes).toString("base64") } };
	}
	return { sign, publicKey };
}
