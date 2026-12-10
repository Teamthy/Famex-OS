/**
 * Silent pre-fetch of upcoming student exams for offline sitting.
 *
 * Called when the student dashboard mounts while online. For each exam the
 * student has ALREADY STARTED and that isn't on this device yet, pulls the
 * offline package and saves it to SQLite, so the sitting survives a lost
 * connection. The server no longer releases a paper before its window opens
 * (that was a leak of the questions a day early), so nothing is fetched ahead
 * of time. Finishes quickly (<5 s
 * per exam) so it doesn't interrupt the dashboard; errors are swallowed so
 * a flaky network never blocks the UI.
 *
 * We intentionally DO NOT download every exam in the feed — only ones that
 * are imminently sat — because storage on a school phone is shared and
 * question banks can grow into the thousands.
 */
import { studentApi } from "@/lib/api";
import {
  getOfflineExam,
  listDownloadedExams,
  saveOfflinePackage,
} from "@/lib/offline/exams";

export async function prefetchUpcomingExams(): Promise<{ downloaded: number; skipped: number }> {
  let downloaded = 0;
  let skipped = 0;
  try {
    const list: any = await studentApi.exams();
    const exams: any[] =
      list.exams || list.upcoming || list.available || list.open || list || [];
    if (!Array.isArray(exams)) return { downloaded, skipped };

    const already = new Set((await listDownloadedExams()).map((e) => e.id));

    for (const exam of exams) {
      try {
        if (!exam?.id || already.has(exam.id)) {
          skipped += 1;
          continue;
        }
        // Only a sitting that is ALREADY in progress. Downloading a paper is
        // what starts the sitting on the server (and its clock), so a paper
        // the student has not started is never fetched behind their back —
        // they download it from the offline-exams screen when they sit down.
        // Asking before the window opens is refused by the server anyway.
        if (!exam.canResume) continue;

        // Don't re-download if there's an offline attempt already (it may
        // have in-progress answers we mustn't overwrite).
        const existing = await getOfflineExam(exam.id);
        if (existing) {
          already.add(exam.id);
          skipped += 1;
          continue;
        }

        const pkg = await studentApi.downloadOfflineExam(exam.id);
        await saveOfflinePackage(pkg);
        already.add(exam.id);
        downloaded += 1;
      } catch {
        /* one exam failing shouldn't stop the rest */
      }
    }
  } catch {
    /* dashboard load failures aren't fatal here */
  }
  return { downloaded, skipped };
}
