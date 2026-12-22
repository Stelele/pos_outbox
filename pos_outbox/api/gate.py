"""Closing-gate check for external apps such as pos_auto_close."""

from pos_outbox import gate


def can_close(opening_entry: str) -> bool:
	"""Request the close and report whether every till has confirmed."""
	gate.request_close(opening_entry)
	return gate.check_closing(opening_entry)["clear"]
