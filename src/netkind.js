'use strict';
// Kind of the current internet connection, for the setting 'automatic downloads not over mobile, tethering or metered connections'.
// connectionKind() -> 'free' (Wi-Fi or cable), 'metered' (mobile network, tethering, iPhone hotspot or a connection marked as metered in
// the system) or 'unknown' (could not be determined - then downloads are allowed). The result is kept for one minute.
//   Windows: the connection profile of the system (cost type 'Fixed'/'Variable' = metered, mobile broadband = metered), via PowerShell
//   macOS:   the hardware port of the default route ('iPhone USB', 'Bluetooth PAN' = tethering)
//   Linux:   NetworkManager (connection marked as metered, mobile broadband) or the driver of the interface (USB tethering, wwan)
//   All:     the gateway 172.20.10.1 is the one of an iPhone personal hotspot (also over Wi-Fi)
const fs = require('fs');
const { execFile } = require('child_process');

const sh = (cmd, args, timeout = 5000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, out) => resolve(err ? '' : String(out || '')));
});
const IPHONE_HOTSPOT = '172.20.10.1';
const TETHER_DRIVERS = ['rndis_host', 'cdc_ether', 'cdc_ncm', 'cdc_mbim', 'qmi_wwan', 'ipheth', 'huawei_cdc_ncm', 'option', 'sierra_net'];

async function detectWin() {
  const ps = "$p=[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile();" +
    "if($p){$c=$p.GetConnectionCost();Write-Output ([string]$c.NetworkCostType+'|'+[string]$p.IsWwanConnectionProfile)}" +
    ";(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1).NextHop";
  const out = (await sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 8000)).trim().split(/\r?\n/);
  if (out.some((l) => l.trim() === IPHONE_HOTSPOT)) return 'metered';
  const m = /^(\w+)\|(\w+)/.exec(out[0] || '');
  if (!m) return 'unknown';
  if (/^true$/i.test(m[2]) || /^(fixed|variable)$/i.test(m[1])) return 'metered';
  return /^unrestricted$/i.test(m[1]) ? 'free' : 'unknown';
}
async function detectMac() {
  const r = await sh('/sbin/route', ['-n', 'get', 'default']);
  const dev = (/interface:\s*(\S+)/.exec(r) || [])[1], gw = (/gateway:\s*(\S+)/.exec(r) || [])[1];
  if (gw === IPHONE_HOTSPOT) return 'metered';
  if (!dev) return 'unknown';
  const ports = await sh('/usr/sbin/networksetup', ['-listallhardwareports']);
  for (const block of ports.split(/\n\s*\n/)) {
    if (new RegExp('Device:\\s*' + dev.replace(/[^\w]/g, '') + '\\s*$', 'm').test(block)) {
      const port = ((/Hardware Port:\s*(.+)/.exec(block) || [])[1] || '').trim();
      if (/iphone|ipad|bluetooth|modem|wwan/i.test(port)) return 'metered';
      return 'free';
    }
  }
  return /^(utun|ppp)/.test(dev) ? 'unknown' : 'free';
}
async function detectLinux() {
  const r = await sh('ip', ['route', 'show', 'default']);
  const dev = (/\bdev\s+(\S+)/.exec(r) || [])[1], gw = (/\bvia\s+(\S+)/.exec(r) || [])[1];
  if (gw === IPHONE_HOTSPOT) return 'metered';
  if (!dev || !/^[\w.@-]+$/.test(dev)) return 'unknown';
  const nm = await sh('nmcli', ['-t', '-g', 'GENERAL.TYPE,GENERAL.METERED', 'device', 'show', dev]);
  if (nm) {
    const [type, metered] = nm.trim().split(/\r?\n/);
    if (/^yes/i.test(metered || '') || /gsm|cdma|wwan|modem|bluetooth/i.test(type || '')) return 'metered';
  }
  if (/^ww/.test(dev)) return 'metered';
  try { if (TETHER_DRIVERS.includes(require('path').basename(fs.readlinkSync(`/sys/class/net/${dev}/device/driver`)))) return 'metered'; } catch { /* virtual device */ }
  return 'free';
}

let cache = null;
async function connectionKind() {
  if (cache && Date.now() - cache.t < 60e3) return cache.v;
  let v = 'unknown';
  try { v = await (process.platform === 'win32' ? detectWin() : process.platform === 'darwin' ? detectMac() : detectLinux()); } catch { /* unknown */ }
  cache = { t: Date.now(), v };
  return v;
}

module.exports = { connectionKind };
