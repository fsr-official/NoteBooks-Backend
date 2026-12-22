import type { Metadata } from "next";
import { buildStatusSnapshot, KIND_LABELS, type HealthStatus, type ResourceStatus, type StatusSnapshot } from "@/lib/status/snapshot";
import { missingRequiredEnv } from "@/lib/status/env";
import styles from "./page.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Operations | NoteBooks",
  description: "Readonly operations dashboard for the NoteBooks Backend API.",
  robots: { index: false, follow: false },
};

const healthCopy: Record<HealthStatus, { label: string; note: string }> = {
  healthy: { label: "Operational", note: "All checked resources are responding." },
  degraded: { label: "Degraded", note: "Some resources are unavailable." },
  unhealthy: { label: "Unhealthy", note: "No resources are responding." },
  "not-configured": { label: "Not configured", note: "Required environment variables are missing." },
};

const statusDot: Record<ResourceStatus["status"], string> = {
  up: styles.dotUp,
  down: styles.dotDown,
  "not-configured": styles.dotIdle,
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, timeZoneName: "short",
  });
}

function HealthPill({ health }: { health: HealthStatus }) {
  return (
    <span className={`${styles.healthPill} ${styles[`health_${health}`]}`}>
      <span className={`${styles.healthDot} ${styles[`dot_${health}`]}`} aria-hidden="true" />
      {healthCopy[health].label}
    </span>
  );
}

function NotConfigured({ snapshot }: { snapshot: StatusSnapshot }) {
  const missing = missingRequiredEnv(snapshot.env);
  const optionalMissing = snapshot.env.filter((requirement) => !requirement.required && !requirement.present).map((requirement) => requirement.name);

  return (
    <main className={styles.shell}>
      <aside className={styles.rail}>
        <a className={styles.brand} href="/" aria-label="NoteBooks Backend home">
          <span className={styles.brandMark} aria-hidden="true">N</span>
          <span>
            <strong>NoteBooks</strong>
            <small>Backend operations</small>
          </span>
        </a>
        <nav className={styles.navigation} aria-label="Operations sections">
          <a className={styles.navActive} href="#readiness">Readiness</a>
          <a href="#env">Environment</a>
        </nav>
        <div className={styles.railNote}>
          <span className={`${styles.railDot} ${styles.dotIdle}`} aria-hidden="true" />
          Not configured
        </div>
      </aside>

      <div className={styles.main}>
        <header className={styles.topbar}>
          <span>Administration</span>
          <HealthPill health="not-configured" />
        </header>

        <div className={styles.content}>
          <section className={styles.hero} id="readiness" aria-labelledby="page-title">
            <p className={styles.kicker}>Configuration</p>
            <h1 id="page-title">The admin panel is not configured.</h1>
            <p className={styles.intro}>
              No operational data is loaded until every required environment variable is present.
              Add the missing values to the server environment and reload this page.
            </p>
            <aside className={styles.notice} aria-label="Missing configuration">
              <span className={styles.noticeMark} aria-hidden="true">!</span>
              <div>
                <strong>{missing.length} required {missing.length === 1 ? "variable is" : "variables are"} missing</strong>
                <p>{missing.join(", ")}</p>
              </div>
            </aside>
          </section>

          <section className={styles.section} id="env" aria-labelledby="env-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Environment</p>
                <h2 id="env-title">Required variables</h2>
              </div>
              <span className={styles.sectionMeta}>Presence only, never values</span>
            </div>
            <ul className={styles.envList} aria-label="Environment variable presence">
              {snapshot.env.map((requirement) => (
                <li key={requirement.name} className={styles.envRow}>
                  <span className={`${styles.envDot} ${requirement.present ? styles.dotUp : styles.dotDown}`} aria-hidden="true" />
                  <code>{requirement.name}</code>
                  <span className={styles.envMeta}>
                    {requirement.present ? "Present" : requirement.required ? "Missing" : "Optional, not set"}
                  </span>
                </li>
              ))}
            </ul>
            {optionalMissing.length > 0 ? (
              <p className={styles.footnote}>
                Optional variables not set: {optionalMissing.join(", ")}.
              </p>
            ) : null}
          </section>

          <footer className={styles.footer}>
            Checked at {formatTime(snapshot.checkedAt)} · This page never displays variable values.
          </footer>
        </div>
      </div>
    </main>
  );
}

