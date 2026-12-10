import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "P&L | Daily Checker",
  description: "옵션 거래의 기간별 실현손익을 확인합니다."
};

export default function PnlLayout({ children }: { children: React.ReactNode }) {
  return children;
}
