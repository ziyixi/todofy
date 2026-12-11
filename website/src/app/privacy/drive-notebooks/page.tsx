import type { Metadata } from "next";
import Link from "next/link";

import { getSiteData } from "@/app/_site-data";
import { PageShell } from "@/components/PageShell";
import { createWebsiteOpenGraph } from "@/lib/metadata";
import articleStyles from "@/styles/article.module.css";
import styles from "@/styles/site.module.css";

// The privacy policy named on the Google OAuth consent screen of the owner's private research
// workspace, whose Drive notebook folder grant uses drive.file only. Every statement must stay true
// for that workspace's Drive client (reads metadata and content of picked or self-created files,
// creates notebooks in the picked folder, nothing else). Change this page with that client.

const TITLE = "Drive notebook access privacy policy";
const DESCRIPTION =
  "How the site owner's private research workspace accesses, uses and keeps Google Drive files.";

export async function generateMetadata(): Promise<Metadata> {
  const { profile, siteConfig } = await getSiteData();
  return {
    alternates: { canonical: "/privacy/drive-notebooks" },
    description: DESCRIPTION,
    openGraph: createWebsiteOpenGraph({
      description: DESCRIPTION,
      language: siteConfig.defaultLanguage,
      path: "/privacy/drive-notebooks",
      profile,
      siteConfig,
      title: TITLE,
    }),
    title: TITLE,
  };
}

export default function DriveNotebooksPrivacyPage() {
  return (
    <PageShell>
      <header className={styles.pageHeader}>
        <h1 className={styles.pageTitle}>{TITLE}</h1>
        <p className={styles.pageIntro}>
          Effective and last updated <time dateTime="2026-12-11">December 11, 2026</time>.
        </p>
      </header>
      <div className={articleStyles.articleBody}>
        <h2>What this covers</h2>
        <p>
          The owner of this website runs a private research workspace that keeps its notebooks in
          the owner&apos;s own Google Drive. It is a personal tool: it is not offered to anyone
          else, and it is open to the owner only. This page covers its access to Google Drive.
        </p>

        <h2>What it can do in Google Drive</h2>
        <ul>
          <li>
            It asks Google only for the <code>drive.file</code> scope. That scope reaches only the
            files and folders the owner picks in Google&apos;s own file picker and the files the
            workspace itself creates. It never asks for access to the rest of the owner&apos;s
            Drive.
          </li>
          <li>
            The owner picks one notebook folder in the picker. The workspace reads the metadata of
            that folder and of the notebooks it uses (their identifier, name, type, whether they can
            be edited and whether they are in the trash), downloads the content of those notebooks,
            and creates new notebook files in that folder.
          </li>
          <li>
            It does not list or search the rest of Drive, does not change, move, share, trash or
            delete files, and does not ask for any other Google scope through this grant.
          </li>
        </ul>

        <h2>What is stored, and for how long</h2>
        <ul>
          <li>
            Google&apos;s authorization for this grant (its refresh credential) is kept on the
            owner&apos;s own server, outside source code, until the owner revokes it or picks the
            folder again.
          </li>
          <li>
            The identifier of the picked folder and of each linked notebook is kept with the
            workspace&apos;s research records until the owner removes the link or the record.
          </li>
          <li>
            Notebook content that the owner imports becomes part of those research records on the
            owner&apos;s own server and in its backups in the owner&apos;s own cloud storage, and is
            kept until the owner deletes it.
          </li>
          <li>Logs hold status codes only, never file names or notebook content.</li>
        </ul>

        <h2>How the data is used</h2>
        <p>
          The data is used only to run and record the owner&apos;s own research. It is not sold, not
          used for advertising, not shared with anyone else, and not sent to AI model providers or
          used to train generalized models.
        </p>
        <p>
          The workspace&apos;s use and transfer to any other app of information received from Google
          APIs will adhere to the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy#additional_requirements_for_specific_api_scopes">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements.
        </p>

        <h2>Revoking access and deleting data</h2>
        <p>
          Access can be revoked at any time at{" "}
          <a href="https://myaccount.google.com/permissions">
            https://myaccount.google.com/permissions
          </a>
          . Revoking stops every Drive read and write. It does not delete files in Drive or the
          research records already stored, which stay until the owner deletes them.
        </p>

        <h2>Contact</h2>
        <p>
          Questions about this policy can go to the owner through the links on the{" "}
          <Link href="/">home page</Link>.
        </p>
      </div>
    </PageShell>
  );
}
