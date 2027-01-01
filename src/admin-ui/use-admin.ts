import { useEffect, useRef, useState } from "react";
import {
	InventoryError, unitLabel, type AdminCommand, type AdminLocationDto, type AdminTransferDto,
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

function appendUnique(existing: AdminTransferDto[], incoming: AdminTransferDto[]): AdminTransferDto[] {
	const seen = new Set(existing.map(t => t.transferId));
	const merged = [...existing];
	for (const item of incoming) {
		if (!seen.has(item.transferId)) {
			seen.add(item.transferId);
			merged.push(item);
		}
	}
	return merged;
}

/** Option text shared by the receiving and transfer SKU pickers. */
export function skuLabel(row: InventoryRowDto): string {
	return `${row.sku} — ${row.displayName} (${unitLabel(row.unit)})`;
}

export type Send = (command: AdminCommand) => Promise<boolean>;
export type Conflict = { command: AdminCommand; row: InventoryRowDto };
export type CommittedCommand = { command: AdminCommand; seq: number };

/** Serialize writes and their reads. An ambiguous result fences the queue until exact replay. */
export function useAdmin(client: InventoryAdminClient, scope: string) {
	const key = `dk-inv:v1:${scope}`;
	const [rows, setRows] = useState<InventoryRowDto[]>();
	const [locations, setLocations] = useState<AdminLocationDto[]>([]);
	const [locationsSupported, setLocationsSupported] = useState(() => typeof client.listLocations === "function");
	const [locationsError, setLocationsError] = useState<string | null>(null);
	const [openTransfers, setOpenTransfers] = useState<AdminTransferDto[]>([]);
	const [openNextCursor, setOpenNextCursor] = useState<string | null>(null);
	const [openTransfersError, setOpenTransfersError] = useState<string | null>(null);
	const [doneTransfers, setDoneTransfers] = useState<AdminTransferDto[]>([]);
	const [doneNextCursor, setDoneNextCursor] = useState<string | null>(null);
	const [doneTransfersError, setDoneTransfersError] = useState<string | null>(null);
	const [transfersSupported, setTransfersSupported] = useState(() => typeof client.listTransfers === "function");
	const [loadingMore, setLoadingMore] = useState(false);
	const [pending, setPending] = useState<string[]>([]);
	const [message, setMessage] = useState("");
	const [conflict, setConflict] = useState<Conflict>();
	const [unknown, setUnknown] = useState<AdminCommand>();
	const [lastCommitted, setLastCommitted] = useState<CommittedCommand>();
	const queue = useRef(Promise.resolve());
	const blocked = useRef(false);
	const mounted = useRef(false);
	const seqRef = useRef(0);
	const locationsCapRef = useRef(typeof client.listLocations === "function");
	const transfersCapRef = useRef(typeof client.listTransfers === "function");

	async function refresh(live = true) {
		const state = await client.getState();
		if (!live || !mounted.current) return;
		setRows(state.rows);

		const optionalTasks: Promise<void>[] = [];
		if (locationsCapRef.current && client.listLocations) {
			optionalTasks.push(
				client.listLocations().then(
					locs => {
						if (!live || !mounted.current) return;
						setLocations(locs);
						setLocationsError(null);
					},
					error => {
						if (!live || !mounted.current) return;
						if (error instanceof InventoryError && error.code === "NOT_FOUND") {
							locationsCapRef.current = false;
							setLocationsSupported(false);
							setLocations([]);
							setLocationsError(null);
						} else {
							setLocations([]);
							setLocationsError(error instanceof InventoryError ? error.message : "Could not load locations.");
						}
					},
				),
			);
		}
		if (transfersCapRef.current && client.listTransfers) {
			const list = client.listTransfers;
			const disableTransfers = () => {
				transfersCapRef.current = false;
				setTransfersSupported(false);
				setOpenTransfers([]);
				setOpenNextCursor(null);
				setOpenTransfersError(null);
				setDoneTransfers([]);
				setDoneNextCursor(null);
				setDoneTransfersError(null);
			};
			optionalTasks.push(
				list({ view: "open" }).then(
					openPage => {
						if (!live || !mounted.current) return;
						setOpenTransfers(openPage.rows);
						setOpenNextCursor(openPage.nextCursor);
						setOpenTransfersError(null);
					},
					error => {
						if (!live || !mounted.current) return;
						if (error instanceof InventoryError && error.code === "NOT_FOUND") {
							disableTransfers();
						} else {
							setOpenTransfers([]);
							setOpenNextCursor(null);
							setOpenTransfersError(error instanceof InventoryError ? error.message : "Could not load open transfers.");
						}
					},
				),
				list({ view: "done" }).then(
					donePage => {
						if (!live || !mounted.current) return;
						setDoneTransfers(donePage.rows);
						setDoneNextCursor(donePage.nextCursor);
						setDoneTransfersError(null);
					},
					error => {
						if (!live || !mounted.current) return;
						if (error instanceof InventoryError && error.code === "NOT_FOUND") {
							disableTransfers();
						} else {
							setDoneTransfers([]);
							setDoneNextCursor(null);
							setDoneTransfersError(error instanceof InventoryError ? error.message : "Could not load completed transfers.");
						}
					},
				),
			);
		}
		await Promise.all(optionalTasks);
	}

	function reload() {
		void refresh().catch(() => {
			if (mounted.current) setMessage("Inventory unavailable. Reload to try again.");
		});
	}

	async function loadMoreTransfers(view: "open" | "done") {
		if (!transfersCapRef.current || !client.listTransfers || loadingMore) return;
		const cursor = view === "open" ? openNextCursor : doneNextCursor;
		if (!cursor) return;
		setLoadingMore(true);
		try {
			const page = await client.listTransfers({ view, cursor });
			if (!mounted.current) return;
			if (view === "open") {
				setOpenTransfers(prev => appendUnique(prev, page.rows));
				setOpenNextCursor(page.nextCursor);
				setOpenTransfersError(null);
			} else {
				setDoneTransfers(prev => appendUnique(prev, page.rows));
				setDoneNextCursor(page.nextCursor);
				setDoneTransfersError(null);
			}
		} catch (error) {
			if (!mounted.current) return;
			setMessage(error instanceof InventoryError ? error.message : "Could not load more transfers.");
		} finally {
			if (mounted.current) setLoadingMore(false);
		}
	}

	useEffect(() => {
		let live = true;
		mounted.current = true;
		locationsCapRef.current = typeof client.listLocations === "function";
		transfersCapRef.current = typeof client.listTransfers === "function";
		setLocationsSupported(locationsCapRef.current);
		setTransfersSupported(transfersCapRef.current);
		setLocationsError(null);
		setOpenTransfersError(null);
		setDoneTransfersError(null);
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
			seqRef.current += 1;
			setLastCommitted({ command, seq: seqRef.current });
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
	return {
		rows, locations, locationsSupported, locationsError,
		openTransfers, openNextCursor, openTransfersError,
		doneTransfers, doneNextCursor, doneTransfersError,
		transfersSupported, loadingMore, loadMoreTransfers, reload,
		pending, send, conflict, setConflict, message, setMessage, unknown, retry, lastCommitted,
	};
}
