import { useEffect, useRef, useState } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import {
	quantity, unitLabel, type AdminLocationDto, type AdminTransferDto, type InventoryRowDto,
} from "../../service/src/admin-contract/index.ts";
import type { CommittedCommand, Send } from "./use-admin.ts";

type TransferDraftLine = { id: number; skuId: string; quantity: string };
type TransfersProps = {
	rows: InventoryRowDto[];
	locations: AdminLocationDto[];
	openTransfers: AdminTransferDto[];
	openNextCursor: string | null;
	openTransfersError: string | null;
	doneTransfers: AdminTransferDto[];
	doneNextCursor: string | null;
	doneTransfersError: string | null;
	loadingMore: boolean;
	onLoadMore: (view: "open" | "done") => void;
	onReload: () => void;
	busy: boolean;
	send: Send;
	lastCommitted?: CommittedCommand;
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

export function TransfersView({
	rows, locations, openTransfers, openNextCursor, openTransfersError,
	doneTransfers, doneNextCursor, doneTransfersError,
	loadingMore, onLoadMore, onReload, busy, send, lastCommitted,
}: TransfersProps) {
	const activeLocations = locations.filter(loc => loc.status === "active");
	const tracked = rows.filter((row): row is InventoryRowDto & { skuId: string } => !!row.skuId);
	const firstOriginId = activeLocations[0]?.locationId ?? "";
	const firstDestId = activeLocations[1]?.locationId ?? "";
	const firstTrackedId = tracked[0]?.skuId ?? "";

	const [view, setView] = useState<"open" | "done">("open");
	const [creating, setCreating] = useState(false);
	const [originId, setOriginId] = useState(firstOriginId);
	const [destId, setDestId] = useState(firstDestId);
	const [dispatchDate, setDispatchDate] = useState(todayIso);
	const [arrivalDate, setArrivalDate] = useState(todayIso);
	const [note, setNote] = useState("");
	const nextIdRef = useRef(2);
	const [lines, setLines] = useState<TransferDraftLine[]>([{ id: 1, skuId: firstTrackedId, quantity: "" }]);
	const [pendingCreateId, setPendingCreateId] = useState<string>();
	const [error, setError] = useState("");

	// Initialize empty selections on first load; never silently replace an already chosen SKU or location.
	useEffect(() => {
		if (!originId && firstOriginId) setOriginId(firstOriginId);
	}, [originId, firstOriginId]);
	useEffect(() => {
		if (!destId && firstDestId) setDestId(firstDestId);
	}, [destId, firstDestId]);
	useEffect(() => {
		if (!firstTrackedId) return;
		setLines(prev => prev.some(line => line.skuId === "")
			? prev.map(line => line.skuId === "" ? { ...line, skuId: firstTrackedId } : line)
			: prev);
	}, [firstTrackedId]);

	// Consume the create form when an uncertain createTransfer commits on replay.
	useEffect(() => {
		if (!lastCommitted || lastCommitted.command.action !== "createTransfer") return;
		if (!pendingCreateId || lastCommitted.command.input.commandId !== pendingCreateId) return;
		setPendingCreateId(undefined);
		setCreating(false);
		setNote("");
		setLines([{ id: nextIdRef.current++, skuId: firstTrackedId, quantity: "" }]);
	}, [lastCommitted]);

	const originActive = activeLocations.some(l => l.locationId === originId);
	const destChoices = activeLocations.filter(l => l.locationId !== originId);
	const destActive = destChoices.some(l => l.locationId === destId);
	const visible = view === "open" ? openTransfers : doneTransfers;
	const nextCursor = view === "open" ? openNextCursor : doneNextCursor;
	const viewError = view === "open" ? openTransfersError : doneTransfersError;

	function handleOriginChange(nextOrigin: string) {
		setOriginId(nextOrigin);
		setPendingCreateId(undefined);
		if (nextOrigin === destId) {
			setDestId(activeLocations.find(l => l.locationId !== nextOrigin)?.locationId ?? "");
		}
	}

	function updateLine(id: number, patch: Partial<TransferDraftLine>) {
		setPendingCreateId(undefined);
		setLines(prev => prev.map(line => line.id === id ? { ...line, ...patch } : line));
	}
	function addLine() {
		const used = new Set(lines.map(l => l.skuId));
		const nextSku = tracked.find(r => !used.has(r.skuId))?.skuId ?? firstTrackedId;
		setLines(prev => [...prev, { id: nextIdRef.current++, skuId: nextSku, quantity: "" }]);
	}
	function removeLine(id: number) {
		setLines(prev => prev.length > 1 ? prev.filter(line => line.id !== id) : prev);
	}

	async function create() {
		setError("");
		let normalizedLines: { skuId: string; quantity: string }[];
		try {
			if (!originId || !destId || !originActive || !destActive || originId === destId) {
				throw new Error("Choose two different active locations.");
			}
			const seen = new Set<string>();
			normalizedLines = lines.map(line => {
				if (!line.skuId) throw new Error("Choose a tracked SKU for every transfer line.");
				const row = tracked.find(r => r.skuId === line.skuId);
				if (!row) throw new Error("Selected SKU is no longer tracked. Choose a tracked SKU.");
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
		const commandId = crypto.randomUUID();
		setPendingCreateId(commandId);
		const ok = await send({
			action: "createTransfer",
			input: {
				commandId,
				originLocationId: originId,
				destinationLocationId: destId,
				lines: normalizedLines,
				expectedDispatchDate: dispatchDate,
				expectedArrivalDate: arrivalDate,
				note: note.trim() || undefined,
			},
		});
		if (ok) {
			setPendingCreateId(undefined);
			setCreating(false);
			setNote("");
			setLines([{ id: nextIdRef.current++, skuId: firstTrackedId, quantity: "" }]);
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
						<select aria-label="From location" value={originId} onChange={e => handleOriginChange(e.target.value)}>
							{originId !== "" && !originActive && <option value={originId} disabled>Unavailable location — choose an active location</option>}
							{activeLocations.map(loc => <option key={loc.locationId} value={loc.locationId}>{loc.name}</option>)}
						</select>
					</label>
					<label>To location
						<select aria-label="To location" value={destId} onChange={e => { setPendingCreateId(undefined); setDestId(e.target.value); }}>
							{destId !== "" && !destActive && <option value={destId} disabled>Unavailable location — choose an active location</option>}
							{destChoices.map(loc => <option key={loc.locationId} value={loc.locationId}>{loc.name}</option>)}
						</select>
					</label>
					<label>Expected dispatch<input aria-label="Expected dispatch" type="date" required value={dispatchDate} onChange={e => setDispatchDate(e.target.value)} /></label>
					<label>Expected arrival<input aria-label="Expected arrival" type="date" required value={arrivalDate} onChange={e => setArrivalDate(e.target.value)} /></label>
				</div>
				<div className="dk-lines">
					{lines.map((line, index) => {
						const row = tracked.find(r => r.skuId === line.skuId);
						const missingSku = line.skuId !== "" && !row;
						return <div className="dk-line" key={line.id}>
							<label>SKU #{index + 1}
								<select aria-label={`Transfer SKU ${index + 1}`} value={line.skuId} onChange={e => updateLine(line.id, { skuId: e.target.value })}>
									{missingSku && <option value={line.skuId} disabled>Unavailable SKU — choose a tracked SKU</option>}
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
		{viewError ? <div role="alert">{viewError} {" "}
			<button type="button" disabled={busy} onClick={onReload}>Retry</button>
		</div> : <>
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
			{nextCursor && <div className="dk-line">
				<button type="button" disabled={busy || loadingMore} onClick={() => onLoadMore(view)}>
					{loadingMore ? "Loading…" : "Load more"}
				</button>
			</div>}
		</>}
	</section>;
}
