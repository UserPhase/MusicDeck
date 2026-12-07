import { Link, useLocation, useNavigate } from "react-router-dom";
import { useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { BrandWordmark } from "../context/BrandingContext";
import { useImport } from "../context/ImportContext";
import { useTopbarFit } from "../hooks/useTopbarFit";
import {
  ANDROID_CONNECTION_URL,
  handleDesktopTitlebarDoubleClick,
  handleDesktopTitlebarMouseDown,
  isAndroidTauriRuntime,
} from "../services/desktop/desktopRuntime";
import BrandMark from "./BrandMark";
import DesktopWindowControls from "./desktop/DesktopWindowControls";
import PlayerAudioTools from "./player/PlayerAudioTools";
import TopbarSearch from "./TopbarSearch";
import FloatingPanel from "./ui/FloatingPanel";
import UserAvatar from "./UserAvatar";

export const HEADER_NAV_ITEMS = [
  { to: "/", label: "Home", exact: true },
  { to: "/explore", label: "Discover" },
  { to: "/saved-discoveries", label: "Saved Discoveries" },
  { to: "/library/playlists", label: "Library", match: "/library" },
  { to: "/liked", label: "Liked Songs" },
];

const SECONDARY_LINKS = [
  { to: "/downloads", label: "Downloads", icon: <path d="M12 3v12m-4-4 4 4 4-4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /> },
  { to: "/listening-activity", label: "Listening Activity", icon: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></> },
];

const SOUNDCLOUD_NAV_ITEMS = [
  { to: "/", label: "Home", exact: true, icon: "m3 10 9-7 9 7v10H3zM9 20v-6h6v6" },
  { to: "/explore", label: "Feed", icon: "M5 6h.5M9 6h10M5 12h.5M9 12h10M5 18h.5M9 18h10" },
  { to: "/library/playlists", label: "Library", match: "/library", icon: "M4 5v14m5-14v14m5-14 5 14" },
];

export function isHeaderNavItemActive(item, pathname) {
  if (item.exact) return pathname === item.to;
  return pathname.startsWith(item.match || item.to);
}

function Topbar({ leading = null, showPrimaryNav = false, playerSlot = null, mobile = false,
  compactTransport = false, soundcloud = false, compactSoundcloud = false, soundcloudTabs = false,
  youtubeMusic = false, collapseSearch = false }) {
  const headerRef = useRef(null);
  const profileTriggerRef = useRef(null);
  const { job: importJob, isMinimized, openProgress } = useImport();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { session: user, signOut } = useAuth();
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const showImport = Boolean(user && isMinimized && (importJob?.status === "queued" || importJob?.status === "running"));
  const narrowHeader = mobile || compactTransport || compactSoundcloud || collapseSearch;
  const { compactSearch, hidden } = useTopbarFit(headerRef, narrowHeader, showImport);
  const compact = narrowHeader || compactSearch;
  const isHidden = (key) => narrowHeader || hidden.includes(key);
  const navItems = soundcloud ? SOUNDCLOUD_NAV_ITEMS : HEADER_NAV_ITEMS;
  const showNav = soundcloud ? !soundcloudTabs : showPrimaryNav && !mobile;
  const allNavHidden = !soundcloud && navItems.every(item => isHidden(item.to));
  const fitProps = key => ({
    "data-topbar-fit": key,
    "data-fit-hidden": isHidden(key) || undefined,
    "aria-hidden": isHidden(key) || undefined,
    inert: isHidden(key) || undefined,
  });
  const className = [
    "topbar",
    compact && "topbar--compact",
    playerSlot && "topbar--player",
    compactTransport && "topbar--apple-compact",
    (showPrimaryNav || soundcloud) && "topbar--topnav",
    soundcloud && "topbar--soundcloud",
    youtubeMusic && "topbar--youtube-music",
    mobile && "topbar--mobile",
  ].filter(Boolean).join(" ");
  const accountLinks = [
    { to: "/profile", label: "Profile" },
    { to: "/settings", label: "Settings" },
    ...(showPrimaryNav ? HEADER_NAV_ITEMS.filter(item => isHidden(item.to)) : []),
    ...SECONDARY_LINKS.filter(item => isHidden(item.to)),
  ];

  function closeAccountMenu() {
    setShowAccountMenu(false);
  }

  function handleLogout() {
    closeAccountMenu();
    signOut();
    if (!isAndroidTauriRuntime()) navigate("/login");
  }

  return (
    <header ref={headerRef} className={className} onMouseDownCapture={handleDesktopTitlebarMouseDown}
      onDoubleClickCapture={handleDesktopTitlebarDoubleClick}>
      <div className="topbar-brand-group">
        {leading}
        <Link to="/" className="logo" aria-label={soundcloud || youtubeMusic ? "MusicDeck" : undefined}>
          <BrandMark />
          <span className="brand-name"><BrandWordmark /></span>
        </Link>
        {pathname.startsWith("/admin") && <span className="admin-shell-badge">Admin</span>}
        {showNav && (
          <nav className="topbar-primary-nav" aria-label="Header navigation"
            data-fit-hidden={allNavHidden || undefined} aria-hidden={allNavHidden || undefined}>
            {navItems.map((item) => {
              const isActive = isHeaderNavItemActive(item, pathname);
              return (
                <Link key={item.to} to={item.to} className={`topbar-primary-link${isActive ? " active" : ""}`}
                  {...(soundcloud ? { "aria-label": item.label, title: item.label } : fitProps(item.to))}
                  aria-current={isActive ? "page" : undefined}>
                  {item.icon && <svg viewBox="0 0 24 24" aria-hidden="true"><path d={item.icon} /></svg>}
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
        )}
      </div>
      {playerSlot}
      <div className="topbar-center">
        {!mobile && !playerSlot && !showPrimaryNav && !youtubeMusic && (
          <Link to="/" className="homebutton" aria-label="Home" {...fitProps("home-button")}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m3 10 9-7 9 7v10H3z" />
              <path d="M9 20v-6h6v6" />
            </svg>
          </Link>
        )}
        <TopbarSearch compact={compact} />
      </div>
      <div className="topbar-end">
        <div className="profile">
          {showImport && (
            <button type="button" className="topbar-import-status" onClick={openProgress} aria-label="Show playlist import progress">
              <span className="playlist-modal-spinner" aria-hidden="true" />
              <span {...fitProps("import-label")}>Importing 1 Playlist...</span>
            </button>
          )}
          {user && mobile && !compactTransport && !soundcloud && !youtubeMusic && <PlayerAudioTools />}
          {user && soundcloud && !soundcloudTabs && (
            <button type="button" className="topbar-page-icon soundcloud-playlist-action"
              aria-label="Create or import a playlist" title="Create or import a playlist" onClick={(event) => {
                window.dispatchEvent(new CustomEvent("musicdeck:open-playlist-creator", { detail: event.currentTarget }));
              }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}
          {user && !mobile && SECONDARY_LINKS.map(({ to, label, icon }) => (
            <Link key={to} to={to} className="topbar-page-icon" aria-label={label} title={label} {...fitProps(to)}
              aria-current={pathname === to ? "page" : undefined}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {icon}
              </svg>
            </Link>
          ))}
          {user ? (
            <>
              <button type="button" className="profile-button" ref={profileTriggerRef} aria-haspopup="menu"
                aria-label={user.displayName || user.username} title={user.displayName || user.username}
                aria-expanded={showAccountMenu} onClick={() => setShowAccountMenu((current) => !current)}>
                <UserAvatar user={user} />
                <span className="profile-name" {...fitProps("profile-name")}>{user.displayName || user.username}</span>
              </button>
              {showAccountMenu && (
                <FloatingPanel anchorRef={profileTriggerRef} onClose={closeAccountMenu} className="account-menu" role="menu">
                  {accountLinks.map((item) => (
                    <Link key={item.to} to={item.to} className="account-menu-item" role="menuitem" onClick={closeAccountMenu}
                      aria-current={isHeaderNavItemActive(item, pathname) ? "page" : undefined}>
                      {item.label}
                    </Link>
                  ))}
                  {isAndroidTauriRuntime() && <a href={ANDROID_CONNECTION_URL} className="account-menu-item" role="menuitem">
                    Change server
                  </a>}
                  {user.role === "admin" && (
                    <Link to="/admin" className="account-menu-item" role="menuitem" onClick={closeAccountMenu}>
                      Admin Dashboard
                    </Link>
                  )}
                  <button type="button" className="account-menu-item" role="menuitem" onClick={handleLogout}>Log out</button>
                </FloatingPanel>
              )}
            </>
          ) : <Link to="/login" className="login-button">Login</Link>}
        </div>
        <DesktopWindowControls />
      </div>
    </header>
  );
}

export default Topbar;
