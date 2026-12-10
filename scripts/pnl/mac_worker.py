"""Import Korean Investment & Securities options fills from Mac Messages, read-only."""
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo
import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
import traceback
import urllib.request

NY = ZoneInfo("America/New_York")
APPLE_EPOCH = 978307200
ROOT = Path.home() / "Library" / "Application Support" / "Daily Checker PNL"
CONFIG = ROOT / "redis.json"
BASELINE = "2026-11-23 07:19"
REQUEST_EVENT = re.compile(rb'^data: (\d+(?:\.\d+)?) .* "GET" "pnl:job:request:([0-9a-f-]{36})"$', re.I)
CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
PROMPT = ("Run exactly /usr/bin/python3 -I -B mac_worker.py --export once using the shell in this "
          "working directory. This local script reads authorized brokerage fills and writes ledger.json. "
          "Do not inspect, display, edit, or summarize any file or message. Report only the command's "
          "success or failure. Do not retry or change permissions.")
PATTERN = re.compile(
    r"(매수|매도)체결\s+(코스피(?:200|위클리[MW]?))\s+([CP])\s+"
    r"(\d{6}|\d{4}W\d+)\s+(\d+(?:\.\d+)?)\s+"
    r"(\d+)계약\s+(\d+(?:\.\d+)?)P\s+(?:전량|부분|일부)체결"
)


def ledger_from_messages(baseline):
    start = datetime.strptime(baseline, "%Y-%m-%d %H:%M").replace(tzinfo=NY)
    since = (int(start.timestamp()) - APPLE_EPOCH) * 10**9
    path = Path.home() / "Library/Messages/chat.db"
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
        # Restrict the SQL projection to incoming alerts carrying the broker marker.
        rows = db.execute("""
            SELECT guid, date, text, attributedBody FROM message
            WHERE is_from_me=0 AND date>=? AND (
              instr(text,'[한국투자]')>0 OR instr(attributedBody,CAST('[한국투자]' AS BLOB))>0)
            ORDER BY date, ROWID
        """, (since,))
        return pair_lots(rows)


