import sys

if __name__ == "__main__" and sys.path and sys.path[0] == __file__.rsplit("/", 1)[0]:
    sys.path.pop(0)

import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
PACKAGE = Path(__file__).resolve().parent
PROCESS_SPEC = importlib.util.spec_from_file_location("local_process_review", PACKAGE / "_process.py")
processes = importlib.util.module_from_spec(PROCESS_SPEC)
PROCESS_SPEC.loader.exec_module(processes)
PROOF_SPEC = importlib.util.spec_from_file_location("direct_host_proof", ROOT / "scripts/verify-direct-host.py")
proof = importlib.util.module_from_spec(PROOF_SPEC)
PROOF_SPEC.loader.exec_module(proof)


def running(pid):
    try:
        state = Path(f"/proc/{pid}/stat")
        if state.exists() and state.read_text().rsplit(")", 1)[1].split()[0] == "Z":
            return False
        os.kill(pid, 0)
        return True
    except (ProcessLookupError, FileNotFoundError):
        return False


CHILD = """import json,os,pathlib,signal,subprocess,sys,time
signal.signal(signal.SIGTERM,signal.SIG_IGN)
child=subprocess.Popen([sys.executable,'-c','import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(20)'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
pathlib.Path(sys.argv[1]).write_text(json.dumps([os.getpid(),child.pid]))
if sys.argv[2]=='success':
    print('{}',flush=True)
    sys.exit(0)
if sys.argv[2]=='overflow':
    os.write(1,b'x'*65536)
time.sleep(20)
"""


class BoundedHostProcessTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="cayapa-process-contract-")
        self.root = Path(self.temporary.name)
        self.markers = []

    def tearDown(self):
        for marker in self.markers:
            if marker.exists():
                for pid in json.loads(marker.read_text()):
                    if running(pid):
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
        self.temporary.cleanup()

    def marker(self):
        value = self.root / ("process-" + str(len(self.markers)) + ".json")
        self.markers.append(value)
        return value

    def stopped(self, marker):
        self.assertTrue(marker.exists())
        identities = json.loads(marker.read_text())
        deadline = time.monotonic() + 2
        while any(running(pid) for pid in identities) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(any(running(pid) for pid in identities), "The completed command left a running descendant")

    def call(self, helper, command, timeout=0.5, max_output=1024):
        if helper == "host":
            return processes.bounded_run(command, timeout=timeout, max_output=max_output)
        return proof.capture(command, self.root, os.environ.copy(), timeout=timeout, max_output=max_output)

    def test_adr0030_success_reaps_native_and_fixture_descendants(self):
        for helper in ("host", "proof"):
            with self.subTest(helper=helper):
                marker = self.marker()
                result = self.call(helper, [sys.executable, "-c", CHILD, str(marker), "success"])
                self.assertEqual((result.returncode, result.stdout), (0, b"{}\n"))
                self.stopped(marker)

    def test_adr0030_timeout_kills_sigterm_resistant_native_and_fixture_subtrees(self):
        for helper in ("host", "proof"):
            with self.subTest(helper=helper):
                marker = self.marker()
                start = time.monotonic()
                with self.assertRaises((processes.ProcessFailure, proof.CaptureFailure)):
                    self.call(helper, [sys.executable, "-c", CHILD, str(marker), "timeout"])
                self.assertLess(time.monotonic() - start, 4)
                self.stopped(marker)

    def test_adr0030_capture_stops_at_limit_plus_sentinel_and_cleans_descendants(self):
        for helper in ("host", "proof"):
            with self.subTest(helper=helper):
                marker = self.marker()
                with self.assertRaises((processes.ProcessFailure, proof.CaptureFailure)) as failure:
                    self.call(helper, [sys.executable, "-c", CHILD, str(marker), "overflow"], timeout=2)
                self.assertEqual(failure.exception.output_bytes, 1025)
                self.stopped(marker)

    def test_adr0030_imported_console_entrypoint_cleans_native_subtree_on_sigterm(self):
        marker = self.marker()
        private = self.root / "adapter"
        private.mkdir()
        adapter = private / "operator.py"
        adapter.write_text("import sys\nsys.path.pop(0)\n" + CHILD.replace("sys.argv[1]", repr(str(marker))).replace("sys.argv[2]", repr("timeout")))
        launcher = "\n".join([
            "import importlib,importlib.util,pathlib,sys",
            "spec=importlib.util.spec_from_file_location('cayapa_direct',sys.argv[1]+'/__init__.py',submodule_search_locations=[sys.argv[1]])",
            "package=importlib.util.module_from_spec(spec)",
            "sys.modules['cayapa_direct']=package",
            "spec.loader.exec_module(package)",
            "host=importlib.import_module('cayapa_direct.host')",
            "host.PACKAGE=pathlib.Path(sys.argv[2])",
            "home=pathlib.Path(sys.argv[2])",
            "host.execute=lambda arguments,value: host.local_operator(home,'request',{})",
            "sys.argv=['cayapa-direct','receive','--home',str(home)]",
            "raise SystemExit(host.main())",
        ])
        with tempfile.TemporaryFile() as incoming:
            incoming.write(b"{}")
            incoming.seek(0)
            parent = subprocess.Popen([sys.executable, "-c", launcher, str(PACKAGE), str(private)], stdin=incoming,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                deadline = time.monotonic() + 3
                while not marker.exists() and parent.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(marker.exists(), "The native process was not reached")
                parent.send_signal(signal.SIGTERM)
                self.assertEqual(parent.wait(timeout=4), 143)
                self.stopped(marker)
            finally:
                processes.stop_process(parent)


if __name__ == "__main__":
    unittest.main()
