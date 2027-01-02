"""The Overview's card layout and the look of its power-flow diagram, chosen on the Overview itself (Customize) and
kept on the server so every screen shows the same page. Only the order of known cards in two columns and the name of
a known style are stored: never anything the page would run."""
import json
import logging
import os
import threading

log = logging.getLogger("solis-web")

# Every card the Overview can show; web/frontend/src/lib/layout.ts has the same list (layout.test.ts checks it).
CARD_IDS = ("flow", "battery", "gauges", "grid", "outages", "schedule", "today", "cost",
            "power", "selfsufficiency", "events", "health", "heatmap", "forecast", "nightsavings", "nightplan",
            "runtime", "outagestats", "schedulecheck", "meter")
COLUMNS = ("left", "right")
# How the power-flow card is drawn; the first one is the default. lib/flowStyle.ts has the same list (checked there too).
FLOW_STYLES = ("classic", "nodes", "house", "river", "dial")
KEEP = object()        # set(): leave the saved style as it is


class LayoutError(ValueError):
    """A layout the page should not have sent: unknown cards, a card twice, a missing column."""


def validate(raw) -> dict:
    """{left: [...], right: [...]} of known card ids, each at most once (an empty page is allowed)."""
    if not isinstance(raw, dict) or set(raw) != set(COLUMNS):
        raise LayoutError("layout must be {left: [...], right: [...]}")
    seen: set[str] = set()
    out = {}
    for col in COLUMNS:
        ids = raw[col]
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
            raise LayoutError(f"{col} must be a list of card names")
        for i in ids:
            if i not in CARD_IDS:
                raise LayoutError(f"unknown card: {i[:40]}")
            if i in seen:
                raise LayoutError(f"card listed twice: {i}")
            seen.add(i)
        out[col] = list(ids)
    return out


def validate_flow(raw) -> str | None:
    """A known style; the default is kept as None, so a later release may change it."""
    if raw is not None and raw not in FLOW_STYLES:
        raise LayoutError(f"unknown power-flow style: {str(raw)[:40]}")
    return None if raw == FLOW_STYLES[0] else raw


class LayoutStore:
    """The saved layout and style in a small JSON file, {left, right, flow}: the columns are missing while the page
    uses its default cards, flow while it uses the default style."""

    def __init__(self, path: str | None):
        self.path = path or None
        self.lock = threading.Lock()
        self.layout, self.flow = self._load()

    def _load(self) -> tuple[dict | None, str | None]:
        if not self.path or not os.path.exists(self.path):
            return None, None
        try:
            with open(self.path, encoding="utf-8") as f:
                raw = json.load(f)
            flow = raw.pop("flow", None) if isinstance(raw, dict) else None
            layout = validate(raw) if raw != {} else None
        except (OSError, ValueError) as exc:     # LayoutError is a ValueError too
            log.warning("ignoring the saved Overview layout %s: %s", self.path, exc)
            return None, None
        try:
            return layout, validate_flow(flow)
        except LayoutError as exc:               # a style from a newer version: the cards are still good
            log.warning("ignoring the saved power-flow style: %s", exc)
            return layout, None

    def get(self) -> dict | None:
        with self.lock:
            return None if self.layout is None else {c: list(v) for c, v in self.layout.items()}

    def get_flow(self) -> str:
        with self.lock:
            return self.flow or FLOW_STYLES[0]

    def set(self, raw, flow=KEEP) -> dict | None:
        """Save a layout, or go back to the default cards with None; `flow` changes the style too. With both at
        their defaults the file is removed."""
        layout = None if raw is None else validate(raw)
        style = flow if flow is KEEP else validate_flow(flow)
        with self.lock:
            if style is KEEP:
                style = self.flow
            data = {**(layout or {}), **({"flow": style} if style else {})}
            if self.path:
                if not data:
                    try:
                        os.remove(self.path)
                    except FileNotFoundError:
                        pass
                else:
                    tmp = self.path + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump(data, f)
                    os.replace(tmp, self.path)
            self.layout, self.flow = layout, style
        return self.get()
