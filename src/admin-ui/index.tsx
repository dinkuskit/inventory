import { Badge, Banner, Button, Input, LayerCard, Select, Table, Tabs, Text } from "@cloudflare/kumo";
import { useRef, useState, type FocusEvent } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import { countDelta, isLow, unitLabel, type InventoryAdminClient, type InventoryRowDto } from "../../service/src/admin-contract/index.ts";
import { Drawer, DrawerCommitId } from "./drawer.tsx";
import { ReceivingView } from "./receiving.tsx";
import { SettingsView } from "./settings.tsx";
import { TransfersView } from "./transfers.tsx";
import { useAdmin, type Send } from "./use-admin.ts";

export { Drawer, ReceivingView, SettingsView, TransfersView };
const tabs = ["All", "Tracked", "Low / Sold out", "Untracked"] as const;
const states = ["Tracked SKUs", "In stock", "Low stock", "Sold out", "Untracked"] as const;
const dots = ["neutral", "success", "warning", "error", "neutral"] as const;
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
		<Button size="sm" shape="square" disabled={busy} aria-label={`Decrease ${row.sku}`} onClick={() => submit(row, "-1", true)}>−</Button>
		<Input size="sm" aria-label={`On hand ${row.sku}`} inputMode="decimal" disabled={busy} value={draft ?? row.onHand}
			onFocus={event => event.currentTarget.select()}
			onChange={event => { editing.current ??= row; setDraft(event.target.value); }} onBlur={blur}
			onKeyDown={event => {
				if (event.nativeEvent.isComposing || !["Enter", "Escape"].includes(event.key)) return;
				event.preventDefault();
				finish(event.key === "Enter");
				event.currentTarget.blur();
			}} />
		<Button size="sm" shape="square" disabled={busy} aria-label={`Increase ${row.sku}`} onClick={() => submit(row, "1", true)}>+</Button>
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
		return <Table.Head aria-sort={!active ? "none" : sort.direction === 1 ? "ascending" : "descending"}>
			<Button className="dk-flush" variant="ghost" size="sm" onClick={() => setSort({ field, direction: active ? -sort.direction : 1 })}>
				{label}{active && (sort.direction === 1 ? " ↑" : " ↓")}
			</Button>
		</Table.Head>;
	}
	function show(next: Section) {
		setSection(next);
		setMessage("");
	}
	function select(sku?: string) {
		setSelected(sku);
		setConflict(undefined);
		setMessage("");
	}
	const notice = unknown ? <Banner role="alert" variant="error"
		description={`Outcome unknown: ${unknown.input.commandId}. Remaining edits were not sent.`}
		action={<Banner.Action disabled={!!pending.length} onClick={retry}>Retry original command</Banner.Action>} />
		: message && <Banner role="status" variant={conflict ? "alert" : "default"}
			description={`${message}${conflict ? ` ${conflict.row.sku}: ${conflict.row.onHand} on hand · ${conflict.row.reserved} held · ${conflict.row.available} available` : ""}`} />;
	const busyAll = !!unknown || pending.length > 0;
	return <section className="dk-inv" aria-label="Inventory">
		{showTopNav && <nav aria-label="Inventory views"><Tabs variant="underline" value={activeSection} onValueChange={value => show(value as Section)} tabs={[
			{ value: "stock", label: "Stock" },
			...(poEnabled ? [{ value: "receiving", label: "Receiving" }] : []),
			...(transfersUnlocked ? [{ value: "transfers", label: "Transfers" }] : []),
			{ value: "settings", label: "Settings" },
		]} /></nav>}
		{activeSection === "stock" && <>
			<LayerCard className="dk-kpis">{states.map((name, i) => <span key={name}><Badge variant={dots[i]} appearance="dot">{name}</Badge> <b>{counts[i]}</b></span>)}</LayerCard>
			<div className="dk-bar">
				<Tabs className="dk-push" value={String(tab)} onValueChange={value => setTab(Number(value))}
					tabs={tabs.map((label, i) => ({ value: String(i), label }))} />
				<Select aria-label="Category" value={category} onValueChange={value => setCategory(value ?? "")}
					items={[{ value: "", label: "All categories" }, ...categories.map(c => ({ value: c, label: c }))]} />
				<Input type="search" placeholder="Search SKU or product" aria-label="Search inventory" value={query} onChange={e => setQuery(e.target.value)} />
			</div>
			{!current && notice}
			<LayerCard className="dk-scroll"><Table>
				<Table.Header variant="compact"><Table.Row>{heading("Product", "displayName")}{heading("SKU", "sku")}<Table.Head>Status</Table.Head>
					<Table.Head>On hand</Table.Head><Table.Head>Held</Table.Head>{heading("Available", "available")}</Table.Row></Table.Header>
				<Table.Body>{visible.map(row => <Table.Row key={row.skuId ?? row.sku}>
					<Table.Cell><Button className="dk-flush" variant="ghost" onClick={() => select(row.sku)}>{row.displayName}</Button></Table.Cell>
					<Table.Cell>{row.sku}</Table.Cell>
					<Table.Cell><Badge variant={dots[status(row)]} appearance="dot">{states[status(row)]}</Badge></Table.Cell>
					<Table.Cell>{row.skuId ? <div className="dk-line"><Stepper row={row} send={send} busy={!!unknown || pending.includes(row.skuId)} report={setMessage} />
						<Text as="span" variant="secondary" size="sm">{unitLabel(row.unit)}</Text></div> : <Button size="sm" onClick={() => select(row.sku)}>+ Track</Button>}</Table.Cell>
					<Table.Cell>{row.skuId ? row.reserved : "—"}</Table.Cell><Table.Cell><b>{row.skuId ? row.available : "—"}</b></Table.Cell>
				</Table.Row>)}</Table.Body>
			</Table></LayerCard>
			{!visible.length && <Text variant="secondary">No matching SKUs.</Text>}
			{current && <DrawerCommitId.Provider value={lastCommitted?.command.input.commandId}>
				<Drawer key={current.skuId ?? current.sku} row={current} client={client} send={send} notice={notice}
					busy={!!unknown || pending.includes(current.skuId ?? current.sku)} onClose={() => select()}
					conflict={conflict?.row.skuId === current.skuId ? conflict : undefined} />
			</DrawerCommitId.Provider>}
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
