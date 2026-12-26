import { useState } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import {
	quantity, unitLabel, type AdminLocationDto, type AdminTransferDto, type InventoryRowDto,
} from "../../service/src/admin-contract/index.ts";
import type { Send } from "./use-admin.ts";

type TransferDraftLine = { id: number; skuId: string; quantity: string };
type TransfersProps = {
	rows: InventoryRowDto[];
	locations: AdminLocationDto[];
	transfers: AdminTransferDto[];
	busy: boolean;
	send: Send;
};

const statusLabels: Record<AdminTransferDto["status"], string> = {
	created: "Created",
	in_transit: "In transit",
	received: "Received",
	canceled: "Canceled",
};

function todayIso(): string {
	return new Date().toISOString().slice(0, 10);
}

export function TransfersView({ rows, locations, transfers, busy, send }: TransfersProps) {
	const activeLocations = locations.filter(loc => loc.status === "active");
	const tracked = rows.filter((row): row is InventoryRowDto & { skuId: string } => !!row.skuId);
	const [view, setView] = useState<"open" | "done">("open");
	const [creating, setCreating] = useState(false);
	const [originId, setOriginId] = useState(activeLocations[0]?.locationId ?? "");
	const [destId, setDestId] = useState(activeLocations[1]?.locationId ?? "");
	const [dispatchDate, setDispatchDate] = useState(todayIso);
	const [arrivalDate, setArrivalDate] = useState(todayIso);
	const [note, setNote] = useState("");
	const [nextId, setNextId] = useState(2);
	const [lines, setLines] = useState<TransferDraftLine[]>([{ id: 1, skuId: tracked[0]?.skuId ?? "", quantity: "" }]);
	const [error, setError] = useState("");

	const effectiveOrigin = activeLocations.some(l => l.locationId === originId) ? originId : (activeLocations[0]?.locationId ?? "");
	const destChoices = activeLocations.filter(l => l.locationId !== effectiveOrigin);
	const effectiveDest = destChoices.some(l => l.locationId === destId) ? destId : (destChoices[0]?.locationId ?? "");

	const visible = transfers.filter(t => view === "open"
		? t.status === "created" || t.status === "in_transit"
		: t.status === "received" || t.status === "canceled");

	function updateLine(id: number, patch: Partial<TransferDraftLine>) {
		setLines(prev => prev.map(line => line.id === id ? { ...line, ...patch } : line));
	}
	function addLine() {
		const used = new Set(lines.map(l => l.skuId));
		const nextSku = tracked.find(r => !used.has(r.skuId))?.skuId ?? tracked[0]?.skuId ?? "";
		setLines(prev => [...prev, { id: nextId, skuId: nextSku, quantity: "" }]);
		setNextId(n => n + 1);
	}
	function removeLine(id: number) {
		setLines(prev => prev.length > 1 ? prev.filter(line => line.id !== id) : prev);
	}

	function effectiveSku(line: TransferDraftLine): string {
		return tracked.some(r => r.skuId === line.skuId) ? line.skuId : (tracked[0]?.skuId ?? "");
	}

	async function create() {
		setError("");
		let normalizedLines: { skuId: string; quantity: string }[];
		try {
			if (!effectiveOrigin || !effectiveDest || effectiveOrigin === effectiveDest) {
				throw new Error("Choose two different active locations.");
			}
			const seen = new Set<string>();
			normalizedLines = lines.map(line => {
				const skuId = effectiveSku(line);
				const row = tracked.find(r => r.skuId === skuId);
				if (!row) throw new Error("Choose a tracked SKU for every transfer line.");
				if (seen.has(row.skuId)) throw new Error(`Duplicate SKU ${row.sku}.`);
				seen.add(row.skuId);
				const val = quantity(line.quantity.trim(), row.unit);
				if (compareExactDecimal(val, "0") <= 0) throw new Error(`${row.sku}: enter a positive quantity.`);
				return { skuId: row.skuId, quantity: val };
			});
		} catch (err) {
			setError((err as Error).message);
			return;
		}
		const ok = await send({
			action: "createTransfer",
			input: {
				commandId: crypto.randomUUID(),
				originLocationId: effectiveOrigin,
				destinationLocationId: effectiveDest,
				lines: normalizedLines,
				expectedDispatchDate: dispatchDate,
				expectedArrivalDate: arrivalDate,
				note: note.trim() || undefined,
			},
		});
		if (ok) {
			setCreating(false);
			setNote("");
			setLines([{ id: nextId, skuId: tracked[0]?.skuId ?? "", quantity: "" }]);
			setNextId(n => n + 1);
		}
	}

	function transition(action: "dispatchTransfer" | "receiveTransfer" | "cancelTransfer", transfer: AdminTransferDto) {
		void send({
			action,
			input: { commandId: crypto.randomUUID(), transferId: transfer.transferId, expectedVersion: transfer.version },
		});
	}

	return <section className="dk-section" aria-label="Stock transfers">
		<div className="dk-bar">
			<div className="dk-tabs">
				<button aria-pressed={view === "open"} onClick={() => setView("open")}>Open</button>
				<button aria-pressed={view === "done"} onClick={() => setView("done")}>Completed</button>
			</div>
			<button className="dk-primary" disabled={busy || activeLocations.length < 2 || !tracked.length}
				onClick={() => { setCreating(c => !c); setError(""); }}>
				{creating ? "Close form" : "+ New transfer"}
			</button>
		</div>
		{creating && <form className="dk-card" onSubmit={event => { event.preventDefault(); void create(); }}>
			<fieldset disabled={busy}>
				<h3>Create stock transfer</h3>
				<div className="dk-grid-2">
					<label>From location
						<select aria-label="From location" value={effectiveOrigin} onChange={e => setOriginId(e.target.value)}>
							{activeLocations.map(loc => <option key={loc.locationId} value={loc.locationId}>{loc.name}</option>)}
						</select>
					</label>
					<label>To location
						<select aria-label="To location" value={effectiveDest} onChange={e => setDestId(e.target.value)}>
							{destChoices.map(loc => <option key={loc.locationId} value={loc.locationId}>{loc.name}</option>)}
						</select>
					</label>
					<label>Expected dispatch<input aria-label="Expected dispatch" type="date" required value={dispatchDate} onChange={e => setDispatchDate(e.target.value)} /></label>
					<label>Expected arrival<input aria-label="Expected arrival" type="date" required value={arrivalDate} onChange={e => setArrivalDate(e.target.value)} /></label>
				</div>
				<div className="dk-lines">
					{lines.map((line, index) => {
						const skuId = effectiveSku(line);
						const row = tracked.find(r => r.skuId === skuId);
						return <div className="dk-line" key={line.id}>
							<label>SKU #{index + 1}
								<select aria-label={`Transfer SKU ${index + 1}`} value={skuId} onChange={e => updateLine(line.id, { skuId: e.target.value })}>
									{tracked.map(item => <option key={item.skuId} value={item.skuId}>{item.sku} — {item.displayName} ({unitLabel(item.unit)})</option>)}
								</select>
							</label>
							<label>Quantity{row ? ` (${unitLabel(row.unit)})` : ""}
								<input aria-label={`Transfer quantity ${index + 1}`} required inputMode="decimal" value={line.quantity} onChange={e => updateLine(line.id, { quantity: e.target.value })} />
							</label>
							{lines.length > 1 && <button type="button" onClick={() => removeLine(line.id)}>Remove</button>}
						</div>;
					})}
				</div>
				<label>Note (optional)<input maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></label>
				{error && <div role="alert">{error}</div>}
				<div className="dk-line">
					<button type="button" onClick={addLine}>+ Add SKU line</button>
					<button className="dk-primary">Create transfer</button>
				</div>
			</fieldset>
		</form>}
		<div className="dk-scroll"><table>
			<thead><tr><th>Reference</th><th>Route</th><th>Items</th><th>Status</th><th>Dates</th><th>Actions</th></tr></thead>
			<tbody>{visible.map(t => <tr key={t.transferId}>
				<td><b>{t.reference}</b>{t.note && <small className="dk-block">{t.note}</small>}</td>
				<td>{t.originName} → {t.destinationName}</td>
				<td>{t.lines.map(l => `${l.sku} × ${l.quantity}`).join(", ")}</td>
				<td><span data-transfer={t.status}>{statusLabels[t.status]}</span></td>
				<td><small>{t.receivedDate ? `Received ${t.receivedDate}` : t.dispatchedDate ? `Dispatched ${t.dispatchedDate}` : `Est. ${t.expectedDispatchDate}`}</small></td>
				<td><div className="dk-line">
					{t.status === "created" && <>
						<button disabled={busy} onClick={() => transition("dispatchTransfer", t)}>Dispatch</button>
						<button disabled={busy} onClick={() => transition("cancelTransfer", t)}>Cancel</button>
					</>}
					{t.status === "in_transit" && <button className="dk-primary" disabled={busy} onClick={() => transition("receiveTransfer", t)}>Receive</button>}
					{(t.status === "received" || t.status === "canceled") && <small>—</small>}
				</div></td>
			</tr>)}</tbody>
		</table></div>
		{!visible.length && <p>{view === "open" ? "No open transfers." : "No completed transfers yet."}</p>}
	</section>;
}
