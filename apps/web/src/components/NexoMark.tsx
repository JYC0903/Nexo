import type { SVGProps } from "react";

/** The launcher glyph, cropped to leave a small optical margin at toolbar sizes. */
export function NexoMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="192 192 640 640" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M307 732V292L717 732V456"
        stroke="currentColor"
        strokeWidth="107"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* oxlint-disable-next-line shadcn/no-raw-colors -- Match the Nexo launcher mark across themes. */}
      <circle cx="717" cy="292" r="67" fill="#3BE8CC" />
    </svg>
  );
}

export function NexoAppIcon(props: { readonly className?: string }) {
  return <img src="/apple-touch-icon.png?v=nexo" alt="" className={props.className} />;
}
