"""Import Korean Investment & Securities options fills from Mac Messages, read-only."""
from collections import defaultdict, deque
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo
import argparse
import getpass
import hashlib
import json
import os
import plistlib
import re
import shutil
import sqlite3
import subprocess
import sys
import urllib.request

NY = ZoneInfo("America/New_York")
APPLE_EPOCH = 978307200
ROOT = Path.home() / "Library" / "Application Support" / "Daily Checker PNL"
CONFIG = ROOT / "connection"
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


def parse_connection(pair):
    if not re.fullmatch(r"[\w-]{30,180}\.[0-9a-f]{64}", pair, re.ASCII):
        raise ValueError("연결 코드 형식을 확인해 주세요.")
    return pair.split(".")


def call(pair, action, **kwargs):
    deployment, key = pair
    body = json.dumps(dict(action=action, key=key, **kwargs)).encode()
    req = urllib.request.Request(f"https://script.google.com/macros/s/{deployment}/exec", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=45) as response:
        data = json.load(response)
    if "error" in data:
        raise RuntimeError(data["error"])
    return data


def process():
    pair = parse_connection(CONFIG.read_text().strip())
    job = call(pair, "poll")
    if not job.get("request"):
        return
    try:
        as_of = datetime.now(timezone.utc).isoformat()
        ledger = ledger_from_messages(job["baseline"])
        call(pair, "publish", request=job["request"], asOf=as_of, **ledger)
    except Exception:
        call(pair, "fail", request=job["request"])
        raise


def install():
    pair = getpass.getpass("Mac 연결 코드: ").strip()
    call(parse_connection(pair), "poll")
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(os.open(CONFIG, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as file:
        file.write(pair)
    target = ROOT / "mac_worker.py"
    if target.resolve() != Path(__file__).resolve():
        shutil.copy2(__file__, target)
    label = "local.daily-checker.options-pnl"
    plist = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    plist.parent.mkdir(parents=True, exist_ok=True)
    plist.write_bytes(plistlib.dumps(dict(Label=label, ProgramArguments=[sys.executable, str(target)],
                                         RunAtLoad=True, StartInterval=30)))
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{label}"], capture_output=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    args = parser.parse_args()
    install() if args.install else process()
