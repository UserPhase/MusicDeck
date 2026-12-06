import Topbar from "../../Topbar";

export const NAV_DRAWER_ID = "app-navigation";

/** Library toggle shared by desktop headers. */
export function NavDrawerToggle({ drawer, buttonRef, library = false }) {
  const label = library ? "Library" : "menu";
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`topbar-drawer-toggle${drawer.isOpen ? " active" : ""}`}
      onClick={drawer.onToggle}
      aria-label={`${drawer.isOpen ? "Close" : "Open"} ${label}`}
      aria-expanded={drawer.isOpen}
      aria-controls={NAV_DRAWER_ID}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {library ? <><rect x="3" y="4" width="18" height="16" rx="2" fill="none" /><path d="M9 4v16" /></>
          : <path d="M4 7h16M4 12h16M4 17h16" />}
      </svg>
    </button>
  );
}

function TopNavHeader({ leading }) {
  return <Topbar leading={leading} showPrimaryNav />;
}

export default TopNavHeader;
