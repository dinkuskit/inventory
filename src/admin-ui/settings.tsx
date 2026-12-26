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
		{supportsReceiving && <div className="dk-card">
			<h3>Purchase Orders &amp; Receiving</h3>
			<label className="dk-check">
				<input type="checkbox" checked={poEnabled} disabled={poLocked} onChange={e => onTogglePo(e.target.checked)} />
				<span>Enable Purchase Orders &amp; Receiving</span>
			</label>
			<small>Off by default for simple D2C stores. Turn on to unlock the Receiving tab for multi-SKU deliveries and pack-to-unit conversion.</small>
		</div>}
		{supportsLocations && <div className="dk-card">
			<h3>Locations</h3>
			<small>
				{activeCount >= 2
					? `${activeCount} active locations — Multi-location Transfers tab is unlocked.`
					: "Single-location store. Add a second active location to unlock the Transfers tab."}
			</small>
			<form className="dk-inline-form" onSubmit={event => { event.preventDefault(); void addLocation(); }}>
				<input aria-label="New location name" maxLength={120} disabled={busy} placeholder="Warehouse B" value={newName} onChange={e => setNewName(e.target.value)} />
				<button className="dk-primary" disabled={busy}>+ Add location</button>
			</form>
			{error && <div role="alert">{error}</div>}
			{locationsError ? <div role="alert">{locationsError} {" "}
				<button type="button" disabled={busy} onClick={onReload}>Retry</button>
			</div> : <div className="dk-scroll"><table>
				<thead><tr><th>Location</th><th>Status</th><th>Actions</th></tr></thead>
				<tbody>{locations.map(loc => <tr key={loc.locationId}>
					<td>{renamingId === loc.locationId ? <form className="dk-inline-form" onSubmit={e => { e.preventDefault(); void saveRename(loc.locationId); }}>
						<input aria-label={`Rename ${loc.name}`} maxLength={120} disabled={busy} value={renameDraft} onChange={e => setRenameDraft(e.target.value)} />
						<button className="dk-primary" disabled={busy}>Save</button>
						<button type="button" onClick={() => setRenamingId(undefined)}>Cancel</button>
					</form> : <><b>{loc.name}</b>{loc.primary && <span className="dk-pill">Primary</span>}</>}</td>
					<td>{loc.status === "active" ? "Active" : "Archived"}</td>
					<td><div className="dk-line">
						{renamingId !== loc.locationId && <button disabled={busy} onClick={() => { setRenamingId(loc.locationId); setRenameDraft(loc.name); setError(""); }}>Rename</button>}
						{loc.status === "active" ? <button disabled={busy || loc.primary}
							onClick={() => void send({ action: "archiveLocation", input: { commandId: crypto.randomUUID(), locationId: loc.locationId } })}>Archive</button>
							: <button disabled={busy}
								onClick={() => void send({ action: "restoreLocation", input: { commandId: crypto.randomUUID(), locationId: loc.locationId } })}>Restore</button>}
					</div></td>
				</tr>)}</tbody>
			</table></div>}
		</div>}
	</section>;
}
