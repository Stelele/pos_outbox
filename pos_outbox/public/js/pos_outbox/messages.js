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
	NEW_CUSTOMER_OFFLINE: "New customers need internet — use an existing customer or wait.",
	SERIAL_BATCH_OFFLINE: "Serial and batch items need internet — take another item or wait.",
});
