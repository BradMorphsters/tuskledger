"""Lets a long-lived response know the server has been asked to stop.

uvicorn finishes a restart (``--reload``) or a stop only once every open connection has ended.
A live event stream never ends by itself, so one open Agent Trading page held the old process
up for as long as its stream ran, and nothing answered in the meantime: no page, no scheduled
run, no approval. A stream checks ``stopping`` and ends as soon as a stop is asked for.

Ordinary requests are unaffected: uvicorn still waits for them to finish, so an order that is
being placed when the stop arrives completes before the process goes.
"""
from __future__ import annotations

import signal
import threading

stopping = threading.Event()


def install() -> bool:
    """Wrap the current SIGTERM/SIGINT handlers so they also set ``stopping``. Call once the
    server has installed its own handlers (from the app's startup). Returns False when it can't
    (not the main thread); the app then simply behaves as before."""
    ok = False
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            prev = signal.getsignal(sig)
            if getattr(prev, "_tusk_wrapped", False):
                ok = True
                continue

            def handler(signum, frame, _prev=prev):
                stopping.set()
                if callable(_prev):
                    _prev(signum, frame)
                elif _prev == signal.SIG_DFL:
                    signal.signal(signum, signal.SIG_DFL)
                    signal.raise_signal(signum)

            handler._tusk_wrapped = True  # type: ignore[attr-defined]
            signal.signal(sig, handler)
            ok = True
        except (ValueError, OSError):   # not the main thread, or an unsupported signal
            continue
    return ok
