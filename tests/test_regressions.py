"""Offline checks for recording, analysis and service ownership."""

import csv
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import pytest

from laser_platform import acquisition as acq, library, config
from laser_platform.identity import identity_fields
from laser_platform import devices
from laser_platform.instruments import Workspace
from laser_platform.server import DesktopServer
from laser_platform.wlm.bristol import _parse_identity
from laser_platform.ufc.allan import default_m_values, one_second_m_value
from laser_platform.ufc.recording import FrequencyRecorder
from laser_platform.ufc.spectrum import frequency_noise_psd


def counter(folder):
    return library.LmpWriter(
        folder, "ufc", "Reference", "Test", "Mock", "Hz",
        dict(kind="ufc_frequency_f64", record_size=8, dtype="<f8", adev_semantic="adev"),
        dict(sample_rate_hz=1000, optical_frequency_hz=3.52e14,
             divide_adev_by_optical_frequency=False, divide_adev_by_sqrt2=False),
    )


def test_recording_protection(tmp_path, monkeypatch):
    writer = counter(tmp_path)
    name = writer.path.name
    for action, args in [(library.rename_library_item, ["draft"]), (library.delete_library_item, []),
                         (library.export_library_series, ["adev", tmp_path / "out.csv"])]:
        with pytest.raises(RuntimeError):
            action(tmp_path, name, *args)
    writer.close()
    other = counter(tmp_path)
    other.close()
    original = other.path.read_bytes()
    alias = tmp_path / "alias.csv"
    alias.hardlink_to(other.path)
    for path in (other.path, alias):
        with pytest.raises(ValueError):
            library.export_library_series(tmp_path, name, "waveform", path)
    assert other.path.read_bytes() == original
    output = tmp_path / "previous.csv"
    output.write_text("previous")
    monkeypatch.setattr(library, "_export_waveform_csv", Mock(side_effect=OSError("full")))
    with pytest.raises(OSError):
        library.export_library_series(tmp_path, name, "waveform", output)
    assert output.read_text() == "previous"
    library.delete_library_item(tmp_path, name)
    assert not writer.path.exists() and next((tmp_path / ".trash").glob("*.lmp")).is_file()


@pytest.mark.parametrize("count", [47999, 48001, 95999])
def test_exact_adev(tmp_path, count):
    writer = counter(tmp_path)
    writer.append_ufc_frequency(10_000_000 + (-1.) ** np.arange(count))
    writer.close()
    preview = library.analysis(writer.path)
    assert preview["points"][0] == {"x": .001, "y": pytest.approx(2 ** .5)}
    assert preview["adev_1s"] == 0
    assert 1000 not in default_m_values(count) and one_second_m_value(count, 1000) == 1000
    output = tmp_path / "adev.csv"
    library.export_library_series(tmp_path, writer.path.name, "adev", output)
    with output.open() as handle:
        second = next(row for row in csv.DictReader(handle) if float(row["tau_s"]) == 1)
    assert float(second["adev"]) == 0 and int(second["pairs"]) == count // 1000 - 1


def test_invalid_and_spike_survive_preview(tmp_path):
    writer = counter(tmp_path)
    samples = np.zeros(50000)
    samples[[1234, -1]] = [100, np.nan]
    writer.append_ufc_frequency(samples)
    writer.close()
    points = library.waveform(writer.path)["points"]
    json.dumps(points, allow_nan=False)
    assert library.read_metadata(writer.path)["invalid_samples"] == 1
    assert max(p[1] or 0 for p in points) == 100
    assert points[-1][1] is None
    assert np.isnan(np.fromfile(writer.path, dtype="<f8", offset=library.PAYLOAD_OFFSET)[-1])


