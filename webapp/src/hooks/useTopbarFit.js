import { useLayoutEffect, useState } from "react";

const INITIAL_FIT = { compactSearch: false, hidden: [] };

const width = (element) => element?.getBoundingClientRect().width ?? 0;
const px = (value) => Number.parseFloat(value) || 0;
const gap = (element) => element ? px(getComputedStyle(element).columnGap) : 0;

function frameWidth(element) {
  const style = getComputedStyle(element);
  return px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth);
}

function fitTopbar(header) {
  if (!width(header)) return INITIAL_FIT;
  const styles = getComputedStyle(header);
  const searchMin = px(styles.getPropertyValue("--topbar-search-min")) || 168;
  const playerMin = px(styles.getPropertyValue("--topbar-player-min")) || 340;
  const brand = header.querySelector(".topbar-brand-group");
  const nav = brand.querySelector(".topbar-primary-nav");
  const profile = header.querySelector(".profile");
  const profileButton = profile.querySelector(".profile-button");
  const importButton = profile.querySelector(".topbar-import-status");
  const windowControls = header.querySelector(".desktop-window-controls");
  const player = header.querySelector(".header-player");
  const titleItems = [...brand.children].filter(element => element !== nav);
  const profileItems = [...profile.children].filter(element => !element.dataset.topbarFit);

  // Measure the profile and import buttons without their detachable labels.
  function buttonWidth(button, icon) {
    return Math.max(px(getComputedStyle(button).minWidth), frameWidth(button) + width(button.querySelector(icon)));
  }
  const profileItemWidth = (element) => {
    if (element === profileButton) return buttonWidth(element, ".avatar");
    if (element === importButton) return buttonWidth(element, ".playlist-modal-spinner");
    return width(element);
  };
  const horizontalGaps = gap(header) * (player ? 3 : 2);
  const leftWidth = titleItems.reduce((sum, item) => sum + width(item), 0) + gap(brand) * Math.max(0, titleItems.length - 1);
  const profileWidth = profileItems.reduce((sum, item) => sum + profileItemWidth(item), 0)
    + frameWidth(profile) + gap(profile) * Math.max(0, profileItems.length - 1);
  const windowWidth = windowControls ? width(windowControls) + px(getComputedStyle(windowControls).marginLeft)
    + gap(header.querySelector(".topbar-end")) : 0;
  const room = width(header) - frameWidth(header) - horizontalGaps - leftWidth - profileWidth - windowWidth
    - (player ? playerMin : 0);
  let remaining = room - searchMin;
  const compactSearch = remaining < 0;
  const hidden = [];
  let navVisible = false;

  // Keep the essentials above, then retain as many secondary controls as fit.
  for (const element of header.querySelectorAll("[data-topbar-fit]")) {
    const key = element.dataset.topbarFit;
    let required = width(element);
    if (element.parentElement === nav) {
      required += navVisible ? gap(nav) : frameWidth(nav) + gap(brand);
    } else if (element.parentElement === profile) {
      required += gap(profile);
    } else {
      required += gap(element.parentElement);
    }

    remaining -= required;
    if (remaining < 0) hidden.push(key);
    else if (element.parentElement === nav) navVisible = true;
  }

  return { compactSearch, hidden };
}

export function useTopbarFit(ref, mobile, hasImport) {
  const [fit, setFit] = useState(INITIAL_FIT);

  useLayoutEffect(() => {
    const header = ref.current;
    if (!header || mobile) return;
    function update() {
      const next = fitTopbar(header);
      setFit(current => current.compactSearch === next.compactSearch && current.hidden.join() === next.hidden.join()
        ? current : next);
    }
    update();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(header);
    for (const element of header.querySelectorAll(".logo, .topbar-end, [data-topbar-fit]")) observer?.observe(element);
    if (!observer) window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [ref, mobile, hasImport]);

  return fit;
}
