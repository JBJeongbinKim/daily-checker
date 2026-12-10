"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "./bottom-nav.module.css";

const items = [
  { href: "/jackpot", label: "Jackpot" },
  { href: "/pnl", label: "P&L" }
] as const;

export function BottomNav() {
  const pathname = usePathname();

  return (
    <nav className={styles.nav} aria-label="Primary">
      {items.map((item) => {
        const isActive = pathname === item.href;

        return (
          <Link
            className={`${styles.link} ${isActive ? styles.active : ""}`.trim()}
            href={item.href}
            key={item.href}
          >
            <span className={styles.label}>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
