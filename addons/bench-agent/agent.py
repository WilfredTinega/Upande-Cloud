#!/usr/bin/env python3
"""Upande Cloud bench agent: a light Frappe Press agent for one host.

Runs on the host (as the user that owns the benches) and lets the platform API,
which runs in a container, see and operate the Frappe benches on this machine:

  * discover benches, their apps (branch, commit, version) and sites
  * run bench jobs with live logs: get-app, install-app, migrate, build,
    backup, update apps (pull + build + migrate + restart)
  * set a bench up for production the way `bench setup production` does,
    with systemd user services instead of supervisor, and start / stop /
    restart them

Nothing here deletes a site, an app or data.

Config (environment):
  AGENT_TOKEN   shared secret; every request must send it as X-Agent-Token
  AGENT_BIND    address to listen on (default 127.0.0.1)
  AGENT_PORT    port (default 7071)
  BENCH_ROOTS   colon-separated folders to look for benches in (default $HOME)
  NODE_BIN      folder with node/yarn for builds (optional)
"""

import hmac
import json
import os
import re
import signal
import socket
import subprocess
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from urllib.request import Request, urlopen

HOME = Path.home()
TOKEN = os.environ.get("AGENT_TOKEN", "")
BIND = os.environ.get("AGENT_BIND", "127.0.0.1")
PORT = int(os.environ.get("AGENT_PORT", "7071"))
ROOTS = [Path(p) for p in os.environ.get("BENCH_ROOTS", str(HOME)).split(":") if p]
NODE_BIN = os.environ.get("NODE_BIN", "")
BENCH_CLI = os.environ.get("BENCH_CLI", str(HOME / ".local/bin/bench"))
STATE = HOME / ".local/state/upande-bench-agent"
# Containerised benches: one folder each (compose.yml, .env, build/src/apps.json).
CONTAINER_ROOT = Path(os.environ.get("CONTAINER_BENCHES", str(HOME / ".upande-cloud/benches")))
UNIT_DIR = HOME / ".config/systemd/user"

APP_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
SITE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
BRANCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")
DOMAIN_RE = re.compile(r"^(?=.{4,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$")
GIT_URL_RE = re.compile(r"^https://[A-Za-z0-9.-]+(:\d+)?/[A-Za-z0-9._/-]+?(\.git)?$")


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------- helpers

