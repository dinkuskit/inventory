import { useEffect, useRef, useState } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import { packQuantity, quantity, unitLabel, type InventoryRowDto } from "../../service/src/admin-contract/index.ts";
import type { CommittedCommand, Send } from "./use-admin.ts";

type ReceiveLine = {
	id: number;
	skuId: string;
	mode: "units" | "packs";
	qty: string;
	packs: string;
	perPack: string;
	pendingCommandId?: string;
};

type ReceivingProps = {
	rows: InventoryRowDto[];
	busy: boolean;
	send: Send;
	report: (message: string) => void;
	lastCommitted?: CommittedCommand;
};

function makeLine(id: number, skuId = ""): ReceiveLine {
	return { id, skuId, mode: "units", qty: "", packs: "", perPack: "" };
}

function previewTotal(line: ReceiveLine, row?: InventoryRowDto): string | null {
	if (!row || line.mode !== "packs" || !line.packs.trim() || !line.perPack.trim()) return null;
	try { return packQuantity(line.packs.trim(), line.perPack.trim(), row.unit); }
	catch { return null; }
}

export function ReceivingView({ rows, busy, send, report, lastCommitted }: ReceivingProps) {
	const tracked = rows.filter((row): row is InventoryRowDto & { skuId: string } => !!row.skuId);
	const firstTrackedId = tracked[0]?.skuId ?? "";
	const nextIdRef = useRef(2);
	const [poRef, setPoRef] = useState("");
	const [supplierNote, setSupplierNote] = useState("");
	const [lines, setLines] = useState<ReceiveLine[]>([makeLine(1, firstTrackedId)]);
	const [error, setError] = useState("");

	// Initialize only empty lines on first load; never silently replace a previously bound SKU identity.
	useEffect(() => {
		if (!firstTrackedId) return;
		setLines(prev => prev.some(line => line.skuId === "")
			? prev.map(line => line.skuId === "" ? { ...line, skuId: firstTrackedId } : line)
			: prev);
	}, [firstTrackedId]);

	// Consume a line automatically when its original command replays and commits via Retry original command.
	useEffect(() => {
		if (!lastCommitted || lastCommitted.command.action !== "receive") return;
		const committedId = lastCommitted.command.input.commandId;
		if (!lines.some(line => line.pendingCommandId === committedId)) return;
		const remaining = lines.filter(line => line.pendingCommandId !== committedId);
		if (remaining.length > 0) {
			setLines(remaining);
			return;
		}
		const id = nextIdRef.current++;
		setPoRef("");
		setSupplierNote("");
		setLines([makeLine(id, firstTrackedId)]);
	}, [lastCommitted]);

	function update(id: number, patch: Partial<ReceiveLine>) {
		setLines(prev => prev.map(line => line.id === id ? { ...line, ...patch, pendingCommandId: undefined } : line));
	}
	function addLine() {
		const used = new Set(lines.map(l => l.skuId));
		const nextSku = tracked.find(row => !used.has(row.skuId))?.skuId ?? firstTrackedId;
		setLines(prev => [...prev, makeLine(nextIdRef.current++, nextSku)]);
	}
	function removeLine(id: number) {
		setLines(prev => prev.length > 1 ? prev.filter(line => line.id !== id) : prev);
	}

	async function submit() {
		setError("");
		const prepared: { lineId: number; row: InventoryRowDto & { skuId: string }; total: string; note: string }[] = [];
		const seen = new Set<string>();
		try {
			if (!tracked.length) throw new Error("Track at least one SKU before receiving stock.");
			for (const line of lines) {
				if (!line.skuId) throw new Error("Choose a tracked SKU for every line.");
				const row = tracked.find(r => r.skuId === line.skuId);
				if (!row) throw new Error("Selected SKU is no longer tracked. Choose a tracked SKU.");
				if (seen.has(row.skuId)) throw new Error(`Duplicate SKU ${row.sku}. Combine quantities into one line.`);
				seen.add(row.skuId);
				let total: string;
				let detail = "";
				if (line.mode === "packs") {
					total = packQuantity(line.packs.trim(), line.perPack.trim(), row.unit);
					detail = `${line.packs.trim()} × ${line.perPack.trim()} = ${total} ${unitLabel(row.unit)}`;
				} else {
					total = quantity(line.qty.trim(), row.unit);
					if (compareExactDecimal(total, "0") <= 0) throw new Error(`${row.sku}: enter a positive quantity.`);
				}
				const parts = [poRef.trim() ? `PO ${poRef.trim()}` : "", supplierNote.trim(), detail].filter(Boolean);
				prepared.push({ lineId: line.id, row, total, note: parts.join(" · ").slice(0, 500) || "Received stock" });
			}
		} catch (err) {
			setError((err as Error).message);
			return;
		}
		let received = 0;
		const completedIds = new Set<number>();
		for (const item of prepared) {
			const commandId = crypto.randomUUID();
			setLines(prev => prev.map(line => line.id === item.lineId ? { ...line, pendingCommandId: commandId } : line));
			const ok = await send({
				action: "receive",
				input: {
					commandId,
					skuId: item.row.skuId,
					expectedVersion: item.row.version,
					quantity: item.total,
					note: item.note,
				},
			});
			if (!ok) {
				if (completedIds.size > 0) setLines(prev => prev.filter(l => !completedIds.has(l.id)));
				return;
			}
			completedIds.add(item.lineId);
			received++;
		}
		setPoRef("");
		setSupplierNote("");
		setLines([makeLine(nextIdRef.current++, firstTrackedId)]);
		report(`Received ${received} ${received === 1 ? "line" : "lines"}.`);
	}

	return <section className="dk-section" aria-label="Receive delivery">
		<div className="dk-line">
			<div><h2>Receive delivery</h2><small>Log a multi-SKU shipment into your primary location, with optional pack conversion.</small></div>
		</div>
		{!tracked.length ? <p>Track at least one SKU on the Stock tab before receiving deliveries.</p> :
		<form onSubmit={event => { event.preventDefault(); void submit(); }}>
			<fieldset disabled={busy}>
				<div className="dk-grid-2">
					<label>PO / Reference # (optional)<input maxLength={120} placeholder="PO-1042" value={poRef} onChange={e => setPoRef(e.target.value)} /></label>
					<label>Supplier / Note (optional)<input maxLength={300} placeholder="Distributor or delivery note" value={supplierNote} onChange={e => setSupplierNote(e.target.value)} /></label>
				</div>
				<div className="dk-lines">
					{lines.map((line, index) => {
						const row = tracked.find(r => r.skuId === line.skuId);
						const missingSku = line.skuId !== "" && !row;
						const total = previewTotal(line, row);
						return <div className="dk-card" key={line.id}>
							<div className="dk-line">
								<label>SKU #{index + 1}
									<select aria-label={`Receive SKU ${index + 1}`} value={line.skuId} onChange={e => update(line.id, { skuId: e.target.value })}>
										{missingSku && <option value={line.skuId} disabled>Unavailable SKU — choose a tracked SKU</option>}
										{tracked.map(item => <option key={item.skuId} value={item.skuId}>{item.sku} — {item.displayName} ({unitLabel(item.unit)})</option>)}
									</select>
								</label>
								<label>Entry mode
									<select aria-label={`Entry mode ${index + 1}`} value={line.mode} onChange={e => update(line.id, { mode: e.target.value as "units" | "packs" })}>
										<option value="units">Direct quantity</option>
										<option value="packs">Packs × size</option>
									</select>
								</label>
								{lines.length > 1 && <button type="button" onClick={() => removeLine(line.id)}>Remove</button>}
							</div>
							{line.mode === "units" ? <label>Quantity{row ? ` (${unitLabel(row.unit)})` : ""}
								<input aria-label={`Receive quantity ${index + 1}`} required inputMode="decimal" value={line.qty} onChange={e => update(line.id, { qty: e.target.value })} />
							</label> : <div className="dk-grid-2">
								<label>Packs<input aria-label={`Packs ${index + 1}`} required inputMode="numeric" value={line.packs} onChange={e => update(line.id, { packs: e.target.value })} /></label>
								<label>{row ? `${unitLabel(row.unit)} per pack` : "Units per pack"}
									<input aria-label={`Units per pack ${index + 1}`} required inputMode="decimal" value={line.perPack} onChange={e => update(line.id, { perPack: e.target.value })} />
								</label>
							</div>}
							{total && row && <small>Total to receive: <b>{total} {unitLabel(row.unit)}</b></small>}
						</div>;
					})}
				</div>
				{error && <div role="alert">{error}</div>}
				<div className="dk-line">
					<button type="button" onClick={addLine}>+ Add SKU line</button>
					<button className="dk-primary">Receive delivery</button>
				</div>
			</fieldset>
		</form>}
	</section>;
}
