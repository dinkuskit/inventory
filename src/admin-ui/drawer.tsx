import { Banner, Button, Input, LayerCard, Select, Tabs, Text } from "@cloudflare/kumo";
import { Dialog } from "@cloudflare/kumo/primitives/dialog";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { compareExactDecimal, subtractExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import {
	DEFAULT_UNIT, UNIT_OPTIONS, countDelta, quantity, shopperLabel, unitLabel,
	type AdminCommand, type DisplaySettings, type InventoryAdminClient, type InventoryReceiptDto,
	type InventoryRowDto, type Unit,
} from "../../service/src/admin-contract/index.ts";
import type { Conflict, Send } from "./use-admin.ts";

const displayModes = { low: "Only when low", always: "Always show count", never: "Never show count" } satisfies Record<DisplaySettings["mode"], string>;

function DisplayFields({ value, change }: { value: DisplaySettings; change: (settings: DisplaySettings) => void }) {
	return <div className="dk-line">
		<Select label="Storefront display" value={value.mode} items={displayModes}
			onValueChange={mode => { if (mode) change({ ...value, mode }); }} />
		<Input label="Low ≤" type="number" required min="0" step="any" value={Number.isNaN(value.lowStockThreshold) ? "" : value.lowStockThreshold}
			onChange={e => change({ ...value, lowStockThreshold: e.target.valueAsNumber })} />
	</div>;
}

const modes = ["Adjust (±)", "Set Count", "Log return (off-sale)"] as const;
function positive(value: string) { return compareExactDecimal(value, "0") > 0; }

// Private to InventoryAdminApp: standalone Drawer callers still use the result of send().
export const DrawerCommitId = createContext<string | undefined>(undefined);

type DrawerProps = {
	row: InventoryRowDto; client: InventoryAdminClient; send: Send; busy: boolean; onClose: () => void;
	notice?: ReactNode; conflict?: Conflict;
};

export function Drawer({ row, client, send, busy, onClose, notice, conflict }: DrawerProps) {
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
	const committedId = useContext(DrawerCommitId);
	const unconfirmedId = useRef<string | undefined>(undefined);
	function clearEntry() {
		unconfirmedId.current = undefined;
		setValue(""); setNote(""); setMode(0);
	}
	// Retry runs outside submit(). A revert or display save must not clear a stock draft.
	useEffect(() => {
		if (committedId && committedId === unconfirmedId.current) clearEntry();
	}, [committedId]);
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
		if (await send(command)) clearEntry();
		else unconfirmedId.current = command.input.commandId;
	}
	function revert(receiptId: string) {
		void send({ action: "revert", input: { ...versioned(), receiptId } });
	}
	const retryId = conflict?.command.action === "revert" ? conflict.command.input.receiptId : undefined;
	const retry = history.find(r => r.receiptId === retryId && !r.reverted);
	const blocked = retry && compareExactDecimal(subtractExactDecimal(retry.offSale ? row.quarantine : row.onHand, retry.delta),
		retry.offSale ? "0" : row.reserved) < 0;
	return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}><Dialog.Portal>
		<Dialog.Backdrop className="dk-backdrop" />
		<Dialog.Popup className="dk-inv dk-drawer" aria-label={row.displayName}>
			<header className="dk-line"><div><Text variant="secondary" size="sm">{row.sku}</Text>
				<Text variant="heading" size="lg" as="h2">{skuId ? row.displayName : "Track SKU"}</Text></div>
				{skuId && <Button variant="ghost" shape="square" aria-label="More actions" aria-expanded={menu} onClick={() => setMenu(!menu)}>⋯</Button>}
				<Button variant="ghost" shape="square" aria-label="Close" onClick={onClose}>×</Button>
				{menu && <LayerCard className="dk-menu">
					<Button variant="ghost" onClick={() => choose(2)}>{modes[2]}</Button>
					<Button variant="ghost" disabled={positive(row.reserved)} onClick={() => { setMenu(false); setConfirm(true); }}>Untrack SKU</Button>
					{positive(row.reserved) && <Text variant="secondary" size="sm">Release all holds before untracking.</Text>}
				</LayerCard>}
			</header>
			{skuId && <div className="dk-equation"><strong>{row.available} available</strong> · {row.onHand} on hand · {row.reserved} held
				{positive(row.quarantine) && ` · ${row.quarantine} off-sale`}</div>}
			{notice}
			{retry && (blocked ? <Banner variant="alert" size="sm" description="Cannot revert below held stock." /> :
				<div><Button disabled={busy} onClick={() => revert(retry.receiptId)}>Confirm revert</Button></div>)}
			<fieldset disabled={busy}>
				{confirm && <section><Text>Stop tracking {row.sku}? Counts will be archived. Receipts will be kept.</Text>
					<div className="dk-line"><Button variant="destructive" disabled={positive(row.reserved)} onClick={() => void send({ action: "untrack", input: versioned() }).then(ok => { if (ok) onClose(); })}>Confirm untrack</Button>
						<Button onClick={() => setConfirm(false)}>Cancel</Button></div></section>}
				{skuId && <Tabs value={String(mode)} onValueChange={value => choose(Number(value))}
					tabs={modes.slice(0, 2).map((label, i) => ({ value: String(i), label }))} />}
				<form onSubmit={event => { event.preventDefault(); void submit(); }}>
					{!skuId && <Select label="Stock unit" value={unit} onValueChange={next => { if (next) setUnit(next); }}
						items={UNIT_OPTIONS.map(u => ({ value: u, label: unitLabel(u) }))} />}
					<Input label={`${!skuId ? "Opening count" : ["Adjustment", "Physical count", "Returned (off-sale)"][mode]}${skuId ? ` (${unitLabel(row.unit)})` : ""}`}
						required inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} />
					{!skuId && <DisplayFields value={display} change={setDisplay} />}
					<Input label="Note" required={false} maxLength={500} value={note} onChange={e => setNote(e.target.value)} />
					{error && <Banner role="alert" variant="error" size="sm" description={error} />}
					<Button type="submit" variant="primary">{!skuId ? "Track SKU" : ["Apply adjustment", "Save count", "Log return"][mode]}</Button>
				</form>
				{skuId && <section><Text variant="heading" as="h3">Storefront display</Text>
					{editing ? <form onSubmit={event => {
						event.preventDefault();
						void send({ action: "setDisplay", input: { ...versioned(), display } }).then(ok => { if (ok) setEditing(false); });
					}}><DisplayFields value={display} change={setDisplay} /><Button type="submit">Save</Button></form> :
					<div className="dk-line"><Text>Shopper sees: “{shopperLabel(row.available, row.display)}” · Low ≤ {row.display.lowStockThreshold}</Text>
						<Button size="sm" onClick={() => { setDisplay(row.display); setEditing(true); }}>Edit</Button></div>}
				</section>}
				{skuId && <section><Text variant="heading" as="h3">Receipt history</Text>
					{historyError ? <Text variant="secondary">History unavailable.</Text> : history.map(receipt => <div className="dk-line dk-receipt" key={`${receipt.receiptId}:${receipt.offSale}`}>
						<div><Text>{receipt.note || receipt.type} {receipt.offSale && "· off-sale"}</Text>
							<Text variant="secondary" size="sm">{new Date(receipt.committedAt).toLocaleString()} · {receipt.receiptId}</Text></div>
						<b>{positive(receipt.delta) ? "+" : ""}{receipt.delta}</b>
						{receipt.reverted ? <Text as="span" variant="secondary" size="sm">Reverted</Text> : receipt.reversible && receipt.receiptId !== retryId &&
							<Button size="sm" onClick={() => revert(receipt.receiptId)}>Revert</Button>}
					</div>)}
				</section>}
			</fieldset>
		</Dialog.Popup>
	</Dialog.Portal></Dialog.Root>;
}
