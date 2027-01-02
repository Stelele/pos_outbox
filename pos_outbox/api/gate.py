"""Closing-gate check for external apps such as pos_auto_close."""

from pos_outbox import gate


def can_close(opening_entry: str) -> bool:
	"""Request the close, end synced online sessions, and report whether every till is clear.

	Ended sessions are restored when another till still blocks, so a blocked check leaves the
	opening's sessions unchanged.
	"""
	gate.request_close(opening_entry)
	ended = gate.end_synced_sessions(opening_entry)
	result = gate.check_closing(opening_entry)
	if not result["clear"]:
		gate.restore_sessions(ended)
	return result["clear"]
