"""Build a signed, byte-locked Ubuntu rootfs for the Kiota image."""
import hashlib
import io
import json
import mmap
import multiprocessing
import os
from pathlib import Path, PurePosixPath
import re
import resource
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from http.client import HTTPConnection, HTTPMessage
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def verify_bytes(data, algorithm, expected, size=None):
    if algorithm not in ("sha256", "sha384"):
        raise ValueError("Unsupported digest algorithm")
    if size is not None and len(data) != size:
        raise ValueError("Locked input length changed")
    if hashlib.new(algorithm, data).hexdigest() != expected:
        raise ValueError("Locked input digest changed")
    return data


def snapshot_url(value):
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", value):
        raise ValueError("A fixed UTC snapshot is required")
    return "https://snapshot.ubuntu.com/ubuntu/" + value + "/"


def adapt_wrapper(text):
    changes = {
        'dir="$CHISEL_CACHE_DIR/chisel/sha256"': 'dir="$CHISEL_CACHE_DIR/chisel"',
        'for f in "$dir"/*; do': 'for f in "$dir"/sha*/*; do',
        'sed "/Package:\\s*$pkg/,/^\\s*$/d" -i "$CHISEL_DPKG_STATUS_FILE"':
        'sed "/^Package:[[:space:]]*$pkg$/,/^[[:space:]]*$/d" -i "$CHISEL_DPKG_STATUS_FILE"',
    }
    for old, new in changes.items():
        if text.count(old) != 1:
            raise ValueError("Upstream wrapper differs from reviewed source")
        text = text.replace(old, new)
    return text


class RuntimeInputTests(unittest.TestCase):
    def test_mutated_input_is_rejected(self):
        expected = hashlib.sha256(b"reviewed").hexdigest()
        self.assertEqual(verify_bytes(b"reviewed", "sha256", expected, 8), b"reviewed")
        with self.assertRaises(ValueError):
            verify_bytes(b"modified", "sha256", expected, 8)
        with self.assertRaises(ValueError):
            verify_bytes(b"reviewed", "sha256", expected, 9)

    def test_snapshot_must_be_fixed(self):
        self.assertEqual(snapshot_url("20261116T000000Z"),
                         "https://snapshot.ubuntu.com/ubuntu/20261116T000000Z/")
        for value in ("latest", "../archive", "20261116", "20261116T000000Z?now"):
            with self.assertRaises(ValueError):
                snapshot_url(value)

    def test_exact_package_replacement(self):
        expression = '/^Package:[[:space:]]*$pkg$/,/^[[:space:]]*$/d'.replace("$pkg", "tzdata")
        fixture = "Package: tzdata-legacy\nVersion: 1\n\nPackage: tzdata\nVersion: 1\n\n"
        result = subprocess.run(["sed", expression], input=fixture, text=True,
                                capture_output=True, check=True).stdout
        self.assertEqual(result, "Package: tzdata-legacy\nVersion: 1\n\n")


def tool_bytes(item):
    with urllib.request.urlopen(item["url"], timeout=120) as response:
        data = response.read()
    return verify_bytes(data, item["algorithm"], item["digest"])


def prepare_tools(lock, work, proof):
    chisel = tool_bytes(lock["tools"]["chisel"])
    with tarfile.open(fileobj=io.BytesIO(chisel), mode="r:gz") as archive:
        member = archive.getmember("chisel")
        if not member.isfile():
            raise ValueError("Chisel archive contains no regular executable")
        (work / "chisel").write_bytes(archive.extractfile(member).read())
    (work / "chisel").chmod(0o755)
    slices = tool_bytes(lock["tools"]["slices"])
    extracted = work / "slice-archive"
    extracted.mkdir()
    with tarfile.open(fileobj=io.BytesIO(slices), mode="r:gz") as archive:
        archive.extractall(extracted, filter="data")
    roots = list(extracted.iterdir())
    if len(roots) != 1 or not (roots[0] / "chisel.yaml").is_file():
        raise ValueError("Slice archive root is ambiguous")
    wrapper = adapt_wrapper(tool_bytes(lock["tools"]["wrapper"]).decode("utf-8"))
    (work / "chisel-wrapper").write_text(wrapper)
    (work / "chisel-wrapper").chmod(0o755)
    (proof / "effective-chisel-wrapper").write_text(wrapper)
    shutil.copy(roots[0] / "chisel.yaml", proof / "effective-chisel.yaml")
    (proof / "slices.tar.gz").write_bytes(slices)
    return roots[0]


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate lock key")
    return result


