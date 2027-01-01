"""Closing-gate check for external apps such as pos_auto_close."""

from pos_outbox import gate


def can_close(opening_entry: str) -> bool:
	"""Request the close, end synced online sessions, and report whether every till is clear."""
	gate.request_close(opening_entry)
	gate.end_synced_sessions(opening_entry)
	return gate.check_closing(opening_entry)["clear"]
