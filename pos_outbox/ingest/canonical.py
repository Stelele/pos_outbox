"""Canonical JSON and payload hashing shared with the browser outbox.

The JS twin (pos_outbox/public/js/pos_outbox/canonical.js) applies the identical
rule and must produce the same SHA-256 hex for the same payload.
"""

import hashlib
import json
from typing import Any


def _canonicalize(value: Any) -> Any:
	if isinstance(value, bool):
		# bool is a subclass of int: keep it as a JSON boolean, not a number string
		return value
	if isinstance(value, int | float):
		return format(round(value, 9), ".9f").rstrip("0").rstrip(".")
	if isinstance(value, dict):
		return {key: _canonicalize(item) for key, item in value.items()}
	if isinstance(value, list | tuple):
		return [_canonicalize(item) for item in value]
	return value


def payload_hash(payload: dict) -> str:
	"""Return the SHA-256 hex digest of the canonicalized payload."""
	canonical = _canonicalize(payload)
	encoded = json.dumps(
		canonical,
		sort_keys=True,
		separators=(",", ":"),
		ensure_ascii=False,
	).encode("utf-8")
	return hashlib.sha256(encoded).hexdigest()