def validate_inputs(inputs):
    if not isinstance(inputs, dict) or len(inputs) != 20:
        raise ValueError("Expected twenty locked inputs")
    total = 0
    for path, item in inputs.items():
        if (not re.fullmatch(r"(?:dists|pool)(?:/[A-Za-z0-9_+~-][A-Za-z0-9_.+~-]*)+", path)
                or not isinstance(item, list) or len(item) != 2
                or type(item[0]) is not int or item[0] <= 0
                or not re.fullmatch("[a-f0-9]{64}", item[1])):
            raise ValueError("Invalid snapshot input")
        total += item[0]
    if total > 47_630_808:
        raise ValueError("Snapshot too large")


class LockedRedirect(urllib.request.HTTPRedirectHandler):
    # urllib normally resolves traversal before redirect_request and consumes
    # arbitrary redirect bodies. Refuse redirects for these exact object URLs.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch_once(url, item, timeout, delay, open_url):
    size, digest = item
    try:
        response = open_url(url, timeout=timeout)
    except urllib.error.HTTPError as error:
        with error:
            retry = error.headers.get_all("Retry-After", [])
            if (error.code in (408, 500, 502, 503, 504) and
                    (not retry or (len(retry) == 1 and retry[0] in ("0", "1", str(delay))))):
                return str(error.code)
            raise
    except (urllib.error.URLError, OSError) as error:
        cause = getattr(error, "reason", error)
        if (type(cause) in (TimeoutError, ConnectionResetError) or
                isinstance(cause, socket.gaierror) and cause.errno == socket.EAI_AGAIN):
            return type(cause).__name__
        raise
    # Once headers arrive, partial reads and all other errors are fatal.
    with response:
        lengths = response.headers.get_all("Content-Length", [])
        if (response.status != 200 or response.geturl() != url or
                (lengths and lengths != [str(size)])):
            raise ValueError("Invalid snapshot response")
        return verify_bytes(response.read(size + 1), "sha256", digest, size)


def isolated_fetch(url, item, timeout, delay, open_url):
    # Linux builder, before any threads start. A socket timeout alone cannot
    # interrupt getaddrinfo or a slow trickle. Only a verified body crosses
    # via anonymous shared memory, never the pipe used for small statuses.
    ctx = multiprocessing.get_context("fork")
    reader, writer = ctx.Pipe(duplex=False)
    deadline = time.monotonic() + timeout
    with reader, writer, mmap.mmap(-1, item[0]) as buffer:
        def worker():
            try:
                # Leave the worker time to report an eligible pre-header
                # socket timeout before the parent's absolute cutoff.
                result = fetch_once(url, item, max(0.001, timeout - 1), delay, open_url)
                if isinstance(result, bytes):
                    buffer[:] = result
                    writer.send(("verified", "200"))
                else:
                    writer.send(("retry", result))
            except urllib.error.HTTPError as error:
                writer.send(("fatal", str(error.code)))
            except Exception as error:
                writer.send(("fatal", type(error).__name__))

        process = ctx.Process(target=worker)
        process.start()
        writer.close()
        try:
            process.join(max(0, deadline - time.monotonic()))
            if process.exitcode is None or time.monotonic() >= deadline:
                return "fatal", "Watchdog", None
            if process.exitcode != 0:
                return "fatal", "WorkerFailure", None
            outcome, reason = reader.recv()
            return outcome, reason, buffer[:] if outcome == "verified" else None
        finally:
            if process.is_alive():
                process.kill()
            process.join()
            process.close()


def prefetch(lock, fetch=isolated_fetch, clock=time.monotonic, sleep=time.sleep):
    start = clock()
    snapshot = snapshot_url(lock["snapshot"])
    inputs = lock["snapshotInputs"]
    validate_inputs(inputs)
    opener = urllib.request.build_opener(LockedRedirect())
    verified = {}
    for path, item in inputs.items():
        for attempt in (1, 2, 3):
            remaining = start + 600 - clock()
            if remaining <= 0:
                raise TimeoutError("Snapshot deadline expired")
            outcome, reason, body = fetch(snapshot + path, item, min(120, remaining), attempt, opener.open)
            elapsed = clock() - start
            print(f"{path} attempt={attempt} {reason} elapsed={elapsed:.3f} {outcome}", flush=True)
            if outcome == "verified":
                verified[path] = verify_bytes(body, "sha256", item[1], item[0])
                break
            if outcome != "retry" or attempt == 3 or elapsed + attempt >= 600:
                raise ValueError("Snapshot fetch failed")
            sleep(attempt)
    elapsed = clock() - start
    if elapsed >= 600:
        raise TimeoutError("Snapshot deadline expired")
    # Linux reports KiB. Workers are serial. Summing these high-water marks
    # conservatively double counts shared pages and includes earlier tools.
    parent = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    child = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(f"Verified snapshot elapsed={elapsed:.3f} peak_rss_upper_kib={parent + child}", flush=True)
    return verified


