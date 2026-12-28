import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { listRepositories } from "@/lib/api-v1/admin-repositories";
import { AdminPanel } from "./admin-panel";
import styles from "./page.module.css";

export const metadata: Metadata = {
  title: "Repositories · NoteBooks",
  robots: { index: false, follow: false },
};

export default async function AdminPage() {
  if (process.env.NODE_ENV !== "development") notFound();

  const repos = await listRepositories();

  return (
    <main className={styles.shell}>
      <aside className={styles.rail}>
        <a className={styles.brand} href="/" aria-label="NoteBooks Backend home">
          <span className={styles.brandMark} aria-hidden="true">N</span>
          <span>
            <strong>NoteBooks</strong>
            <small>Repositories</small>
          </span>
        </a>
        <nav className={styles.navigation} aria-label="Admin sections">
          <a className={styles.navActive} href="#register">Register &amp; keys</a>
          <a href="#repos">Registered repos</a>
        </nav>
        <div className={styles.railNote}>
          <span className={styles.railDot} aria-hidden="true" />
          Local development only
        </div>
      </aside>

      <div className={styles.main}>
        <header className={styles.topbar}>
          <span>Administration</span>
          <span className={styles.previewLabel}>Local development</span>
        </header>

        <div className={styles.content}>
          <div className={styles.hero} id="register" aria-labelledby="page-title">
            <div>
              <p className={styles.kicker}>Per-repo webhook secrets</p>
              <h1 id="page-title">Register a repository.</h1>
              <p className={styles.intro}>
                Each registered repository gets its own HMAC webhook key. Paste that key into the
                GitHub webhook settings for that repository; push events are verified against it and
                only changed head SHAs trigger a rebuild. Keys are shown once at creation or rotation
                and are never listed here.
              </p>
            </div>
          </div>

          <AdminPanel repos={repos} />

          <footer className={styles.footer}>
            Development only. Paste webhook keys into GitHub repository settings — never commit them.
          </footer>
        </div>
      </div>
    </main>
  );
}
