import { useRef, useState, type FocusEvent } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import { countDelta, isLow, unitLabel, type InventoryAdminClient, type InventoryRowDto } from "../../service/src/admin-contract/index.ts";
import { Drawer } from "./drawer.tsx";
import { ReceivingView } from "./receiving.tsx";
import { SettingsView } from "./settings.tsx";
import { TransfersView } from "./transfers.tsx";
import { useAdmin, type Send } from "./use-admin.ts";

export { Drawer, ReceivingView, SettingsView, TransfersView };
const tabs = ["All", "Tracked", "Low / Sold out", "Untracked"] as const;
const states = ["Tracked SKUs", "In stock", "Low stock", "Sold out", "Untracked"] as const;
type Section = "stock" | "receiving" | "transfers" | "settings";
function status(row: InventoryRowDto) {
	if (!row.skuId) return 4;
	if (compareExactDecimal(row.available, "0") <= 0) return 3;
	return isLow(row.available, row.display) ? 2 : 1;
}

function readPoToggle(scope: string): boolean {
	try { return localStorage.getItem(`dk-inv:v1:po:${scope}`) === "1"; }
	catch { return false; }
}

type StepperProps = { row: InventoryRowDto; busy: boolean; send: Send; report: (message: string) => void };
function Stepper({ row, busy, send, report }: StepperProps) {
	const [draft, setDraft] = useState<string>();
	const editing = useRef<InventoryRowDto | null>(null);
	function submit(base: InventoryRowDto, raw: string, relative = false) {
		if (busy || !base.skuId) return;
		try {
			const delta = countDelta(base, raw.trim(), relative);
			if (delta !== "0") void send({ action: "adjust", input: {
				skuId: base.skuId, commandId: crypto.randomUUID(), expectedVersion: base.version, delta,
			} });
		} catch (error) { report(`${row.sku}: ${(error as Error).message}`); }
	}
	function finish(save: boolean) {
		const base = editing.current;
		editing.current = null; // Enter and Escape can both be followed by blur
		setDraft(undefined);
		if (save && base && draft !== undefined) submit(base, draft);
	}
	function blur(event: FocusEvent<HTMLInputElement>) {
		if (event.relatedTarget || event.currentTarget.ownerDocument.hasFocus()) finish(true);
	}
	return <div className="dk-stepper">
		<button disabled={busy} aria-label={`Decrease ${row.sku}`} onClick={() => submit(row, "-1", true)}>−</button>
		<input aria-label={`On hand ${row.sku}`} inputMode="decimal" disabled={busy} value={draft ?? row.onHand}
			onFocus={event => event.currentTarget.select()}
			onChange={event => { editing.current ??= row; setDraft(event.target.value); }} onBlur={blur}
			onKeyDown={event => {
				if (event.nativeEvent.isComposing || !["Enter", "Escape"].includes(event.key)) return;
				event.preventDefault();
				finish(event.key === "Enter");
				event.currentTarget.blur();
			}} />
		<button disabled={busy} aria-label={`Increase ${row.sku}`} onClick={() => submit(row, "1", true)}>+</button>
	</div>;
}

export type InventoryAdminProps = {
	client: InventoryAdminClient;
	/** Stable, non-secret user/site/pool binding for pending commands. */
	scope: string;
	features?: { purchaseOrders?: boolean; multiLocationTransfers?: boolean };
};

export function InventoryAdminApp(props: InventoryAdminProps) {
	return <Grid key={props.scope} {...props} />;
}

