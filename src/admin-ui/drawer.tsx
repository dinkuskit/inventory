import { useEffect, useRef, useState, type ReactNode } from "react";
import { compareExactDecimal, subtractExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import {
	DEFAULT_UNIT, UNIT_OPTIONS, countDelta, quantity, shopperLabel, unitLabel,
	type AdminCommand, type DisplaySettings, type InventoryAdminClient, type InventoryReceiptDto,
	type InventoryRowDto, type Unit,
} from "../../service/src/admin-contract/index.ts";
import type { Conflict, Send } from "./use-admin.ts";

function DisplayFields({ value, change }: { value: DisplaySettings; change: (settings: DisplaySettings) => void }) {
	return <div className="dk-line">
		<label>Storefront display<select value={value.mode} onChange={e => change({ ...value, mode: e.target.value as DisplaySettings["mode"] })}>
			<option value="low">Only when low</option><option value="always">Always show count</option><option value="never">Never show count</option>
		</select></label>
		<label>Low ≤<input type="number" required min="0" step="any" value={Number.isNaN(value.lowStockThreshold) ? "" : value.lowStockThreshold}
			onChange={e => change({ ...value, lowStockThreshold: e.target.valueAsNumber })} /></label>
	</div>;
}

const modes = ["Adjust (±)", "Set Count", "Log return (off-sale)"] as const;
function positive(value: string) { return compareExactDecimal(value, "0") > 0; }

type DrawerProps = {
	row: InventoryRowDto; client: InventoryAdminClient; send: Send; busy: boolean; onClose: () => void;
	notice?: ReactNode; conflict?: Conflict;
};

export function Drawer({ row, client, send, busy, onClose, notice, conflict }: DrawerProps) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [mode, setMode] = useState(0);
	const [menu, setMenu] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const [editing, setEditing] = useState(false);
	const [unit, setUnit] = useState<Unit>(DEFAULT_UNIT);
	const [display, setDisplay] = useState(row.display);
	const [value, setValue] = useState(row.skuId ? "" : "0");
	const [note, setNote] = useState("");
	const [error, setError] = useState("");
	const [history, setHistory] = useState<InventoryReceiptDto[]>([]);
	const [historyError, setHistoryError] = useState(false);
	const { skuId } = row;
	useEffect(() => {
		const node = dialog.current!;
		node.showModal();
		return () => node.close();
	}, []);
	useEffect(() => {
		if (!skuId) return;
		let live = true;
		client.getReceipts(skuId).then(receipts => {
			if (live) { setHistory(receipts); setHistoryError(false); }
		}, () => { if (live) setHistoryError(true); });
		return () => { live = false; };
	}, [client, skuId, row.version, conflict]);

	function choose(i: number) {
		setMode(i); setMenu(false); setConfirm(false); setValue(""); setError("");
	}
	function versioned() {
		if (!skuId) throw new Error("Missing SKU.");
		return { skuId, commandId: crypto.randomUUID(), expectedVersion: row.version };
	}
	async function submit() {
		setError("");
		let command: AdminCommand;
		try {
			if (!skuId) {
				command = { action: "track", input: { commandId: crypto.randomUUID(), sku: row.sku,
					opening: quantity(value.trim(), unit), unit, display, note } };
			} else if (mode === 2) {
				const amount = quantity(value.trim(), row.unit);
				if (!positive(amount)) throw new Error("Enter a positive quantity.");
				command = { action: "quarantine", input: { ...versioned(), quantity: amount, note } };
			} else {
				const delta = countDelta(row, value.trim(), mode === 0);
				if (delta === "0") throw new Error("Count is unchanged.");
				command = { action: "adjust", input: { ...versioned(), delta, note } };
			}
		} catch (error) { setError((error as Error).message); return; }
		if (await send(command)) { setValue(""); setNote(""); setMode(0); }
	}
	function revert(receiptId: string) {
		void send({ action: "revert", input: { ...versioned(), receiptId } });
	}
	const retryId = conflict?.command.action === "revert" ? conflict.command.input.receiptId : undefined;
	const retry = history.find(r => r.receiptId === retryId && !r.reverted);
	const blocked = retry && compareExactDecimal(subtractExactDecimal(retry.offSale ? row.quarantine : row.onHand, retry.delta),
		retry.offSale ? "0" : row.reserved) < 0;
	return <dialog className="dk-drawer" ref={dialog} aria-label={row.displayName} onCancel={onClose}
		onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
		<div className="dk-panel">
			<header className="dk-line"><div><small>{row.sku}</small><h2>{skuId ? row.displayName : "Track SKU"}</h2></div>
				{skuId && <button aria-label="More actions" aria-expanded={menu} onClick={() => setMenu(!menu)}>⋯</button>}
				<button aria-label="Close" onClick={onClose}>×</button>
				{menu && <div className="dk-menu">
					<button onClick={() => choose(2)}>{modes[2]}</button>
					<button disabled={positive(row.reserved)} onClick={() => { setMenu(false); setConfirm(true); }}>Untrack SKU</button>
					{positive(row.reserved) && <small>Release all holds before untracking.</small>}
				</div>}
			</header>
			{skuId && <div className="dk-equation"><strong>{row.available} available</strong> · {row.onHand} on hand · {row.reserved} held
				{positive(row.quarantine) && <small>{row.quarantine} off-sale</small>}</div>}
			{notice}
			{retry && <div className="dk-line">{blocked ? "Cannot revert below held stock." :
				<button disabled={busy} onClick={() => revert(retry.receiptId)}>Confirm revert</button>}</div>}
			<fieldset disabled={busy}>
				{confirm && <section><p>Stop tracking {row.sku}? Counts will be archived. Receipts will be kept.</p>
					<button disabled={positive(row.reserved)} onClick={() => void send({ action: "untrack", input: versioned() }).then(ok => { if (ok) onClose(); })}>Confirm untrack</button>
					<button onClick={() => setConfirm(false)}>Cancel</button></section>}
				{skuId && <div className="dk-tabs">{modes.slice(0, 2).map((name, i) =>
					<button key={name} aria-pressed={mode === i} onClick={() => choose(i)}>{name}</button>)}</div>}
				<form onSubmit={event => { event.preventDefault(); void submit(); }}>
					{!skuId && <label>Stock unit<select value={unit} onChange={e => setUnit(e.target.value as Unit)}>
						{UNIT_OPTIONS.map(u => <option key={u} value={u}>{unitLabel(u)}</option>)}
					</select></label>}
					<label>{!skuId ? "Opening count" : ["Adjustment", "Physical count", "Returned (off-sale)"][mode]}
						{skuId && ` (${unitLabel(row.unit)})`}<input required inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} /></label>
					{!skuId && <DisplayFields value={display} change={setDisplay} />}
					<label>Note (optional)<input maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></label>
					{error && <div role="alert">{error}</div>}
					<button className="dk-primary">{!skuId ? "Track SKU" : ["Apply adjustment", "Save count", "Log return"][mode]}</button>
				</form>
				{skuId && <section><h3>Storefront display</h3>
					{editing ? <form onSubmit={event => {
						event.preventDefault();
						void send({ action: "setDisplay", input: { ...versioned(), display } }).then(ok => { if (ok) setEditing(false); });
					}}><DisplayFields value={display} change={setDisplay} /><button>Save</button></form> :
					<div className="dk-line"><span>Shopper sees: “{shopperLabel(row.available, row.display)}” · Low ≤ {row.display.lowStockThreshold}</span>
						<button onClick={() => { setDisplay(row.display); setEditing(true); }}>Edit</button></div>}
				</section>}
				{skuId && <section><h3>Receipt history</h3>
					{historyError ? <p>History unavailable.</p> : history.map(receipt => <div className="dk-line dk-receipt" key={`${receipt.receiptId}:${receipt.offSale}`}>
						<div>{receipt.note || receipt.type} {receipt.offSale && "· off-sale"}
							<small>{new Date(receipt.committedAt).toLocaleString()} · {receipt.receiptId}</small></div>
						<b>{positive(receipt.delta) ? "+" : ""}{receipt.delta}</b>
						{receipt.reverted ? <small>Reverted</small> : receipt.reversible && receipt.receiptId !== retryId &&
							<button onClick={() => revert(receipt.receiptId)}>Revert</button>}
					</div>)}
				</section>}
			</fieldset>
		</div>
	</dialog>;
}
