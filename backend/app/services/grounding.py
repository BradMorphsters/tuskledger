"""The one check every piece of AI-written text passes before anyone sees or hears it.

The local model is only ever asked to *phrase* figures that Python already computed. This module is
what makes that a guarantee instead of a request: it reads the model's text back, pulls out every
figure, and accepts the text only if each one is a figure it was handed.

Two modes:

* ``check(text, allowed)`` — the text may only use numbers from ``allowed`` (a bundle's or snapshot's
  values). Used where the model writes freely over a JSON bundle.
* ``check(text, allowed, source=...)`` — the text is a *rephrase* of ``source``, a sentence Python
  wrote. On top of the number check, it may not drop a figure, flip a direction (up/down, more/less,
  over/under) or flip a yes into a no.

What counts as a match is deliberately narrow: the same value at the precision shown ("$1,234.56",
"$1,235", "$1.2K"). No percentage band, no sign-blind comparison, no free pass for anything under
100 — those were the holes in the first version of this check.

It cannot catch a claim with no number in it ("you're badly overdrawn"). The prompts forbid those;
this file doesn't pretend to police them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Iterable, Optional

# Things that look like amounts and aren't.
_NOT_FIGURES = re.compile(r"\b(401\s?\(?k\)?|403\s?\(?b\)?|457\s?\(?[bf]\)|457[bf]|457(?= (plans?|accounts?)\b)|529|1099(-[a-z]+)?|w-?2|1040|24/7|form \d+)\b", re.I)
_TOKEN = re.compile(
    r"(?<![\w.,])(?P<neg>[-−–]\s?)?(?P<cur>\$\s?)?(?P<num>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
    r"(?P<mag>k|m|mm|bn)?(?![\w])(?P<tail>\s?(?:%|percent\b|dollars?\b|bucks\b|thousand\b|million\b|billion\b))?",
    re.I)
# An amount whose commas are in the wrong place ("$1,0234.56"): the model garbled a figure. Its
# pieces can each look like some other allowed number, so it is refused as a whole.
_GARBLED = re.compile(r"\$\s?\d{1,3}(?:,\d{3})*,(?:\d{1,2}(?!\d)|\d{4,})|(?<![\d.,])\d{1,3}(?:,\d{3})*,\d{4,}")
_MAG = {"k": 1e3, "m": 1e6, "mm": 1e6, "bn": 1e9, "thousand": 1e3, "million": 1e6, "billion": 1e9}
# Window lengths and the like that the app's own sentences use ("the last 90 days", "12 months").
_PLAIN_OK = {45, 52, 60, 90, 100, 120, 180, 365, 366}

_UP = re.compile(r"\b(up|rose|risen|rising|gain(ed|s|ing)?|increas(e|ed|es|ing)|higher|grew|grown|growing|climb(ed|ing)?|"
                 r"jump(ed)?|more|above|ahead|surplus|over ?budget|over on|leaving)\b", re.I)
_DOWN = re.compile(r"\b(down|fell|fallen|falling|loss(es)?|lost|losing|decreas(e|ed|es|ing)|lower|dropp?(ed|ing)?|shrank|"
                   r"shrunk|less|below|behind|short|deficit|under ?budget|under on|fewer)\b", re.I)
_NEGATION = re.compile(r"\b(no|not|never|none|nothing|without|can't|cannot|don't|doesn't|didn't|isn't|aren't|wasn't|"
                       r"haven't|hasn't|won't)\b|n't\b", re.I)
_NEAR_UP = re.compile(r"\b(up|rose|risen|gain(ed|s)?|increased?|grew|grown|climbed|jumped|higher)\b[^.;\d]{0,24}$", re.I)
_NEAR_DOWN = re.compile(r"\b(down|fell|fallen|loss|lost|decreased?|dropped|shrank|lower)\b[^.;\d]{0,24}$", re.I)


@dataclass(frozen=True)
class Figure:
    value: float          # magnitude, with any K/M applied
    step: float           # the precision it was written at (0.01, 1, 1000 for "47K", …)
    money: bool
    percent: bool
    plain: bool           # a bare whole number: no $, %, decimals, commas or suffix
    start: int


def figures(text: str) -> list[Figure]:
    """Every number written in ``text``, with how it was written."""
    text = _NOT_FIGURES.sub(lambda m: " " * len(m.group(0)), text or "")
    out: list[Figure] = []
    for m in _TOKEN.finditer(text):
        raw = m.group("num")
        try:
            value = float(raw.replace(",", ""))
        except ValueError:
            continue
        tail = (m.group("tail") or "").strip().lower()
        mag = _MAG.get((m.group("mag") or "").lower()) or _MAG.get(tail.rstrip("s")) or 1.0
        decimals = len(raw.split(".")[1]) if "." in raw else 0
        percent = tail in ("%", "percent")
        money = bool(m.group("cur")) or tail.startswith(("dollar", "buck")) or mag > 1
        out.append(Figure(
            value=round(value * mag, 2), step=mag * 10 ** -decimals, money=money, percent=percent,
            plain=not (money or percent or decimals or "," in raw), start=m.start("num")))
    return out


def _numbers(values: Iterable) -> list[float]:
    out: list[float] = []
    for v in values or ():
        if isinstance(v, bool):
            continue
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            pass
    return out


def _matches(fig: Figure, allowed: list[float]) -> list[float]:
    """The allowed values this figure could be a faithful writing of."""
    tol = max(fig.step / 2, 0.005) + 1e-9
    hits = [a for a in allowed if abs(abs(a) - fig.value) <= tol]
    if not hits and fig.percent:          # a rate stored as a fraction (0.23) and written as 23%
        hits = [a for a in allowed if abs(abs(a) * 100 - fig.value) <= tol]
    return hits


def check(text: str, allowed: Iterable, *, source: Optional[str] = None) -> tuple[bool, Optional[str]]:
    """(ok, reason). ``reason`` names the first thing that failed, for logs and tests."""
    pool = _numbers(allowed)
    quoted = set(getattr(allowed, "quoted", ()))
    if source is not None:
        pool += [f.value for f in figures(source)]
    garbled = _GARBLED.search(text or "")
    if garbled:
        return False, f"garbled {garbled.group(0)}"
    for fig in figures(text):
        hits = _matches(fig, pool)
        if hits:
            # "down $500" for a change Python computed as +500 (and nowhere as −500) is an invention
            # even though the digits match.
            before = text[max(0, fig.start - 40):fig.start]
            # ("fell to $3,190" states a level, not a change, so "… to $X" is left alone.)
            if source is None and not re.search(r"\bto\s*\$?\s*$", before) \
                    and ((all(h > 0 for h in hits) and _NEAR_DOWN.search(before))
                         or (all(h < 0 for h in hits) and _NEAR_UP.search(before))):
                return False, f"direction of {fig.value:g}"
            continue
        if fig.plain and (fig.value <= 31 or fig.value in _PLAIN_OK or 1900 <= fig.value <= 2100):
            continue                      # a day of the month, a small count, a window length, a year
        if fig.plain and fig.value in quoted:
            continue                      # part of a name or note in the bundle ("State 457", "...1234")
        return False, f"{fig.value:g}"
    if source is not None:
        said = figures(text)
        for want in figures(source):
            if (want.money or want.percent) and want.value and not any(abs(s.value - want.value) <= max(s.step / 2, 0.005) + 1e-9 for s in said):
                return False, f"dropped {want.value:g}"
        for pattern, name in ((_UP, "up"), (_DOWN, "down")):
            if pattern.search(_neutral(text)) and not pattern.search(_neutral(source)):
                return False, f"added direction: {name}"
        if bool(_NEGATION.search(text)) != bool(_NEGATION.search(source)):
            return False, "changed a yes/no"
    return True, None


def _neutral(text: str) -> str:
    """Drop the uses of over/more/less that say nothing about direction."""
    return re.sub(r"\b(over|under) (the|a|an|this|last|past|next|\d)|\bmore or less\b|\bno more\b|\bonce more\b|"
                  r"\bleaving out\b|\bshort (answer|version|summary|read)\b", " ", text or "", flags=re.I)


class Allowed(list):
    """A bundle's numbers, plus ``quoted``: bare whole numbers that appear inside its text (an
    account called "State 457", a card ending 1234). The model may repeat those as written, but never
    as an amount or a percentage."""
    quoted: frozenset = frozenset()


def all_numbers(obj) -> list:
    """Every number anywhere inside a JSON-like bundle."""
    out = Allowed(_walk_numbers(obj))
    out.quoted = frozenset(f.value for s in _walk_strings(obj) for f in figures(s) if f.plain)
    return out


def _walk_numbers(obj) -> list:
    out: list = []
    if isinstance(obj, dict):
        for v in obj.values():
            out += _walk_numbers(v)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            out += _walk_numbers(v)
    elif isinstance(obj, (int, float)) and not isinstance(obj, bool):
        out.append(obj)
    return out


def _walk_strings(obj) -> list:
    if isinstance(obj, str):
        return [obj]
    if isinstance(obj, dict):
        return [s for v in obj.values() for s in _walk_strings(v)]
    if isinstance(obj, (list, tuple)):
        return [s for v in obj for s in _walk_strings(v)]
    return []
