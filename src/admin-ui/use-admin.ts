import { useEffect, useRef, useState } from "react";
import {
	InventoryError, type AdminCommand, type AdminLocationDto, type AdminTransferDto,
	type InventoryAdminClient, type InventoryRowDto,
} from "../../service/src/admin-contract/index.ts";

function execute(client: InventoryAdminClient, command: AdminCommand) {
	switch (command.action) {
		case "adjust": return client.adjust(command.input);
		case "track": return client.track(command.input);
		case "receive": return client.receive(command.input);
		case "quarantine": return client.quarantine(command.input);
		case "setDisplay": return client.setDisplay(command.input);
		case "revert": return client.revert(command.input);
		case "untrack": return client.untrack(command.input);
		case "createLocation":
			if (!client.createLocation) throw new InventoryError("UNAVAILABLE", "Locations unavailable.");
			return client.createLocation(command.input);
		case "renameLocation":
			if (!client.renameLocation) throw new InventoryError("UNAVAILABLE", "Locations unavailable.");
			return client.renameLocation(command.input);
		case "archiveLocation":
			if (!client.archiveLocation) throw new InventoryError("UNAVAILABLE", "Locations unavailable.");
			return client.archiveLocation(command.input);
		case "restoreLocation":
			if (!client.restoreLocation) throw new InventoryError("UNAVAILABLE", "Locations unavailable.");
			return client.restoreLocation(command.input);
		case "createTransfer":
			if (!client.createTransfer) throw new InventoryError("UNAVAILABLE", "Transfers unavailable.");
			return client.createTransfer(command.input);
		case "dispatchTransfer":
			if (!client.dispatchTransfer) throw new InventoryError("UNAVAILABLE", "Transfers unavailable.");
			return client.dispatchTransfer(command.input);
		case "receiveTransfer":
			if (!client.receiveTransfer) throw new InventoryError("UNAVAILABLE", "Transfers unavailable.");
			return client.receiveTransfer(command.input);
		case "cancelTransfer":
			if (!client.cancelTransfer) throw new InventoryError("UNAVAILABLE", "Transfers unavailable.");
			return client.cancelTransfer(command.input);
	}
}

function targetId(command: AdminCommand): string {
	if ("skuId" in command.input) return command.input.skuId;
	if ("sku" in command.input) return command.input.sku;
	if ("locationId" in command.input) return command.input.locationId;
	if ("transferId" in command.input) return command.input.transferId;
	return command.action;
}

export type Send = (command: AdminCommand) => Promise<boolean>;
export type Conflict = { command: AdminCommand; row: InventoryRowDto };

/** Serialize writes and their reads. An ambiguous result fences the queue until exact replay. */
export function useAdmin(client: InventoryAdminClient, scope: string) {
	const key = `dk-inv:v1:${scope}`;
	const [rows, setRows] = useState<InventoryRowDto[]>();
	const [locations, setLocations] = useState<AdminLocationDto[]>([]);
	const [transfers, setTransfers] = useState<AdminTransferDto[]>([]);
	const [pending, setPending] = useState<string[]>([]);
	const [message, setMessage] = useState("");
	const [conflict, setConflict] = useState<Conflict>();
	const [unknown, setUnknown] = useState<AdminCommand>();
	const queue = useRef(Promise.resolve());
	const blocked = useRef(false);
	const mounted = useRef(false);

	async function refresh(live = true) {
		const [state, locs, xfers] = await Promise.all([
			client.getState(),
			client.listLocations ? client.listLocations() : Promise.resolve<AdminLocationDto[]>([]),
			client.listTransfers ? client.listTransfers() : Promise.resolve<AdminTransferDto[]>([]),
		]);
		if (!live || !mounted.current) return;
		setRows(state.rows);
		setLocations(locs);
		setTransfers(xfers);
	}

	useEffect(() => {
		let live = true;
		mounted.current = true;
		try {
			const saved = sessionStorage.getItem(key);
			if (saved) {
				const command = JSON.parse(saved);
				if (!command?.input?.commandId || !command.action) throw new Error("Invalid command");
				blocked.current = true;
				setUnknown(command);
			}
		} catch {
			blocked.current = true;
			setMessage("Cannot read pending commands. Check session storage before editing.");
			return;
		}
		refresh(live).catch(() => {
			if (live) setMessage("Inventory unavailable. Reload to try again.");
		});
		return () => { live = false; mounted.current = false; };
	}, [client, key]);

	const send: Send = command => {
		const id = targetId(command);
		setPending(ids => [...ids, id]);
		const run = async () => {
			if (!mounted.current || blocked.current) return false;
			setMessage("");
			setConflict(undefined);
			try {
				sessionStorage.setItem(key, JSON.stringify(command));
			} catch {
				setMessage("Could not save the command. No changes sent.");
				return false;
			}
			try {
				const ack = await execute(client, command);
				if (ack.commandId !== command.input.commandId || !ack.receiptId) throw new Error("Missing receipt");
			} catch (error) {
				if (!(error instanceof InventoryError) || ["UNAVAILABLE", "UNAUTHENTICATED", "FORBIDDEN"].includes(error.code)) {
					blocked.current = true;
					setUnknown(command);
					return false;
				}
				sessionStorage.removeItem(key);
				setUnknown(undefined);
				setMessage(error.message);
				if (error.code === "ALREADY_REVERTED" || error.code === "NOT_FOUND" || (error.code === "VERSION_CONFLICT" && !error.currentRow)) {
					try { await refresh(); }
					catch { setMessage(`${error.message} Reload to see the latest counts.`); }
				}
				const current = error.currentRow;
				if (error.code === "VERSION_CONFLICT" && current && current.skuId === id) {
					setRows(rows => rows?.map(row => row.skuId === id ? { ...row, ...current } : row));
					setConflict({ command, row: current });
				}
				return false;
			}
			sessionStorage.removeItem(key);
			setUnknown(undefined);
			setMessage("Saved");
			try { await refresh(); }
			catch { setMessage("Saved. Reload to see the latest counts."); }
			return true;
		};
		const result = queue.current.then(run).finally(() => setPending(ids => ids.slice(1)));
		queue.current = result.then(() => {}, () => {});
		return result;
	};
	function retry() {
		if (!unknown || pending.length) return;
		blocked.current = false;
		void send(unknown);
	}
	return { rows, locations, transfers, pending, send, conflict, setConflict, message, setMessage, unknown, retry };
}