function AdminPanel({ snapshot }: { snapshot: StatusSnapshot }) {
  const { published, flags, health, resources } = snapshot;
  const totalAssets = published.counts.subject + published.counts.chapter + published.counts.note + published.counts.media + published.counts.bundle;

  return (
    <main className={styles.shell}>
      <aside className={styles.rail}>
        <a className={styles.brand} href="/" aria-label="NoteBooks Backend home">
          <span className={styles.brandMark} aria-hidden="true">N</span>
          <span>
            <strong>NoteBooks</strong>
            <small>Backend operations</small>
          </span>
        </a>
        <nav className={styles.navigation} aria-label="Operations sections">
          <a className={styles.navActive} href="#overview">Overview</a>
          <a href="#resources">Resources</a>
          <a href="#published">Published</a>
          <a href="#flags">Feature flags</a>
        </nav>
        <div className={styles.railNote}>
          <span className={`${styles.railDot} ${statusDot[resources.some((resource) => resource.status === "up") ? "up" : "down"]}`} aria-hidden="true" />
          {healthCopy[health].label}
        </div>
      </aside>

      <div className={styles.main}>
        <header className={styles.topbar}>
          <span>Administration</span>
          <div className={styles.topbarRight}>
            <span className={styles.version}>v{snapshot.serverVersion}</span>
            <HealthPill health={health} />
          </div>
        </header>

        <div className={styles.content}>
          <section className={styles.hero} id="overview" aria-labelledby="page-title">
            <p className={styles.kicker}>Operations desk</p>
            <h1 id="page-title">A clearer view of the service.</h1>
            <p className={styles.intro}>
              Readonly view of resource health, the published catalog and the flags that gate it.
              Nothing on this page mutates state.
            </p>
            <aside className={styles.notice} aria-label="Read-only boundary">
              <span className={styles.noticeMark} aria-hidden="true">i</span>
              <div>
                <strong>Read only</strong>
                <p>This panel reports status only. No controls are enabled here.</p>
              </div>
            </aside>
          </section>

          <section className={styles.metrics} aria-label="Dashboard metrics">
            <article className={styles.metric}>
              <span>Published items</span>
              <strong>{published.available ? published.total : "—"}</strong>
              <small>{published.available ? `revision ${published.revision?.slice(0, 10)}…` : "Catalog unavailable"}</small>
            </article>
            <article className={styles.metric}>
              <span>Notes</span>
              <strong>{published.available ? published.counts.note : "—"}</strong>
              <small>{published.available ? `${published.counts.chapter} chapters` : "Waiting"}</small>
            </article>
            <article className={styles.metric}>
              <span>Bundles</span>
              <strong>{published.available ? published.counts.bundle : "—"}</strong>
              <small>{published.available ? `${published.counts.subject} subjects` : "Waiting"}</small>
            </article>
            <article className={styles.metric}>
              <span>Media files</span>
              <strong>{published.available ? published.counts.media : "—"}</strong>
              <small>{published.available ? `${totalAssets.toLocaleString()} total` : "Waiting"}</small>
            </article>
          </section>

          <section className={styles.section} id="resources" aria-labelledby="resources-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Dependencies</p>
                <h2 id="resources-title">Resource health</h2>
              </div>
              <span className={styles.sectionMeta}>Checked {formatTime(snapshot.checkedAt)}</span>
            </div>
            <ul className={styles.resourceList} aria-label="Resource health">
              {resources.map((resource) => (
                <li key={resource.name} className={styles.resourceRow}>
                  <span className={`${styles.envDot} ${statusDot[resource.status]}`} aria-hidden="true" />
                  <div className={styles.controlCopy}>
                    <strong>{resource.name}</strong>
                    <span>{resource.detail}</span>
                  </div>
                  <span className={`${styles.resourceStatus} ${styles[`status_${resource.status}`]}`}>
                    {resource.status === "up" ? "up" : resource.status === "down" ? "down" : "not configured"}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className={styles.section} id="published" aria-labelledby="published-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Content</p>
                <h2 id="published-title">Everything posted</h2>
              </div>
              <span className={styles.sectionMeta}>{published.available ? `${published.total} items` : "Unavailable"}</span>
            </div>

            <div className={styles.kindGrid} aria-label="Counts by kind">
              {(Object.keys(published.counts) as Array<keyof typeof published.counts>).map((kind) => (
                <div key={kind} className={styles.kindCard}>
                  <span>{KIND_LABELS[kind]}</span>
                  <strong>{published.counts[kind]}</strong>
                </div>
              ))}
            </div>

            {published.available && published.latest.length > 0 ? (
              <ul className={styles.latestList} aria-label="Recently published items">
                {published.latest.map((item) => (
                  <li key={item.id} className={styles.latestRow}>
                    <span className={styles.latestKind}>{item.kind}</span>
                    <div className={styles.controlCopy}>
                      <strong>{item.title}</strong>
                      <span>{item.id}</span>
                    </div>
                    <time className={styles.latestTime} dateTime={item.updatedAt}>{formatTime(item.updatedAt)}</time>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.footnote}>No published content to list.</p>
            )}
          </section>

          <section className={styles.section} id="flags" aria-labelledby="flags-title">
            <div className={styles.sectionHeading}>
              <div>
                <p className={styles.kicker}>Gating</p>
                <h2 id="flags-title">Feature flags</h2>
              </div>
              <span className={styles.sectionMeta}>{flags ? "Live" : "Unavailable"}</span>
            </div>
            {flags ? (
              <dl className={styles.flagsList}>
                <div className={styles.flagRow}>
                  <dt>MDX enabled</dt>
                  <dd className={flags.mdxEnabled ? styles.flagOn : styles.flagOff}>{flags.mdxEnabled ? "Enabled" : "Disabled"}</dd>
                </div>
                <div className={styles.flagRow}>
                  <dt>MDX styled rendering</dt>
                  <dd className={flags.mdxStyledRendering ? styles.flagOn : styles.flagOff}>{flags.mdxStyledRendering ? "Enabled" : "Disabled"}</dd>
                </div>
                <div className={styles.flagRow}>
                  <dt>Minimum client version</dt>
                  <dd><code>{flags.minimumClientVersion}</code></dd>
                </div>
                <div className={styles.flagRow}>
                  <dt>Last updated</dt>
                  <dd>{formatTime(flags.updatedAt)} by <code>{flags.updatedBy}</code></dd>
                </div>
              </dl>
            ) : (
              <p className={styles.footnote}>Feature flags are unavailable.</p>
            )}
          </section>

          <footer className={styles.footer}>
            Checked at {formatTime(snapshot.checkedAt)} · Read-only operations view for NoteBooks Backend.
          </footer>
        </div>
      </div>
    </main>
  );
}

export default async function Home() {
  const snapshot = await buildStatusSnapshot();
  if (!snapshot.envReady) return <NotConfigured snapshot={snapshot} />;
  return <AdminPanel snapshot={snapshot} />;
}
