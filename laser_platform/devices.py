"""Discover endpoints without configuring instruments."""
import ipaddress
import json
import subprocess
import sys
from contextlib import closing
from typing import Any

import pyvisa
from pyvisa.rname import ResourceName

from .identity import identity_fields
from .visa_transport import configure_visa_termination
from .opm.tlpmx import TlpmxPowerMeterClient
from .opm.models import PowerMeterConfig
from .wlm.bristol import BristolWavelengthMeterClient
from .wlm.models import WLM_USB_RESOURCE, canonicalize_wlm_resource
from .acquisition import wavelength_config

IDENTITY_TIMEOUT_MS = 1500


def resource_key(resource: str) -> str:
    """Match USB aliases across VISA/TLPMX without changing the address used for I/O."""
    value = resource.strip()
    if value.upper().startswith("USB"):
        try:
            parsed = ResourceName.from_string(value.upper())
            numbers = [int(part, 16 if part.lower().startswith("0x") else 10)
                       for part in (parsed.manufacturer_id, parsed.model_code)]
            return f"USB::{numbers[0]}::{numbers[1]}::{parsed.serial_number.casefold()}::{int(parsed.usb_interface_number)}"
        except (ValueError, AttributeError):
            return value.casefold()
    if value.upper().startswith("TCPIP"):
        return value.casefold()
    return canonicalize_wlm_resource(value)


def bristol_usb_present() -> bool:
    if sys.platform != "win32":
        return False
    # Inspect the route, not just the saved endpoint: a disconnected meter is not a device.
    script = r"""
$ErrorActionPreference = 'Stop'
$allRoutes = @(Get-NetRoute -AddressFamily IPv4)
$rows = @(Get-CimInstance Win32_NetworkAdapter -Filter 'NetConnectionStatus=2' | Where-Object { $_.PNPDeviceID -like 'USB\*' } | ForEach-Object {
    $adapter = $_
    $routes = @($allRoutes | Where-Object { $_.InterfaceIndex -eq $adapter.InterfaceIndex } | Select-Object DestinationPrefix,NextHop)
    [PSCustomObject]@{pnp_id=$_.PNPDeviceID; routes=$routes}
})
ConvertTo-Json -InputObject $rows -Compress -Depth 4
"""
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, text=True, encoding="utf-8", check=True, timeout=5,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    target = ipaddress.ip_address(WLM_USB_RESOURCE.split(":")[0])
    for adapter in json.loads(result.stdout):
        if not str(adapter.get("pnp_id") or "").upper().startswith("USB\\"):
            continue
        for route in adapter["routes"]:
            network = ipaddress.ip_network(route["DestinationPrefix"], strict=False)
            if route["NextHop"] == "0.0.0.0" and network.prefixlen > 0 and target in network:
                return True
    return False


def _visa_identity(manager: Any, resource: str) -> dict[str, str]:
    connection = manager.open_resource(
        resource, access_mode=pyvisa.constants.AccessModes.exclusive_lock,
        open_timeout=IDENTITY_TIMEOUT_MS,
    )
    try:
        connection.timeout = IDENTITY_TIMEOUT_MS
        configure_visa_termination(connection)
        return identity_fields(str(connection.query("*IDN?")))
    except (TimeoutError, pyvisa.errors.VisaIOError) as exc:
        if isinstance(exc, pyvisa.errors.VisaIOError) and exc.error_code != pyvisa.constants.StatusCode.error_timeout:
            raise
        return {"identification": f"Identity query failed: {exc}"}
    finally:
        connection.close()


def address(value, protocol):
    value = value.strip()
    if not value or len(value) > 500:
        raise ValueError("Enter a communication address")
    if value.upper().startswith(("USB", "TCPIP")):
        if "::" not in value:
            raise ValueError("Enter a full VISA address")
        return value
    if protocol == "visa":
        if ":" in value:
            raise ValueError("Enter a hostname or full VISA address")
        return f"TCPIP0::{value}::inst0::INSTR"
    return canonicalize_wlm_resource(value)


def inventory():
    entries = {}
    warnings = []
    try:
        for resource in pyvisa.ResourceManager().list_resources("?*"):
            if resource.upper().startswith(("USB", "TCPIP")) and resource.upper().endswith(("::INSTR", "::SOCKET")):
                entries[resource_key(resource)] = (resource, "visa")
    except Exception as exc:
        warnings.append(f"VISA discovery: {exc}")
    try:
        with closing(TlpmxPowerMeterClient()) as meter:
            for item in meter.discover_resources():
                entries[resource_key(item.resource)] = (item.resource, "power" if item.available else "busy")
    except Exception as exc:
        warnings.append(f"Optical power meter: {exc}")
    try:
        if bristol_usb_present():
            entries[resource_key(WLM_USB_RESOURCE)] = (WLM_USB_RESOURCE, "bristol")
    except Exception:
        warnings.append("Could not check Bristol USB adapters.")
    return entries, warnings


def probe(resource, protocol):
    if protocol == "busy":
        raise RuntimeError("Already in use")
    if protocol == "bristol":
        with closing(BristolWavelengthMeterClient()) as client:
            info = identity_fields(client.connect(wavelength_config(resource)).raw)
    elif protocol == "power":
        with closing(TlpmxPowerMeterClient()) as client:
            info = identity_fields(client.connect(PowerMeterConfig(resource=resource)).raw)
            info["sensor"] = dict(name=client.sensor.name, serial=client.sensor.serial,
                                  wavelength=client.sensor.wavelength_settable)
            try:
                info["sensor"]["ranges"] = client.power_range_limits()
            except Exception as exc:
                info["sensor"]["warning"] = str(exc)
    else:
        info = _visa_identity(pyvisa.ResourceManager(), resource)
        if info.get("type") == "opm":
            return probe(resource, "power")
    if not info.get("type"):
        raise ValueError(info.get("identification") or f"Unsupported or unverified model — {info.get('identity', '')}")
    return info
