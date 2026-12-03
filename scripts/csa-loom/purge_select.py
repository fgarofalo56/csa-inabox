"""Selection logic for purge-test-workspaces.sh (#5611).

Kept in its own module so the regex and the age bound can be exercised by a
test without a Cosmos account. `select()` is the ONLY place that decides which
workspaces are deleted.
"""

import re
from datetime import datetime, timedelta, timezone


def parse_ts(value):
    """ISO-8601 -> aware datetime, or None when absent/unparseable."""
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def select(workspaces, pattern, min_age_hours, now=None):
    """Return (matched, too_young, no_timestamp).

    A workspace is matched only if its name matches `pattern` AND it was
    created at least `min_age_hours` ago. A matching workspace with no readable
    createdAt is NOT matched (fail closed: its age is unknown, so it could
    belong to a running suite) and is reported in `no_timestamp`.
    """
    rx = re.compile(pattern)
    now = now or datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=min_age_hours)
    matched, too_young, no_ts = [], [], []
    for w in workspaces:
        name = w.get("name")
        if not isinstance(name, str) or not rx.search(name):
            continue
        created = parse_ts(w.get("createdAt"))
        if created is None:
            no_ts.append(w)
        elif created > cutoff:
            too_young.append(w)
        else:
            matched.append(w)
    matched.sort(key=lambda w: w.get("name", ""))
    return matched, too_young, no_ts
