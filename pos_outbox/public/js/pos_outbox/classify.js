// Frappe's ValidationError family (frappe/exceptions.py subclasses of ValidationError).
const VALIDATION_ERROR_TYPES = new Set([
	"ValidationError",
	"DoesNotExistError",
	"PageDoesNotExistError",
	"DataError",
	"MappingMismatchError",
	"InvalidStatusError",
	"MandatoryError",
	"NonNegativeError",
	"InvalidSignatureError",
	"RateLimitExceededError",
	"CannotChangeConstantError",
	"CharacterLengthExceededError",
	"UpdateAfterSubmitError",
	"LinkValidationError",
	"CancelledLinkError",
	"DocstatusTransitionError",
	"TimestampMismatchError",
	"EmptyTableError",
	"LinkExistsError",
	"InvalidEmailAddressError",
	"InvalidNameError",
	"InvalidPhoneNumberError",
	"TemplateNotFoundError",
	"UniqueValidationError",
	"AppNotInstalledError",
	"ImplicitCommitError",
	"DocumentLockedError",
	"CircularLinkingError",
	"InvalidColumnName",
	"IncompatibleApp",
	"InvalidDates",
	"DataTooLongException",
	"DocumentAlreadyRestored",
	"AttachmentLimitReached",
	"InReadOnlyMode",
	"SessionBootFailed",
	"QueueOverloaded",
	"PrintFormatError",
	"InvalidDatabaseFile",
	"LinkExpired",
]);

function isValidationError(excType) {
	return (
		typeof excType === "string" &&
		(VALIDATION_ERROR_TYPES.has(excType) || excType.endsWith("ValidationError"))
	);
}

export function classifyFailure(failure = {}) {
	const { status, responseText, timedOut, exc_type: excType } = failure ?? {};
	const body = typeof responseText === "string" ? responseText : "";

	if (timedOut) return "connectivity";
	if (status === 0 || status === 502 || status === 503 || status === 504) return "connectivity";
	if (
		body.includes("is currently being updated") ||
		body.includes("SessionStopped") ||
		excType === "SessionStopped"
	) {
		return "connectivity";
	}

	if (
		status === 500 &&
		(body.includes("Too many connections") || body.includes("1040"))
	) {
		return "server_busy";
	}
	if (status === 429) return "server_busy";

	if (status === 401 || status === 403 || status === 417) return "auth";

	if (isValidationError(excType)) {
		const validationStatus =
			status === undefined ||
			status === null ||
			status === 200 ||
			(status >= 400 && status < 500);
		if (validationStatus) return "validation";
	}

	return "other";
}
