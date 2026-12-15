"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { BottomNav } from "@/components/bottom-nav";
import styles from "./pnl.module.css";

type ChartDay = { date: string; points: number; gain: number; loss: number; cumulative: number };
type Report = {
  start: string; end: string; earliest: string; asOf: string; total: number; invested: number; recovered: number; roi: number | null; pending: boolean; running: boolean;
  openCost: number;
  realizedAfterOpenCost: number;
  positions: { contract: string; label: string; quantity: number; averageEntry: number }[];
  job: string; days: ChartDay[]; failure?: string;
};
const signed = (v: number) => (v > 0 ? "+" : "") + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const storageKey = "pnl-redis-connection-v1";
const shortDate = (date: string) => date.slice(5).replace("-", "/");
const chartColors = { gain: "#13766a", loss: "#b44539", cumulative: "#3465ad" };
const axisTick = { fontSize: 11, fill: "#64717b" };

function DailyChart({ days }: { days: ChartDay[] }) {
  const [date, setDate] = useState("");
  const selected = days.find(day => day.date === date);
  const last = days[days.length - 1];
  const endLabel = signed(last.cumulative);
  return <>
    <div className={styles.legend}>
      <span><i style={{background:chartColors.gain}}/>이익</span>
      <span><i style={{background:chartColors.loss}}/>손실</span>
      <span><i className={styles.lineSwatch} style={{background:chartColors.cumulative}}/>누적 순손익</span>
    </div>
    <div className={styles.chart}><ResponsiveContainer width="100%" height="100%">
      <ComposedChart data={days} stackOffset="sign" margin={{left:0,right:12 + endLabel.length * 7,top:12,bottom:0}}
        title="일별 이익과 손실 및 조회 기간 누적 순손익 (P)"
        onClick={({activeLabel}) => { if (typeof activeLabel === "string") setDate(activeLabel); }}>
        <CartesianGrid vertical={false} stroke="#e8ebed"/>
        <XAxis dataKey="date" tickFormatter={shortDate} tick={axisTick} interval="preserveStartEnd" minTickGap={24} tickLine={false} axisLine={false}/>
        <YAxis width="auto" tickCount={5} tick={axisTick} tickMargin={5} tickLine={false} axisLine={false}/>
        <Tooltip trigger="click" cursor={false} content={() => null}/>
        <ReferenceLine y={0} stroke="#9da7ae"/>
        {selected && <ReferenceLine x={selected.date} stroke="#adb4bc" strokeDasharray="2 4"/>}
        <Bar dataKey="gain" stackId="daily" fill={chartColors.gain} maxBarSize={24} isAnimationActive={false}/>
        <Bar dataKey="loss" stackId="daily" fill={chartColors.loss} maxBarSize={24} isAnimationActive={false}/>
        <Line dataKey="cumulative" stroke={chartColors.cumulative} strokeWidth={2} dot={false} isAnimationActive={false}/>
        <ReferenceDot x={last.date} y={last.cumulative} r={2.5} fill={chartColors.cumulative} stroke="none"
          label={{position:"right", value:endLabel, fill:"#586e87", fontSize:11, offset:5}}/>
      </ComposedChart>
    </ResponsiveContainer></div>
    <div className={styles.dayDetail}>
      <select aria-label="손익 상세 날짜" value={selected?.date ?? ""} onChange={event => setDate(event.target.value)}>
        <option value="">날짜별 상세</option>
        {days.map(day => <option key={day.date} value={day.date}>{day.date}</option>)}
      </select>
      <span aria-live="polite">{selected && ([
        ["이익", "gain"], ["손실", "loss"], ["순손익", "points"], ["누적", "cumulative"]
      ] as const).map(([label, key]) => {
        const value = selected[key];
        const color = value > 0 ? styles.positive : value < 0 ? styles.negative : undefined;
        return <span key={key}>{label} <span className={color}>{signed(value)}</span>{key === "cumulative" && " P"}</span>;
      })}</span>
    </div>
  </>;
}

type DateFieldProps = {
  label: string; value: string; min: string; required?: boolean; onChange: (date: string) => void;
};

function DateField({ label, value, min, required, onChange }: DateFieldProps) {
  return <label>{label}
    <span className={styles.dateField}>
      <span className={styles.dateValue} aria-hidden="true">{value || "제한 없음"}</span>
      <input aria-label={label} type="date" value={value} min={min} required={required} onChange={e => onChange(e.target.value)} />
    </span>
  </label>;
}

