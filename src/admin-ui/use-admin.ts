import { useEffect, useRef, useState } from "react";
import {
	InventoryError, type AdminCommand, type InventoryAdminClient, type InventoryRowDto,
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
	}
}

export type Send = (command: AdminCommand) => Promise<boolean>;
export type Conflict = { command: AdminCommand; row: InventoryRowDto };

/** Serialize writes and their reads. An ambiguous result fences the queue until exact replay. */
export function useAdmin(client: InventoryAdminClient, scope: string) {
	const key = `dk-inv:v1:${scope}`;
	const [rows, setRows] = useState<InventoryRowDto[]>();
	const [pending, setPending] = useState<string[]>([]);
	const [message, setMessage] = useState("");
	const [conflict, setConflict] = useState<Conflict>();
	const [unknown, setUnknown] = useState<AdminCommand>();
	const queue = useRef(Promise.resolve());
	const blocked = useRef(false);
	const mounted = useRef(false);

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
		client.getState().then(state => { if (live) setRows(state.rows); }, () => {
			if (live) setMessage("Inventory unavailable. Reload to try again.");
		});
		return () => { live = false; mounted.current = false; };
	}, [client, key]);

	const send: Send = command => {
		const id = "skuId" in command.input ? command.input.skuId : command.input.sku;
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
				if (error.code === "ALREADY_REVERTED" || error.code === "NOT_FOUND") {
					try { setRows((await client.getState()).rows); }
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
			try { setRows((await client.getState()).rows); }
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
	return { rows, pending, send, conflict, setConflict, message, setMessage, unknown, retry };
}
