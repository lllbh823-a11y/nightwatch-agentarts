"""Shared zero-Docker supervisor for the PowerShell and Bash launchers."""

import os
import signal
import socket
import subprocess
import sys
from contextlib import suppress
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from time import monotonic, sleep

from services import PORTS

ROOT = Path(__file__).resolve().parent
APPS = {port: "services." + service.replace("-", "_") + ":app" for service, port in PORTS.items()}
CONTROLLER_PORT = 8100
APPS[CONTROLLER_PORT] = "arena_controller:app"
SERVICES = {port: service for service, port in PORTS.items()} | {CONTROLLER_PORT: "arena-controller"}
WINDOWS = os.name == "nt"


def start(port):
    executable = sys.executable
    env = {**os.environ, **{service.upper().replace("-", "_") + "_HOST": "127.0.0.1" for service in PORTS}}
    if WINDOWS and sys.prefix != sys.base_prefix and hasattr(sys, "_base_executable"):
        # Launch the interpreter directly so the Popen handle owns the server,
        # while CPython still resolves packages from the repo's virtualenv.
        executable = sys._base_executable
        env["__PYVENV_LAUNCHER__"] = sys.executable
    command = [
        executable, "-B", str(ROOT / "local_arena.py"), "--worker", APPS[port], str(port),
    ]
    try:
        return subprocess.Popen(
            command, cwd=ROOT, env=env,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0,
            start_new_session=not WINDOWS,
        )
    except OSError as error:
        raise RuntimeError(f"Could not launch {SERVICES[port]} on port {port}: {error}") from error


def check_ports():
    for port in APPS:
        with socket.socket() as listener:
            if WINDOWS:
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(("127.0.0.1", port))
            except OSError as error:
                raise RuntimeError(f"{SERVICES[port]} cannot bind 127.0.0.1:{port}: {error}") from error


def check_running(workers):
    for port, worker in workers.items():
        status = worker.poll()
        if status is not None:
            raise RuntimeError(f"{SERVICES[port]} on port {port} exited with code {status}.")


def wait_ready(workers, ports):
    remaining = set(ports)
    deadline = monotonic() + 14.5
    while remaining and monotonic() < deadline:
        check_running(workers)
        for port in list(remaining):
            connection = HTTPConnection("127.0.0.1", port, timeout=0.25)
            try:
                connection.request("GET", "/health")
                if connection.getresponse().status == 200:
                    remaining.remove(port)
            except (OSError, HTTPException):
                continue
            finally:
                connection.close()
        if remaining:
            sleep(0.05)
    if remaining:
        check_running(workers)
        waiting = ", ".join(f"{SERVICES[port]} on port {port}" for port in sorted(remaining))
        raise RuntimeError(f"Arena health checks timed out for {waiting}.")


def stop(workers):
    # Shut down the controller before its downstream workers.
    ordered = list(reversed(workers.values()))
    for worker in ordered:
        if worker.poll() is None:
            try:
                if WINDOWS:
                    worker.send_signal(signal.CTRL_BREAK_EVENT)
                else:
                    os.killpg(worker.pid, signal.SIGTERM)
            except OSError:
                with suppress(OSError):
                    worker.terminate()
    deadline = monotonic() + 4
    for worker in ordered:
        try:
            worker.wait(timeout=max(0, deadline - monotonic()))
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                if WINDOWS:
                    worker.kill()
                else:
                    os.killpg(worker.pid, signal.SIGKILL)
    for worker in ordered:
        worker.wait()


def interrupt(*_):
    raise KeyboardInterrupt


def main():
    workers = {}
    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    if WINDOWS:
        import ctypes

        # A shell can pass its Ctrl+C ignore flag down to subprocesses.
        ctypes.windll.kernel32.SetConsoleCtrlHandler(None, False)
        signal.signal(signal.SIGBREAK, interrupt)
    started = monotonic()
    try:
        check_ports()
        for port in PORTS.values():
            workers[port] = start(port)
        wait_ready(workers, PORTS.values())
        workers[CONTROLLER_PORT] = start(CONTROLLER_PORT)
        wait_ready(workers, (CONTROLLER_PORT,))
        print(f"Arena ready in {monotonic() - started:.2f}s at http://127.0.0.1:8100/api/v1/arena", flush=True)
        while True:
            check_running(workers)
            sleep(0.2)
    except KeyboardInterrupt:
        return 0
    except (OSError, RuntimeError) as error:
        print(f"Arena startup or runtime error: {error}", file=sys.stderr, flush=True)
        return 1
    finally:
        stop(workers)


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--worker":
        import uvicorn

        server = uvicorn.Server(uvicorn.Config(
            sys.argv[2], host="127.0.0.1", port=int(sys.argv[3]), loop="asyncio", http="h11",
            ws="none", access_log=False, timeout_graceful_shutdown=2,
        ))
        if WINDOWS:
            def stop_server(*_):
                server.should_exit = True

            signal.signal(signal.SIGBREAK, stop_server)
        try:
            server.run()
        except KeyboardInterrupt:
            pass
        if not server.started:
            raise SystemExit(1)
    else:
        raise SystemExit(main())
