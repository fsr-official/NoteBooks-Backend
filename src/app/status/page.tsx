import type { Metadata } from "next";
import { buildStatusSnapshot, KIND_LABELS, type HealthStatus, type StatusSnapshot } from "@/lib/status/snapshot";
import styles from "./page.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Status | NoteBooks",
  description: "Public, readonly status of the NoteBooks Backend API.",
  robots: { index: false, follow: false },
};

const healthCopy: Record<HealthStatus, { label: string; note: string }> = {
  healthy: { label: "Operational", note: "All checked resources are responding." },
  degraded: { label: "Degraded", note: "Some resources are unavailable." },
  unhealthy: { label: "Unhealthy", note: "No resources are responding." },
  "not-configured": { label: "Not configured", note: "The service is not configured." },
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, timeZoneName: "short",
  });
}

function statusChip(status: "up" | "down" | "not-configured") {
  return status === "up" ? "up" : status === "down" ? "down" : "idle";
}

function PublicStatus({ snapshot }: { snapshot: StatusSnapshot }) {
  const { published, health, resources } = snapshot;

  return (
    <main className={styles.shell}>
      <header className={styles.topbar}>
        <a className={styles.brand} href="/" aria-label="NoteBooks Backend home">
          <span className={styles.brandMark} aria-hidden="true">N</span>
          <span>
            <strong>NoteBooks</strong>
            <small>Public status</small>
          </span>
        </a>
        <span className={styles.version}>v{snapshot.serverVersion}</span>
      </header>

      <div className={styles.content}>
        <section className={styles.banner} aria-label="Overall status">
          <div>
            <p className={styles.kicker}>Service status</p>
            <h1>{healthCopy[health].label}</h1>
            <p className={styles.bannerNote}>{healthCopy[health].note}</p>
          </div>
          <span className={`${styles.healthPill} ${styles[`health_${health}`]}`}>
            <span className={`${styles.healthDot} ${styles[`dot_${health}`]}`} aria-hidden="true" />
            {healthCopy[health].label}
          </span>
        </section>

        <section className={styles.section} aria-labelledby="resources-title">
          <div className={styles.sectionHeading}>
            <h2 id="resources-title">Resources</h2>
            <span className={styles.sectionMeta}>Checked {formatTime(snapshot.checkedAt)}</span>
          </div>
          {snapshot.envReady && resources.length > 0 ? (
            <ul className={styles.resourceList} aria-label="Resource health">
              {resources.map((resource) => (
                <li key={resource.name} className={styles.resourceRow}>
                  <span className={`${styles.dot} ${styles[statusChip(resource.status)]}`} aria-hidden="true" />
                  <strong>{resource.name}</strong>
                  <span className={styles.resourceState}>
                    {resource.status === "up" ? "Operational" : resource.status === "down" ? "Unavailable" : "Not configured"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <ul className={styles.resourceList} aria-label="Resource health">
              <li className={styles.resourceRow}>
                <span className={`${styles.dot} ${styles.idle}`} aria-hidden="true" />
                <strong>Service not configured</strong>
                <span className={styles.resourceState}>Unavailable</span>
              </li>
            </ul>
          )}
        </section>

        <section className={styles.section} aria-labelledby="published-title">
          <div className={styles.sectionHeading}>
            <h2 id="published-title">Published content</h2>
            <span className={styles.sectionMeta}>{published.available ? `${published.total} items` : "Unavailable"}</span>
          </div>
          <div className={styles.kindGrid} aria-label="Published counts by kind">
            {(Object.keys(published.counts) as Array<keyof typeof published.counts>).map((kind) => (
              <div key={kind} className={styles.kindCard}>
                <span>{KIND_LABELS[kind]}</span>
                <strong>{published.available ? published.counts[kind] : "—"}</strong>
              </div>
            ))}
          </div>
          {published.available && published.latest.length > 0 ? (
            <ul className={styles.latestList} aria-label="Recently published items">
              {published.latest.slice(0, 5).map((item) => (
                <li key={item.id} className={styles.latestRow}>
                  <span className={styles.latestKind}>{item.kind}</span>
                  <div className={styles.latestCopy}>
                    <strong>{item.title}</strong>
                  </div>
                  <time className={styles.latestTime} dateTime={item.updatedAt}>{formatTime(item.updatedAt)}</time>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.footnote}>No published content to list.</p>
          )}
        </section>

        <footer className={styles.footer}>
          Readonly status page · Checked {formatTime(snapshot.checkedAt)} · This page never displays secrets, environment values or internal identifiers.
        </footer>
      </div>
    </main>
  );
}

export default async function StatusPage() {
  const snapshot = await buildStatusSnapshot();
  return <PublicStatus snapshot={snapshot} />;
}
