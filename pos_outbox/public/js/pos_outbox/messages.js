// Raw cashier-facing copy (Global Constraints §5.7). Wrap in __() at use sites.
export const MSG = Object.freeze({
	SENDING: "Sending… do not hand over goods yet.",
	NOT_CONFIRMED: "Not confirmed — do not hand over goods.",
	REFUSED_OFFLINE:
		"No internet — sale not recorded. Give the money back, do not hand over goods.",
	DO_NOT_REFRESH: "Do NOT refresh or switch off — {0} sales not sent",
	CLOSE_WAITING:
		"{0} sales still sending. Leave this laptop ON and connected; they send by themselves.",
	CLOSING_REQUESTED: "Till closing — finish this sale, then stop.",
	OFFLINE_CARD_BLOCK: "Card and EcoCash need internet — take cash or wait.",
	OFFLINE_TOO_LONG: "Offline too long — connect the hotspot to continue.",
	OFFLINE_DAY_END: "Shop day ended — connect the hotspot to continue.",
	OFFLINE_CLOCK_TAMPERED: "Till clock was changed — connect the hotspot to continue.",
	OFFLINE_KEEP_SELLING: "No internet — keep selling. {0} sales waiting.",
	OFFLINE_TIME_LEFT: "Offline — {0} min left. Keep selling.",
	NEW_CUSTOMER_OFFLINE: "New customers need internet — use an existing customer or wait.",
	SERIAL_BATCH_OFFLINE: "Serial and batch items need internet — take another item or wait.",
	STOCK_OFFLINE: "Not enough stock offline — {0} has only {1} left.",
	TILL_RECEIPT_BANNER: "Offline receipt — invoice number follows",
	TILL_RECEIPT_COPY: "COPY {0}",
	TILL_RECEIPT_FOOTER: "Returns need this sale to sync. Keep this receipt.",
});
