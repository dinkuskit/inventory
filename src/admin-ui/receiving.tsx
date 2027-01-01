import { Banner, Button, Input, LayerCard, Select, Text } from "@cloudflare/kumo";
import { useEffect, useRef, useState } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import { packQuantity, quantity, unitLabel, type InventoryRowDto } from "../../service/src/admin-contract/index.ts";
import { skuLabel, type CommittedCommand, type Send } from "./use-admin.ts";

const entryModes = { units: "Direct quantity", packs: "Packs × size" };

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
		<div>
			<Text variant="heading" size="lg" as="h2">Receive delivery</Text>
			<Text variant="secondary" size="sm">Log a multi-SKU shipment into your primary location, with optional pack conversion.</Text>
		</div>
		{!tracked.length ? <Text variant="secondary">Track at least one SKU on the Stock tab before receiving deliveries.</Text> :
		<form onSubmit={event => { event.preventDefault(); void submit(); }}>
			<fieldset disabled={busy}>
				<div className="dk-grid-2">
					<Input label="PO / Reference #" required={false} maxLength={120} placeholder="PO-1042" value={poRef} onChange={e => setPoRef(e.target.value)} />
					<Input label="Supplier / Note" required={false} maxLength={300} placeholder="Distributor or delivery note" value={supplierNote} onChange={e => setSupplierNote(e.target.value)} />
				</div>
				<div className="dk-lines">
					{lines.map((line, index) => {
						const row = tracked.find(r => r.skuId === line.skuId);
						const missingSku = line.skuId !== "" && !row;
						const total = previewTotal(line, row);
						return <LayerCard className="dk-card" key={line.id}>
							<div className="dk-line">
								<Select label={`SKU #${index + 1}`} aria-label={`Receive SKU ${index + 1}`} value={line.skuId}
									renderValue={() => row ? skuLabel(row) : "Unavailable SKU — choose a tracked SKU"}
									onValueChange={skuId => { if (skuId) update(line.id, { skuId }); }}>
									{/* Base UI replaces a selected value whose option disappears, so a missing SKU stays listed. */}
									{missingSku && <Select.Option value={line.skuId} disabled>Unavailable SKU — choose a tracked SKU</Select.Option>}
									{tracked.map(item => <Select.Option key={item.skuId} value={item.skuId}>{skuLabel(item)}</Select.Option>)}
								</Select>
								<Select label="Entry mode" aria-label={`Entry mode ${index + 1}`} value={line.mode} items={entryModes}
									onValueChange={mode => { if (mode) update(line.id, { mode }); }} />
								{lines.length > 1 && <Button onClick={() => removeLine(line.id)}>Remove</Button>}
							</div>
							{line.mode === "units" ? <Input label={`Quantity${row ? ` (${unitLabel(row.unit)})` : ""}`}
								aria-label={`Receive quantity ${index + 1}`} aria-labelledby={undefined} required inputMode="decimal" value={line.qty} onChange={e => update(line.id, { qty: e.target.value })} /> : <div className="dk-grid-2">
								<Input label="Packs" aria-label={`Packs ${index + 1}`} aria-labelledby={undefined} required inputMode="numeric" value={line.packs} onChange={e => update(line.id, { packs: e.target.value })} />
								<Input label={row ? `${unitLabel(row.unit)} per pack` : "Units per pack"}
									aria-label={`Units per pack ${index + 1}`} aria-labelledby={undefined} required inputMode="decimal" value={line.perPack} onChange={e => update(line.id, { perPack: e.target.value })} />
							</div>}
							{total && row && <Text variant="secondary" size="sm">Total to receive: <b>{total} {unitLabel(row.unit)}</b></Text>}
						</LayerCard>;
					})}
				</div>
				{error && <Banner role="alert" variant="error" size="sm" description={error} />}
				<div className="dk-line">
					<Button onClick={addLine}>+ Add SKU line</Button>
					<Button type="submit" variant="primary">Receive delivery</Button>
				</div>
			</fieldset>
		</form>}
	</section>;
}