def test_segment_index_and_scalar_gaps(tmp_path):
    writer = counter(tmp_path)
    writer.append_ufc_frequency(np.zeros(10000))
    writer.metadata["ufc_segment_starts"] = list(range(10000))
    writer.close()
    assert library.read_metadata(writer.path)["ufc_segment_starts"] == list(range(10000))
    scalar = library.LmpWriter(
        tmp_path, "dmm", "", "Test", "Mock", "V",
        dict(kind="elapsed_value_f64", record_size=16, dtype="<f8", value_semantic="value", adev_semantic="adev"),
        dict(interval_ms=1000, measurement_function="VOLT:DC"),
    )
    for t, value in [(0, 1), (1, 1), (10, 9), (11, 9)]:
        scalar.append_elapsed_value_sample(t, value)
    scalar.close()
    assert library.analysis(scalar.path)["points"] == [{"x": 1, "y": 0}]
    assert [p and p[1] for p in library.waveform(scalar.path)["points"]] == [1, 1, None, 9, 9]


def test_low_disk_stops_writer_and_preserves_samples(tmp_path, monkeypatch):
    writer = counter(tmp_path)
    monkeypatch.setattr(library.shutil, "disk_usage", lambda _: Mock(free=1024))
    recorder = FrequencyRecorder(writer, Mock())
    recorder.submit(np.array([1., 2.]), "2026-01-01T00:00:00+00:00")
    with pytest.raises(RuntimeError, match="16 MiB"):
        recorder.finish()
    metadata = library.read_metadata(writer.path)
    assert metadata["sample_count"] == 2 and metadata["ended_at"]
    assert library.recording_health(metadata) == "Incomplete"
    assert writer.path not in library.open_recordings()


def device(raw="Keysight,53230A,TEST,1"):
    info = identity_fields(raw)
    return dict(**info, settings=config.DEFAULTS[info["type"]].copy(),
                id="counter", resource="USB0::TEST::INSTR", alias="Laser A")


def test_counter_end_to_end(tmp_path, monkeypatch):
    body = device()
    body["settings"].update(sample_rate_hz=50000, wavelength_nm=1000)
    run = acq.Run(body, tmp_path, "Beat")
    source = Mock(stop_drain_discarded_samples=1)
    source.connect.return_value = body["identity"]
    signal = np.arange(50_000, dtype=float)
    signal[1024] = -99

    def read(n):
        assert n == len(signal)
        run.cancel()
        return signal

    source.read_chunk.side_effect = read
    source.stop_and_drain.return_value = [np.array([1., 2.])]
    monkeypatch.setattr(acq, "Keysight53230A", lambda: source)
    run.run()
    assert run.status == "Saved", run.error
    assert run.stats.snapshot().count == 50002
    assert run.stats.snapshot().minimum == -99
    assert (1024 / 50000, -99) in run.trace
    path = run.writer.path
    meta = library.read_metadata(path)
    assert meta["sample_count"] == 50002 and meta["stop_drain"]["saved_samples"] == 2
    assert meta["settings"]["optical_frequency_hz"] == pytest.approx(299792458e6)
    np.testing.assert_equal(np.fromfile(path, "<f8", offset=library.PAYLOAD_OFFSET), np.r_[signal, 1., 2.])
    assert library.waveform(path, 1024, 1026)["points"][0] == [1024 / 50000, -99]
    output = tmp_path / "part.csv"
    library.export_library_series(tmp_path, path.name, "waveform", output, interval=[49999, 50001])
    assert [line.split(",")[0] for line in output.read_text().splitlines()[1:]] == ["49999", "50000"]


def test_noise_never_bridges_gap():
    values = np.r_[np.ones(20), np.full(20, 10.)]
    psd = frequency_noise_psd(values, 100, 16, segment_starts=[20])
    assert psd["averages"] == 2 and not any(p["y"] for p in psd["points"])


