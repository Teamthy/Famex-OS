"use client";

import { useSchoolProfile } from "@/components/SchoolProfileContext";

/**
 * The school's public contact email as a mailto link, read from the school
 * profile (brand tokens) rather than typed into a page. Server-rendered pages
 * such as the privacy policy use this so they never carry another school's
 * address. Renders `fallback` while the school has not set an email.
 */
export default function SchoolContactEmail({
  className,
  fallback = "the school office",
}: {
  className?: string;
  fallback?: string;
}) {
  const { email } = useSchoolProfile();
  if (!email) return <>{fallback}</>;
  return (
    <a href={`mailto:${email}`} className={className}>
      {email}
    </a>
  );
}
