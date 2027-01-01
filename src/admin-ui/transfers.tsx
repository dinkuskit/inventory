import { Badge, Banner, Button, Input, LayerCard, Select, Table, Tabs, Text } from "@cloudflare/kumo";
import { useEffect, useRef, useState } from "react";
import { compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";
import {
	quantity, unitLabel, type AdminLocationDto, type AdminTransferDto, type InventoryRowDto,
} from "../../service/src/admin-contract/index.ts";
import { skuLabel, type CommittedCommand, type Send } from "./use-admin.ts";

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
const statusVariants = { created: "neutral", in_transit: "warning", received: "success", canceled: "neutral" } as const;
const UNAVAILABLE_LOCATION = "Unavailable location — choose an active location";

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

	function locationLabel(id: string) {
		return activeLocations.find(loc => loc.locationId === id)?.name ?? UNAVAILABLE_LOCATION;
	}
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
			<Tabs className="dk-push" value={view} onValueChange={value => setView(value as "open" | "done")}
				tabs={[{ value: "open", label: "Open" }, { value: "done", label: "Completed" }]} />
			<Button variant="primary" disabled={busy || activeLocations.length < 2 || !tracked.length}
				onClick={() => { setCreating(c => !c); setError(""); }}>
				{creating ? "Close form" : "+ New transfer"}
			</Button>
		</div>
		{creating && <LayerCard className="dk-card"><form onSubmit={event => { event.preventDefault(); void create(); }}>
			<fieldset disabled={busy}>
				<Text variant="heading" as="h3">Create stock transfer</Text>
				<div className="dk-grid-2">
					{/* Base UI replaces a selected value whose option disappears, so a missing choice stays listed. */}
					<Select label="From location" value={originId} renderValue={locationLabel} onValueChange={id => { if (id) handleOriginChange(id); }}>
						{originId !== "" && !originActive && <Select.Option value={originId} disabled>{UNAVAILABLE_LOCATION}</Select.Option>}
						{activeLocations.map(loc => <Select.Option key={loc.locationId} value={loc.locationId}>{loc.name}</Select.Option>)}
					</Select>
					<Select label="To location" value={destId} renderValue={locationLabel} onValueChange={id => { if (id) { setPendingCreateId(undefined); setDestId(id); } }}>
						{destId !== "" && !destActive && <Select.Option value={destId} disabled>{UNAVAILABLE_LOCATION}</Select.Option>}
						{destChoices.map(loc => <Select.Option key={loc.locationId} value={loc.locationId}>{loc.name}</Select.Option>)}
					</Select>
					<Input label="Expected dispatch" type="date" required value={dispatchDate} onChange={e => setDispatchDate(e.target.value)} />
					<Input label="Expected arrival" type="date" required value={arrivalDate} onChange={e => setArrivalDate(e.target.value)} />
				</div>
				<div className="dk-lines">
					{lines.map((line, index) => {
						const row = tracked.find(r => r.skuId === line.skuId);
						const missingSku = line.skuId !== "" && !row;
						return <div className="dk-line" key={line.id}>
							<Select label={`SKU #${index + 1}`} aria-label={`Transfer SKU ${index + 1}`} value={line.skuId}
								renderValue={() => row ? skuLabel(row) : "Unavailable SKU — choose a tracked SKU"}
								onValueChange={skuId => { if (skuId) updateLine(line.id, { skuId }); }}>
								{missingSku && <Select.Option value={line.skuId} disabled>Unavailable SKU — choose a tracked SKU</Select.Option>}
								{tracked.map(item => <Select.Option key={item.skuId} value={item.skuId}>{skuLabel(item)}</Select.Option>)}
							</Select>
							<Input label={`Quantity${row ? ` (${unitLabel(row.unit)})` : ""}`}
								aria-label={`Transfer quantity ${index + 1}`} aria-labelledby={undefined} required inputMode="decimal" value={line.quantity} onChange={e => updateLine(line.id, { quantity: e.target.value })} />
							{lines.length > 1 && <Button onClick={() => removeLine(line.id)}>Remove</Button>}
						</div>;
					})}
				</div>
				<Input label="Note" required={false} maxLength={500} value={note} onChange={e => setNote(e.target.value)} />
				{error && <Banner role="alert" variant="error" size="sm" description={error} />}
				<div className="dk-line">
					<Button onClick={addLine}>+ Add SKU line</Button>
					<Button type="submit" variant="primary">Create transfer</Button>
				</div>
			</fieldset>
		</form></LayerCard>}
		{viewError ? <Banner role="alert" variant="error" size="sm" description={viewError}
			action={<Banner.Action disabled={busy} onClick={onReload}>Retry</Banner.Action>} /> : <>
			<LayerCard className="dk-scroll"><Table>
				<Table.Header variant="compact"><Table.Row>{["Reference", "Route", "Items", "Status", "Dates", "Actions"].map(name => <Table.Head key={name}>{name}</Table.Head>)}</Table.Row></Table.Header>
				<Table.Body>{visible.map(t => <Table.Row key={t.transferId}>
					<Table.Cell><b>{t.reference}</b>{t.note && <Text variant="secondary" size="sm">{t.note}</Text>}</Table.Cell>
					<Table.Cell>{t.originName} → {t.destinationName}</Table.Cell>
					<Table.Cell>{t.lines.map(l => `${l.sku} × ${l.quantity}`).join(", ")}</Table.Cell>
					<Table.Cell><Badge variant={statusVariants[t.status]} appearance="dot">{statusLabels[t.status]}</Badge></Table.Cell>
					<Table.Cell><Text variant="secondary" size="sm">{t.receivedDate ? `Received ${t.receivedDate}` : t.dispatchedDate ? `Dispatched ${t.dispatchedDate}` : `Est. ${t.expectedDispatchDate}`}</Text></Table.Cell>
					<Table.Cell><div className="dk-line">
						{t.status === "created" && <>
							<Button size="sm" disabled={busy} onClick={() => transition("dispatchTransfer", t)}>Dispatch</Button>
							<Button size="sm" disabled={busy} onClick={() => transition("cancelTransfer", t)}>Cancel</Button>
						</>}
						{t.status === "in_transit" && <Button size="sm" variant="primary" disabled={busy} onClick={() => transition("receiveTransfer", t)}>Receive</Button>}
						{(t.status === "received" || t.status === "canceled") && <Text as="span" variant="secondary" size="sm">—</Text>}
					</div></Table.Cell>
				</Table.Row>)}</Table.Body>
			</Table></LayerCard>
			{!visible.length && <Text variant="secondary">{view === "open" ? "No open transfers." : "No completed transfers yet."}</Text>}
			{nextCursor && <div className="dk-line">
				<Button disabled={busy || loadingMore} onClick={() => onLoadMore(view)}>
					{loadingMore ? "Loading…" : "Load more"}
				</Button>
			</div>}
		</>}
	</section>;
}
