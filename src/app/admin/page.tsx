import type { Metadata } from "next";
import { notFound } from "next/navigation";
import styles from "./page.module.css";

export const metadata: Metadata = {
  title: "Operations | NoteBooks",
  robots: { index: false, follow: false },
};

const controlSurfaces = [
  {
    name: "API clients",
    detail: "Client access, keys, and rate limits",
  },
  {
    name: "Feature flags",
    detail: "Reader and rendering availability",
  },
  {
    name: "Usage and errors",
    detail: "Recent requests and service failures",
  },
  {
    name: "Audit log",
    detail: "Administrative changes and actors",
  },
];

const services = [
  ["Backend API", "Running locally"],
  ["Supabase", "Not connected"],
  ["Redis", "Not connected"],
  ["Background jobs", "Not connected"],
];

export default function AdminPage() {
  if (process.env.NODE_ENV !== "development") notFound();

  return (
    <main className={styles.shell}>
      <aside className={styles.rail}>
        <a className={styles.brand} href="/" aria-label="NoteBooks Backend home">
          <span className={styles.brandMark} aria-hidden="true">N</span>
          <span>
            <strong>NoteBooks</strong>
            <small>Backend console</small>
          </span>
        </a>

        <nav className={styles.navigation} aria-label="Admin preview sections">
          <a className={styles.navActive} href="#overview">Overview</a>
          <a href="#controls">Control surfaces</a>
          <a href="#services">Service connections</a>
        </nav>

        <div className={styles.railNote}>
          <span className={styles.railDot} aria-hidden="true" />
          Local development only
        </div>
      </aside>

      <div className={styles.main}>
        <header className={styles.topbar}>
          <span>Administration</span>
          <span className={styles.previewLabel}>Preview / no live data</span>
        </header>

        <div className={styles.content}>
          <section className={styles.hero} id="overview" aria-labelledby="page-title">
            <div>
              <p className={styles.kicker}>Operations desk</p>
              <h1 id="page-title">A clearer view of the service.</h1>
              <p className={styles.intro}>
                The admin workspace is taking shape. Connect the database before
                loading operational data or enabling controls.
              </p>
            </div>
            <aside className={styles.notice} aria-label="Preview boundary">
              <span className={styles.noticeMark} aria-hidden="true">i</span>
              <div>
                <strong>Local preview</strong>
                <p>This page uses placeholders and is unavailable in production.</p>
              </div>
            </aside>
          </section>

          <section className={styles.metrics} aria-label="Dashboard metrics">
            <article className={styles.metric}>
              <span>Registered API clients</span>
              <strong>n/a</strong>
              <small>Waiting for database</small>
            </article>
            <article className={styles.metric}>
              <span>Active feature flags</span>
              <strong>n/a</strong>
              <small>Waiting for database</small>
            </article>
            <article className={styles.metric}>
              <span>Requests, last 24 hours</span>
              <strong>n/a</strong>
              <small>Telemetry not connected</small>
            </article>
            <article className={styles.metric}>
              <span>Recent admin events</span>
              <strong>n/a</strong>
              <small>Audit store not connected</small>
            </article>
          </section>

          <section className={styles.section} id="controls" aria-labelledby="controls-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Workspace map</p>
                <h2 id="controls-title">Control surfaces</h2>
              </div>
              <span className={styles.sectionMeta}>Unavailable until connected</span>
            </div>
            <div className={styles.controlList}>
              {controlSurfaces.map((surface, index) => (
                <div className={styles.controlRow} key={surface.name}>
                  <span className={styles.rowIndex}>{String(index + 1).padStart(2, "0")}</span>
                  <div className={styles.controlCopy}>
                    <strong>{surface.name}</strong>
                    <span>{surface.detail}</span>
                  </div>
                  <span className={styles.pending}>Not connected</span>
                </div>
              ))}
            </div>
          </section>

          <section className={styles.section} id="services" aria-labelledby="services-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Dependencies</p>
                <h2 id="services-title">Service connections</h2>
              </div>
              <span className={styles.sectionMeta}>No health checks are running</span>
            </div>
            <dl className={styles.serviceList}>
              {services.map(([name, status]) => (
                <div className={styles.serviceRow} key={name}>
                  <dt>{name}</dt>
                  <dd>{status}</dd>
                </div>
              ))}
            </dl>
          </section>

          <footer className={styles.footer}>
            Demo content only. Admin API routes remain protected independently.
          </footer>
        </div>
      </div>
    </main>
  );
}
