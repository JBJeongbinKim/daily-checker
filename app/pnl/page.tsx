"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis, ReferenceLine } from "recharts";
import { BottomNav } from "@/components/bottom-nav";
import styles from "./pnl.module.css";

type Report = {
  start: string; end: string; earliest: string; asOf: string; total: number; invested: number; recovered: number; roi: number | null; pending: boolean;
  days: { date: string; points: number }[]; failure?: string;
};
const signed = (v: number) => (v > 0 ? "+" : "") + v.toFixed(2);
const storageKey = "pnl-connection-v1";

export default function PnlPage() {
  const [connection, setConnection] = useState("");
  const [input, setInput] = useState("");
  const [report, setReport] = useState<Report>();
  const [date, setDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const serial = useRef(0);
  const viewId = useRef("");

  const load = useCallback(async (pair: string, action: string, start?: string, end?: string) => {
    const sequence = ++serial.current;
    setBusy(true); setError("");
    try {
      const [deployment, key] = pair.split(".");
      const res = await fetch("/api/pnl", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deployment, key, action, start, end, id: action === "view" ? viewId.current : crypto.randomUUID() }) });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "조회에 실패했어요.");
      if (sequence !== serial.current) return;
      setReport(data);
      if (action !== "status") { setDate(data.start); setEndDate(data.end); }
      localStorage.setItem(storageKey, pair);
    } catch (e) {
      if (sequence === serial.current) setError(e instanceof Error ? e.message : "조회에 실패했어요.");
    } finally { if (sequence === serial.current) setBusy(false); }
  }, []);

  useEffect(() => {
    if (!viewId.current) viewId.current = crypto.randomUUID();
    const fragment = window.location.hash.slice(1);
    if (fragment) history.replaceState(null, "", window.location.pathname);
    const pair = fragment || localStorage.getItem(storageKey) || "";
    setConnection(pair);
    if (pair) void load(pair, "view");
  }, [load]);
  useEffect(() => {
    if (!report?.pending || busy || error) return;
    const timer = setTimeout(() => void load(connection, "status"), 5000);
    return () => clearTimeout(timer);
  }, [report, busy, connection, error, load]);

  return <><main className={styles.page} lang="ko">
    <h1>옵션 P&amp;L</h1>
    {!report && <form className={styles.controls} onSubmit={e => { e.preventDefault(); setConnection(input.trim()); void load(input.trim(), "view"); }}>
      <label>Google Sheets 연결 코드<input type="password" value={input} onChange={e => setInput(e.target.value)} required autoComplete="off" /></label>
      <button disabled={busy}>장부 열기</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {report && <>
      <p className={styles.muted}>수수료 전 실현손익 (뉴욕 시간)</p>
      <h2>기간 실현손익</h2>
      <strong className={styles.total} style={{color:report.total < 0 ? "#a7242a" : report.total > 0 ? "#146943" : undefined}}>{signed(report.total)} P</strong>
      <dl className={styles.metrics}>
        <div><dt>총 투자</dt><dd>{report.invested.toFixed(2)} P</dd></div>
        <div><dt>총 회수</dt><dd>{report.recovered.toFixed(2)} P</dd></div>
        <div><dt>수익률</dt><dd style={{color:report.roi === null || report.roi === 0 ? undefined : report.roi < 0 ? "#a7242a" : "#146943"}}>{report.roi === null ? "계산 전" : new Intl.NumberFormat("en-US",{style:"percent",minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:"exceptZero"}).format(report.roi)}</dd></div>
      </dl>
      <p>마지막 맥 확인 <time>{report.asOf || "기록 없음"}</time></p>
      <button disabled={busy || report.pending} onClick={() => void load(connection,"refresh")}>다시 계산</button>
      <p aria-live="polite">{report.pending ? "맥 응답을 기다리고 있어요. 마지막 저장값을 표시합니다." : report.failure || ""}</p>
      <form className={styles.controls} onSubmit={e => { e.preventDefault(); void load(connection,"start",date,endDate); }}>
        <label>기본 시작일<input type="date" min={report.earliest} value={date} required onChange={e => setDate(e.target.value)} /></label>
        <label>종료일<input type="date" min={date} value={endDate} onChange={e => setEndDate(e.target.value)} /></label>
        <button disabled={busy || (date === report.start && endDate === report.end)}>기간 저장</button>
      </form>
      <h2>일별 실현손익 <small>(P)</small></h2>
      {report.days.length ? <div className={styles.chart}><ResponsiveContainer width="100%" height="100%"><BarChart data={report.days} margin={{left:0,right:10,top:12,bottom:6}}>
        <CartesianGrid vertical={false} stroke="#e8e8e8"/><XAxis dataKey="date" tickFormatter={v=>String(v).slice(5)} minTickGap={20}/>
        <YAxis width={48}/><Tooltip formatter={v => signed(Number(v)) + " P"}/><ReferenceLine y={0} stroke="#555"/>
        <Bar dataKey="points" name="실현손익">{report.days.map(d => <Cell key={d.date} fill={d.points < 0 ? "#b44539" : "#13766a"}/>)}</Bar>
      </BarChart></ResponsiveContainer></div> : <p>이 기간에 저장된 일별 손익이 없어요.</p>}
    </>}
  </main><BottomNav/></>;
}
