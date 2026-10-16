import { useEffect, useState } from "react";

/** Tiny hash router: "#/sessions/{id}", "#/tokens", "#/admin". */
export function useHashRoute(): string[] {
  const read = () => location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [parts, setParts] = useState<string[]>(read);
  useEffect(() => {
    const on = () => setParts(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parts;
}

export function navigate(path: string): void {
  const target = `#${path.startsWith("/") ? path : `/${path}`}`;
  if (location.hash === target) return;
  location.hash = target;
}
