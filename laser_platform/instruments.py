"""Desktop state. A device survives address changes. A run never changes its address."""
import math
import shutil
import threading
from pathlib import Path
from uuid import uuid4

from . import config, devices, library
from .identity import body_key
from .acquisition import ACTIVE, Run


class Workspace:
    def __init__(self, root, *, demo=False):
        self.path = root / "photon.json"
        settings, self.warning = config.load(self.path)
        self.theme = settings["theme"]
        self.directory = Path(settings["directory"])
        self.cards = {d["id"]: d for d in settings["devices"]}
        self.found = {}
        self.runs = {}
        self.sequence = 0
        self.files = {}
        self.tasks = threading.RLock()
        self.probes = threading.Lock()
        self.probe_done = threading.Condition(self.tasks)
        self.checking = None
        self.file_lock = threading.Lock()
        self.closing = False
        self.warnings = []
        self.demo = demo
        if demo:
            for item in self.scan()["found"]:
                self.attach(item["resource"], False, None)

    def persist(self, cards):
        config.save(self.path, dict(theme=self.theme, directory=str(self.directory),
                                    devices=[d for d in cards.values() if d["serial"]]))
        self.cards = cards

    def active(self):
        return [r for r in self.runs.values() if r.status in ACTIVE]

    def state(self):
        with self.tasks:
            rows = []
            for uid, card in self.cards.items():
                addr = devices.resource_key(card["resource"])
                row = self.found.get(addr)
                online = bool(row and row.get("type") and body_key(row) == body_key(card))
                rows.append(dict(**card, online=online, capabilities=config.capabilities(card),
                                 sensor=row.get("sensor") if online else None))
            try:
                parent = next((p for p in [self.directory, *self.directory.parents] if p.exists()), self.directory)
                free = shutil.disk_usage(parent).free
            except OSError:
                free = None
            return dict(demo=self.demo, cards=rows, found=list(self.found.values()), warnings=self.warnings, warning=self.warning,
                        theme=self.theme, directory=str(self.directory), free=free, runs=self.live())

    def live(self):
        with self.tasks:
            return {key: run.snapshot() for key, run in self.runs.items()}

    def snapshot(self):
        with self.tasks:
            self.sequence += 1
            return {"sequence": self.sequence, "runs": self.live()}

    def scan(self, manual=None, protocol=None):
        with self.probes:
            with self.tasks:
                known = list(self.cards.values())
                found = self.found.copy() if manual else {}
            if manual:
                resource = devices.address(manual, protocol)
                entries = {devices.resource_key(resource): (resource, protocol)}
                warnings = self.warnings
            else:
                entries, warnings = devices.inventory()
                for d in known:
                    for addr in d["addresses"]:
                        if not addr.upper().startswith("USB") and addr != devices.WLM_USB_RESOURCE:
                            source = "visa" if addr.upper().startswith("TCPIP") else "bristol"
                            entries.setdefault(devices.resource_key(addr), (addr, source))
            for key, (addr, source) in entries.items():
                with self.tasks:
                    blocked = {devices.resource_key(a) for r in self.active() for a in r.device["addresses"]}
                    if key in blocked:
                        if manual:
                            raise ValueError("This device is busy")
                        if key in self.found:
                            found[key] = self.found[key]
                        continue
                    self.checking = key
                try:
                    info = devices.probe(addr, source)
                    found[key] = dict(info, resource=addr, protocol=source)
                except Exception as exc:
                    found[key] = dict(resource=addr, protocol=source, error=str(exc) or type(exc).__name__)
                finally:
                    with self.probe_done:
                        self.checking = None
                        self.probe_done.notify_all()
            with self.tasks:
                for key in (devices.resource_key(r.address) for r in self.active()):
                    if key in self.found:
                        found[key] = self.found[key]
                self.warnings, self.found = warnings, found
                result = self.state()
                if manual:
                    result["checked"] = found[devices.resource_key(resource)]
                return result

    def attach(self, address, temporary, target):
        key = devices.resource_key(address)
        row = self.found.get(key)
        if not row or not row.get("type") or row["resource"] != address:
            raise ValueError("Check the device identity first")
        if not row["serial"] and temporary is not True:
            raise ValueError("Confirm temporary use without a serial number")
        card = next((d for d in self.cards.values() if body_key(d) == body_key(row)
                     and (row["serial"] or devices.resource_key(d["resource"]) == key)), None)
        if card:
            if card["id"] in self.runs and self.runs[card["id"]].status in ACTIVE:
                raise ValueError("Device is busy")
            if target and target != card["id"]:
                raise ValueError("This address belongs to another instrument")
            card = {**card, "addresses": list(dict.fromkeys([*card["addresses"], address])), "resource": address}
        else:
            if target:
                raise ValueError("Instrument identity changed")
            card = {k: row[k] for k in ("type", "manufacturer", "serial", "model", "resource")}
            card.update(id=uuid4().hex, alias="", settings=config.DEFAULTS[row["type"]].copy(), addresses=[address])
        self.persist({**self.cards, card["id"]: card})
        return card["id"]

    def command(self, action, payload):
        uid = payload.get("device")
        if action == "stop":
            with self.tasks:
                run = self.runs[uid]
                if run.id == payload["record"] and run.status in ACTIVE:
                    run.cancel()
                return self.snapshot()
        if action == "scan":
            return self.scan()
        if action == "probe":
            if not payload.get("address"):
                raise ValueError("Enter an instrument address")
            return self.scan(payload["address"], payload["protocol"])
        if action == "start":
            # Unrelated LAN probes and USB enumeration must not delay another start.
            with self.probe_done:
                self.probe_done.wait_for(lambda: self.checking is None or
                                         all(devices.resource_key(a) != self.checking for a in self.cards[uid]["addresses"]))
                if self.closing:
                    raise RuntimeError("Closing OpenUFC")
                card = self.cards[uid]
                addr = devices.resource_key(card["resource"])
                if any(r.device["id"] == uid or devices.resource_key(r.address) == addr for r in self.active()):
                    raise RuntimeError("Device or address is busy")
                if card.get("serial") and any(body_key(r.device) == body_key(card) for r in self.active()):
                    raise RuntimeError("Instrument is already in use")
                row = self.found.get(addr)
                if not row or not row.get("type") or body_key(row) != body_key(card):
                    raise ValueError("Verify the instrument connection before recording.")
                run = Run(card, self.directory, payload["name"].strip()[:160])
                self.runs[uid] = run
                run.thread.start()
                return self.snapshot()
        with self.tasks:
            if action == "state":
                return self.state()
            if action == "attach":
                selected = self.attach(payload["address"], payload.get("temporary"), uid)
                return {**self.state(), "selected": selected}
            if action == "preferences":
                theme, path = payload["theme"], Path(payload["directory"])
                if theme not in ("light", "dark", "auto") or not path.is_absolute():
                    raise ValueError("Invalid theme or recording directory")
                if self.demo and path != self.directory:
                    raise ValueError("Demo recordings stay in the temporary library")
                path.mkdir(exist_ok=True, parents=True)
                old = self.theme, self.directory
                self.theme, self.directory = theme, path.resolve()
                try:
                    self.persist(self.cards)
                except Exception:
                    self.theme, self.directory = old
                    raise
                return self.state()
            card = self.cards[uid].copy()
            run = self.runs.get(uid)
            if run and run.status in ACTIVE:
                raise ValueError("Wait until this recording is saved")
            cards = self.cards.copy()
            if action == "remove":
                del cards[uid]
            else:
                if action == "rename":
                    card["alias"] = payload["alias"].strip()[:80]
                elif action in ("settings", "reset"):
                    settings = config.DEFAULTS[card["type"]].copy() if action == "reset" else payload["settings"]
                    config.validate(card, settings)
                    card["settings"] = settings
                else:
                    raise ValueError("Unknown command")
                cards[uid] = card
            self.persist(cards)
            if action == "remove":
                self.runs.pop(uid, None)
            return self.state()

    def record(self, key):
        # Only paths from the local catalog or an actual run can be addressed.
        with self.tasks:
            run = next((r for r in self.runs.values() if r.id == key and r.writer), None)
            path = run.writer.path if run else self.files.get(key)
        if not path or not path.exists() or path.is_symlink():
            raise FileNotFoundError("Recording moved or missing")
        if library.read_metadata(path)["record_id"] != key:
            raise ValueError("Recording replaced. Refresh the library.")
        return path

    def recordings(self, action, args):
        if action == "list":
            directory = self.directory
            catalog = library.list_library_files(directory)
            with self.tasks:
                self.files.update({row["record_id"]: directory / row["file"] for row in catalog["items"]})
            return catalog
        path = self.record(args["record"])
        if action == "metadata":
            return {**library.read_metadata(path), "file_name": path.name, "active": path in library.open_recordings()}
        if action == "trace":
            if path in library.open_recordings() and "start" in args:
                raise ValueError("Finish recording before zooming into raw samples")
            start = args.get("start", 0)
            if args.get("recent"):
                m = library.read_metadata(path)
                hz = m["settings"].get("sample_rate_hz", 1000 / m["settings"].get("interval_ms", 1000))
                start = max(0, library.sample_count_from_size(path, m) - math.ceil(60 * hz))
            return library.waveform(path, start, args.get("end"), args.get("budget", 1600))
        if action == "allan":
            interval = None
            if "start" in args or "end" in args:
                if path in library.open_recordings():
                    raise ValueError("Finish recording before analyzing a selected section")
                interval = (args.get("start"), args.get("end"))
            return library.analysis(path, interval=interval)
        if action == "noise":
            return library.library_frequency_noise(path.parent, path.name, segment_length=args["length"],
                                                  window=args["window"], overlap_percent=args["overlap"])
        with self.file_lock:
            if self.closing:
                raise RuntimeError("Closing OpenUFC")
            path = self.record(args["record"])
            if action == "title":
                return library.rename_library_item(path.parent, path.name, args["name"][:160])
            if action == "delete":
                return library.delete_library_item(path.parent, path.name)
            if action == "export":
                return library.export_library_series(path.parent, path.name, args["series"], Path(args["output"]),
                                                     interval=args.get("interval"))
            raise ValueError("Unknown file action")

    def close(self, confirm):
        with self.tasks:
            runs = self.active()
            if runs and not confirm:
                return {"pending": [r.device["id"] for r in runs]}
            self.closing = True
            for run in runs:
                run.cancel()
        for run in runs:
            run.thread.join()
        errors = [f"{r.name or r.device['model']}: {r.error}" for r in runs if r.error]
        if errors:
            self.closing = False
            raise RuntimeError("Could not save all recordings. " + " ".join(errors))
        with self.file_lock:  # Allow a CSV export in progress to finish atomically.
            return {"pending": []}
