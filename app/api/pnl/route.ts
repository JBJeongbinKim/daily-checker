import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const reply = (body: unknown, status = 200) => NextResponse.json(body, {
    status, headers: { "Cache-Control": "private, no-store" }
  });
  try {
    const { deployment, key, action, start, end, id } = await request.json();
    if (typeof deployment !== "string" || !/^[\w-]{30,180}$/.test(deployment) ||
        typeof key !== "string" || !/^[\da-f]{64}$/.test(key) ||
        !["view", "refresh", "status", "start"].includes(action)) {
      return reply({ error: "연결 정보를 확인해 주세요." }, 400);
    }
    // Restrict the proxy to Apps Script and the Google content redirect.
    const response = await fetch(`https://script.google.com/macros/s/${deployment}/exec`, {
      method: "POST", body: JSON.stringify({ key, action, start, end, id }),
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(25000)
    });
    const location = response.headers.get("location");
    if (!location || new URL(location).origin !== "https://script.googleusercontent.com") {
      return reply({ error: "Google Sheets 연결 및 배포 권한을 확인해 주세요." }, 502);
    }
    const result = await fetch(location, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!result.ok) throw new Error();
    return reply(await result.json());
  } catch {
    return reply({ error: "Google Sheets에서 응답을 받지 못했어요." }, 502);
  }
}
