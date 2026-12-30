"""A stop request must reach live event streams, and must still reach the server's own handler."""
import signal

from app import shutdown_signal


def test_install_sets_the_flag_and_still_calls_the_previous_handler():
    seen = []
    before = signal.getsignal(signal.SIGTERM)
    before_int = signal.getsignal(signal.SIGINT)
    shutdown_signal.stopping.clear()
    try:
        signal.signal(signal.SIGTERM, lambda signum, frame: seen.append(signum))
        assert shutdown_signal.install() is True
        assert not shutdown_signal.stopping.is_set()
        signal.raise_signal(signal.SIGTERM)
        assert shutdown_signal.stopping.is_set()
        assert seen == [signal.SIGTERM]
        wrapped = signal.getsignal(signal.SIGTERM)
        shutdown_signal.install()                      # a second install doesn't wrap twice
        assert signal.getsignal(signal.SIGTERM) is wrapped
    finally:
        signal.signal(signal.SIGTERM, before)
        signal.signal(signal.SIGINT, before_int)
        shutdown_signal.stopping.clear()