function Grid({ client, scope, features }: InventoryAdminProps) {
	const {
		rows = [], locations, locationsSupported, locationsError,
		openTransfers, openNextCursor, openTransfersError,
		doneTransfers, doneNextCursor, doneTransfersError,
		transfersSupported, loadingMore, loadMoreTransfers, reload,
		pending, send, conflict, setConflict, message, setMessage, unknown, retry, lastCommitted,
	} = useAdmin(client, scope);
	const [section, setSection] = useState<Section>("stock");
	const [poSaved, setPoSaved] = useState(() => readPoToggle(scope));
	const [tab, setTab] = useState(0);
	const [query, setQuery] = useState("");
	const [category, setCategory] = useState("");
	const [selected, setSelected] = useState<string>();
	const [sort, setSort] = useState<{ field: "sku" | "displayName" | "available"; direction: number }>({ field: "displayName", direction: 1 });

	const supportsLocations = locationsSupported;
	const supportsTransfers = transfersSupported;
	const supportsReceiving = typeof client.receive === "function";
	const poLocked = features?.purchaseOrders !== undefined;
	const poEnabled = supportsReceiving && (poLocked ? Boolean(features?.purchaseOrders) : poSaved);
	const activeLocations = locations.filter(loc => loc.status === "active");
	const hasOutstandingTransfers = openTransfers.length > 0 || openNextCursor !== null || openTransfersError !== null;
	const transfersUnlocked = supportsTransfers && (features?.multiLocationTransfers === true || activeLocations.length >= 2 || hasOutstandingTransfers);
	const showTopNav = supportsLocations || supportsReceiving || poEnabled || transfersUnlocked;
	const activeSection: Section =
		section === "receiving" && !poEnabled ? "stock"
			: section === "transfers" && !transfersUnlocked ? "stock"
				: section === "settings" && !showTopNav ? "stock" : section;

	function togglePo(next: boolean) {
		setPoSaved(next);
		try { localStorage.setItem(`dk-inv:v1:po:${scope}`, next ? "1" : "0"); } catch { /* ignore storage restrictions */ }
	}

	const current = rows.find(row => row.sku === selected);
	const counts = [0, 0, 0, 0, 0];
	for (const row of rows) { counts[status(row)]++; if (row.skuId) counts[0]++; }
	const categories = [...new Set(rows.flatMap(row => row.category ? [row.category] : []))].sort();
	const visible = rows.filter(row => {
		const state = status(row);
		return [true, !!row.skuId, state === 2 || state === 3, !row.skuId][tab] && (!category || row.category === category)
			&& `${row.sku} ${row.displayName}`.toLowerCase().includes(query.trim().toLowerCase());
	}).sort((a, b) => sort.direction * (sort.field === "available"
		? compareExactDecimal(a.available, b.available) : a[sort.field].localeCompare(b[sort.field])));
	function heading(label: string, field: typeof sort.field) {
		const active = sort.field === field;
		return <th aria-sort={!active ? "none" : sort.direction === 1 ? "ascending" : "descending"}>
			<button onClick={() => setSort({ field, direction: active ? -sort.direction : 1 })}>
				{label}{active && (sort.direction === 1 ? " ↑" : " ↓")}
			</button>
		</th>;
	}
	function select(sku?: string) {
		setSelected(sku);
		setConflict(undefined);
		setMessage("");
	}
	const notice = unknown ? <div role="alert">Outcome unknown: {unknown.input.commandId}. Remaining edits were not sent. {" "}
		<button disabled={!!pending.length} onClick={retry}>Retry original command</button></div>
		: message && <div role="status">{message}{conflict && ` ${conflict.row.sku}: ${conflict.row.onHand} on hand · ${conflict.row.reserved} held · ${conflict.row.available} available`}</div>;
	const busyAll = !!unknown || pending.length > 0;
	return <section className="dk-inv" aria-label="Inventory">
		{showTopNav && <nav className="dk-nav" aria-label="Inventory views">
			<button aria-pressed={activeSection === "stock"} onClick={() => { setSection("stock"); setMessage(""); }}>Stock</button>
			{poEnabled && <button aria-pressed={activeSection === "receiving"} onClick={() => { setSection("receiving"); setMessage(""); }}>Receiving</button>}
			{transfersUnlocked && <button aria-pressed={activeSection === "transfers"} onClick={() => { setSection("transfers"); setMessage(""); }}>Transfers</button>}
			<button aria-pressed={activeSection === "settings"} onClick={() => { setSection("settings"); setMessage(""); }}>Settings</button>
		</nav>}
		{activeSection === "stock" && <>
			<div className="dk-kpis">{states.map((name, i) => <span data-stock={i} key={name}>{name} <b>{counts[i]}</b></span>)}</div>
			<div className="dk-bar">
				<div className="dk-tabs">{tabs.map((label, i) => <button key={label} aria-pressed={i === tab} onClick={() => setTab(i)}>{label}</button>)}</div>
				<select aria-label="Category" value={category} onChange={e => setCategory(e.target.value)}>
					<option value="">All categories</option>{categories.map(c => <option key={c}>{c}</option>)}
				</select>
				<input type="search" placeholder="Search SKU or product" aria-label="Search inventory" value={query} onChange={e => setQuery(e.target.value)} />
			</div>
			{!current && notice}
			<div className="dk-scroll"><table>
				<thead><tr>{heading("Product", "displayName")}{heading("SKU", "sku")}<th>Status</th><th>On hand</th><th>Held</th>{heading("Available", "available")}</tr></thead>
				<tbody>{visible.map(row => <tr key={row.skuId ?? row.sku}>
					<td><button className="dk-link" onClick={() => select(row.sku)}>{row.displayName}</button></td>
					<td>{row.sku}</td><td><span data-stock={status(row)}>{states[status(row)]}</span></td>
					<td>{row.skuId ? <div className="dk-line"><Stepper row={row} send={send} busy={!!unknown || pending.includes(row.skuId)} report={setMessage} />
						<small>{unitLabel(row.unit)}</small></div> : <button onClick={() => select(row.sku)}>+ Track</button>}</td>
					<td>{row.skuId ? row.reserved : "—"}</td><td><b>{row.skuId ? row.available : "—"}</b></td>
				</tr>)}</tbody>
			</table></div>
			{!visible.length && <p>No matching SKUs.</p>}
			{current && <Drawer key={current.skuId ?? current.sku} row={current} client={client} send={send} notice={notice}
				busy={!!unknown || pending.includes(current.skuId ?? current.sku)} onClose={() => select()}
				conflict={conflict?.row.skuId === current.skuId ? conflict : undefined} />}
		</>}
		{activeSection === "receiving" && <>
			{notice}
			<ReceivingView rows={rows} busy={busyAll} send={send} report={setMessage} lastCommitted={lastCommitted} />
		</>}
		{activeSection === "transfers" && <>
			{notice}
			<TransfersView rows={rows} locations={locations} openTransfers={openTransfers} openNextCursor={openNextCursor}
				openTransfersError={openTransfersError} doneTransfers={doneTransfers} doneNextCursor={doneNextCursor}
				doneTransfersError={doneTransfersError} loadingMore={loadingMore} onLoadMore={loadMoreTransfers}
				onReload={reload} busy={busyAll} send={send} lastCommitted={lastCommitted} />
		</>}
		{activeSection === "settings" && <>
			{notice}
			<SettingsView locations={locations} locationsError={locationsError} onReload={reload}
				supportsLocations={supportsLocations} supportsReceiving={supportsReceiving}
				poEnabled={poEnabled} poLocked={poLocked} onTogglePo={togglePo} busy={busyAll} send={send} />
		</>}
	</section>;
}