def test_dmm_shutdown_waits_for_tail(tmp_path, monkeypatch):
    sampling, draining, release = threading.Event(), threading.Event(), threading.Event()
    client = Mock()
    client.connect.return_value.raw = "Keysight,34461A,TEST,1"
    client.start_sampling.side_effect = sampling.set
    client.points_available.side_effect = [1, 0]

    def read(_):
        draining.set()
        assert release.wait(5)
        return np.array([.05])

    client.read_batch.side_effect = read
    monkeypatch.setattr(acq, "VisaInstrumentClient", lambda: client)
    run = acq.Run(device(client.connect.return_value.raw), tmp_path, "")
    run.thread.start()
    assert sampling.wait(5)
    with ThreadPoolExecutor(1) as pool:
        run.cancel()
        finished = pool.submit(run.thread.join)
        assert draining.wait(5)
        assert not finished.done()
        release.set()
        finished.result(timeout=5)
    meta = library.read_metadata(next(tmp_path.glob("*.lmp")))
    assert meta["sample_count"] == 1 and meta["ended_at"]

@pytest.mark.parametrize("raw,driver", [
    ("Keysight,53230A,A", "Keysight53230A"),
    ("Keysight,34461A,A", "VisaInstrumentClient"),
    ("Thorlabs,PM100D,A", "TlpmxPowerMeterClient"),
    ("Bristol,771,A", "BristolWavelengthMeterClient"),
])
def test_replaced_instrument_never_acquires(tmp_path, monkeypatch, raw, driver):
    client = Mock()
    changed = raw[:-1] + "B"
    client.connect.return_value = changed if driver.startswith("Keysight") else Mock(raw=changed, model="771")
    monkeypatch.setattr(acq, driver, lambda: client)
    run = acq.Run(device(raw), tmp_path, "A")
    run.run()
    assert "identity changed" in run.error
    client.configure.assert_not_called()
    client.start.assert_not_called()
    client.abort.assert_not_called()
    client.start_sampling.assert_not_called()
    assert not list(tmp_path.iterdir())


@pytest.fixture
def discovery(tmp_path, monkeypatch):
    desk = Workspace(tmp_path)
    visa = Mock()
    monkeypatch.setattr(devices.pyvisa, "ResourceManager", lambda: visa)
    monkeypatch.setattr(devices, "bristol_usb_present", lambda: False)
    monkeypatch.setattr(devices.TlpmxPowerMeterClient, "discover_resources", lambda _: [])
    return desk, visa


def test_device_identity_and_reset(discovery):
    desk, visa = discovery
    address = "usb0::0x2A8D::0x1301::D123::INSTR"
    alias = "USB0::10893::4865::d123::0::INSTR"
    assert devices.resource_key(alias) == devices.resource_key(address)
    visa.list_resources.return_value = [address, alias, "TCPIP0::laser::INSTR"]
    visa.open_resource.return_value.query.return_value = "Keysight,34461A,D123,1"
    a, b = desk.scan()["found"]
    uid = desk.attach(a["resource"], False, None)
    assert desk.attach(b["resource"], False, None) == uid and len(desk.cards) == 1
    desk.command("rename", dict(device=uid, alias="Supply"))
    desk.command("settings", dict(device=uid, settings={**desk.cards[uid]["settings"], "nplc": 10}))
    desk.command("reset", dict(device=uid))
    restored = Workspace(desk.path.parent).state()["cards"][0]
    assert restored["alias"] == "Supply" and not restored["online"]
    assert restored["settings"]["nplc"] == 1
    visa.open_resource.return_value.query.return_value = "Keysight,34461A,,1"
    desk.scan()
    with pytest.raises(ValueError):
        desk.attach(alias, False, None)
    desk.attach(alias, True, None)
    assert len(desk.cards) == 2 and len(Workspace(desk.path.parent).cards) == 1
    visa.open_resource.return_value.query.return_value = "Vendor,Model,D123,1"
    desk.scan()
    with pytest.raises(ValueError):
        desk.attach(alias, True, None)
    visa.open_resource.return_value.write.assert_not_called()


def test_power_driver_error(discovery, monkeypatch):
    desk, visa = discovery
    visa.list_resources.return_value = ["USB0::1::2::P123::INSTR"]
    visa.open_resource.return_value.query.return_value = "Thorlabs,PM100D,P123,1"
    monkeypatch.setattr(devices.TlpmxPowerMeterClient, "connect", Mock(side_effect=RuntimeError("no driver")))
    assert desk.scan()["found"][0]["error"] == "no driver"