def run(argv, cwd=None, timeout=20):
    try:
        p = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=bench_env(None))
        return p.returncode, p.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def bench_env(bench_path):
    path = [str(HOME / ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin"]
    if NODE_BIN:
        path.insert(0, NODE_BIN)
    if bench_path:
        path.insert(0, str(Path(bench_path) / "env/bin"))
    env = {
        "HOME": str(HOME),
        "PATH": ":".join(path),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "XDG_RUNTIME_DIR": os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"),
        "PYTHONUNBUFFERED": "1",
        "CI": "1",
    }
    bus = Path(env["XDG_RUNTIME_DIR"]) / "bus"
    if bus.exists():
        env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus}"
    return env


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def clean_remote(url):
    # Never hand out credentials embedded in a remote URL.
    return re.sub(r"//[^/@]+@", "//", url or "")


def port_open(port):
    if not port:
        return False
    with socket.socket() as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", int(port))) == 0


def unit_prefix(name):
    return "frappe-" + re.sub(r"[^a-z0-9-]", "-", name.lower())


# ---------------------------------------------------------------- discovery

_cache = {"at": 0.0, "benches": []}
_cache_lock = threading.Lock()


def find_bench_paths():
    found = []
    for root in ROOTS:
        if not root.is_dir():
            continue
        # Benches sit at most a few levels down (e.g. ~/lab, ~/work/bench).
        for apps_txt in root.glob("*/sites/apps.txt"):
            b = apps_txt.parent.parent
            if (b / "apps/frappe").is_dir():
                found.append(b.resolve())
        for apps_txt in root.glob("*/*/sites/apps.txt"):
            b = apps_txt.parent.parent
            if (b / "apps/frappe").is_dir():
                found.append(b.resolve())
    uniq = sorted(set(found))
    return uniq


def bench_name(path, all_paths):
    base = path.name
    if sum(1 for p in all_paths if p.name == base) > 1:
        return f"{path.parent.name}-{base}"
    return base


def app_info(bench, app):
    d = bench / "apps" / app
    info = {"name": app, "branch": None, "commit": None, "remote": None, "dirty": False, "version": None}
    if (d / ".git").exists():
        _, info["branch"] = run(["git", "-C", str(d), "rev-parse", "--abbrev-ref", "HEAD"])
        _, info["commit"] = run(["git", "-C", str(d), "rev-parse", "--short", "HEAD"])
        _, remote = run(["git", "-C", str(d), "remote", "get-url", "origin"])
        info["remote"] = clean_remote(remote) or None
        _, status = run(["git", "-C", str(d), "status", "--porcelain", "-uno"])
        info["dirty"] = bool(status)
        code, behind = run(["git", "-C", str(d), "rev-list", "--count", "HEAD..@{u}"])
        info["behind"] = int(behind) if code == 0 and behind.isdigit() else None
    init = d / app / "__init__.py"
    try:
        m = re.search(r"__version__\s*=\s*['\"]([^'\"]+)['\"]", init.read_text())
        if m:
            info["version"] = m.group(1)
    except OSError:
        pass
    return info


def dev_server_pid(bench):
    """PID of a `bench start` (honcho) running for this bench, if any."""
    for p in Path("/proc").iterdir():
        if not p.name.isdigit():
            continue
        try:
            cmd = (p / "cmdline").read_bytes().split(b"\0")
            if not any(b"honcho" in c for c in cmd) or b"start" not in cmd:
                continue
            if Path(os.readlink(p / "cwd")).resolve() == bench:
                return int(p.name)
        except OSError:
            continue
    return None


def unit_states(name):
    prefix = unit_prefix(name)
    target = UNIT_DIR / f"{prefix}.target"
    if not target.exists():
        return None
    units = sorted(u.stem for u in UNIT_DIR.glob(f"{prefix}-*.service"))
    states = []
    for u in units:
        _, active = run(["systemctl", "--user", "is-active", f"{u}.service"], timeout=5)
        states.append({"unit": u, "role": u[len(prefix) + 1:], "active": active or "unknown"})
    _, enabled = run(["systemctl", "--user", "is-enabled", f"{prefix}.target"], timeout=5)
    return {"target": prefix, "enabled": enabled == "enabled", "units": states}


def bench_summary(path, all_paths):
    name = bench_name(path, all_paths)
    common = read_json(path / "sites/common_site_config.json", {}) or {}
    apps_txt = (path / "sites/apps.txt").read_text().split() if (path / "sites/apps.txt").exists() else []
    app_dirs = [a for a in apps_txt if (path / "apps" / a).is_dir()]
    with ThreadPoolExecutor(max_workers=8) as ex:
        apps = list(ex.map(lambda a: app_info(path, a), app_dirs))
    sites = []
    for s in sorted((path / "sites").iterdir()):
        cfg = s / "site_config.json"
        if s.is_dir() and not s.is_symlink() and cfg.exists():
            c = read_json(cfg, {}) or {}
            sites.append({
                "name": s.name,
                "maintenance": bool(c.get("maintenance_mode")),
                "paused": bool(c.get("pause_scheduler")),
                "hostName": c.get("host_name"),
            })
    units = unit_states(name)
    dev_pid = dev_server_pid(path)
    web_port = common.get("webserver_port")
    if units and any(u["active"] == "active" for u in units["units"]):
        mode = "production"
    elif dev_pid:
        mode = "dev"
    else:
        mode = "stopped"
    return {
        "name": name,
        "kind": "host",
        "path": str(path),
        "frappeVersion": next((a["version"] for a in apps if a["name"] == "frappe"), None),
        "frappeBranch": next((a["branch"] for a in apps if a["name"] == "frappe"), None),
        "webPort": web_port,
        "socketioPort": common.get("socketio_port"),
        "webUp": port_open(web_port),
        "mode": mode,
        "devPid": dev_pid,
        "production": units,
        "apps": apps,
        "sites": sites,
        "busy": job_running_for(name) is not None,
    }


def benches(fresh=False):
    with _cache_lock:
        if not fresh and time.time() - _cache["at"] < 15 and _cache["benches"]:
            return _cache["benches"]
    paths = find_bench_paths()
    result = [bench_summary(p, paths) for p in paths]
    result += [container_summary(d) for d in container_dirs()]
    warm_branches([a["remote"] for b in result if b.get("kind") == "container" for a in b["apps"] if a.get("remote")])
    with _cache_lock:
        _cache.update(at=time.time(), benches=result)
    return result


# ---------------------------------------------------------------- resources

def _role(args):
    a = " ".join(args)
    if "gunicorn" in a:
        return "web"
    if "socketio" in a or "realtime" in a:
        return "socketio"
    if "redis-server" in a or "redis_" in a:
        return "redis-cache" if "cache" in a else "redis-queue" if "queue" in a else "redis"
    if "schedule" in a:
        return "scheduler"
    if "worker" in a:
        return "worker"
    if "honcho" in a or a.endswith("bench start") or " start" in a and "bench" in a:
        return "bench start"
    if "watch" in a or "esbuild" in a:
        return "watch"
    return Path(args[0]).name if args else "other"


def _proc_ticks(pid):
    try:
        f = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return int(f[11]) + int(f[12])
    except (OSError, IndexError, ValueError):
        return None


def host_processes(paths):
    """Processes of host benches: (bench, role) -> rss bytes, cpu %, count."""
    roots = {str(p): p.name for p in paths}
    procs = []
    for d in Path("/proc").iterdir():
        if not d.name.isdigit():
            continue
        try:
            if d.stat().st_uid != os.getuid():
                continue
            args = (d / "cmdline").read_bytes().decode(errors="replace").split("\0")
            args = [x for x in args if x]
            cwd = os.readlink(d / "cwd")
            rss = 0
            for line in (d / "status").read_text().splitlines():
                if line.startswith("VmRSS:"):
                    rss = int(line.split()[1]) * 1024
        except OSError:
            continue
        role = _role(args)
        known = role in ("web", "socketio", "redis-cache", "redis-queue", "redis", "scheduler", "worker", "bench start", "watch")
        line = " ".join(args)
        # A bench's own processes: its path on the command line, or a known
        # bench process started from inside it (not shells or editors there).
        # Only a bench's own processes (web, workers, redis, ...), never other
        # programs that happen to run from inside its folder.
        bench = next((n for r, n in roots.items() if known and (f"{r}/" in line or cwd == r or cwd.startswith(r + "/"))), None) if known else None
        if bench and rss:
            procs.append([int(d.name), bench, role, rss])
    t0 = {p[0]: _proc_ticks(p[0]) for p in procs}
    time.sleep(0.5)
    hz = os.sysconf("SC_CLK_TCK")
    out = {}
    for pid, bench, role, rss in procs:
        a, b = t0.get(pid), _proc_ticks(pid)
        cpu = (b - a) / hz / 0.5 * 100 if a is not None and b is not None else 0.0
        k = (bench, role)
        e = out.setdefault(k, {"bench": bench, "process": role, "count": 0, "memory": 0, "cpu": 0.0})
        e["count"] += 1
        e["memory"] += rss
        e["cpu"] += cpu
    return list(out.values())


def _bytes(text):
    m = re.match(r"([\d.]+)\s*([KMGT]?i?B)", text.strip())
    if not m:
        return 0
    mult = {"B": 1, "KB": 1e3, "MB": 1e6, "GB": 1e9, "KiB": 1024, "MiB": 1024**2, "GiB": 1024**3, "TiB": 1024**4}
    return int(float(m.group(1)) * mult.get(m.group(2), 1))


def container_processes():
    code, out = run(["docker", "stats", "--no-stream", "--format", "{{json .}}"], timeout=30)
    rows = []
    if code != 0:
        return rows
    names = {d.name for d in container_dirs()}
    for line in out.splitlines():
        try:
            st = json.loads(line)
        except ValueError:
            continue
        n = st.get("Name", "")
        b = next((x for x in sorted(names, key=len, reverse=True) if n.startswith(f"bench-{x}-")), None)
        if not b:
            continue
        rows.append({
            "bench": b,
            "process": re.sub(r"-\d+$", "", n[len(f"bench-{b}-"):]),
            "count": 1,
            "memory": _bytes(st.get("MemUsage", "0B").split("/")[0]),
            "cpu": float(st.get("CPUPerc", "0%").rstrip("%") or 0),
        })
    return rows


def _du(path):
    code, out = run(["du", "-sb", str(path)], timeout=300)
    try:
        return int(out.split()[0])
    except (IndexError, ValueError):
        return None


def host_disk(path):
    p = Path(path)
    common = read_json(p / "sites/common_site_config.json", {}) or {}
    sites, apps = {}, {}
    for site in sorted((p / "sites").glob("*/site_config.json")):
        conf = read_json(site, {}) or {}
        db = conf.get("db_name")
        size = None
        if db and conf.get("db_password"):
            env = bench_env(None)
            env["MYSQL_PWD"] = conf["db_password"]
            try:
                r = subprocess.run(
                    ["mariadb", "-h", str(conf.get("db_host") or common.get("db_host") or "127.0.0.1"),
                     "-P", str(conf.get("db_port") or common.get("db_port") or 3306), "-u", conf.get("db_user") or db,
                     "-N", "-e", f"SET STATEMENT max_statement_time=20 FOR SELECT COALESCE(SUM(data_length+index_length),0) FROM information_schema.tables WHERE table_schema='{db}'"],
                    capture_output=True, text=True, timeout=30, env=env)
                size = int(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip().isdigit() else None
            except (OSError, subprocess.TimeoutExpired):
                pass
        sites[site.parent.name] = {"database": size, "files": _du(site.parent)}
    for app in sorted((p / "apps").iterdir()) if (p / "apps").is_dir() else []:
        if app.is_dir():
            apps[app.name] = _du(app)
    return {"sites": sites, "apps": apps, "total": _du(p)}


def container_disk(d):
    sites, apps = {}, {}
    if not (d / "release.json").exists():
        return {"sites": sites, "apps": apps, "total": None}
    code, out = run(compose(d) + ["exec", "-T", "web", "sh", "-c",
                    'cd /home/frappe/frappe-bench && for s in sites/*/site_config.json; do s=${s%/site_config.json}; '
                    'echo "site ${s#sites/} $(du -sb $s | cut -f1) $(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get(\'db_name\',\'\'))" $s/site_config.json 2>/dev/null)"; done; '
                    'for a in apps/*/; do a=${a%/}; echo "app ${a#apps/} $(du -sb $a | cut -f1)"; done; true'], cwd=d, timeout=300)
    dbs = {}
    for line in out.splitlines():
        f = line.split()
        if len(f) >= 3 and f[0] == "app":
            apps[f[1]] = int(f[2]) if f[2].isdigit() else None
        elif len(f) >= 3 and f[0] == "site":
            sites[f[1]] = {"database": None, "files": int(f[2]) if f[2].isdigit() else None}
            if len(f) > 3:
                dbs[f[3]] = f[1]
    if dbs:
        root = env_file(d).get("DB_ROOT_PASSWORD", "")
        code, out = run(compose(d) + ["exec", "-T", "-e", f"MYSQL_PWD={root}", "db", "mariadb", "-uroot", "-N", "-e",
                        "SET STATEMENT max_statement_time=40 FOR SELECT table_schema, SUM(data_length+index_length) FROM information_schema.tables GROUP BY table_schema"], cwd=d, timeout=60)
        for line in out.splitlines():
            f = line.split()
            if len(f) == 2 and f[0] in dbs and f[1].isdigit():
                sites[dbs[f[0]]]["database"] = int(f[1])
    tag = env_file(d).get("BENCH_IMAGE")
    code, size = run(["docker", "image", "inspect", "-f", "{{.Size}}", tag], timeout=30) if tag else (1, "")
    return {"sites": sites, "apps": apps, "total": int(size) if code == 0 and size.isdigit() else None}


_disk = {"at": 0.0, "data": {}, "running": False}
_disk_lock = threading.Lock()
DISK_TTL = 600


def _refresh_disk():
    # Containers first (quick), then each host bench as it finishes.
    try:
        for d in container_dirs():
            r = container_disk(d)
            with _disk_lock:
                _disk["data"] = dict(_disk["data"], **{d.name: r})
        for p in find_bench_paths():
            r = host_disk(p)
            with _disk_lock:
                _disk["data"] = dict(_disk["data"], **{p.name: r})
    finally:
        with _disk_lock:
            _disk.update(at=time.time(), running=False)


def disk_usage():
    """Sizes take a while (du, database queries): served from a cache that
    refreshes in the background."""
    with _disk_lock:
        stale = time.time() - _disk["at"] > DISK_TTL
        if stale and not _disk["running"]:
            _disk["running"] = True
            threading.Thread(target=_refresh_disk, daemon=True).start()
        return _disk["data"], _disk["at"] or None


_res = {"at": 0.0, "data": None}
_res_lock = threading.Lock()


def resources():
    with _res_lock:
        if _res["data"] and time.time() - _res["at"] < 10:
            fresh = _res["data"]
        else:
            fresh = None
    if fresh is None:
        mem = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            k, v = line.split(":", 1)
            mem[k] = int(v.split()[0]) * 1024
        load = os.getloadavg()
        procs = host_processes(find_bench_paths()) + container_processes()
        procs.sort(key=lambda r: -r["memory"])
        fresh = {
            "server": {"memoryTotal": mem.get("MemTotal", 0), "memoryUsed": mem.get("MemTotal", 0) - mem.get("MemAvailable", 0),
                       "cpus": os.cpu_count() or 1, "load": [round(x, 2) for x in load]},
            "processes": [dict(r, cpu=round(r["cpu"], 1)) for r in procs],
        }
        with _res_lock:
            _res.update(at=time.time(), data=fresh)
    disk, disk_at = disk_usage()
    return dict(fresh, disk=disk, diskAt=disk_at)


def get_bench(name):
    for b in benches():
        if b["name"] == name:
            return b
    for b in benches(fresh=True):
        if b["name"] == name:
            return b
    raise HttpError(404, "No such bench")


def site_apps(bench, site):
    code, out = run([BENCH_CLI, "--site", site, "list-apps", "--format", "json"], cwd=bench["path"], timeout=60)
    if code != 0:
        raise HttpError(502, "Could not read the site's apps")
    try:
        data = json.loads(out[out.index("{"):])
        apps = data.get(site, data)
        if isinstance(apps, dict):
            apps = list(apps.keys())
        return [a if isinstance(a, str) else a.get("app") or a.get("name") for a in apps]
    except (ValueError, AttributeError):
        return [line.split()[0] for line in out.splitlines() if line.strip()]


# ---------------------------------------------------------------- containerised benches

def container_dirs():
    if not CONTAINER_ROOT.is_dir():
        return []
    return sorted(d for d in CONTAINER_ROOT.iterdir() if (d / "compose.yml").exists() and (d / "build/src/apps.json").exists())


# ---- Platform mail passwords (Stalwart + SnappyMail) -------------------------
# The platform's .env stays the record of every mail password; each change is
# applied, then checked with a real sign-in before .env is updated.
UPANDE_DIR = HOME / ".upande-cloud"
UPANDE_COMPOSE = ["docker", "compose", "-p", "upande", "-f", "docker-compose.yml",
                  "-f", "docker-compose.prod.yml", "-f", "docker-compose.public.yml"]
_MAIL_LOCK = threading.Lock()
SNAPPY_SET_ADMIN = r"""
$pw = rtrim(stream_get_contents(STDIN), "\n");
$f = "/var/lib/snappymail/_data_/_default_/configs/application.ini";
$s = file_get_contents($f);
$h = password_hash($pw, PASSWORD_DEFAULT);
$n = preg_replace_callback('/^admin_password = ".*"$/m', function () use ($h) { return 'admin_password = "' . $h . '"'; }, $s, 1, $c);
if ($c !== 1) { fwrite(STDERR, "admin_password not found"); exit(2); }
file_put_contents($f, $n);
@unlink("/var/lib/snappymail/_data_/_default_/admin_password.txt");
$ok = preg_match('/^admin_password = "(.*)"$/m', file_get_contents($f), $m) && password_verify($pw, $m[1]);
echo $ok ? "ok" : "mismatch";
"""


def _env_read():
    out = {}
    for line in (UPANDE_DIR / ".env").read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v
    return out


def _env_write(key, value):
    path = UPANDE_DIR / ".env"
    lines = path.read_text().splitlines()
    for i, line in enumerate(lines):
        if line.startswith(key + "="):
            lines[i] = f"{key}={value}"
            break
    else:
        lines.append(f"{key}={value}")
    tmp = path.with_name(".env.tmp")
    tmp.write_text("\n".join(lines) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _stalwart_ip():
    code, ip = run(["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", "stalwart"])
    if code != 0 or not ip:
        raise HttpError(503, "The mail server is not running")
    return ip.split()[0]


def _jmap(user, password, calls, timeout=15):
    import base64
    req = Request(
        f"http://{_stalwart_ip()}:8080/jmap/",
        data=json.dumps({"using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], "methodCalls": calls}).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()},
        method="POST",
    )
    try:
        with urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())["methodResponses"]
    except Exception as e:  # noqa: BLE001 — reported to the caller
        code = getattr(e, "code", None)
        if code in (401, 403):
            raise HttpError(502, "The mail server refused the recovery admin login")
        raise HttpError(502, f"Could not reach the mail server: {e}")


def _set_mail_admin(env, pw):
    email = env.get("MAIL_POSTMASTER_EMAIL", "")
    user, rpw = env.get("MAIL_ADMIN_USER", "admin"), env.get("MAIL_ADMIN_PASSWORD", "")
    res = _jmap(user, rpw, [["x:Account/get", {"accountId": "b", "ids": None, "properties": ["id", "emailAddress", "credentials"]}, "0"]])
    acct = next((a for a in res[0][1].get("list", []) if a.get("emailAddress") == email), None)
    if not acct:
        raise HttpError(404, f"Mail account {email} not found")
    key = next((k for k, c in (acct.get("credentials") or {}).items() if c.get("@type") == "Password"), None)
    if key is None:
        raise HttpError(409, f"{email} has no password credential")
    res = _jmap(user, rpw, [["x:Account/set", {"accountId": "b", "update": {acct["id"]: {f"credentials/{key}/secret": pw}}}, "0"]])
    body = res[0][1]
    if acct["id"] not in (body.get("updated") or {}):
        raise HttpError(502, f"The mail server did not save the password: {json.dumps(body.get('notUpdated') or body)[:200]}")
    _jmap(email, pw, [["x:Account/get", {"accountId": "b", "ids": [acct["id"]], "properties": ["id"]}, "0"]])
    _env_write("MAIL_POSTMASTER_PASSWORD", pw)


def _set_webmail_admin(pw):
    p = subprocess.run(["docker", "exec", "-i", "webmail", "php", "-r", SNAPPY_SET_ADMIN],
                       input=pw + "\n", capture_output=True, text=True, timeout=30)
    if p.returncode != 0 or p.stdout.strip() != "ok":
        raise HttpError(502, f"Could not set the webmail admin password: {(p.stderr or p.stdout).strip()[:200]}")
    _env_write("MAIL_WEBMAIL_ADMIN_PASSWORD", pw)


def _up_stalwart():
    p = subprocess.run(UPANDE_COMPOSE + ["up", "-d", "stalwart"], cwd=UPANDE_DIR, capture_output=True, text=True,
                       timeout=180, env=bench_env(None))
    if p.returncode != 0:
        raise HttpError(502, f"Could not restart the mail server: {p.stderr.strip()[-300:]}")


def _set_recovery_admin(env, pw):
    if ":" in pw:
        raise HttpError(400, "The recovery password cannot contain ':'")
    old = env.get("MAIL_ADMIN_PASSWORD", "")
    user = env.get("MAIL_ADMIN_USER", "admin")
    _env_write("MAIL_ADMIN_PASSWORD", pw)
    try:
        _up_stalwart()
        last = None
        for _ in range(30):
            time.sleep(2)
            try:
                _jmap(user, pw, [["x:Account/get", {"accountId": "b", "ids": [], "properties": ["id"]}, "0"]], timeout=5)
                return
            except HttpError as e:
                last = e
        raise last or HttpError(502, "The mail server did not come back")
    except HttpError:
        _env_write("MAIL_ADMIN_PASSWORD", old)
        try:
            _up_stalwart()
        except HttpError:
            pass
        raise


def mail_password(body):
    target, pw = body.get("target"), body.get("password")
    if not isinstance(pw, str) or len(pw) < 8 or len(pw) > 128 or any(c in pw for c in "\r\n\0"):
        raise HttpError(400, "The password must be 8 to 128 characters on one line")
    if target not in ("mail-admin", "webmail-admin", "recovery"):
        raise HttpError(400, "Unknown mail password")
    if not _MAIL_LOCK.acquire(blocking=False):
        raise HttpError(409, "Another mail password change is running")
    try:
        env = _env_read()
        if target == "mail-admin":
            _set_mail_admin(env, pw)
        elif target == "webmail-admin":
            _set_webmail_admin(pw)
        else:
            _set_recovery_admin(env, pw)
        return {"ok": True, "target": target}
    finally:
        _MAIL_LOCK.release()


def compose(d):
    return ["docker", "compose", "--env-file", str(d / ".env"), "-f", str(d / "compose.yml")]


def env_file(d):
    out = {}
    try:
        for line in (d / ".env").read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                out[k.strip()] = v
    except OSError:
        pass
    return out


def set_env(d, key, value):
    lines = (d / ".env").read_text().splitlines()
    found = False
    for i, line in enumerate(lines):
        if line.startswith(f"{key}="):
            lines[i] = f"{key}={value}"
            found = True
    if not found:
        lines.append(f"{key}={value}")
    (d / ".env").write_text("\n".join(lines) + "\n")


def apps_spec(d):
    return read_json(d / "build/src/apps.json", []) or []


def write_apps_spec(d, spec):
    (d / "build/src/apps.json").write_text(json.dumps(spec, indent=2) + "\n")


def container_states(d):
    code, out = run(compose(d) + ["ps", "-a", "--format", "json"], cwd=d, timeout=20)
    states = {}
    if code == 0 and out:
        rows = []
        try:
            rows = json.loads(out) if out.startswith("[") else [json.loads(l) for l in out.splitlines() if l.strip()]
        except ValueError:
            rows = []
        for r in rows:
            states[r.get("Service")] = r.get("State")
    return states


def container_sites(d):
    code, out = run(compose(d) + ["exec", "-T", "web", "python3", "-c",
                    "import json,os\n"
                    "for s in sorted(os.listdir('sites')):\n"
                    "  p=os.path.join('sites',s,'site_config.json')\n"
                    "  if os.path.isfile(p) and not os.path.islink(os.path.join('sites',s)):\n"
                    "    c=json.load(open(p))\n"
                    "    print(s, int(bool(c.get('maintenance_mode'))), int(bool(c.get('pause_scheduler'))))"], cwd=d, timeout=30)
    rows = []
    for line in out.splitlines() if code == 0 else []:
        f = line.split()
        if len(f) == 3:
            rows.append({"name": f[0], "maintenance": f[1] == "1", "paused": f[2] == "1", "hostName": None})
    return rows


def container_summary(d):
    name = d.name
    release = read_json(d / "release.json", {}) or {}
    built = {a["name"]: a for a in release.get("apps", [])}
    spec = apps_spec(d)
    apps = []
    for a in spec:
        b = built.get(a["name"], {})
        apps.append({
            "name": a["name"],
            "branch": b.get("branch") or a.get("branch"),
            "commit": b.get("commit"),
            "remote": a.get("url"),
            "dirty": False,
            "version": b.get("version"),
            "wantBranch": a.get("branch"),
            "pending": (not b) or b.get("branch") != a.get("branch") or b.get("url") != a.get("url"),
        })
    latest = read_json(d / "updates.json", {}) or {}
    for a in apps:
        head = (latest.get(a["name"]) or {}).get(a["wantBranch"] or "")
        a["latest"] = head[:7] if head else None
        a["updateAvailable"] = bool(head and a["commit"] and not head.startswith(a["commit"]))
    states = container_states(d)
    web_up = states.get("web") == "running"
    units = [{"unit": svc, "role": svc, "active": "active" if st == "running" else (st or "missing")} for svc, st in sorted(states.items())]
    frappe = built.get("frappe", {})
    return {
        "name": name,
        "kind": "container",
        "path": str(d),
        "frappeVersion": frappe.get("version"),
        "frappeBranch": frappe.get("branch"),
        "webPort": None,
        "socketioPort": None,
        "webUp": web_up,
        "mode": "production" if web_up else "stopped",
        "devPid": None,
        "production": {"target": f"bench-{name}", "enabled": True, "units": units} if states else None,
        "apps": apps,
        "sites": container_sites(d) if web_up else [],
        "image": env_file(d).get("BENCH_IMAGE"),
        "release": {"image": release.get("image"), "builtAt": release.get("builtAt")} if release else None,
        "pendingDeploy": any(a["pending"] for a in apps) or len(built) != len(spec)
        or any(f.stat().st_mtime > (release.get("builtAt") or 0) for f in (d / "build/patches").glob("*/*.patch")),
        "busy": job_running_for(name) is not None,
    }


def site_rule(hosts):
    return " || ".join(f"Host(`{h}`)" for h in hosts) or "Host(`unused.invalid`)"


def add_site_host(d, domain):
    env = env_file(d)
    hosts = [h for h in env.get("SITE_HOSTS", "").split(",") if h]
    if domain not in hosts:
        hosts.append(domain)
    set_env(d, "SITE_HOSTS", ",".join(hosts))
    set_env(d, "SITE_RULE", site_rule(hosts))


def remove_site_host(d, domain):
    hosts = [h for h in env_file(d).get("SITE_HOSTS", "").split(",") if h and h != domain]
    set_env(d, "SITE_HOSTS", ",".join(hosts))
    set_env(d, "SITE_RULE", site_rule(hosts) if hosts else "Host(`unused.invalid`)")


def server_ip():
    """This server's public address: what the wildcard *.upandecloud.top points at."""
    ip = os.environ.get("PUBLIC_IP")
    if ip:
        return ip
    try:
        return socket.gethostbyname(f"ip-check-{uuid.uuid4().hex[:6]}.upandecloud.top")
    except OSError:
        return None


def dns_status(domain):
    try:
        found = sorted(set(socket.gethostbyname_ex(domain)[2]))
    except OSError:
        found = []
    want = server_ip()
    return {"found": found, "expected": want, "ok": bool(want and want in found)}


def container_domains(bench, site):
    """Extra domains of a container site: symlinks in sites/ pointing at it."""
    d = Path(bench["path"])
    code, out = run(compose(d) + ["exec", "-T", "web", "python3", "-c",
                    "import os\n"
                    "for s in sorted(os.listdir('sites')):\n"
                    "  p=os.path.join('sites',s)\n"
                    "  if os.path.islink(p): print(s, os.readlink(p))"], cwd=d, timeout=30)
    return [line.split()[0] for line in out.splitlines() if code == 0 and len(line.split()) == 2 and line.split()[1] == site]


_OUT_IP = {}


def outbound_ip(bench):
    """The address this bench's sites reach the internet from (what other
    servers see), asked of a public echo service from inside the bench; 1 h cache."""
    hit = _OUT_IP.get(bench["name"])
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    ip = None
    url = "https://api.ipify.org"
    if bench.get("kind") == "container" and bench.get("mode") == "production":
        d = Path(bench["path"])
        code, out = run(compose(d) + ["exec", "-T", "web", "curl", "-s", "-m", "6", url], cwd=d, timeout=15)
        ip = out.strip() if code == 0 else None
    else:
        try:
            with urlopen(Request(url, headers={"User-Agent": "bench-agent"}), timeout=6) as r:
                ip = r.read(64).decode().strip()
        except OSError:
            ip = None
    if ip and not re.match(r"^[0-9a-fA-F.:]{3,45}$", ip):
        ip = None
    if ip:
        _OUT_IP[bench["name"]] = (time.time(), ip)
    return ip


def site_domains(bench, site):
    if site not in {x["name"] for x in bench["sites"]}:
        raise HttpError(404, "No such site")
    extra = container_domains(bench, site) if bench.get("kind") == "container" else []
    rows = [{"domain": site, "primary": True, **dns_status(site)}]
    rows += [{"domain": x, "primary": False, **dns_status(x)} for x in extra]
    return {"domains": rows, "serverIp": server_ip(), "canAdd": bench.get("kind") == "container",
            "inboundIp": (rows[0]["found"] or [None])[0], "outboundIp": outbound_ip(bench)}


def new_password():
    import secrets
    return secrets.token_urlsafe(12)


def app_name_from_checkout(path):
    """The Python package a Frappe app installs (the folder holding hooks.py)."""
    for child in sorted(Path(path).iterdir()):
        if child.is_dir() and (child / "hooks.py").exists():
            return child.name
    return None


def deploy_steps(bench, update_apps=None, sites=None, full=False):
    """update_apps: apps to take fresh from their branch; the rest keep the
    code they run now. sites: sites to migrate afterwards (default: all)."""
    d = Path(bench["path"])
    name = bench["name"]
    spec = apps_spec(d)
    new_src = d / "build/src.next"
    tag = f"upande-bench/{name}:build-{time.strftime('%Y%m%d-%H%M%S')}"
    all_sites = [s["name"] for s in bench["sites"]]
    sites = all_sites if sites is None else [s for s in all_sites if s in sites]
    release = read_json(d / "release.json", {}) or {}
    built = {a["name"]: a for a in release.get("apps", [])}
    forced = {a["name"] for a in bench["apps"] if a.get("pending") and a["name"] not in built}
    update = set(forced) | (set(a["name"] for a in spec) if update_apps is None else set(update_apps))
    meta = {}
    changed = set()
    out = {"image": tag, "chain": 0}

    def undo(job):
        if out.get("swapped"):
            return
        if out.get("old_image"):
            set_env(d, "BENCH_IMAGE", out["old_image"])
            job.add(f"BENCH_IMAGE back to {out['old_image']}")
        prev, cur = d / "build/src.prev", d / "build/src"
        if out.get("cloned") and prev.is_dir():
            subprocess.run(["rm", "-rf", str(cur)], check=False)
            prev.rename(cur)
            job.add("source put back to the running release")
        job.add("the running release was not touched")

    def clone(job):
        job.cancel_before = "switch image"
        job.on_fail.append(undo)
        if new_src.exists():
            subprocess.run(["rm", "-rf", str(new_src)], check=True)
        new_src.mkdir(parents=True)
        for a in spec:
            target = new_src / a["name"]
            current = d / "build/src" / a["name"]
            if a["name"] not in update and current.is_dir() and a["name"] in built:
                job.add(f"keep {a['name']} at {built[a['name']]['commit']}")
                subprocess.run(["cp", "-a", str(current), str(target)], check=True)
                if apply_saved_patches(job, d, a["name"], target):
                    changed.add(a["name"])
                meta[a["name"]] = built[a["name"]]
                continue
            job.add(f"clone {a['url']} ({a['branch']})")
            p = subprocess.run(["git", "clone", "--depth", "1", "--branch", a["branch"], a["url"], str(target)],
                               capture_output=True, text=True, env=bench_env(None))
            if p.returncode != 0:
                raise RuntimeError(p.stderr.strip() or f"could not clone {a['url']}")
            real = app_name_from_checkout(target)
            if real and real != a["name"]:
                job.add(f"{a['name']} installs as {real}")
                target.rename(new_src / real)
                a["name"] = real
                target = new_src / real
            if apply_saved_patches(job, d, a["name"], target):
                changed.add(a["name"])
            commit = subprocess.run(["git", "-C", str(target), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
            if built.get(a["name"], {}).get("commit") != commit:
                changed.add(a["name"])
            version = None
            try:
                m = re.search(r"__version__\s*=\s*['\"]([^'\"]+)['\"]", (target / a["name"] / "__init__.py").read_text())
                version = m.group(1) if m else None
            except OSError:
                pass
            meta[a["name"]] = {"name": a["name"], "url": a["url"], "branch": a["branch"], "commit": commit, "version": version}
        (new_src / "apps.json").write_text(json.dumps(spec, indent=2) + "\n")
        old = d / "build/src"
        subprocess.run(["rm", "-rf", str(d / "build/src.prev")], check=True)
        old.rename(d / "build/src.prev")
        new_src.rename(old)
        out["cloned"] = True
        job.add(f"{len(spec)} apps ready to build")

    def stream(job, argv, cwd=None):
        p = job.proc = subprocess.Popen(argv, cwd=cwd, env=bench_env(None), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        text=True, bufsize=1, start_new_session=True)
        for line in p.stdout:
            job.add(line)
        code = p.wait()
        job.proc = None
        if code != 0:
            raise RuntimeError("cancelled" if job.cancelled else f"{argv[0]} {argv[1]} failed")

    def build(job):
        """Build on top of the running release when the app list is the same:
        only changed apps are copied in and reinstalled, then assets are rebuilt.
        A full build when apps were added or removed, or every 8th release."""
        base = env_file(d).get("BENCH_IMAGE") or release.get("image")
        same_apps = sorted(a["name"] for a in spec) == sorted(a["name"] for a in release.get("apps", []))
        has_base = bool(base) and run(["docker", "image", "inspect", base], timeout=30)[0] == 0
        chain = int(release.get("chain") or 0)
        if has_base and same_apps and chain < 8 and not full:
            if not changed:
                job.add(f"no app changed; reusing {base}")
                out.update(image=base, chain=chain)
                return
            names = [a["name"] for a in spec if a["name"] in changed]
            job.add(f"incremental build on {base}: {', '.join(names)}")
            ctx = d / "build/inc"
            subprocess.run(["rm", "-rf", str(ctx)], check=True)
            (ctx / "apps").mkdir(parents=True)
            for n in names:
                subprocess.run(["cp", "-a", str(d / "build/src" / n), str(ctx / "apps" / n)], check=True)
            loop = " ".join(names)
            (ctx / "Dockerfile").write_text(f"""FROM {base}
USER node
WORKDIR /home/frappe/frappe-bench
COPY --chown=node:node apps /tmp/new-apps
RUN --mount=type=cache,target=/home/node/.cache,uid=1000,gid=1000 \\
    set -e; export UV_LINK_MODE=copy; ln -sfn ../assets sites/assets; \\
    for app in {loop}; do \\
      [ -d apps/$app/node_modules ] && mv apps/$app/node_modules /tmp/nm-$app || true; \\
      rm -rf apps/$app && mv /tmp/new-apps/$app apps/$app; \\
      [ -d /tmp/nm-$app ] && mv /tmp/nm-$app apps/$app/node_modules || true; \\
      uv pip install --quiet --python env/bin/python -e apps/$app; \\
      if [ -f apps/$app/package.json ]; then (cd apps/$app && yarn install --prefer-offline --non-interactive --silent); fi; \\
    done; \\
    echo '{{"socketio_port": 9000}}' > sites/common_site_config.json; \\
    echo '{{}}' > assets/assets.json; echo '{{}}' > assets/assets-rtl.json; \\
    bench build --production; \\
    echo '{{}}' > sites/common_site_config.json; \\
    rm -f sites/assets; rm -rf /tmp/new-apps
""")
            stream(job, ["docker", "build", "-t", tag, str(ctx)])
            subprocess.run(["rm", "-rf", str(ctx)], check=False)
            out.update(image=tag, chain=chain + 1)
            return
        job.add("full build" + ("" if same_apps else " (apps added or removed)") + ("" if has_base else " (no previous image)"))
        (d / "build/.dockerignore").write_text("src.prev\nsrc.next\ninc\npatches\n")
        stream(job, ["docker", "build", "-t", tag, str(d / "build")])
        out.update(image=tag, chain=0)

    def switch_image(job):
        out["old_image"] = env_file(d).get("BENCH_IMAGE")
        set_env(d, "BENCH_IMAGE", out["image"])
        job.add(f"BENCH_IMAGE={out['image']}")

    def record(job):
        (d / "release.json").write_text(json.dumps({
            "image": out["image"], "chain": out["chain"], "builtAt": time.time(),
            "apps": [meta[a["name"]] for a in spec if a["name"] in meta],
        }, indent=2) + "\n")
        job.add("release recorded")

    project = f"bench-{name}"

    def containers(svc):
        code, out = run(["docker", "ps", "-q", "--no-trunc", "--filter", f"label=com.docker.compose.project={project}",
                         "--filter", f"label=com.docker.compose.service={svc}"], timeout=30)
        return set(out.split()) if code == 0 else set()

    def healthy(cid, svc):
        # With a healthcheck, wait for Docker's verdict: the router uses the same one.
        code, st = run(["docker", "inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{end}}", cid], timeout=15)
        if code == 0 and st:
            return st == "healthy"
        if svc == "web":
            host = all_sites[0] if all_sites else "localhost"
            argv = ["docker", "exec", cid, "curl", "-sf", "-o", "/dev/null", "-m", "5", "-H", f"Host: {host}",
                    "http://127.0.0.1:8000/api/method/ping"]
        else:
            argv = ["docker", "exec", cid, "sh", "-c", "exec 3<>/dev/tcp/127.0.0.1/9000 2>/dev/null || curl -s -o /dev/null -m 3 http://127.0.0.1:9000/"]
        return run(argv, timeout=15)[0] == 0

    def swap(svc):
        """Start the new release next to the old one, wait until it answers,
        then retire the old one: the router always has a live container."""
        def step(job):
            out["swapped"] = True  # from here on the new release is live; no undo
            old = containers(svc)
            if not old:
                code, res = run(compose(d) + ["up", "-d", "--no-deps", svc], cwd=d, timeout=300)
                job.add(res)
                if code != 0:
                    raise RuntimeError(f"could not start {svc}")
                return
            code, res = run(compose(d) + ["up", "-d", "--no-deps", "--no-recreate", "--scale", f"{svc}={len(old) + 1}", svc], cwd=d, timeout=300)
            job.add(res)
            fresh = containers(svc) - old
            if code != 0 or not fresh:
                raise RuntimeError(f"could not start the new {svc}; the old one keeps serving")
            cid = next(iter(fresh))
            for _ in range(90):
                if healthy(cid, svc):
                    break
                time.sleep(2)
            else:
                run(["docker", "rm", "-f", cid], timeout=60)
                raise RuntimeError(f"the new {svc} never answered; removed it, the old one keeps serving")
            job.add(f"new {svc} {cid[:12]} is answering")
            time.sleep(3)  # let the router pick it up before the old one leaves
            for c in old:
                run(["docker", "stop", "-t", "30", c], timeout=60)  # finishes in-flight requests
                run(["docker", "rm", c], timeout=60)
                job.add(f"old {svc} {c[:12]} retired")
            run(compose(d) + ["up", "-d", "--no-deps", "--no-recreate", "--scale", f"{svc}=1", svc], cwd=d, timeout=120)
        return step

    # Zero downtime: the old containers serve until the new ones answer.
    # Migrations run in a one-off container of the new image; no backups.
    steps = [
        ("clone apps", clone),
        ("build image", build),
        ("switch image", switch_image),
    ]
    for s in sites:
        steps.append((f"bench --site {s} migrate", compose(d) + ["run", "--rm", "--no-deps", "-T", "-l", "traefik.enable=false",
                                                                  "web", "bench", "--site", s, "migrate"]))
    steps += [
        ("swap web", swap("web")),
        ("swap socketio", swap("socketio")),
        ("restart workers", compose(d) + ["up", "-d", "--no-deps", "schedule", "worker"]),
        ("record release", record),
    ]
    return steps


PATCH_MAX = 2 * 1024 * 1024


def read_patch(body):
    """Patch text from the request, or fetched from an https URL."""
    text = body.get("patch")
    url = str(body.get("url") or "").strip()
    if not text and url:
        if not url.startswith("https://"):
            raise HttpError(400, "Use an https:// link")
        try:
            with urlopen(Request(url, headers={"User-Agent": "upande-bench-agent"}), timeout=30) as r:
                text = r.read(PATCH_MAX + 1).decode("utf-8", errors="replace")
        except OSError as e:
            raise HttpError(502, f"Could not download the patch: {e}")
    if not isinstance(text, str) or not text.strip():
        raise HttpError(400, "Paste a patch or give its link")
    if len(text) > PATCH_MAX:
        raise HttpError(400, "Patch is larger than 2 MB")
    if "diff --git" not in text and not re.search(r"^--- ", text, re.M):
        raise HttpError(400, "That is not a git patch")
    return text if text.endswith("\n") else text + "\n"


def git_apply(folder, patch_file, check=False):
    argv = ["git", "-C", str(folder), "apply", "--whitespace=nowarn"] + (["--check"] if check else []) + [str(patch_file)]
    p = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    return p.returncode, (p.stderr or p.stdout).strip()


def apply_saved_patches(job, d, app, folder):
    """Apply build/patches/<app>/*.patch not yet in this checkout."""
    pdir = d / "build/patches" / app
    if not pdir.is_dir():
        return 0
    applied = 0
    marker = folder / ".upande-patches"
    done = set(marker.read_text().split()) if marker.exists() else set()
    for f in sorted(pdir.glob("*.patch")):
        if f.name in done:
            continue
        code, err = git_apply(folder, f)
        if code != 0:
            raise RuntimeError(f"patch {f.name} for {app} no longer applies: {err}")
        done.add(f.name)
        applied += 1
        job.add(f"applied {f.name} to {app}")
    marker.write_text("\n".join(sorted(done)) + "\n")
    return applied


def branch_major(branch):
    m = re.match(r"version-(\d+)", branch or "")
    return int(m.group(1)) if m else 99  # develop / main are the newest


def quiet_site_steps(d, site):
    """Before a site's database is dropped (reset, restore): pause the
    background workers and close the site's open database connections, or the
    drop waits forever on a lock. Returns (before, after) steps; the workers
    also come back if the job fails."""
    root = env_file(d).get("DB_ROOT_PASSWORD", "")

    def pause(job):
        job.on_fail.append(lambda j: run(compose(d) + ["up", "-d", "--no-deps", "schedule", "worker"], cwd=d, timeout=180))
        code, out = run(compose(d) + ["stop", "schedule", "worker"], cwd=d, timeout=180)
        job.add(out)

    def close(job):
        code, out = run(compose(d) + ["exec", "-T", "web", "cat", f"sites/{site}/site_config.json"], cwd=d, timeout=30)
        try:
            db = json.loads(out).get("db_name") if code == 0 else None
        except ValueError:
            db = None
        if not db or not re.match(r"^[A-Za-z0-9_]+$", db):
            job.add("no database name found; skipping")
            return
        sql = ("SELECT GROUP_CONCAT(CONCAT('KILL ', id, ';') SEPARATOR ' ') FROM information_schema.processlist "
               f"WHERE user='{db}' OR db='{db}'")
        db_exec = compose(d) + ["exec", "-T", "-e", f"MYSQL_PWD={root}", "db", "mariadb", "-uroot", "-N"]
        code, kills = run(db_exec + ["-e", sql], cwd=d, timeout=30)
        kills = kills.strip()
        if code == 0 and kills and kills != "NULL":
            run(db_exec + ["-e", kills], cwd=d, timeout=30)
            job.add(f"closed {kills.count('KILL')} connection(s)")

    before = [("pause background workers", pause), ("close the site's database connections", close)]
    after = [("start background workers", compose(d) + ["up", "-d", "--no-deps", "schedule", "worker"])]
    return before, after


def container_action(bench, name, body):
    d = Path(bench["path"])
    site_names = {s["name"] for s in bench["sites"]}
    app_names = {a["name"] for a in bench["apps"]}
    exec_web = compose(d) + ["exec", "-T", "web"]

    def need_site():
        site = str(body.get("site", ""))
        if not SITE_RE.match(site) or site not in site_names:
            raise HttpError(400, "Unknown site")
        return site

    def edit_spec(fn, title):
        spec = apps_spec(d)
        fn(spec)
        write_apps_spec(d, spec)
        with _cache_lock:
            _cache["at"] = 0
        return None  # saved; nothing to run until the next deploy

    if name == "set-branch":
        app, branch = str(body.get("app", "")), str(body.get("branch", "")).strip()
        if app not in app_names:
            raise HttpError(400, "Unknown app")
        if not BRANCH_RE.match(branch):
            raise HttpError(400, "Invalid branch")
        built = next((a for a in (read_json(d / "release.json", {}) or {}).get("apps", []) if a["name"] == app), None)
        if (app in ("frappe", "erpnext") and built and bench["sites"] and branch_major(branch) < branch_major(built.get("branch"))
                and not body.get("allowDowngrade")):
            raise HttpError(409, f"The sites on {bench['name']} are on {built['branch']} and cannot go down to {branch}")
        url = next(a["remote"] for a in bench["apps"] if a["name"] == app)
        code, out = run(["git", "ls-remote", "--heads", url, branch], timeout=30)
        if code != 0 or not out:
            raise HttpError(400, f"Branch {branch} not found in {url}")
        remember_head(d, app, branch, out.split()[0])

        def fn(spec):
            for a in spec:
                if a["name"] == app:
                    a["branch"] = branch
        return edit_spec(fn, f"Set {app} to {branch}")

    if name == "add-app":
        url, branch = str(body.get("url", "")).strip().removesuffix("/"), str(body.get("branch", "")).strip()
        if not GIT_URL_RE.match(url):
            raise HttpError(400, "Use an https:// git URL")
        if not branch:
            branch = bench.get("frappeBranch") or "develop"
        if not BRANCH_RE.match(branch):
            raise HttpError(400, "Invalid branch")
        code, out = run(["git", "ls-remote", "--heads", url, branch], timeout=30)
        if code != 0 or not out:
            raise HttpError(400, f"Branch {branch} not found in {url}")
        guess = re.sub(r"[^a-z0-9_]", "_", url.rsplit("/", 1)[-1].removesuffix(".git").lower())
        remember_head(d, guess, branch, out.split()[0])
        if guess in app_names or any(a.get("url", "").removesuffix(".git") == url.removesuffix(".git") for a in apps_spec(d)):
            raise HttpError(409, "That app is already on this bench")
        return edit_spec(lambda spec: spec.append({"name": guess, "url": url, "branch": branch}), f"Add app {guess}")

    if name == "deploy":
        apps = body.get("apps")
        sites = body.get("sites")
        if apps is not None and (not isinstance(apps, list) or any(a not in app_names for a in apps)):
            raise HttpError(400, "Unknown app")
        if sites is not None and (not isinstance(sites, list) or any(s not in site_names for s in sites)):
            raise HttpError(400, "Unknown site")
        # Frappe cannot migrate a site down to an older major version.
        # A downgrade only on request: existing sites are then not migrated
        # (their databases are newer than the code), and the image is built fresh.
        major = branch_major
        release = read_json(d / "release.json", {}) or {}
        downgrade = False
        for b in release.get("apps", []):
            want = next((a for a in apps_spec(d) if a["name"] == b["name"]), None)
            if b["name"] in ("frappe", "erpnext") and want and major(want["branch"]) < major(b["branch"]):
                if not body.get("allowDowngrade"):
                    raise HttpError(409, f"{b['name']} would go from {b['branch']} down to {want['branch']}; sites cannot be migrated to an older version")
                downgrade = True
        if downgrade:
            sites = []
        forced = [a["name"] for a in bench["apps"] if a.get("pending") and not a.get("commit")]
        updating = sorted(set(apps or []) | set(forced)) if apps is not None else sorted(app_names)
        if not updating:
            raise HttpError(400, "Pick at least one app to update")
        title = f"Deploy {', '.join(updating)}" + (" (downgrade)" if downgrade else "")
        return start_job(bench, title, deploy_steps(bench, apps, sites))

    if name == "check-updates":
        def step(job):
            out = {}
            for a in apps_spec(d):
                code, line = run(["git", "ls-remote", "--heads", a["url"], a["branch"]], timeout=40)
                head = line.split()[0] if code == 0 and line else None
                out[a["name"]] = {a["branch"]: head} if head else {}
                job.add(f"{a['name']} {a['branch']}: {head[:7] if head else 'not found'}")
            (d / "updates.json").write_text(json.dumps(out, indent=2) + "\n")
        return start_job(bench, "Fetch updates", [("git ls-remote", step)])

    if name == "new-site":
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        domain = str(body.get("site", "")).strip().lower()
        if not DOMAIN_RE.match(domain):
            raise HttpError(400, "Use a full domain, e.g. acme.upandecloud.top")
        if domain in site_names:
            raise HttpError(409, "That site already exists")
        apps = [a for a in (body.get("apps") or []) if isinstance(a, str)]
        for a in apps:
            if a not in app_names or a == "frappe":
                raise HttpError(400, f"Unknown app {a}")
        password = new_password()
        root = env_file(d).get("DB_ROOT_PASSWORD", "")
        argv = exec_web + ["bench", "new-site", domain, "--db-root-password", root, "--admin-password", password,
                           "--no-mariadb-socket", "--mariadb-user-host-login-scope=%"]
        for a in apps:
            argv += ["--install-app", a]

        def route(job):
            add_site_host(d, domain)
            job.add(f"routing {domain}")
        job = start_job(bench, f"New site {domain}", site=domain, steps=[
            (f"bench new-site {domain}" + "".join(f" --install-app {a}" for a in apps), argv),
            ("add the domain", route),
            ("docker compose up -d web socketio", compose(d) + ["up", "-d", "web", "socketio"]),
        ])
        job.secret = password
        return job

    if name == "apply-patch":
        app = str(body.get("app", ""))
        if app not in app_names:
            raise HttpError(400, "Unknown app")
        text = read_patch(body)
        pdir = d / "build/patches" / app
        pdir.mkdir(parents=True, exist_ok=True)
        f = pdir / f"{time.strftime('%Y%m%d-%H%M%S')}.patch"
        f.write_text(text)
        current = d / "build/src" / app
        if current.is_dir():
            code, err = git_apply(current, f, check=True)
            if code != 0:
                f.unlink()
                raise HttpError(409, f"The patch does not apply to {app}: {err[:300]}")
        with _cache_lock:
            _cache["at"] = 0
        return None  # saved; applied at the next deploy

    if name == "remove-app":
        app = str(body.get("app", ""))
        if app not in app_names:
            raise HttpError(400, "Unknown app")
        if app == "frappe":
            raise HttpError(400, "frappe cannot be removed")
        if site_names and bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        on = [s for s in site_names if app in container_site_apps(bench, s)]
        if on:
            raise HttpError(409, f"Uninstall {app} from {', '.join(sorted(on))} first")
        return edit_spec(lambda spec: spec.__setitem__(slice(None), [a for a in spec if a["name"] != app]), f"Remove {app}")

    if name == "delete-backup":
        site = need_site()
        stamp = str(body.get("backup", ""))
        if not BACKUP_ID_RE.match(stamp):
            raise HttpError(400, "Unknown backup")
        if not any(f["name"].startswith(stamp + "-") for f in site_backups(bench, site)):
            raise HttpError(404, "No such backup")
        return start_job(bench, f"Delete backup {stamp} of {site}", [(f"delete {stamp}-*", delete_backup_step(bench, site, stamp))], site=site)

    if name in ("restore-backup", "drop-site"):
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        site = need_site()
        root = env_file(d).get("DB_ROOT_PASSWORD", "")
        if name == "restore-backup":
            stamp = str(body.get("backup", ""))
            files = [f["name"] for f in site_backups(bench, site) if f["name"].startswith(stamp + "-")] if BACKUP_ID_RE.match(stamp) else []
            sql = next((f for f in files if "-database.sql" in f), None)
            if not sql:
                raise HttpError(404, "No such backup")
            folder = f"/home/frappe/frappe-bench/sites/{site}/private/backups"
            argv = ["bench", "--site", site, "restore", f"{folder}/{sql}"]
            pub = next((f for f in files if f.endswith("-files.tar") and "private" not in f), None)
            prv = next((f for f in files if f.endswith("-private-files.tar")), None)
            if pub:
                argv += ["--with-public-files", f"{folder}/{pub}"]
            if prv:
                argv += ["--with-private-files", f"{folder}/{prv}"]
            argv += ["--db-root-password", root]
            shown = " ".join(a if a != root else "********" for a in argv)
            before, after = quiet_site_steps(d, site)
            return start_job(bench, f"Restore {site} from {stamp}", before + [
                (shown, exec_web + argv),
                (f"bench --site {site} migrate", exec_web + ["bench", "--site", site, "migrate"]),
            ] + after, site=site)

        def unroute(job):
            remove_site_host(d, site)
            job.add(f"stopped routing {site}")
        archive = "/home/frappe/frappe-bench/sites/.archived_sites"
        drop = ["bench", "drop-site", site, "--db-root-password", root, "--archived-sites-path", archive]
        return start_job(bench, f"Drop {site}", [
            (f"bench drop-site {site} (backs up, then archives to sites/.archived_sites)", exec_web + drop),
            ("remove the domain", unroute),
            ("docker compose up -d web socketio", compose(d) + ["up", "-d", "web", "socketio"]),
        ], site=site)

    if name == "schedule-backups":
        site = need_site()
        set_schedule(bench, site, int(body.get("hours") or 0))
        return None

    if name in ("add-domain", "remove-domain"):
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        site = need_site()
        domain = str(body.get("domain", "")).strip().lower().rstrip(".")
        if not DOMAIN_RE.match(domain):
            raise HttpError(400, "Enter a domain like erp.example.com")
        current = container_domains(bench, site)
        if name == "add-domain":
            if domain in site_names or domain in current:
                raise HttpError(409, "That domain is already in use")
            dns = dns_status(domain)
            if not dns["ok"]:
                raise HttpError(409, f"Point {domain} to {dns['expected']} (A record) first; it resolves to {', '.join(dns['found']) or 'nothing'}")

            def link(job):
                code, out = run(compose(d) + ["exec", "-T", "web", "ln", "-s", site, f"sites/{domain}"], cwd=d, timeout=30)
                if code != 0:
                    raise RuntimeError(out or "could not link the domain")
                add_site_host(d, domain)
                job.add(f"{domain} -> {site}")
            return start_job(bench, f"Add domain {domain} to {site}", [
                ("link and route the domain", link),
                ("docker compose up -d web socketio", compose(d) + ["up", "-d", "web", "socketio"]),
            ], site=site)
        if domain not in current:
            raise HttpError(404, "No such domain on this site")

        def unlink(job):
            run(compose(d) + ["exec", "-T", "web", "sh", "-c", f'[ -L "sites/{domain}" ] && rm -- "sites/{domain}"'], cwd=d, timeout=30)
            remove_site_host(d, domain)
            job.add(f"removed {domain}")
        return start_job(bench, f"Remove domain {domain} from {site}", [
            ("unlink and unroute the domain", unlink),
            ("docker compose up -d web socketio", compose(d) + ["up", "-d", "web", "socketio"]),
        ], site=site)

    if name == "reset-db":
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        site = need_site()
        root = env_file(d).get("DB_ROOT_PASSWORD", "")
        admin = new_password()
        reset = compose(d) + ["exec", "-T", "-e", "RESET_SITE=" + site, "-e", "RESET_ROOT", "-e", "RESET_ADMIN",
                              "-w", "/home/frappe/frappe-bench/sites", "web", "../env/bin/python", "-c", RESET_PY]

        def wipe(job):
            env = dict(bench_env(None), RESET_ROOT=root, RESET_ADMIN=admin)
            p = subprocess.Popen(reset, cwd=d, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
            for line in p.stdout:
                job.add(line)
            if p.wait() != 0:
                raise RuntimeError("reinstall failed")
        before, after = quiet_site_steps(d, site)
        job = start_job(bench, f"Reset database of {site}", before + [
            (f"reinstall {site}", wipe),
            (f"bench --site {site} migrate", exec_web + ["bench", "--site", site, "migrate"]),
        ] + after, site=site)
        job.secret = admin
        return job

    if name in SITE_OPS:
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        site = need_site()
        title, args, secret = site_op(bench, site, name, body)
        shown = " ".join(a if a != secret else "********" for a in args)
        job = start_job(bench, title, [(f"bench {shown}", exec_web + ["bench"] + args)], site=site)
        job.secret = secret
        return job

    if name in ("install-app", "uninstall-app", "migrate", "backup"):
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        site = need_site()
        if name == "uninstall-app":
            app = str(body.get("app", ""))
            if app not in app_names or app == "frappe":
                raise HttpError(400, "Unknown app")
            # uninstall-app backs the site up before it removes anything.
            argv = exec_web + ["bench", "--site", site, "uninstall-app", app, "--yes"]
            return start_job(bench, f"Uninstall {app} from {site}", [(f"bench --site {site} uninstall-app {app}", argv)], site=site)
        if name == "install-app":
            app = str(body.get("app", ""))
            if app not in app_names:
                raise HttpError(400, "Unknown app")
            argv = exec_web + ["bench", "--site", site, "install-app", app]
            return start_job(bench, f"Install {app} on {site}", [(f"bench --site {site} install-app {app}", argv)], site=site)
        if name == "migrate":
            argv = ["bench", "--site", site, "migrate"] + (["--skip-failing"] if body.get("skipFailing") else [])
            return start_job(bench, f"Migrate {site}", [(" ".join(argv), exec_web + argv)], site=site)
        return start_job(bench, f"{'Scheduled backup' if body.get('scheduled') else 'Back up'} {site}", [(f"bench --site {site} backup --with-files", exec_web + ["bench", "--site", site, "backup", "--with-files"])], site=site)

    if name == "start":
        return start_job(bench, "Start", [("docker compose up -d", compose(d) + ["up", "-d"])])
    if name == "stop":
        return start_job(bench, "Stop", [("docker compose stop", compose(d) + ["stop"])])
    if name == "restart":
        return start_job(bench, "Restart", [("docker compose restart", compose(d) + ["restart"])])

    raise HttpError(404, "Unknown action")


def container_site_apps(bench, site):
    d = Path(bench["path"])
    code, out = run(compose(d) + ["exec", "-T", "web", "bench", "--site", site, "list-apps", "--format", "json"], cwd=d, timeout=60)
    if code != 0:
        raise HttpError(502, "Could not read the site's apps")
    data = json.loads(out[out.index("{"):])
    apps = data.get(site, data)
    return list(apps.keys()) if isinstance(apps, dict) else [a if isinstance(a, str) else a.get("app") for a in apps]


def remember_head(d, app, branch, head):
    """Latest commit of an app's branch, as just read from its repository:
    the Updates column shows it at once instead of after the next check."""
    updates = read_json(d / "updates.json", {}) or {}
    updates.setdefault(app, {})[branch] = head
    (d / "updates.json").write_text(json.dumps(updates, indent=2) + "\n")


def fetch_app(bench, app):
    """Check one app for new commits on its branch (no job, answers directly)."""
    names = {a["name"] for a in bench["apps"]}
    if app not in names:
        raise HttpError(404, "No such app")
    if bench.get("kind") == "container":
        d = Path(bench["path"])
        spec = next((a for a in apps_spec(d) if a["name"] == app), None)
        if not spec:
            raise HttpError(404, "No such app")
        code, line = run(["git", "ls-remote", "--heads", spec["url"], spec["branch"]], timeout=60)
        if code != 0:
            raise HttpError(502, "Could not reach the app's repository")
        head = line.split()[0] if line else None
        updates = read_json(d / "updates.json", {}) or {}
        updates[app] = {spec["branch"]: head} if head else {}
        (d / "updates.json").write_text(json.dumps(updates, indent=2) + "\n")
        info = next(a for a in container_summary(d)["apps"] if a["name"] == app)
    else:
        folder = Path(bench["path"]) / "apps" / app
        code, _ = run(["git", "-C", str(folder), "fetch", "--quiet"], timeout=180)
        if code != 0:
            raise HttpError(502, "git fetch failed for this app")
        info = app_info(Path(bench["path"]), app)
    with _cache_lock:
        _cache["at"] = 0
    return info


SITE_OPS = ("clear-cache", "scheduler", "maintenance", "admin-password")


def site_op(bench, site, name, body):
    """(title, bench-args, secret) for the small site actions on the Actions tab."""
    if name == "clear-cache":
        return f"Clear cache on {site}", ["--site", site, "clear-cache"], None
    if name == "scheduler":
        on = bool(body.get("enabled"))
        return f"{'Resume' if on else 'Pause'} scheduler on {site}", ["--site", site, "scheduler", "resume" if on else "pause"], None
    if name == "maintenance":
        on = bool(body.get("enabled"))
        return f"Maintenance mode {'on' if on else 'off'} for {site}", ["--site", site, "set-maintenance-mode", "on" if on else "off"], None
    pw = new_password()
    return f"Reset Administrator password on {site}", ["--site", site, "set-admin-password", pw], pw


# Frappe's `bench reinstall`, but keeping the any-host DB user a container
# bench needs. Passwords come in through the environment, never argv.
RESET_PY = """
import os, frappe
from frappe.installer import _new_site
site = os.environ["RESET_SITE"]
frappe.init(site); frappe.connect()
apps = frappe.get_installed_apps()
frappe.db.close(); frappe.destroy()
frappe.init(site)
_new_site(frappe.conf.db_name, site, force=True, install_apps=apps,
          db_root_password=os.environ["RESET_ROOT"], admin_password=os.environ["RESET_ADMIN"],
          mariadb_user_host_login_scope="%")
print("reinstalled", site, "with", ", ".join(apps))
"""


EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,190}$")


def site_login(bench, site, audit_user=None):
    """One-hour Administrator session on a site (Frappe's `bench browse
    --user Administrator --sid`); the caller opens /app?sid=<sid>."""
    if site not in {x["name"] for x in bench["sites"]}:
        raise HttpError(404, "No such site")
    end = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 3600))
    args = ["--site", site, "browse", "--user", "Administrator", "--session-end", end]
    if audit_user and EMAIL_RE.match(audit_user):
        args += ["--user-for-audit", audit_user]
    if bench.get("kind") == "container":
        if bench["mode"] != "production":
            raise HttpError(409, "Start the bench first")
        d = Path(bench["path"])
        code, out = run(compose(d) + ["exec", "-T", "web", "bench"] + args, cwd=d, timeout=60)
    else:
        code, out = run([BENCH_CLI] + args, cwd=bench["path"], timeout=60)
    # Frappe prints "Login URL: https://<site>/app?sid=<sid>" (then tries to open a
    # browser, which fails in a container); newer develop also has --sid.
    m = re.findall(r"sid=([A-Za-z0-9]{16,128})", out or "")
    sid = m[-1] if m else ""
    if not sid and "--sid" not in args:
        args = args[:5] + ["--sid"] + args[5:]
        if bench.get("kind") == "container":
            code, out = run(compose(d) + ["exec", "-T", "web", "bench"] + args, cwd=d, timeout=60)
        else:
            code, out = run([BENCH_CLI] + args, cwd=bench["path"], timeout=60)
        last = out.strip().splitlines()[-1].strip() if out and out.strip() else ""
        sid = last if code == 0 and re.fullmatch(r"[A-Za-z0-9]{16,128}", last) else ""
    if not sid:
        raise HttpError(502, "Could not create the login session")
    return {"sid": sid, "expires": end}


BACKUP_ID_RE = re.compile(r"^\d{8}_\d{6}$")


def delete_backup_step(bench, site, stamp):
    """Delete the files of one backup (one timestamp) of one site."""
    def step(job):
        if bench.get("kind") == "container":
            d = Path(bench["path"])
            code, out = run(compose(d) + ["exec", "-T", "web", "sh", "-c",
                            f'cd "sites/{site}/private/backups" && for f in {stamp}-*; do [ -f "$f" ] && rm -- "$f" && echo "deleted $f"; done; true'],
                            cwd=d, timeout=60)
            for line in out.splitlines():
                job.add(line)
        else:
            folder = Path(bench["path"]) / "sites" / site / "private" / "backups"
            for f in sorted(folder.glob(f"{stamp}-*")):
                if f.is_file() and f.parent == folder:
                    f.unlink()
                    job.add(f"deleted {f.name}")
    return step


SCHEDULES = STATE / "backup-schedules.json"
SCHEDULE_HOURS = (0, 6, 12, 24)


def schedules():
    return read_json(SCHEDULES, {}) or {}


def set_schedule(bench, site, hours):
    if hours not in SCHEDULE_HOURS:
        raise HttpError(400, "Pick off, 6, 12 or 24 hours")
    data = schedules()
    key = f"{bench['name']}/{site}"
    if hours:
        data[key] = {"hours": hours}
    else:
        data.pop(key, None)
    STATE.mkdir(parents=True, exist_ok=True)
    SCHEDULES.write_text(json.dumps(data, indent=2) + "\n")
    return {"hours": hours}


def backup_scheduler():
    """Every few minutes: back up sites whose last backup is older than their
    schedule. Skips a bench while another job runs on it."""
    while True:
        time.sleep(300)
        try:
            for key, conf in schedules().items():
                bench_name, site = key.split("/", 1)
                b = next((x for x in benches() if x["name"] == bench_name), None)
                if not b or site not in {x["name"] for x in b["sites"]}:
                    continue
                if b.get("kind") == "container" and b["mode"] != "production":
                    continue
                files = site_backups(b, site)
                last = files[0]["modified"] if files else 0
                if time.time() - last < conf["hours"] * 3600:
                    continue
                try:
                    action(b, "backup", {"site": site, "scheduled": True})
                except HttpError:
                    pass  # bench busy; next round
        except Exception as e:  # noqa: BLE001
            print(f"backup scheduler: {e}", flush=True)


def site_backups(bench, site):
    """Backup files of a site, newest first."""
    rows = []
    if bench.get("kind") == "container":
        d = Path(bench["path"])
        code, out = run(compose(d) + ["exec", "-T", "web", "sh", "-c",
                        f'cd sites/{site}/private/backups 2>/dev/null && stat -c "%n|%s|%Y" * 2>/dev/null'], cwd=d, timeout=30)
        for line in out.splitlines():
            parts = line.split("|")
            if len(parts) == 3 and parts[1].isdigit():
                rows.append({"name": parts[0], "size": int(parts[1]), "modified": int(parts[2])})
    else:
        folder = Path(bench["path"]) / "sites" / site / "private" / "backups"
        if folder.is_dir():
            for f in folder.iterdir():
                if f.is_file():
                    st = f.stat()
                    rows.append({"name": f.name, "size": st.st_size, "modified": int(st.st_mtime)})
    return sorted(rows, key=lambda r: r["modified"], reverse=True)


_BRANCHES = {}
_BRANCHES_LOCK = threading.Lock()
BRANCH_TTL = 900


def remote_branches(url):
    url = url.strip().removesuffix("/")
    if not GIT_URL_RE.match(url):
        raise HttpError(400, "Use an https:// git URL")
    with _BRANCHES_LOCK:
        hit = _BRANCHES.get(url)
    if hit and time.time() - hit[0] < BRANCH_TTL:
        return hit[1]
    result = _list_branches(url)
    with _BRANCHES_LOCK:
        _BRANCHES[url] = (time.time(), result)
    return result


def warm_branches(urls):
    """Look up branch lists in the background so the dialog opens ready."""
    def work():
        for u in urls:
            with _BRANCHES_LOCK:
                hit = _BRANCHES.get(u)
            if hit and time.time() - hit[0] < BRANCH_TTL:
                continue
            try:
                remote_branches(u)
            except HttpError:
                pass
    threading.Thread(target=work, daemon=True).start()


def _list_branches(url):
    code, out = run(["git", "ls-remote", "--symref", url, "HEAD", "refs/heads/*"], timeout=40)
    if code != 0:
        raise HttpError(400, "Could not read that repository's branches")
    default, branches = None, []
    for line in out.splitlines():
        if line.startswith("ref: refs/heads/") and line.rstrip().endswith("HEAD"):
            default = line.split()[1][len("refs/heads/"):]
        elif "\trefs/heads/" in line:
            branches.append(line.split("\trefs/heads/", 1)[1])
    # Newest-looking release branches first, then the rest alphabetically.
    def key(b):
        m = re.match(r"version-(\d+)", b)
        return (0, -int(m.group(1)), b) if m else (1 if b != default else -1, 0, b)
    return {"branches": sorted(set(branches), key=key), "default": default}


# ---------------------------------------------------------------- jobs

PROGRESS_RE = re.compile(r"^(.*?):\s*\[[=#>\s-]*\]\s*(\d+)%\s*$")
_CTX = threading.local()  # who asked for the current request's job


class Job:
    def __init__(self, bench, title, steps, site=None):
        self.by = getattr(_CTX, "by", None) or "System"
        self.id = uuid.uuid4().hex[:12]
        # Tasks: each step's state, times, and where its output starts in the log.
        self.tasks = [{"label": label, "status": "pending", "start": None, "end": None, "line": None} for label, _ in steps]
        self.cancel_before = None  # step label from which the job can no longer be cancelled
        self.cancelled = False
        self.on_fail = []  # undo hooks, run when the job fails or is cancelled
        self.bench = bench
        self.site = site
        self.title = title
        self.steps = steps
        self.lines = deque(maxlen=8000)
        self.offset = 0  # lines dropped from the front
        self.status = "running"
        self.exit_code = None
        self.started = time.time()
        self.finished = None
        self.proc = None
        self.secret = None
        self.lock = threading.Lock()

    def cancellable(self):
        if self.status != "running" or not self.cancel_before or self.cancelled:
            return False
        labels = [t["label"] for t in self.tasks]
        stop = labels.index(self.cancel_before) if self.cancel_before in labels else 0
        current = next((i for i, t in enumerate(self.tasks) if t["status"] == "running"), 0)
        return current < stop

    def cancel(self):
        if not self.cancellable():
            raise HttpError(409, "This job can no longer be cancelled")
        self.cancelled = True
        self.add("[cancelling]")
        p = self.proc
        if p and p.poll() is None:
            try:
                os.killpg(p.pid, signal.SIGTERM)
            except OSError:
                pass

    def add(self, text):
        line = text.rstrip("\n")
        m = PROGRESS_RE.match(line)
        if m and self.lines:
            last = PROGRESS_RE.match(self.lines[-1])
            # A progress bar redraw with nothing new: same bar, same percentage.
            if last and last.group(1).strip() == m.group(1).strip() and last.group(2) == m.group(2):
                return
        with self.lock:
            if len(self.lines) == self.lines.maxlen:
                self.offset += 1
            self.lines.append(text.rstrip("\n"))

    def as_dict(self, after=0):
        with self.lock:
            start = max(0, after - self.offset)
            return {
                "id": self.id,
                "bench": self.bench,
                "site": self.site,
                "title": self.title,
                "status": self.status,
                "exitCode": self.exit_code,
                "startedAt": self.started,
                "finishedAt": self.finished,
                "next": self.offset + len(self.lines),
                "secret": None,  # generated passwords are never sent out
                "by": self.by,
                "cancellable": self.cancellable(),
                "tasks": [dict(t) for t in self.tasks],
                "from": self.offset + start,
                "lines": list(self.lines)[start:],
            }


JOBS = {}
JOBS_LOCK = threading.Lock()
JOBS_FILE = STATE / "jobs.json"


def save_jobs():
    with JOBS_LOCK:
        rows = [{k: v for k, v in j.as_dict().items() if k not in ("lines", "secret", "next", "from")} for j in JOBS.values()]
    try:
        STATE.mkdir(parents=True, exist_ok=True)
        tmp = JOBS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(rows))
        tmp.replace(JOBS_FILE)
    except OSError:
        pass


def load_jobs():
    """Job history from before the last restart; a job cut off by it is marked failed."""
    for r in read_json(JOBS_FILE, []) or []:
        try:
            j = Job(r["bench"], r["title"], [], r.get("site"))
            j.id, j.by, j.started, j.finished = r["id"], r.get("by") or "System", r["startedAt"], r.get("finishedAt")
            j.status, j.exit_code = r["status"], r.get("exitCode")
            j.tasks = r.get("tasks") or []
            log = STATE / f"{j.id}.log"
            if log.exists():
                for line in log.read_text(errors="replace").splitlines()[-8000:]:
                    j.lines.append(line)
            if not j.tasks:  # older records: tasks from the "$ step" lines
                j.tasks = [{"label": line[2:], "status": "done" if j.status == "done" else "pending", "start": None, "end": None, "line": i + 1}
                           for i, line in enumerate(j.lines) if line.startswith("$ ")]
            if j.status == "running":
                for t in j.tasks:
                    if t["status"] == "running":
                        t["status"] = "failed"
                j.status, j.exit_code = "failed", -1
                j.finished = j.finished or j.started
                j.add("[interrupted: the agent restarted]")
            JOBS[j.id] = j
        except (KeyError, TypeError):
            continue


def job_running_for(bench):
    with JOBS_LOCK:
        return next((j for j in JOBS.values() if j.bench == bench and j.status == "running"), None)


def start_job(bench, title, steps, site=None):
    """steps: list of (label, argv | callable). Runs in the bench folder."""
    with JOBS_LOCK:
        if any(j.bench == bench["name"] and j.status == "running" for j in JOBS.values()):
            raise HttpError(409, "Another job is running on this bench")
        job = Job(bench["name"], title, steps, site)
        JOBS[job.id] = job
        old = sorted(JOBS.values(), key=lambda j: j.started)[:-100]
        for j in old:
            if j.status != "running":
                JOBS.pop(j.id, None)
    threading.Thread(target=_run_job, args=(job, bench["path"]), daemon=True).start()
    save_jobs()
    return job


def _run_job(job, cwd):
    STATE.mkdir(parents=True, exist_ok=True)
    task = None
    try:
        for i, (label, step) in enumerate(job.steps):
            if job.cancelled:
                raise RuntimeError("cancelled")
            task = job.tasks[i]
            task.update(status="running", start=time.time(), line=job.offset + len(job.lines) + 1)
            job.add(f"$ {label}")
            if callable(step):
                step(job)
                task.update(status="done", end=time.time())
                continue
            job.proc = subprocess.Popen(
                step, cwd=cwd, env=bench_env(cwd), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, bufsize=1, start_new_session=True,
            )
            for line in job.proc.stdout:
                job.add(line)
            code = job.proc.wait()
            if code != 0:
                raise RuntimeError("cancelled" if job.cancelled else f"exit {code}")
            task.update(status="done", end=time.time())
        job.status, job.exit_code = "done", 0
    except Exception as e:  # noqa: BLE001 - surfaced in the job log
        job.add("[cancelled]" if job.cancelled else f"error: {e}")
        if task:
            task.update(status="cancelled" if job.cancelled else "failed", end=time.time())
        job.status, job.exit_code = ("cancelled", -2) if job.cancelled else ("failed", -1)
        for undo in reversed(job.on_fail):
            try:
                undo(job)
            except Exception as e2:  # noqa: BLE001
                job.add(f"undo failed: {e2}")
    finally:
        job.finished = time.time()
        job.proc = None
        with _cache_lock:
            _cache["at"] = 0
        try:
            (STATE / f"{job.id}.log").write_text("\n".join(job.lines) + "\n")
        except OSError:
            pass
        save_jobs()


# ---------------------------------------------------------------- production (systemd user units)

def production_units(bench):
    path = Path(bench["path"])
    common = read_json(path / "sites/common_site_config.json", {}) or {}
    prefix = unit_prefix(bench["name"])
    web_port = int(common.get("webserver_port") or 8000)
    workers = int(common.get("gunicorn_workers") or 4)
    workers = max(2, min(workers, (os.cpu_count() or 2) * 2 + 1, 8))
    bg = max(1, int(common.get("background_workers") or 1))
    env_path = bench_env(str(path))["PATH"]
    units = {}

    def service(role, desc, workdir, cmd, after=""):
        units[f"{prefix}-{role}.service"] = "\n".join([
            "[Unit]",
            f"Description={bench['name']}: {desc}",
            f"PartOf={prefix}.target",
            f"After=network.target {after}".strip(),
            "",
            "[Service]",
            f"WorkingDirectory={workdir}",
            f"Environment=PATH={env_path}",
            "Environment=PYTHONUNBUFFERED=1",
            f"ExecStart={cmd}",
            "Restart=always",
            "RestartSec=5",
            "KillMode=mixed",
            "TimeoutStopSec=40",
            "",
            "[Install]",
            f"WantedBy={prefix}.target",
            "",
        ])

    redis = []
    for conf in ("redis_cache", "redis_queue"):
        if (path / "config" / f"{conf}.conf").exists():
            role = conf.replace("_", "-")
            service(role, conf.replace("_", " "), path, f"/usr/bin/redis-server config/{conf}.conf")
            redis.append(f"{prefix}-{role}.service")
    after = " ".join(redis)
    service("web", "web (Gunicorn)", path / "sites",
            f"{path}/env/bin/gunicorn --chdir={path}/sites --bind=127.0.0.1:{web_port} --workers={workers} "
            "--worker-tmp-dir=/dev/shm --timeout=120 --graceful-timeout=30 --max-requests=5000 "
            "--max-requests-jitter=500 --preload frappe.app:application", after)
    node = Path(NODE_BIN) / "node" if NODE_BIN else Path("/usr/bin/node")
    service("socketio", "realtime (socket.io)", path, f"{node} {path}/apps/frappe/socketio.js", after)
    service("schedule", "scheduler", path / "sites", f"{BENCH_CLI} schedule", after)
    for i in range(1, bg + 1):
        service(f"worker-{i}" if bg > 1 else "worker", "background worker", path / "sites",
                f"{BENCH_CLI} worker --queue short,default,long", after)
    wants = " ".join(sorted(units))
    units[f"{prefix}.target"] = "\n".join([
        "[Unit]",
        f"Description=Frappe bench {bench['name']} ({path})",
        f"Wants={wants}",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ])
    return prefix, units


def write_units(bench):
    def step(job):
        prefix, units = production_units(bench)
        UNIT_DIR.mkdir(parents=True, exist_ok=True)
        for old in UNIT_DIR.glob(f"{prefix}-*.service"):
            if old.name not in units:
                job.add(f"retired {old.name}")
                old.rename(old.with_suffix(".service.retired"))
        for name, text in units.items():
            (UNIT_DIR / name).write_text(text)
            job.add(f"wrote {UNIT_DIR / name}")
    return step


def ensure_no_dev(bench):
    if bench["mode"] == "dev":
        raise HttpError(409, f"`bench start` is running for this bench (pid {bench['devPid']}). Stop it first.")


def stop_dev(bench):
    def step(job):
        pid = dev_server_pid(Path(bench["path"]))
        if not pid:
            job.add("no dev server running")
            return
        os.kill(pid, signal.SIGTERM)
        for _ in range(40):
            if not Path(f"/proc/{pid}").exists():
                job.add(f"stopped bench start (pid {pid})")
                return
            time.sleep(0.5)
        job.add(f"bench start (pid {pid}) is still stopping")
    return step


def start_dev(bench):
    """`bench start` as a transient user service: it keeps running after the
    request, logs to the journal, and `systemctl --user stop` ends it."""
    path = Path(bench["path"])
    unit = f"{unit_prefix(bench['name'])}-dev"
    env = bench_env(path)

    def step(job):
        run(["systemctl", "--user", "reset-failed", f"{unit}.service"], timeout=20)
        argv = ["systemd-run", "--user", f"--unit={unit}", f"--description={bench['name']}: bench start",
                f"--working-directory={path}", "--collect"]
        argv += [f"--setenv={k}={v}" for k, v in env.items() if k in ("PATH", "HOME", "LANG", "PYTHONUNBUFFERED")]
        argv += [BENCH_CLI, "start"]
        p = subprocess.run(argv, capture_output=True, text=True, timeout=30, env=env)
        if p.returncode != 0:
            raise RuntimeError((p.stderr or p.stdout).strip() or "systemd-run failed")
        job.add(f"started {unit}")
        port = bench.get("webPort")
        for _ in range(60):
            if dev_server_pid(path) and (not port or port_open(port)):
                job.add(f"dev server up on port {port}" if port else "dev server up")
                return
            time.sleep(1)
        job.add("bench start is still starting; see the Processes tab")
    return step


# ---------------------------------------------------------------- actions

def process_action(bench, body):
    """Start, stop or restart one process of a bench (a user unit on the
    host, a compose service in a container bench)."""
    unit, op = str(body.get("unit", "")), str(body.get("op", ""))
    if op not in ("start", "stop", "restart"):
        raise HttpError(400, "Unknown operation")
    known = {u["unit"]: u["role"] for u in ((bench.get("production") or {}).get("units") or [])}
    if unit not in known:
        raise HttpError(404, "No such process")
    title = f"{op.capitalize()} {known[unit]}"
    if bench.get("kind") == "container":
        d = Path(bench["path"])
        return start_job(bench, title, [(f"docker compose {op} {unit}", compose(d) + [op, unit])])
    return start_job(bench, title, [(f"systemctl --user {op} {unit}", ["systemctl", "--user", op, f"{unit}.service"])])


def action(bench, name, body):
    if name == "process":
        return process_action(bench, body)
    if bench.get("kind") == "container":
        return container_action(bench, name, body)
    path = Path(bench["path"])
    site_names = {s["name"] for s in bench["sites"]}
    app_names = {a["name"] for a in bench["apps"]}
    prefix = unit_prefix(bench["name"])
    sysctl = ["systemctl", "--user"]
    bench_cli = [BENCH_CLI]

    def need_site():
        site = str(body.get("site", ""))
        if not SITE_RE.match(site) or site not in site_names:
            raise HttpError(400, "Unknown site")
        return site

    def need_app(installed=True):
        app = str(body.get("app", ""))
        if not APP_RE.match(app) or (installed and app not in app_names):
            raise HttpError(400, "Unknown app")
        return app

    if name == "get-app":
        url, branch = str(body.get("url", "")).strip(), str(body.get("branch", "")).strip()
        if not GIT_URL_RE.match(url):
            raise HttpError(400, "Use an https:// git URL")
        if branch and not BRANCH_RE.match(branch):
            raise HttpError(400, "Invalid branch")
        argv = bench_cli + ["get-app"] + (["--branch", branch] if branch else []) + [url]
        return start_job(bench, f"Get app {url.rsplit('/', 1)[-1].removesuffix('.git')}", [(" ".join(argv), argv)])

    if name == "install-app":
        site, app = need_site(), need_app()
        argv = bench_cli + ["--site", site, "install-app", app]
        return start_job(bench, f"Install {app} on {site}", [(" ".join(argv), argv)], site=site)

    if name == "delete-backup":
        site = need_site()
        stamp = str(body.get("backup", ""))
        if not BACKUP_ID_RE.match(stamp):
            raise HttpError(400, "Unknown backup")
        if not any(f["name"].startswith(stamp + "-") for f in site_backups(bench, site)):
            raise HttpError(404, "No such backup")
        return start_job(bench, f"Delete backup {stamp} of {site}", [(f"delete {stamp}-*", delete_backup_step(bench, site, stamp))], site=site)

    if name == "schedule-backups":
        site = need_site()
        set_schedule(bench, site, int(body.get("hours") or 0))
        return None

    if name in ("restore-backup", "drop-site"):
        site = need_site()
        root = str(body.get("dbRootPassword") or "")
        if not root:
            raise HttpError(400, "MariaDB root password is required")
        if name == "restore-backup":
            stamp = str(body.get("backup", ""))
            folder = path / "sites" / site / "private" / "backups"
            files = sorted(f.name for f in folder.glob(f"{stamp}-*")) if BACKUP_ID_RE.match(stamp) else []
            sql = next((f for f in files if "-database.sql" in f), None)
            if not sql:
                raise HttpError(404, "No such backup")
            argv = bench_cli + ["--site", site, "restore", str(folder / sql)]
            pub = next((f for f in files if f.endswith("-files.tar") and "private" not in f), None)
            prv = next((f for f in files if f.endswith("-private-files.tar")), None)
            if pub:
                argv += ["--with-public-files", str(folder / pub)]
            if prv:
                argv += ["--with-private-files", str(folder / prv)]
            argv += ["--db-root-password", root]
            shown = " ".join(a if a != root else "********" for a in argv)
            migrate = bench_cli + ["--site", site, "migrate"]
            return start_job(bench, f"Restore {site} from {stamp}", [(shown, argv), (" ".join(migrate), migrate)], site=site)
        drop = bench_cli + ["drop-site", site, "--db-root-password", root]
        return start_job(bench, f"Drop {site}", [(f"bench drop-site {site} (backs up, then archives to archived/sites)", drop)], site=site)

    if name == "reset-db":
        site = need_site()
        root = str(body.get("dbRootPassword") or "")
        if not root:
            raise HttpError(400, "MariaDB root password is required")
        admin = new_password()

        def wipe(job):
            env = dict(bench_env(path), RESET_SITE=site, RESET_ROOT=root, RESET_ADMIN=admin)
            argv = [BENCH_CLI, "--site", site, "reinstall", "--yes", "--admin-password", admin, "--db-root-password", root]
            p = subprocess.Popen(argv, cwd=path, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
            for line in p.stdout:
                job.add(line.replace(admin, "********").replace(root, "********"))
            if p.wait() != 0:
                raise RuntimeError("reinstall failed")
        migrate = bench_cli + ["--site", site, "migrate"]
        job = start_job(bench, f"Reset database of {site}", [(f"bench --site {site} reinstall", wipe), (" ".join(migrate), migrate)], site=site)
        job.secret = admin
        return job

    if name in SITE_OPS:
        site = need_site()
        title, args, secret = site_op(bench, site, name, body)
        shown = " ".join(a if a != secret else "********" for a in args)
        job = start_job(bench, title, [(f"bench {shown}", bench_cli + args)], site=site)
        job.secret = secret
        return job

    if name == "uninstall-app":
        site, app = need_site(), need_app()
        if app == "frappe":
            raise HttpError(400, "frappe cannot be uninstalled")
        # uninstall-app backs the site up before it removes anything.
        argv = bench_cli + ["--site", site, "uninstall-app", app, "--yes"]
        return start_job(bench, f"Uninstall {app} from {site}", [(" ".join(argv), argv)], site=site)

    if name == "apply-patch":
        app = need_app()
        text = read_patch(body)
        folder = path / "apps" / app
        STATE.mkdir(parents=True, exist_ok=True)
        f = STATE / f"patch-{bench['name']}-{app}-{uuid.uuid4().hex[:8]}.patch"
        f.write_text(text)
        code, err = git_apply(folder, f, check=True)
        if code != 0:
            f.unlink()
            raise HttpError(409, f"The patch does not apply to {app}: {err[:300]}")

        def apply(job):
            c, e = git_apply(folder, f)
            f.unlink(missing_ok=True)
            if c != 0:
                raise RuntimeError(e or "git apply failed")
            job.add(f"patch applied to {app}")
        build = bench_cli + ["build", "--app", app]
        return start_job(bench, f"Apply patch to {app}", [("git apply", apply), (" ".join(build), build)])

    if name == "remove-app":
        app = need_app()
        if app == "frappe":
            raise HttpError(400, "frappe cannot be removed")
        on = [s for s in site_names if app in site_apps(bench, s)]
        if on:
            raise HttpError(409, f"Uninstall {app} from {', '.join(sorted(on))} first")
        # bench remove-app moves the app folder to archived/apps (kept).
        argv = bench_cli + ["remove-app", app]
        return start_job(bench, f"Remove {app}", [(" ".join(argv), argv)])

    if name == "migrate":
        site = need_site()
        argv = bench_cli + ["--site", site, "migrate"] + (["--skip-failing"] if body.get("skipFailing") else [])
        return start_job(bench, f"Migrate {site}", [(" ".join(argv), argv)], site=site)

    if name == "backup":
        site = need_site()
        argv = bench_cli + ["--site", site, "backup", "--with-files"]
        return start_job(bench, f"{'Scheduled backup' if body.get('scheduled') else 'Back up'} {site}", [(" ".join(argv), argv)], site=site)

    if name == "build":
        argv = bench_cli + ["build", "--production"]
        return start_job(bench, "Build assets", [(" ".join(argv), argv)])

    if name == "update":
        apps = body.get("apps") or []
        if not isinstance(apps, list) or not apps:
            raise HttpError(400, "Pick the apps to update")
        for a in apps:
            if not isinstance(a, str) or a not in app_names:
                raise HttpError(400, f"Unknown app {a}")
        dirty = [a["name"] for a in bench["apps"] if a["name"] in apps and a["dirty"]]
        if dirty:
            raise HttpError(409, f"Uncommitted changes in {', '.join(dirty)}; not pulling over them")
        steps = []
        for a in apps:
            argv = ["git", "-C", str(path / "apps" / a), "pull", "--ff-only"]
            steps.append((f"git pull --ff-only ({a})", argv))
        steps.append(("bench setup requirements", bench_cli + ["setup", "requirements"]))
        steps.append(("bench build --production", bench_cli + ["build", "--production"]))
        for s in sorted(site_names):
            steps.append((f"bench --site {s} migrate", bench_cli + ["--site", s, "migrate"]))
        if bench["mode"] == "production":
            steps.append((f"restart {prefix}.target", sysctl + ["restart", f"{prefix}.target"]))
        return start_job(bench, f"Update {', '.join(apps)}", steps)

    if name == "fetch":
        steps = [(f"git fetch ({a['name']})", ["git", "-C", str(path / "apps" / a["name"]), "fetch", "--quiet"]) for a in bench["apps"] if a["branch"]]
        return start_job(bench, "Fetch updates", steps)

    if name == "new-site":
        site = str(body.get("site", "")).strip()
        if not SITE_RE.match(site) or site in site_names:
            raise HttpError(400, "Pick a new site name")
        root = str(body.get("dbRootPassword", ""))
        if not root:
            raise HttpError(400, "The MariaDB root password is needed to create the database")
        apps = [a for a in (body.get("apps") or []) if isinstance(a, str)]
        for a in apps:
            if a not in app_names or a == "frappe":
                raise HttpError(400, f"Unknown app {a}")
        password = new_password()
        argv = bench_cli + ["new-site", site, "--db-root-username", "root", "--db-root-password", root, "--admin-password", password]
        for a in apps:
            argv += ["--install-app", a]
        job = start_job(bench, f"New site {site}", [(f"bench new-site {site}" + "".join(f" --install-app {a}" for a in apps), argv)], site=site)
        job.secret = password
        return job

    if name == "setup-production":
        ensure_no_dev(bench)
        steps = [
            ("write systemd units", write_units(bench)),
            ("systemctl --user daemon-reload", sysctl + ["daemon-reload"]),
            (f"systemctl --user enable {prefix}.target", sysctl + ["enable", f"{prefix}.target"]),
        ]
        return start_job(bench, "Set up production", steps)

    if name in ("start", "stop", "restart"):
        if not bench["production"]:
            raise HttpError(409, "Set up production for this bench first")
        if name != "stop":
            ensure_no_dev(bench)
        argv = sysctl + [name, f"{prefix}.target"]
        if name == "stop":
            # Stopping the target does not stop units started on their own.
            argv = sysctl + ["stop", f"{prefix}.target"] + [f"{u['unit']}.service" for u in bench["production"]["units"]]
        return start_job(bench, name.capitalize(), [(" ".join(argv[:4]), argv)])

    if name == "stop-dev":
        if bench["mode"] != "dev":
            raise HttpError(409, "No `bench start` is running for this bench")
        return start_job(bench, "Stop bench start", [("stop bench start", stop_dev(bench))])

    if name == "start-dev":
        if bench["mode"] == "dev":
            raise HttpError(409, "bench start is already running")
        if bench["mode"] == "production":
            raise HttpError(409, "Stop production first; both use the same ports")
        port = bench.get("webPort")
        if port and port_open(port):
            raise HttpError(409, f"Port {port} is already in use")
        return start_job(bench, "Start development", [("bench start", start_dev(bench))])

    raise HttpError(404, "Unknown action")


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    server_version = "upande-bench-agent/1"

    def log_message(self, fmt, *args):  # quiet; jobs keep their own logs
        pass

    def _send(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        sent = self.headers.get("X-Agent-Token", "")
        if not TOKEN or not hmac.compare_digest(sent, TOKEN):
            raise HttpError(401, "Unauthorized")

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 64 * 1024:
            raise HttpError(413, "Too large")
        if not n:
            return {}
        try:
            data = json.loads(self.rfile.read(n))
        except ValueError:
            raise HttpError(400, "Invalid JSON")
        return data if isinstance(data, dict) else {}

    def _route(self, method):
        self._auth()
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        q = parse_qs(url.query)
        if method == "GET" and parts == ["health"]:
            return {"ok": True}
        if method == "POST" and parts == ["mail", "password"]:
            return mail_password(self._body())
        if method == "GET" and parts == ["resources"]:
            return resources()
        if method == "GET" and parts == ["benches"]:
            return {"benches": benches(fresh="fresh" in q)}
        if method == "GET" and len(parts) == 2 and parts[0] == "benches":
            return {"bench": get_bench(parts[1])}
        if method == "POST" and len(parts) == 5 and parts[0] == "benches" and parts[2] == "sites" and parts[4] == "login":
            return site_login(get_bench(parts[1]), parts[3], str(self._body().get("auditUser") or ""))
        if method == "GET" and len(parts) == 5 and parts[0] == "benches" and parts[2] == "sites" and parts[4] == "domains":
            return site_domains(get_bench(parts[1]), parts[3])
        if method == "GET" and len(parts) == 5 and parts[0] == "benches" and parts[2] == "sites" and parts[4] == "backups":
            b = get_bench(parts[1])
            if parts[3] not in {x["name"] for x in b["sites"]}:
                raise HttpError(404, "No such site")
            return {"backups": site_backups(b, parts[3]), "scheduleHours": (schedules().get(f"{b['name']}/{parts[3]}") or {}).get("hours", 0)}
        if method == "GET" and len(parts) == 4 and parts[0] == "benches" and parts[2] == "sites":
            b = get_bench(parts[1])
            if parts[3] not in {s["name"] for s in b["sites"]}:
                raise HttpError(404, "No such site")
            apps = container_site_apps(b, parts[3]) if b.get("kind") == "container" else site_apps(b, parts[3])
            return {"site": parts[3], "apps": apps}
        if method == "POST" and len(parts) == 5 and parts[0] == "benches" and parts[2] == "apps" and parts[4] == "fetch":
            return {"app": fetch_app(get_bench(parts[1]), parts[3])}
        if method == "POST" and len(parts) == 4 and parts[0] == "benches" and parts[2] == "actions":
            body = self._body()
            by = body.pop("_by", None)
            _CTX.by = str(by)[:190] if by else None
            try:
                job = action(get_bench(parts[1]), parts[3], body)
            finally:
                _CTX.by = None
            return {"job": job.as_dict()} if job else {"ok": True}
        if method == "GET" and parts == ["branches"]:
            return remote_branches((q.get("url") or [""])[0])
        if method == "GET" and parts == ["jobs"]:
            with JOBS_LOCK:
                jobs = sorted(JOBS.values(), key=lambda j: j.started, reverse=True)[:30]
            return {"jobs": [{k: v for k, v in j.as_dict().items() if k != "lines"} for j in jobs]}
        if method == "POST" and len(parts) == 3 and parts[0] == "jobs" and parts[2] == "cancel":
            job = JOBS.get(parts[1])
            if not job:
                raise HttpError(404, "No such job")
            by = self._body().get("_by")
            job.cancel()
            if by:
                job.add(f"[cancelled by {by}]")
            return {"job": {k: v for k, v in job.as_dict().items() if k != "lines"}}
        if method == "GET" and len(parts) == 2 and parts[0] == "jobs":
            job = JOBS.get(parts[1])
            if not job:
                raise HttpError(404, "No such job")
            after = int((q.get("after") or ["0"])[0] or 0)
            return {"job": job.as_dict(after)}
        raise HttpError(404, "Not found")

    def _handle(self, method):
        try:
            self._send(200, self._route(method))
        except HttpError as e:
            self._send(e.status, {"error": e.message})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


def main():
    if not TOKEN:
        raise SystemExit("AGENT_TOKEN is required")
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.daemon_threads = True
    load_jobs()

    def on_stop(*_):
        # Keep what running jobs printed so far; they show as interrupted after the restart.
        with JOBS_LOCK:
            live = [j for j in JOBS.values() if j.status == "running"]
        for j in live:
            j.add("[interrupted: the agent stopped]")
            try:
                (STATE / f"{j.id}.log").write_text("\n".join(j.lines) + "\n")
            except OSError:
                pass
        save_jobs()
        os._exit(0)

    signal.signal(signal.SIGTERM, on_stop)
    threading.Thread(target=backup_scheduler, daemon=True).start()
    print(f"bench agent on {BIND}:{PORT}, roots: {', '.join(map(str, ROOTS))}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