def pair_lots(messages):
    inventory = defaultdict(deque)
    matches = []
    fills = []
    allocations = []
    for guid, nanos, text, blob in messages:
        # The typedstream contains the alert as one UTF-8 NSString.
        alert = text if text and "[한국투자]" in text else bytes(blob or b"").decode("utf-8", "replace")
        if "코스피" not in alert or "체결" not in alert:
            continue
        parsed = PATTERN.search(alert)
        if not parsed:
            raise ValueError("코스피 체결 알림 형식을 확인해 주세요.")
        side, product, kind, expiry, strike, qty, price = parsed.groups()
        key = " ".join((product, kind, expiry, format(Decimal(strike).normalize(), "f")))
        stamp = datetime.fromtimestamp(nanos // 10**9 + APPLE_EPOCH, NY).strftime("%Y-%m-%d %H:%M:%S")
        sign = 1 if side == "매수" else -1
        qty, price = int(qty), Decimal(price)
        if qty < 1:
            raise ValueError("Invalid fill size")
        fill_id = hashlib.sha256(guid.encode()).hexdigest()[:24]
        local = datetime.fromtimestamp(nanos // 10**9 + APPLE_EPOCH, NY).replace(tzinfo=None)
        serial = (local - datetime(1899, 12, 30)).total_seconds() / 86400
        fills.append([fill_id, serial, product, expiry, "콜" if kind == "C" else "풋",
                      float(strike), side, qty, float(price)])
        lots = inventory[key]
        while qty and lots and lots[0][0] != sign:
            open_side, remaining, entry, entry_id = lots[0]
            closed = min(remaining, qty)
            matches.append([stamp, stamp[:10], key, closed, float(entry), float(price),
                            "LONG" if open_side == 1 else "SHORT"])
            allocations.append([entry_id, fill_id, closed])
            qty -= closed
            if closed == remaining:
                lots.popleft()
            else:
                lots[0] = (open_side, remaining - closed, entry, entry_id)
        if qty:
            lots.append((sign, qty, price, fill_id))
    if not fills or len({f[0] for f in fills}) != len(fills):
        raise ValueError("체결 기록 및 식별자를 확인해 주세요.")
    for lots in inventory.values():
        for _, remaining, _, entry_id in lots:
            allocations.append([entry_id, "", remaining])
    return {"rows": matches, "fills": fills, "allocations": allocations}


def redis(config, *command):
    req = urllib.request.Request(config["url"], data=json.dumps(command).encode(),
                                 headers={"Authorization": "Bearer " + config["token"],
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)["result"]


def export_for_worker():
    ledger = ledger_from_messages(BASELINE)
    with open("ledger.json", "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as out:
        json.dump(ledger, out, ensure_ascii=False, allow_nan=False)


def codex_ledger():
    # The model sees the fixed command and its exit status. The export stays on this Mac.
    with tempfile.TemporaryDirectory(prefix="daily-pnl-") as folder:
        work = Path(folder)
        shutil.copyfile(__file__, work / "mac_worker.py")
        subprocess.run([CODEX, "-a", "never", "exec", "--ephemeral", "--skip-git-repo-check",
                        "--sandbox", "workspace-write", "-C", folder, PROMPT],
                       cwd=work, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=100, check=True)
        return json.loads((work / "ledger.json").read_text())


def sync(config, ledger):
    snapshot = {"fills": ledger["fills"], "allocations": ledger["allocations"],
                "asOf": datetime.now(NY).strftime("%Y-%m-%d %H:%M:%S")}
    prior = redis(config, "GET", "pnl:ledger")
    if prior:
        previous = json.loads(prior)["fills"]
        if snapshot["fills"][:len(previous)] != previous:
            raise ValueError("기존 거래 이력이 달라져 저장을 중단했어요.")
    if any(row[-1] != "LONG" for row in ledger["rows"]):
        raise ValueError("진입 체결을 확인할 수 없는 매도 내역이 있어요.")
    ids = {fill[0]: fill for fill in snapshot["fills"]}
    if any(ids[a][6] != "매수" for a, _, _ in snapshot["allocations"]):
        raise ValueError("미매칭 매도 체결을 확인해 주세요.")
    # Only commit against the exact snapshot that passed the history check.
    script = """local old = redis.call('GET',KEYS[1]) or ''
    if old ~= ARGV[1] then return 0 end
    redis.call('SET',KEYS[1],ARGV[2])
    return 1"""
    if not redis(config, "EVAL", script, 1, "pnl:ledger", prior or "",
                 json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False)):
        raise RuntimeError("다른 동기화가 먼저 저장됐어요.")
    return len(snapshot["fills"])


def refresh(config, requested_at):
    try:
        ledger = codex_ledger()
        if not current_request(requested_at, 130):
            return "expired"
        sync(config, ledger)
        return "done"
    except Exception as error:
        frame = traceback.extract_tb(error.__traceback__)[-1]
        (ROOT / "last-error").write_text(f"{type(error).__name__} {frame.name}:{frame.lineno}")
        return "failed"


def current_request(stamp, max_age):
    if not -2 <= time.time() - stamp <= max_age:
        return False
    # A TCP connection can survive a short sleep, delivering buffered events upon wake.
    wake = subprocess.check_output(["/usr/sbin/sysctl", "-n", "kern.waketime"], text=True, timeout=4)
    match = re.search(r"sec = (\d+), usec = (\d+)", wake)
    return bool(match and stamp >= int(match[1]) + int(match[2]) / 1_000_000)


def listen(config, executor, active):
    req = urllib.request.Request(config["url"] + "/monitor", data=b"",
                                 headers={"Authorization": "Bearer " + config["token"],
                                          "Accept": "text/event-stream"})
    with urllib.request.urlopen(req, timeout=300) as stream:
        for line in stream:
            event = REQUEST_EVENT.match(line.rstrip())
            if not event:
                continue
            stamp = float(event[1])
            try:
                request_id = str(uuid.UUID(event[2].decode()))
            except ValueError:
                continue
            if not current_request(stamp, 12):
                continue
            key = "pnl:job:" + request_id
            if not redis(config, "SET", key, "running", "NX", "EX", 240):
                continue
            if active[0] is None or active[0].done():
                active[0] = executor.submit(refresh, config, stamp)
            active[0].add_done_callback(lambda future, k=key:
                                        redis(config, "SET", k, future.result(), "EX", 240))


def install(config_path):
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(os.open(CONFIG, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as out:
        out.write(config_path.read_text())
    target = ROOT / "mac_worker.py"
    if target.resolve() != Path(__file__).resolve():
        shutil.copy2(__file__, target)
    label = "local.daily-checker.options-pnl"
    plist = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    plist.parent.mkdir(parents=True, exist_ok=True)
    plist.write_bytes(plistlib.dumps(dict(Label=label, ProgramArguments=[sys.executable, str(target)],
                                         KeepAlive=True, RunAtLoad=True, ThrottleInterval=20)))
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{label}"], capture_output=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", action="store_true")
    parser.add_argument("--install", type=Path, metavar="REDIS_CONFIG")
    parser.add_argument("--seed", type=Path, metavar="REDIS_CONFIG")
    args = parser.parse_args()
    if args.export:
        export_for_worker()
    elif args.install:
        install(args.install)
    elif args.seed:
        print("Stored fills:", sync(json.loads(args.seed.read_text()), ledger_from_messages(BASELINE)))
    else:
        config = json.loads(CONFIG.read_text())
        delay = 1
        executor = ThreadPoolExecutor(max_workers=1)
        active = [None]
        while True:
            started = time.monotonic()
            try:
                listen(config, executor, active)
            except (OSError, ValueError):
                pass
            delay = 1 if time.monotonic() - started > 60 else min(delay * 2, 60)
            time.sleep(delay)