def cut_rootfs(lock, work, proof, release, root=Path("/rootfs")):
    verified = prefetch(lock)
    records = {}
    controls = {}
    errors = []
    mutex = threading.Lock()

    class SnapshotServer(ThreadingHTTPServer):
        daemon_threads = False

        def handle_error(self, request, client_address):
            errors.append("Handler failure")

    class SnapshotHandler(BaseHTTPRequestHandler):
        timeout = 120

        def log_message(self, format, *args):
            pass

        def send_error(self, code, *args, **kwargs):
            errors.append(code)
            super().send_error(code, *args, **kwargs)

        def do_GET(self):
            try:
                parsed = urllib.parse.urlsplit(self.path)
                if (parsed.scheme != "http" or parsed.hostname != "archive.ubuntu.com" or
                        not parsed.path.startswith("/ubuntu/") or ".." in parsed.path or
                        parsed.query or parsed.fragment):
                    raise ValueError("Request outside the Ubuntu archive")
                relative = parsed.path.removeprefix("/ubuntu/")
                if (relative not in lock["snapshotInputs"] or
                        self.path != "http://archive.ubuntu.com/ubuntu/" + relative):
                    raise ValueError("Unexpected snapshot path")
                size, digest = lock["snapshotInputs"][relative]
                data = verify_bytes(verified[relative], "sha256", digest, size)
                with mutex:
                    if relative in records:
                        raise ValueError("Duplicate request")
                    records[relative] = [size, digest]
                    if relative.endswith("/InRelease"):
                        (proof / relative.replace("/", "_")).write_bytes(data)
                    if relative.endswith(".deb"):
                        control = subprocess.run(["dpkg-deb", "-f", "-"], input=data,
                                                 check=True, capture_output=True).stdout.decode()
                        controls[relative] = control
                        (proof / ("package-" + PurePosixPath(relative).name + ".control")).write_text(control)
                self.send_response(200)
                self.send_header("Content-Length", str(size))
                self.end_headers()
                self.wfile.write(data)
            except Exception:
                self.send_error(502, "Locked archive input refused")

    (root / "var/lib/dpkg").mkdir(parents=True)
    slices = """base-files_base base-files_chisel base-files_release-info ca-certificates_data
libc6_libs libgcc-s1_libs libicu74_libs libssl3t64_libs libstdc++6_libs
tzdata-legacy_zoneinfo tzdata_zoneinfo""".split()
    server = SnapshotServer(("127.0.0.1", 0), SnapshotHandler)
    proxy = "http://127.0.0.1:" + str(server.server_port)
    environment = {**os.environ, "CHISEL_BIN": str(work / "chisel"),
                   "HTTP_PROXY": proxy, "http_proxy": proxy, "NO_PROXY": "", "no_proxy": ""}
    serving = threading.Thread(target=server.serve_forever)
    serving.start()
    try:
        subprocess.run([str(work / "chisel-wrapper"), "--generate-dpkg-status",
                        str(root / "var/lib/dpkg/status"), "--", "--release", str(release),
                        "--root", str(root), *slices], check=True, env=environment)
    finally:
        server.shutdown()
        serving.join()
        server.server_close()  # Join every non-daemon handler before checking evidence.
    if errors or records != lock["snapshotInputs"]:
        raise ValueError("Snapshot fetch set differs from lock: " + repr(errors))
    installed = parse_controls((root / "var/lib/dpkg/status").read_text())
    downloaded = []
    for relative, text in controls.items():
        fields = parse_controls(text)
        if len(fields) != 1:
            raise ValueError("Ambiguous deb control")
        fields[0]["path"] = relative
        fields[0]["bytes"], fields[0]["sha256"] = records[relative]
        downloaded.extend(fields)
    downloaded.sort(key=lambda entry: entry["package"])
    if downloaded != lock["packages"]:
        raise ValueError("Downloaded package identities differ from lock")
    expected = [{k: p[k] for k in ("package", "version", "architecture", "source")}
                for p in lock["packages"]]
    if sorted(installed, key=lambda entry: entry["package"]) != expected:
        raise ValueError("Installed dpkg identities differ from authenticated packages")
    (proof / "snapshot-inputs.json").write_text(json.dumps(records, sort_keys=True, indent=2) + "\n")
    (proof / "package-lock.json").write_text(json.dumps(downloaded, indent=2) + "\n")
    (root / "usr/bin").mkdir(parents=True, exist_ok=True)
    (root / "usr/bin/dotnet").symlink_to("/usr/share/dotnet/dotnet")


