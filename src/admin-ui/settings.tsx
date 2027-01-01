import { Badge, Banner, Button, Checkbox, Input, LayerCard, Table, Text } from "@cloudflare/kumo";
import { useState } from "react";
import type { AdminLocationDto } from "../../service/src/admin-contract/index.ts";
import type { Send } from "./use-admin.ts";

type SettingsProps = {
	locations: AdminLocationDto[];
	locationsError: string | null;
	onReload: () => void;
	supportsLocations: boolean;
	supportsReceiving: boolean;
	poEnabled: boolean;
	poLocked: boolean;
	onTogglePo: (enabled: boolean) => void;
	busy: boolean;
	send: Send;
};

export function SettingsView({
	locations, locationsError, onReload, supportsLocations, supportsReceiving, poEnabled, poLocked, onTogglePo, busy, send,
}: SettingsProps) {
	const [newName, setNewName] = useState("");
	const [renamingId, setRenamingId] = useState<string>();
	const [renameDraft, setRenameDraft] = useState("");
	const [error, setError] = useState("");
	const activeCount = locations.filter(loc => loc.status === "active").length;

	async function addLocation() {
		setError("");
		const trimmed = newName.trim();
		if (!trimmed) { setError("Enter a location name."); return; }
		const ok = await send({ action: "createLocation", input: { commandId: crypto.randomUUID(), name: trimmed } });
		if (ok) setNewName("");
	}

	async function saveRename(locationId: string) {
		setError("");
		const trimmed = renameDraft.trim();
		if (!trimmed) { setError("Enter a location name."); return; }
		const ok = await send({ action: "renameLocation", input: { commandId: crypto.randomUUID(), locationId, name: trimmed } });
		if (ok) { setRenamingId(undefined); setRenameDraft(""); }
	}

	return <section className="dk-section" aria-label="Inventory settings">
		{supportsReceiving && <LayerCard className="dk-card">
			<Text variant="heading" as="h3">Purchase Orders &amp; Receiving</Text>
			<Checkbox label="Enable Purchase Orders & Receiving" checked={poEnabled} disabled={poLocked} onCheckedChange={checked => onTogglePo(checked)} />
			<Text variant="secondary" size="sm">Off by default for simple D2C stores. Turn on to unlock the Receiving tab for multi-SKU deliveries and pack-to-unit conversion.</Text>
		</LayerCard>}
		{supportsLocations && <LayerCard className="dk-card">
			<Text variant="heading" as="h3">Locations</Text>
			<Text variant="secondary" size="sm">
				{activeCount >= 2
					? `${activeCount} active locations — Multi-location Transfers tab is unlocked.`
					: "Single-location store. Add a second active location to unlock the Transfers tab."}
			</Text>
			<form className="dk-inline-form" onSubmit={event => { event.preventDefault(); void addLocation(); }}>
				<Input aria-label="New location name" maxLength={120} disabled={busy} placeholder="Warehouse B" value={newName} onChange={e => setNewName(e.target.value)} />
				<Button type="submit" variant="primary" disabled={busy}>+ Add location</Button>
			</form>
			{error && <Banner role="alert" variant="error" size="sm" description={error} />}
			{locationsError ? <Banner role="alert" variant="error" size="sm" description={locationsError}
				action={<Banner.Action disabled={busy} onClick={onReload}>Retry</Banner.Action>} /> : <div className="dk-scroll"><Table>
				<Table.Header variant="compact"><Table.Row><Table.Head>Location</Table.Head><Table.Head>Status</Table.Head><Table.Head>Actions</Table.Head></Table.Row></Table.Header>
				<Table.Body>{locations.map(loc => <Table.Row key={loc.locationId}>
					<Table.Cell>{renamingId === loc.locationId ? <form className="dk-inline-form" onSubmit={e => { e.preventDefault(); void saveRename(loc.locationId); }}>
						<Input size="sm" aria-label={`Rename ${loc.name}`} maxLength={120} disabled={busy} value={renameDraft} onChange={e => setRenameDraft(e.target.value)} />
						<Button type="submit" size="sm" variant="primary" disabled={busy}>Save</Button>
						<Button size="sm" onClick={() => setRenamingId(undefined)}>Cancel</Button>
					</form> : <span className="dk-line"><b>{loc.name}</b>{loc.primary && <Badge variant="outline">Primary</Badge>}</span>}</Table.Cell>
					<Table.Cell><Badge variant={loc.status === "active" ? "success" : "neutral"} appearance="dot">{loc.status === "active" ? "Active" : "Archived"}</Badge></Table.Cell>
					<Table.Cell><div className="dk-line">
						{renamingId !== loc.locationId && <Button size="sm" disabled={busy} onClick={() => { setRenamingId(loc.locationId); setRenameDraft(loc.name); setError(""); }}>Rename</Button>}
						{loc.status === "active" ? <Button size="sm" disabled={busy || loc.primary}
							onClick={() => void send({ action: "archiveLocation", input: { commandId: crypto.randomUUID(), locationId: loc.locationId } })}>Archive</Button>
							: <Button size="sm" disabled={busy}
								onClick={() => void send({ action: "restoreLocation", input: { commandId: crypto.randomUUID(), locationId: loc.locationId } })}>Restore</Button>}
					</div></Table.Cell>
				</Table.Row>)}</Table.Body>
			</Table></div>}
		</LayerCard>}
	</section>;
}