def test_discovery_serializes_probe(discovery):
    desk, visa = discovery
    address = "USB0::1::2::D123::INSTR"
    visa.list_resources.return_value = [address]
    entered, release = threading.Event(), threading.Event()
    def query(_):
        entered.set()
        assert release.wait(3)
        return "Keysight,34461A,D123,1"
    visa.open_resource.return_value.query.side_effect = query
    with ThreadPoolExecutor(2) as pool:
        scan = pool.submit(desk.scan)
        assert entered.wait(3)
        request = pool.submit(desk.scan, address, "visa")
        try:
            assert not request.done()
        finally:
            release.set()
        assert scan.result()["found"] == request.result()["found"]


@pytest.mark.parametrize("case", ["success", "timeout", "stop", "late", "temporary"])
def test_reconnect_same_endpoint_only(tmp_path, monkeypatch, case):
    raw = "Keysight,34461A," + ("A" if case != "temporary" else "")
    run = acq.Run(device(raw), tmp_path, "Run")
    clock = [1.]
    monkeypatch.setattr(acq, "time", Mock(monotonic=lambda: clock[0]))
    run.stop.wait = lambda delay: run.stop.is_set()
    client = Mock()
    def connect(addr):
        assert addr == run.address
        if run.deadline:
            clock[0] += 299 if case == "success" else 300
            if case == "stop":
                run.cancel()
            if case == "late":
                clock[0] += 50
        return Mock(raw=raw)
    client.connect.side_effect = connect
    client.points_available.return_value = 0
    def read(n):
        if client.read_batch.call_count == 2:
            raise OSError("No cable")
        if client.read_batch.call_count > 2:
            run.cancel()
        return [1., 2.]
    client.read_batch.side_effect = read
    monkeypatch.setattr(acq, "VisaInstrumentClient", lambda: client)
    run.run()
    assert run.status == ("Saved" if case == "success" else "Interrupted")
    assert client.start_sampling.call_count == (2 if case == "success" else 1)
    assert client.connect.call_count == (1 if case == "temporary" else 2)
    meta = library.read_metadata(run.writer.path)
    assert meta["scalar_segment_starts"] == ([0, 2] if case == "success" else [0])
    assert len(list(tmp_path.glob("*.lmp"))) == 1


def test_bristol_model_required():
    with pytest.raises(Exception, match="verify"):
        _parse_identity("")
    assert _parse_identity("Bristol,771,,A").model == "771"