def parse_controls(text):
    controls = []
    for stanza in text.strip().split("\n\n"):
        fields = {}
        for line in stanza.splitlines():
            if ":" in line and not line.startswith(" "):
                key, value = line.split(":", 1)
                fields[key] = value.strip()
        if "Package" in fields:
            controls.append({"package": fields["Package"], "version": fields["Version"],
                             "architecture": fields["Architecture"],
                             "source": fields.get("Source", fields["Package"])})
    return controls


def main(path):
    raw = Path(path).read_bytes()
    lock = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_keys)
    verify_bytes(raw, "sha256", "f3d989ce6daec46c29f1f274bebc0b6348d61f508ac5bbc66de22d39889a5aad")
    if lock["schemaVersion"] != 1:
        raise ValueError("Unsupported runtime lock")
    snapshot_url(lock["snapshot"])
    proof = Path("/proof")
    proof.mkdir()
    shutil.copy(path, proof / "runtime-inputs.json")
    shutil.copy(__file__, proof / "build-kiota-runtime.py")
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary)
        ca = Path("/run/secrets/nuget_ca")
        if ca.exists():
            default_ca = Path(ssl.get_default_verify_paths().cafile)
            combined = work / "ca.pem"
            combined.write_bytes(default_ca.read_bytes() + b"\n" + ca.read_bytes())
            os.environ["SSL_CERT_FILE"] = str(combined)
        release = prepare_tools(lock, work, proof)
        cut_rootfs(lock, work, proof, release)


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.item = [2, hashlib.sha256(b"ok").hexdigest()]
        self.inputs = {f"pool/{i}": self.item for i in range(20)}
        self.lock = {"snapshot": "20261217T180000Z", "snapshotInputs": self.inputs, "packages": []}
        self.url = snapshot_url(self.lock["snapshot"]) + "pool/0"

    def response(self, body=b"ok"):
        stream = io.BytesIO(body)
        stream.status = 200
        stream.geturl = lambda: self.url
        stream.headers = HTTPMessage()
        return stream

    def test_recovery_and_no_reuse(self):
        success = ("verified", "200", b"ok")
        fetch = Mock(side_effect=[("retry", "502", None)] * 2 + [success] * 40)
        waits = []
        for _ in range(2):
            self.assertEqual(len(prefetch(self.lock, fetch, lambda: 0, waits.append)), 20)
        self.assertEqual(fetch.call_count, 42)
        self.assertEqual(waits, [1, 2])

    def test_exhaustion_and_deadline(self):
        fetch = Mock(return_value=("retry", "500", None))
        waits = []
        with self.assertRaises(ValueError):
            prefetch(self.lock, fetch, lambda: 0, waits.append)
        self.assertEqual(fetch.call_count, 3)
        self.assertEqual(waits, [1, 2])
        fetch.reset_mock()
        with self.assertRaises(ValueError):
            prefetch(self.lock, fetch, iter([0, 599.5, 599.6]).__next__, waits.append)
        self.assertEqual(fetch.call_args.args[2], 0.5)
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(waits, [1, 2])
        for reason in ("SSLError", "ValueError", "Watchdog"):
            fatal = Mock(return_value=("fatal", reason, None))
            with self.assertRaises(ValueError):
                prefetch(self.lock, fatal)
            self.assertEqual(fatal.call_count, 1)

    def test_input_shape(self):
        with self.assertRaises(ValueError):
            json.loads('{"x":1,"x":2}', object_pairs_hook=unique_keys)
        for bad in ("pool/../x", "pool/a%2fb", "pool//a", "https://x", "pool/x?", "pool/x#"):
            inputs = dict(self.inputs)
            inputs[bad] = inputs.pop("pool/0")
            with self.assertRaises(ValueError):
                validate_inputs(inputs)
        for item in ([0, self.item[1]], [1, "short"], [47_630_809, self.item[1]]):
            with self.assertRaises(ValueError):
                validate_inputs({**self.inputs, "pool/0": item})

    def test_transport_classification(self):
        for error in (TimeoutError(), ConnectionResetError(),
                      urllib.error.URLError(socket.gaierror(socket.EAI_AGAIN, "temporary"))):
            self.assertIsInstance(fetch_once(self.url, self.item, 1, 1, Mock(side_effect=error)), str)
        with self.assertRaises(ssl.SSLError):
            fetch_once(self.url, self.item, 1, 1, Mock(side_effect=ssl.SSLError()))
        for status in (408, 500, 502, 503, 504, 401, 403, 404, 429, 302):
            headers = HTTPMessage()
            error = urllib.error.HTTPError(self.url, status, "", headers, io.BytesIO())
            if status in (408, 500, 502, 503, 504):
                self.assertEqual(fetch_once(self.url, self.item, 1, 1, Mock(side_effect=error)), str(status))
                headers["Retry-After"] = "3"
                error = urllib.error.HTTPError(self.url, status, "", headers, io.BytesIO())
            with self.assertRaises(urllib.error.HTTPError):
                fetch_once(self.url, self.item, 1, 1, Mock(side_effect=error))

    def test_integrity_and_destinations(self):
        def read(response):
            return fetch_once(self.url, self.item, 1, 1, Mock(return_value=response))
        self.assertEqual(read(self.response()), b"ok")
        for body in (b"x", b"xx", b"ok!"):
            with self.assertRaises(ValueError):
                read(self.response(body))
        response = self.response()
        response.headers["Content-Length"] = "3"
        with self.assertRaises(ValueError):
            read(response)
        for destination in ("https://example.invalid/x", self.url + "/../x", self.url + "?"):
            self.assertIsNone(LockedRedirect().redirect_request(None, None, 302, "", {}, destination))
            response = self.response()
            response.geturl = lambda: destination
            with self.assertRaises(ValueError):
                read(response)

    def test_worker_and_watchdog(self):
        for code, outcome in ((403, "fatal"), (503, "retry")):
            error = urllib.error.HTTPError(self.url, code, "", HTTPMessage(), io.BytesIO())
            self.assertEqual(isolated_fetch(self.url, self.item, 5, 1, Mock(side_effect=error)),
                             (outcome, str(code), None))
        self.assertEqual(isolated_fetch(self.url, self.item, 5, 1, Mock(side_effect=TimeoutError())),
                         ("retry", "TimeoutError", None))
        self.assertEqual(isolated_fetch(self.url, self.item, 5, 1, Mock(return_value=self.response())),
                         ("verified", "200", b"ok"))
        stalled = self.response()
        stalled.read = lambda count: time.sleep(20)
        for opener in (lambda *a, **kw: time.sleep(20), Mock(return_value=stalled)):
            start = time.monotonic()
            self.assertEqual(isolated_fetch(self.url, self.item, 0.1, 1, opener),
                             ("fatal", "Watchdog", None))
            self.assertLess(time.monotonic() - start, 5)
            self.assertFalse(multiprocessing.active_children())

    def test_prefetch_failure_blocks_chisel(self):
        with patch(__name__ + ".prefetch", side_effect=ValueError), patch.object(subprocess, "run") as run:
            with self.assertRaises(ValueError):
                cut_rootfs(self.lock, None, None, None)
            run.assert_not_called()

    def test_served_requests_are_independent(self):
        for mode in ("complete", "missing", "extra", "duplicate", "corrupt"):
            data = dict.fromkeys(self.inputs, b"ok")
            requests = list(data)
            if mode == "missing":
                requests.pop()
            elif mode == "extra":
                requests.append("pool/unexpected")
            elif mode == "duplicate":
                requests.append("pool/0")
            elif mode == "corrupt":
                data["pool/0"] = b"xx"

            def chisel(args, check, env):
                Path(args[2]).write_text("")
                for path in requests:
                    connection = HTTPConnection(urllib.parse.urlsplit(env["HTTP_PROXY"]).netloc, timeout=5)
                    try:
                        connection.request("GET", "http://archive.ubuntu.com/ubuntu/" + path)
                        with connection.getresponse() as response:
                            if response.status == 200:
                                self.assertEqual(response.read(), b"ok")
                    finally:
                        connection.close()

            with (tempfile.TemporaryDirectory() as temp,
                  patch(__name__ + ".prefetch", return_value=data),
                  patch.object(urllib.request.OpenerDirector, "open") as remote,
                  patch.object(subprocess, "run", side_effect=chisel)):
                work = Path(temp)
                args = (self.lock, work, work, work, work)
                if mode == "complete":
                    cut_rootfs(*args)
                else:
                    with self.assertRaisesRegex(ValueError, "fetch set"):
                        cut_rootfs(*args)
                remote.assert_not_called()


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]], verbosity=2)
    elif len(sys.argv) == 2:
        main(sys.argv[1])
    else:
        raise SystemExit("Usage: build-kiota-runtime.py --self-test | lock.json")
