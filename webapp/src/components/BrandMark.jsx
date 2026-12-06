import { useSyncExternalStore } from "react";
import { getActiveTheme } from "../utils/theme";

function observeTheme(onChange) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

export default function BrandMark({ size = 28, alt = "" }) {
  const theme = useSyncExternalStore(observeTheme, getActiveTheme);
  const icon = theme === "light" ? "musicdeck-light-192.png" : "musicdeck-192.png";
  return (
    <img
      className="brand-mark"
      src={`${process.env.PUBLIC_URL || ""}/${icon}`}
      width={size}
      height={size}
      alt={alt}
    />
  );
}