export default function PnlPage() {
  const [needsKey, setNeedsKey] = useState(false);
  const initialKey = useRef<string | null>(null);
  const [input, setInput] = useState("");
  const [report, setReport] = useState<Report>();
  const [date, setDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const serial = useRef(0);
  const deadline = useRef(0);

  const load = useCallback(async (pair: string, action: string, start?: string, end?: string, job?: string) => {
    const sequence = ++serial.current;
    setBusy(true); setError("");
    try {
      if (action === "refresh") deadline.current = Date.now();
      const res = await fetch("/api/pnl", { method: "POST", headers: { "Content-Type": "application/json" },
        credentials: "same-origin", body: JSON.stringify({ key: pair || undefined, action, start, end, job }) });
      const data = await res.json();
      if (sequence !== serial.current) return;
      if (res.status === 401) {
        setNeedsKey(true);
        setReport(undefined);
        if (!pair) return;
      }
      if (!res.ok || data.error) throw new Error(data.error || "조회에 실패했어요.");
      setNeedsKey(false);
      if (action === "status" && data.pending && Date.now() - deadline.current >= (data.running ? 150000 : 15000)) {
        data.pending = false;
        data.failure = data.running ? "갱신 완료를 확인하지 못했어요. 마지막 저장값을 표시합니다." : "맥에서 응답이 없어 마지막 저장값을 표시합니다.";
      }
      setReport(data);
      if (action === "start") {
        localStorage.setItem("pnl-start", data.start);
        localStorage.setItem("pnl-end", data.end);
      }
      if (action !== "status") { setDate(data.start); setEndDate(data.end); }
      localStorage.removeItem(storageKey);
    } catch (e) {
      if (sequence === serial.current) setError(e instanceof Error ? e.message : "조회에 실패했어요.");
    } finally { if (sequence === serial.current) setBusy(false); }
  }, []);

  useEffect(() => {
    const fragment = window.location.hash.slice(1);
    if (fragment) history.replaceState(null, "", window.location.pathname);
    initialKey.current ??= fragment || localStorage.getItem(storageKey) || "";
    void load(initialKey.current, "view", localStorage.getItem("pnl-start") || undefined, localStorage.getItem("pnl-end") || "");
  }, [load]);
  useEffect(() => {
    if (!report?.pending || busy || error) return;
    const timer = setTimeout(() => void load("", "status", report.start, report.end, report.job), 2000);
    return () => clearTimeout(timer);
  }, [report, busy, error, load]);

  return <><main className={styles.page} lang="ko" aria-label="옵션 P&L">
    {!report && !needsKey && !error && <p aria-live="polite">장부를 여는 중이에요.</p>}
    {needsKey && <form className={styles.controls} onSubmit={e => { e.preventDefault(); void load(input.trim(), "view"); }}>
      <label>P&L 연결 키<input type="password" value={input} onChange={e => setInput(e.target.value)} required autoComplete="off" /></label>
      <button disabled={busy}>장부 열기</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {report && <>
      <header className={styles.summary}>
        <div className={styles.realized}>
          <span>Realized</span>
          <strong style={{color: report.total < 0 ? "#a7242a" : report.total > 0 ? "#146943" : undefined}}>
            {report.total.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2})} P
          </strong>
        </div>
        <span className={styles.updated}>Updated at <time title={report.asOf + " ET"}>
          {report.asOf ? report.asOf.slice(5, 16).replace("-", "/") + " ET" : "기록 없음"}
        </time></span>
      </header>
      <dl className={styles.metrics}>
        <div><dt>총 투자</dt><dd>{report.invested.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})} P</dd></div>
        <div><dt>총 회수</dt><dd>{report.recovered.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})} P</dd></div>
        <div><dt>수익률</dt><dd style={{color:report.roi === null || report.roi === 0 ? undefined : report.roi < 0 ? "#a7242a" : "#146943"}}>{report.roi === null ? "계산 전" : new Intl.NumberFormat("en-US",{style:"percent",minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:"exceptZero"}).format(report.roi)}</dd></div>
      </dl>
      <h2>일별 실현손익 <small>(P)</small></h2>
      {report.days.length ? <DailyChart key={report.start + "/" + report.end} days={report.days}/> : <p>이 기간에 저장된 일별 손익이 없어요.</p>}
      <section className={styles.positions} aria-labelledby="positions-title">
        <div className={styles.positionsHeader}>
          <h2 id="positions-title">보유 포지션</h2>
          <div className={styles.positionTotals}>
            <span>매입 합계 <strong>{report.openCost.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} P</strong></span>
            <span>매입 차감 후 Realized <strong className={report.realizedAfterOpenCost > 0 ? styles.positive : report.realizedAfterOpenCost < 0 ? styles.negative : undefined}>
              {signed(report.realizedAfterOpenCost)} P
            </strong></span>
          </div>
        </div>
        {report.positions.length ? <table aria-labelledby="positions-title">
          <thead><tr><th scope="col">옵션</th><th scope="col">잔여 계약</th><th scope="col">평균 진입가</th></tr></thead>
          <tbody>{report.positions.map(position => <tr key={position.contract}>
            <th scope="row" title={position.contract}>{position.label}</th>
            <td>{position.quantity.toLocaleString("en-US")}</td>
            <td>{position.averageEntry.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} P</td>
          </tr>)}</tbody>
        </table> : <p>보유 중인 포지션이 없어요.</p>}
      </section>
      <p className={styles.status} aria-live="polite">{report.running && report.pending ? "맥에서 Codex가 체결 메시지를 확인하고 있어요." : report.pending ? "맥 응답을 기다리고 있어요. 마지막 저장값을 표시합니다." : report.failure || (report.job ? "P&L 갱신을 완료했어요." : "")}</p>
      <form className={styles.dates} onSubmit={e => { e.preventDefault(); void load("","start",date,endDate); }}>
        <DateField label="기본 시작일" min={report.earliest} value={date} required onChange={setDate} />
        <DateField label="종료일" min={date || report.earliest} value={endDate} onChange={setEndDate} />
        <button disabled={busy || report.pending || (date === report.start && endDate === report.end)} aria-label="기간 저장">저장</button>
      </form>
      <button className={styles.refresh} disabled={busy || report.pending} onClick={() => void load("","refresh",report.start,report.end)}>다시 계산</button>
    </>}
  </main><BottomNav/></>;
}
