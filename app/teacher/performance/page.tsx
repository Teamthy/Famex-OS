import { redirect } from "next/navigation";

/**
 * Superseded by /teacher/performance-records.
 *
 * This route rendered SAMPLE_SCORES — invented students and marks — with an
 * Export button and an "edit" pencil that did nothing. The real, gradebook-
 * backed version of the same screen is /teacher/performance-records, so old
 * links and bookmarks are forwarded there rather than left on fake data.
 */
export default function TeacherPerformanceRedirect() {
  redirect("/teacher/performance-records");
}
