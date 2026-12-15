import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
const endpoint = "https://honest-midge-252181.upstash.io";
const viewerDigest = "e8dc34b7d5ea4463ca4a1bdf259780ddbf1bb1b6b378ec6bc2dfa639875ea549";
const sessionCookie = "__Host-pnl-session";
const earliest = "2026-11-23";
type Fill = [string, number, string, string, string, number, string, number, number];
type Snapshot = { fills: Fill[]; allocations: [string, string, number][]; asOf: string };

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < earliest) return false;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

const seriesNames: Record<string, string> = {
  "코스피위클리M": "Weekly Mon",
  "코스피위클리": "Weekly Thu",
  "코스피200": "Monthly"
};

function report(snapshot: Snapshot, start: string, end: string) {
  const fills = new Map(snapshot.fills.map(fill => [fill[0], fill]));
  const daily = new Map<string, { gain: number; loss: number }>();
  const openByContract = new Map<string, { label: string; isCall: boolean; strike: number; quantity: number; costCents: number }>();
  let cost = 0;
  let proceeds = 0;
  for (const [open, close, qty] of snapshot.allocations) {
    const entry = fills.get(open);
    if (!entry || entry[6] !== "매수") throw Error("invalid entry");
    if (!close) {
      const contract = [entry[2], entry[3], entry[4], entry[5]].join(" ");
      const position = openByContract.get(contract) ?? {
        label: [seriesNames[entry[2]] ?? entry[2], entry[4] === "콜" ? "Call" : "Put", entry[5]].join(" "),
        isCall: entry[4] === "콜", strike: entry[5],
        quantity: 0, costCents: 0
      };
      position.quantity += qty;
      position.costCents += Math.round(entry[8] * 100) * qty;
      openByContract.set(contract, position);
      continue;
    }
    const exit = fills.get(close);
    if (!exit || exit[6] !== "매도") throw Error("invalid fills");
    // The ledger serial is a New York wall-clock timestamp, as in the original workbook.
    const day = new Date(Math.round((exit[1] - 25569) * 86400000)).toISOString().slice(0, 10);
    if (day < start || (end && day > end)) continue;
    const invested = Math.round(entry[8] * 100) * qty;
    const recovered = Math.round(exit[8] * 100) * qty;
    cost += invested;
    proceeds += recovered;
    const net = recovered - invested;
    const subtotal = daily.get(day) ?? { gain: 0, loss: 0 };
    subtotal.gain += Math.max(0, net);
    subtotal.loss += Math.min(0, net);
    daily.set(day, subtotal);
  }
  const days = [];
  let cumulative = 0;
  if (daily.size) {
    const asOfDate = snapshot.asOf.slice(0, 10);
    const lastDay = end && end < asOfDate ? end : asOfDate;
    const lastTime = Date.parse(lastDay + "T00:00:00Z");
    for (let time = Date.parse(start + "T00:00:00Z"); time <= lastTime; time += 86400000) {
      const date = new Date(time).toISOString().slice(0, 10);
      const { gain, loss } = daily.get(date) ?? { gain: 0, loss: 0 };
      const net = gain + loss;
      cumulative += net;
      days.push({ date, gain: gain / 100, loss: loss / 100, points: net / 100, cumulative: cumulative / 100 });
    }
  }
  const positions = [...openByContract].sort(([, a], [, b]) =>
    Number(b.isCall) - Number(a.isCall) || b.strike - a.strike
  );
  const openCostCents = positions.reduce((sum, [, position]) => sum + position.costCents, 0);
  return { start, end, earliest, asOf: snapshot.asOf, invested: cost / 100, recovered: proceeds / 100,
    total: (proceeds - cost) / 100, roi: cost ? (proceeds - cost) / cost : null,
    openCost: openCostCents / 100,
    realizedAfterOpenCost: (proceeds - cost - openCostCents) / 100,
    positions: positions.map(([contract, { label, quantity, costCents }]) => ({
      contract, label, quantity, averageEntry: costCents / (100 * quantity)
    })),
    days };
}

export async function POST(request: NextRequest) {
  const reply = (data: unknown, status = 200) => NextResponse.json(data, {
    status, headers: { "Cache-Control": "private, no-store" }
  });
  try {
    if (request.headers.get("origin") && request.headers.get("origin") !== request.nextUrl.origin)
      return reply({ error: "이 앱에서 다시 연결해 주세요." }, 403);
    const { key: suppliedKey, action, start = earliest, end = "", job = "" } = await request.json();
    const key = suppliedKey || request.cookies.get(sessionCookie)?.value;
    if (typeof key !== "string" || key.length > 512 || createHash("sha256").update(key).digest("hex") !== viewerDigest)
      return reply({ error: "P&L 연결 키를 확인해 주세요." }, 401);
    if (!["view", "refresh", "status", "start"].includes(action) || !validDate(start) ||
        (end !== "" && (!validDate(end) || end < start)) ||
        (action === "status" && !/^[a-f0-9-]{36}$/.test(job)))
      return reply({ error: "조회 기간 또는 요청을 확인해 주세요." }, 400);
    async function read(name: string): Promise<string | null> {
      const response = await fetch(endpoint, { method: "POST", headers: {
        Authorization: "Bearer " + key, "Content-Type": "application/json"
      }, body: JSON.stringify(["GET", name]), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error("redis");
      const body = await response.json();
      if (body.error) throw Error("redis");
      return body.result;
    }
    const id = action === "refresh" ? randomUUID() : job;
    let status: string | null = null;
    if (action === "refresh") await read("pnl:job:request:" + id);
    if (action === "status") status = await read("pnl:job:" + id);
    const snapshot = await read("pnl:ledger");
    if (!snapshot) return reply({ error: "저장된 체결 기록이 없어요." }, 503);
    const response = reply({ ...report(JSON.parse(snapshot), start, end), job: id,
      running: status === "running",
      pending: action === "refresh" || (action === "status" && (!status || status === "running")),
      failure: status === "messages-unavailable" ? "맥 동기화 작업의 메시지 읽기 권한을 확인해 주세요. 마지막 저장값을 표시합니다." :
        status === "expired" ? "맥이 잠들었거나 요청 시간이 지났어요. 다시 계산을 눌러 주세요." :
        status === "failed" ? "맥이 체결 기록을 갱신하지 못했어요. 마지막 저장값을 표시합니다." : "" });
    if (suppliedKey) response.cookies.set(sessionCookie, key, {
      httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 60 * 60 * 24 * 365
    });
    return response;
  } catch {
    return reply({ error: "저장된 장부에 연결하지 못했어요." }, 502);
  }
}
