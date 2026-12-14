"""Give stalled preview writes a deadline independent of the media duration."""

from __future__ import annotations

import logging
import socket
import struct
import sys
from contextlib import suppress

import anyio
from anyio.lowlevel import checkpoint
from starlette.responses import StreamingResponse
from starlette.types import Message, Receive, Scope, Send

_SEND_TIMEOUT = 15.0
_UVICORN_HTTP = {"uvicorn.protocols.http.h11_impl", "uvicorn.protocols.http.httptools_impl"}


class _WriteStalled(RuntimeError):
    pass


def _current_cycle(scope: Scope, receive: Receive):
    """Recognize just the current Uvicorn HTTP/1 request, including under FastAPI."""
    cycle = getattr(receive, "__self__", None)
    if type(cycle).__module__ not in _UVICORN_HTTP or getattr(cycle, "scope", None) is not scope:
        return None
    protocol = getattr(getattr(cycle, "on_response", None), "__self__", None)
    transport = getattr(cycle, "transport", None)
    # ASGI has no abort operation. Only touch the exact, unfinished HTTP/1
    # cycle that is still blocked on its own transport, never a reused socket.
    if (transport is None or getattr(protocol, "cycle", None) is not cycle
            or getattr(protocol, "transport", None) is not transport
            or getattr(cycle, "response_complete", True) or getattr(cycle, "disconnected", True)
            or not callable(getattr(getattr(cycle, "flow", None), "drain", None))
            or transport.is_closing()):
        return None
    return cycle


async def _drain(cycle, *, final: bool) -> None:
    """Extend the write deadline for a slow peer that continues to drain bytes."""
    transport = cycle.transport
    pending = transport.get_write_buffer_size()
    last_progress = anyio.current_time()
    while pending and not transport.is_closing():
        if cycle.flow.write_paused:
            with anyio.move_on_after(_SEND_TIMEOUT):
                await cycle.flow.drain()
        elif final:
            # Below the high-water mark there is no drain notification. Only
            # wait for this tail before yielding the connection to keep-alive.
            await anyio.sleep(0.02)
        else:
            return
        current = transport.get_write_buffer_size()
        if current < pending:
            last_progress = anyio.current_time()
        elif anyio.current_time() - last_progress >= _SEND_TIMEOUT:
            raise _WriteStalled("Media preview write timed out")
        pending = current


def _abort_stalled_write(scope: Scope, receive: Receive) -> bool:
    """Uvicorn's graceful close can otherwise wait forever on a full TCP buffer."""
    cycle = _current_cycle(scope, receive)
    if cycle is None or not cycle.transport.get_write_buffer_size():
        return False
    transport = cycle.transport
    if sys.platform == "linux":
        # Drop kernel-queued bytes too when the proxy advertises a zero window.
        sock = transport.get_extra_info("socket")
        if sock is not None:
            with suppress(OSError):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    transport.abort()
    return True


class VideoResponse(StreamingResponse):
    """Retain Starlette's disconnect listener and bound each downstream send."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        cycle = _current_cycle(scope, receive)

        async def bounded_send(message: Message) -> None:
            final = message["type"] == "http.response.body" and not message.get("more_body", False)
            if cycle is not None and (final or cycle.flow.write_paused):
                await _drain(cycle, final=final)
            with anyio.move_on_after(_SEND_TIMEOUT) as deadline:
                await send(message)
            if deadline.cancelled_caught:
                raise _WriteStalled("Media preview write timed out")

        try:
            await super().__call__(scope, receive, bounded_send)
        except _WriteStalled:
            if not _abort_stalled_write(scope, receive):
                # Let an unknown server handle the incomplete response. Never
                # send a successful end-of-body for missing bytes.
                raise
            logging.getLogger(__name__).warning("Closed stalled media preview after %.1fs", _SEND_TIMEOUT)
            await checkpoint()  # Let Uvicorn process connection_lost before returning.
