"""Classification of ingest exceptions into retry, re-auth or permanent outcomes."""

from typing import Literal

import frappe

TransientKind = Literal["transient", "permanent", "auth"]

_TRANSIENT_ERRNOS = {1205, 1040}


def _errno(exc: BaseException) -> int | None:
	seen = set()
	current: BaseException | None = exc
	while current is not None and id(current) not in seen:
		seen.add(id(current))
		code = getattr(current, "errno", None)
		if code is None and current.args and isinstance(current.args[0], int):
			code = current.args[0]
		if code is not None:
			try:
				return int(code)
			except (TypeError, ValueError):
				pass
		current = current.__cause__ or current.__context__
	return None


def _is_busy_class(exc: BaseException) -> bool:
	seen = set()
	current: BaseException | None = exc
	while current is not None and id(current) not in seen:
		seen.add(id(current))
		if any(cls.__name__ == "POSSubmitBusyError" for cls in type(current).__mro__):
			return True
		current = current.__cause__ or current.__context__
	return False


def classify(exc: BaseException) -> TransientKind:
	if isinstance(exc, frappe.AuthenticationError | frappe.PermissionError | frappe.CSRFTokenError):
		return "auth"

	if isinstance(exc, frappe.QueryDeadlockError | frappe.QueryTimeoutError):
		return "transient"

	if _is_busy_class(exc):
		return "transient"

	if _errno(exc) in _TRANSIENT_ERRNOS:
		return "transient"

	return "permanent"