def test_demo_cleans_active_recordings_on_parent_exit(tmp_path):
    token = "a" * 32
    env = dict(os.environ, OPENUFC_MODE="demo", OPENUFC_TOKEN=token, TMPDIR=str(tmp_path))
    main = Path(__file__).resolve().parents[1] / "main.py"
    config_file = tmp_path / "photon.json"
    config_file.write_text("untouched")
    with subprocess.Popen([sys.executable, main], cwd=tmp_path, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        port = json.loads(child.stdout.readline())["port"]

        def call(action, **args):
            conn = HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("POST", "/" + action, json.dumps(args), {"X-OpenUFC": token})
                return json.load(conn.getresponse())
            finally:
                conn.close()

        state = call("state")
        folder = Path(state["directory"])
        assert state["demo"] and folder.name == "runs" and folder.parent.parent == tmp_path.resolve()
        assert {c["type"] for c in state["cards"] if c["online"]} == set(config.DEFAULTS)
        assert "error" in call("preferences", theme="dark", directory=str(tmp_path / "outside"))
        for card in state["cards"]:
            assert "error" not in call("start", device=card["id"], name=card["type"])
        deadline = time.monotonic() + 5
        while len(list(folder.glob("*.lmp"))) < 4 and time.monotonic() < deadline:
            time.sleep(.05)
        assert len(list(folder.glob("*.lmp"))) == 4
        child.stdin.close()
        assert child.wait(timeout=10) == 0
    assert not folder.parent.exists() and not (tmp_path / "outside").exists()
    assert config_file.read_text() == "untouched"


def test_local_session(tmp_path):
    server = DesktopServer(tmp_path, "local-test")
    threading.Thread(target=server.serve_forever, daemon=True).start()
    def request(route, **headers):
        conn = HTTPConnection(*server.server_address, timeout=3)
        conn.request("POST", "/" + route, body="{}", headers=headers)
        response = conn.getresponse()
        response.read()
        conn.close()
        return response.status
    try:
        auth = {"X-OpenUFC": server.token}
        assert request("state") == 403
        assert request("state", **auth) == 200
        assert request("export", **auth) == 403
        assert request("close", **auth) == 403
        assert request("state", **auth, Origin="https://invalid.invalid") == 403
    finally:
        server.shutdown()
        server.server_close()


def test_manual_address_returns_verified_resource(discovery):
    desk, visa = discovery
    visa.open_resource.return_value.query.side_effect = ["Keysight,34461A,A", "Keysight,34461A,B", "Keysight,34461A,A"]
    for host in ["red", "blue", "red"]:
        response = desk.command("probe", dict(address=host, protocol="visa"))
        item = response["checked"]
        assert item["resource"] == f"TCPIP0::{host}::inst0::INSTR"
        desk.attach(item["resource"], False, None)
    assert [d["serial"] for d in desk.cards.values()] == ["A", "B"]


def test_recording_identity_after_directory_change(tmp_path):
    first = counter(tmp_path)
    first.close()
    second = counter(tmp_path)
    second.close()
    desk = Workspace(tmp_path)
    desk.directory = tmp_path
    catalog = desk.recordings("list", {})
    assert len(catalog["items"]) == 2
    key = first.metadata["record_id"]
    desk.command("preferences", dict(theme="auto", directory=str(tmp_path / "new")))
    assert not desk.recordings("list", {})["items"]
    assert desk.record(key) == first.path
    first.path.rename(tmp_path / "moved.lmp")
    with pytest.raises(FileNotFoundError):
        desk.record(key)
    second.path.rename(first.path)
    with pytest.raises(ValueError, match="replaced"):
        desk.record(key)


def test_waveform_crosses_segment(tmp_path):
    writer = counter(tmp_path)
    writer.append_ufc_frequency(np.full(120_000, 2.))
    writer.mark_ufc_segment_start()
    writer.append_ufc_frequency(np.full(120_000, 5.))
    writer.close()
    points = library.waveform(writer.path, 119999, 120001)["points"]
    assert points == [[119.999, 2.], None, [120., 5.]]
    assert library.analysis(writer.path)["adev_1s"] == 0
    output = tmp_path / "selection.csv"
    library.export_library_series(tmp_path, writer.path.name, "waveform", output, interval=[119999, 120001])
    with output.open() as handle:
        rows = list(csv.DictReader(handle))
    assert [r["sample_index"] for r in rows] == ["119999", "120000"]
    assert [r["segment_index"] for r in rows] == ["0", "1"]
    assert rows[-1]["nominal_time_s"] == "120.0"


def test_stop_duplicate_start_and_reset_isolation(discovery, monkeypatch):
    desk, visa = discovery
    visa.open_resource.return_value.query.side_effect = ["Keysight,34461A,A", "Keysight,34461A,B"]
    visa.list_resources.return_value = ["TCPIP0::a::INSTR", "TCPIP0::b::INSTR"]
    a, b = (desk.attach(r["resource"], False, None) for r in desk.scan()["found"])
    desk.command("rename", {"device": b, "alias": "B"})
    sampling = threading.Event()
    client = Mock()
    client.connect.return_value.raw = "Keysight,34461A,A"
    client.start_sampling.side_effect = sampling.set
    client.points_available.return_value = 0
    monkeypatch.setattr(acq, "VisaInstrumentClient", lambda: client)
    try:
        state = desk.command("start", {"device": a, "name": "test"})
        assert sampling.wait(3)
        assert desk.snapshot()["sequence"] > state["sequence"]
        with pytest.raises(RuntimeError, match="busy"):
            desk.command("start", {"device": a, "name": "test"})
        with pytest.raises(ValueError, match="busy"):
            desk.command("probe", {"address": "TCPIP0::a::INSTR", "protocol": "visa"})
        desk.command("reset", {"device": b})
        assert desk.cards[b]["alias"] == "B"
        desk.command("stop", {"device": a, "record": "wrong"})
        assert desk.close(False)["pending"] == [a]
        assert not desk.runs[a].stop.is_set()
    finally:
        desk.close(True)
    assert desk.runs[a].status == "Saved"
    client.stop.assert_called_once()


def test_detect_corrupt_configuration(tmp_path):
    config_path = tmp_path / "photon.json"
    config_path.write_text('{"devices": [3]}')
    desk = Workspace(tmp_path)
    assert not desk.cards and desk.warning
    assert next(tmp_path.glob("photon-*.bak")).read_text() == '{"devices": [3]}'


def test_power_sensor_swap_blocks_reconnect(tmp_path, monkeypatch):
    client = Mock()
    client.connect.return_value.raw = "Thorlabs,PM100D,A,1"
    body = device(client.connect.return_value.raw)
    run = acq.Run(body, tmp_path, "Sensor")
    monkeypatch.setattr(acq, "TlpmxPowerMeterClient", lambda: client)
    client.sensor = Mock(serial="one")
    run.connect()
    client.sensor = Mock(serial="two")
    with pytest.raises(ValueError, match="sensor changed"):
        run.connect()
    client.configure.assert_not_called()


def test_save_failure_blocks_confirmed_close(discovery, monkeypatch):
    desk, visa = discovery
    visa.list_resources.return_value = ["TCPIP0::lab::INSTR"]
    visa.open_resource.return_value.query.return_value = "Keysight,34461A,A"
    uid = desk.attach(desk.scan()["found"][0]["resource"], False, None)
    client = Mock()
    started = threading.Event()
    client.connect.return_value.raw = "Keysight,34461A,A"
    client.start_sampling.side_effect = started.set
    client.points_available.return_value = 0
    monkeypatch.setattr(acq, "VisaInstrumentClient", lambda: client)
    desk.command("start", {"device": uid, "name": "test"})
    try:
        assert started.wait(3)
        with monkeypatch.context() as patch:
            patch.setattr(library, "write_metadata", Mock(side_effect=OSError("disk unavailable")))
            with pytest.raises(RuntimeError, match="disk unavailable"):
                desk.close(True)
        assert not desk.closing
        run = desk.runs[uid]
        assert run.status == "Failed"
        assert library.recording_health(library.read_metadata(run.writer.path)) == "Interrupted"
        assert run.writer.path not in library.open_recordings()
    finally:
        desk.close(True)


def test_counter_drain_excludes_values_added_by_abort():
    client = acq.Keysight53230A()
    resource = Mock(timeout=10000)
    client._inst = resource
    client._config = acq.CounterConfig("mock", sample_rate_hz=50000)
    resource.query.side_effect = ["2", "+1", "3", "0"]
    resource.query_binary_values.return_value = np.array([10., 11., 0.])
    np.testing.assert_equal(np.concatenate(list(client.stop_and_drain())), [10., 11.])
    assert client.stop_drain_discarded_samples == 1 and resource.timeout == 10000
    resource.write.assert_called_once_with("ABOR")


def test_discovery_does_not_delay_another_meter(discovery, monkeypatch):
    desk, visa = discovery
    visa.list_resources.return_value = ["USB0::1::2::A::INSTR"]
    visa.open_resource.return_value.query.return_value = "Keysight,34461A,A"
    uid = desk.attach(desk.scan()["found"][0]["resource"], False, None)
    entered, release = threading.Event(), threading.Event()
    def blocked(_):
        entered.set()
        assert release.wait(4)
        return "Keysight,34461A,B"
    visa.open_resource.return_value.query.side_effect = blocked
    client = Mock()
    client.connect.return_value.raw = "Keysight,34461A,A"
    client.points_available.return_value = 0
    monkeypatch.setattr(acq, "VisaInstrumentClient", lambda: client)
    with ThreadPoolExecutor(2) as pool:
        probing = pool.submit(desk.scan, "other", "visa")
        try:
            assert entered.wait(2)
            start = pool.submit(desk.command, "start", {"device": uid, "name": "A"})
            assert uid in start.result(timeout=2)["runs"]
        finally:
            release.set()
            probing.result(timeout=3)
            desk.close(True)


def test_section_adev_and_export(tmp_path):
    writer = counter(tmp_path)
    half = 5000
    writer.append_ufc_frequency(10_000_000 + (-1.) ** np.arange(half))
    writer.mark_ufc_segment_start()
    writer.append_ufc_frequency(np.full(half, 10_000_000.))
    writer.close()

    wave = library.waveform(writer.path)
    assert len(wave["indices"]) == len(wave["points"])
    assert [i for i, p in enumerate(wave["points"]) if p is None] == [i for i, idx in enumerate(wave["indices"]) if idx is None]

    full = library.analysis(writer.path)
    assert full["points"][0]["y"] > 0
    assert (full["start"], full["end"], full["count"]) == (0, half * 2, half * 2)
    assert full["start_time"] == 0.0 and full["end_time"] == pytest.approx((half * 2 - 1) / 1000)

    section = library.analysis(writer.path, interval=(half, half * 2))
    assert section["points"][0]["y"] == 0.0 and section["adev_1s"] == 0.0
    assert (section["start"], section["end"], section["count"]) == (half, half * 2, half)
    assert section["start_time"] == pytest.approx(half / 1000)
    assert section["end_time"] == pytest.approx((half * 2 - 1) / 1000)

    across = library.analysis(writer.path, interval=(half - 2, half + 2))
    assert across["points"] == [{"x": 0.001, "y": pytest.approx(1.0)}]

    short = library.analysis(writer.path, interval=(10, 13))
    assert short["points"] == [] and short["count"] == 3

    out = tmp_path / "section-adev.csv"
    library.export_library_series(tmp_path, writer.path.name, "adev", out, interval=[half, half * 2])
    with out.open() as handle:
        rows = list(csv.DictReader(handle))
    assert rows and all(float(r["adev"]) == 0.0 for r in rows)

    for bad in [(-1, 10), (0, half * 2 + 1), (10, 5), (0.5, 5)]:
        with pytest.raises(ValueError, match="outside"):
            library.analysis(writer.path, interval=bad)

    scalar = library.LmpWriter(
        tmp_path, "dmm", "", "Test", "Mock", "V",
        dict(kind="elapsed_value_f64", record_size=16, dtype="<f8", value_semantic="value", adev_semantic="adev"),
        dict(interval_ms=1000, measurement_function="VOLT:DC"),
    )
    for t, value in [(0, 1), (1, 3), (2, 1), (3, 3)]:
        scalar.append_elapsed_value_sample(t, value)
    scalar.mark_scalar_segment_start()
    for t, value in [(10, 5), (11, 5), (12, 5), (13, 5)]:
        scalar.append_elapsed_value_sample(t, value)
    scalar.close()

    s_first = library.analysis(scalar.path, interval=(0, 4))
    assert s_first["points"][0]["y"] == pytest.approx(2 ** .5)
    s_second = library.analysis(scalar.path, interval=(4, 8))
    assert s_second["points"][0] == {"x": 1.0, "y": 0.0}
    assert (s_second["start"], s_second["end"], s_second["count"]) == (4, 8, 4)
    assert s_second["start_time"] == 10.0 and s_second["end_time"] == 13.0

    active_writer = counter(tmp_path)
    try:
        active_writer.append_ufc_frequency(np.zeros(10))
        desk = Workspace(tmp_path)
        rid = active_writer.metadata["record_id"]
        desk.files[rid] = active_writer.path
        with pytest.raises(ValueError, match="Finish recording"):
            desk.recordings("allan", {"record": rid, "start": 0, "end": 8})
    finally:
        active_writer.close()
