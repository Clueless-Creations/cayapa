import os
import signal
import subprocess
import tempfile
import threading
import time


class ProcessFailure(Exception):
    def __init__(self, reason, output_bytes=0):
        self.output_bytes = output_bytes
        super().__init__(reason)


def stop_process(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=1)
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def bounded_run(command, *, input=b"", cwd=None, env=None, timeout=15, max_output=1048577):
    deadline = time.monotonic() + timeout
    with tempfile.TemporaryFile() as incoming:
        incoming.write(input)
        incoming.seek(0)
        process = subprocess.Popen(command, stdin=incoming, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   cwd=cwd, env=env, bufsize=0, start_new_session=True)
        raw = bytearray()
        finished = threading.Event()
        failed = threading.Event()

        def consume():
            try:
                while len(raw) <= max_output:
                    block = process.stdout.read(min(65536, max_output + 1 - len(raw)))
                    if not block:
                        break
                    raw.extend(block)
            except (OSError, ValueError):
                failed.set()
            finally:
                finished.set()

        reader = threading.Thread(target=consume, daemon=True)
        reader.start()
        try:
            if not finished.wait(max(0, deadline - time.monotonic())):
                raise ProcessFailure("timeout", len(raw))
            if failed.is_set():
                raise ProcessFailure("output", len(raw))
            if len(raw) > max_output:
                raise ProcessFailure("too_large", len(raw))
            try:
                code = process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise ProcessFailure("timeout", len(raw)) from None
            return subprocess.CompletedProcess(command, code, bytes(raw))
        finally:
            try:
                stop_process(process)
            except subprocess.SubprocessError:
                raise ProcessFailure("cleanup", len(raw)) from None
            finally:
                process.stdout.close()
                reader.join(timeout=1)
