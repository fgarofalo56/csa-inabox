"""TCP canary for engine-config-probe.sh C13: one line per connection, on 80 and 443.

It records the connection itself, not a parsed HTTP request, so a TLS attempt on 443 is seen too.
"""

import contextlib
import socket
import threading

RESPONSE = b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"


def serve(port):
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("0.0.0.0", port))
    listener.listen(50)
    while True:
        conn, _ = listener.accept()
        conn.settimeout(5)
        try:
            first = conn.recv(200)
        except OSError:
            first = b""
        line = first.split(b"\r\n", 1)[0][:120]
        print(f"HIT port={port} first={line!r}", flush=True)
        with contextlib.suppress(OSError):
            conn.sendall(RESPONSE)
        conn.close()


threading.Thread(target=serve, args=(443,), daemon=True).start()
print("LISTENING", flush=True)
serve(80)
