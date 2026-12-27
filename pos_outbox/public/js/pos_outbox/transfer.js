/**
 * Fixed "Export outbox" / "Import outbox file" buttons for the POS page.
 */

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

export function installTransferButtons({
	outbox,
	doc = globalThis.document,
	win = globalThis.window,
} = {}) {
	if (!doc || typeof doc.createElement !== "function") {
		return { element: null, destroy() {} };
	}
	const container = doc.createElement("div");
	container.id = "pos-outbox-transfer";
	container.className = "pos-outbox-transfer";
	container.style.cssText = [
		"position: fixed",
		"left: 16px",
		"bottom: 16px",
		"z-index: 2100",
		"display: flex",
		"gap: 8px",
	].join(";");

	const buttonStyle = [
		"padding: 7px 12px",
		"border-radius: 6px",
		"border: 1px solid #1f7a3d",
		"background: #ffffff",
		"color: #1f7a3d",
		"font-size: 12px",
		"font-weight: 600",
		"cursor: pointer",
	].join(";");

	const exportButton = doc.createElement("button");
	exportButton.type = "button";
	exportButton.className = "pos-outbox-export";
	exportButton.textContent = translate("Export outbox");
	exportButton.style.cssText = buttonStyle;

	const importButton = doc.createElement("button");
	importButton.type = "button";
	importButton.className = "pos-outbox-import";
	importButton.textContent = translate("Import outbox file");
	importButton.style.cssText = buttonStyle;

	const input = doc.createElement("input");
	input.type = "file";
	input.accept = ".json,application/json";
	input.style.display = "none";

	container.appendChild?.(exportButton);
	container.appendChild?.(importButton);
	container.appendChild?.(input);
	(doc.body || doc.documentElement)?.appendChild?.(container);

	const alertUser = (message) => {
		try {
			if (typeof win?.alert === "function") win.alert(message);
			else console.warn("[pos_outbox]", message);
		} catch {
			// Alert failures must never break the page.
		}
	};

	async function onExport() {
		try {
			const blob = await outbox.exportAll();
			let code = "till";
			try {
				const device = await outbox.getDevice?.();
				if (device?.code) code = String(device.code);
			} catch {
				// Fall back to the generic filename prefix.
			}
			const safeCode = code.replace(/[^A-Za-z0-9._-]/g, "_");
			const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
			const filename = `pos-outbox-${safeCode}-${timestamp}.json`;
			const URLImpl = win?.URL || globalThis.URL;
			if (!URLImpl?.createObjectURL) {
				throw new Error("Download is not supported in this browser.");
			}
			const href = URLImpl.createObjectURL(blob);
			const link = doc.createElement("a");
			link.href = href;
			link.download = filename;
			link.style.display = "none";
			(doc.body || doc.documentElement)?.appendChild?.(link);
			link.click?.();
			link.remove?.();
			const revokeTimer = setTimeout(() => {
				try {
					URLImpl.revokeObjectURL?.(href);
				} catch {
					// Already revoked.
				}
			}, 1000);
			if (revokeTimer && typeof revokeTimer.unref === "function") revokeTimer.unref();
		} catch (error) {
			console.error("[pos_outbox] export failed", error);
			alertUser(`Outbox export failed: ${error?.message || String(error)}`);
		}
	}

	async function onImportChange(event) {
		const files = event?.target?.files || input.files;
		const file = Array.isArray(files) ? files[0] : files?.[0] || files?.item?.(0);
		if (!file) return;
		try {
			const result = await outbox.importAll(file);
			const conflicts = Array.isArray(result?.conflicts) ? result.conflicts.length : 0;
			alertUser(
				`Outbox import: ${Number(result?.added) || 0} added, ${
					Number(result?.skipped) || 0
				} skipped, ${conflicts} conflicts.`
			);
		} catch (error) {
			console.error("[pos_outbox] import failed", error);
			alertUser(`Outbox import failed: ${error?.message || String(error)}`);
		} finally {
			try {
				input.value = "";
			} catch {
				// Ignore reset failures.
			}
		}
	}

	const onImportClick = () => {
		try {
			input.click?.();
		} catch (error) {
			console.error("[pos_outbox] file picker failed", error);
		}
	};

	exportButton.addEventListener?.("click", onExport);
	importButton.addEventListener?.("click", onImportClick);
	input.addEventListener?.("change", onImportChange);

	return {
		element: container,
		exportButton,
		importButton,
		input,
		exportOutbox: onExport,
		importFile: async (file) => onImportChange({ target: { files: [file] } }),
		destroy() {
			exportButton.removeEventListener?.("click", onExport);
			importButton.removeEventListener?.("click", onImportClick);
			input.removeEventListener?.("change", onImportChange);
			container.remove?.();
		},
	};
}
