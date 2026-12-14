/**
 * The app's own left sidebar (inside the embedded page, beside Shopify's menu):
 * New product, product search, grouped navigation with icons, back/forward,
 * collapse to icons (remembered), and a slide-over menu on narrow screens.
 */
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

export const NAV = [
  { items: [{ href: "/app/overview", label: "Overview", icon: "home" }] },
  {
    heading: "Catalog",
    items: [
      { href: "/app", label: "Dashboard", icon: "chart-vertical", exact: true },
      { href: "/app/import", label: "Import products", icon: "import" },
    ],
  },
  { heading: "Inventory", items: [{ href: "/app/restock", label: "Restock", icon: "inventory" }] },
  { heading: "Marketing", items: [{ href: "/app/discounts", label: "Discounts", icon: "discount" }] },
  {
    heading: "Insights",
    items: [
      { href: "/app/health", label: "Product health", icon: "check-circle" },
      { href: "/app/history", label: "Change history", icon: "clock" },
    ],
  },
];

const STORAGE_KEY = "practice-app:sidebar-collapsed";

const isActive = (item, pathname) =>
  item.exact ? pathname === item.href || pathname === `${item.href}/` : pathname.startsWith(item.href);

export function AppSidebar() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false); // narrow screens: slide-over
  const [query, setQuery] = useState("");
  const searchRef = useRef(null);

  useEffect(() => {
    setCollapsed(window.localStorage.getItem(STORAGE_KEY) === "1");
  }, []);
  useEffect(() => setOpen(false), [pathname]);

  // "/" focuses search (when not typing somewhere else).
  useEffect(() => {
    const onKey = (event) => {
      const tag = event.target?.tagName;
      if (event.key !== "/" || event.metaKey || event.ctrlKey || tag === "INPUT" || tag === "TEXTAREA") return;
      if (event.target?.isContentEditable) return;
      event.preventDefault();
      setCollapsed(false);
      setOpen(true);
      setTimeout(() => searchRef.current?.focus(), 0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
  };

  const go = (href) => navigate(href);
  const search = (event) => {
    event.preventDefault();
    const q = query.trim();
    navigate(q ? `/app?query=${encodeURIComponent(q)}` : "/app");
    setQuery("");
  };

  return (
    <>
      <button type="button" className="ps-mobile-toggle" aria-label="Open menu" onClick={() => setOpen(true)}>
        <s-icon type="menu" />
      </button>
      {open && <div className="ps-backdrop" onClick={() => setOpen(false)} aria-hidden="true" />}

      <nav
        className={`ps-sidebar${collapsed ? " is-collapsed" : ""}${open ? " is-open" : ""}`}
        aria-label="App navigation"
      >
        <div className="ps-toolbar">
          <button type="button" className="ps-icon-btn" onClick={toggle} title={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            <s-icon type="layout-sidebar-left" />
          </button>
          {!collapsed && (
            <>
              <button type="button" className="ps-icon-btn" onClick={() => navigate(-1)} title="Back" aria-label="Back">
                <s-icon type="chevron-left" />
              </button>
              <button type="button" className="ps-icon-btn" onClick={() => navigate(1)} title="Forward" aria-label="Forward">
                <s-icon type="chevron-right" />
              </button>
            </>
          )}
          <button type="button" className="ps-icon-btn ps-close" onClick={() => setOpen(false)} aria-label="Close menu">
            <s-icon type="x" />
          </button>
        </div>

        <div className="ps-actions">
          <button type="button" className="ps-item" onClick={() => go("/app?new=1")} title="New product">
            <s-icon type="plus" />
            <span className="ps-label">New product</span>
          </button>
          {collapsed ? (
            <button type="button" className="ps-item" onClick={() => { setCollapsed(false); setTimeout(() => searchRef.current?.focus(), 0); }} title="Search products">
              <s-icon type="search" />
            </button>
          ) : (
            <form className="ps-search" onSubmit={search} role="search">
              <s-icon type="search" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search products"
                aria-label="Search products"
              />
              <kbd>/</kbd>
            </form>
          )}
        </div>

        <div className="ps-groups">
          {NAV.map((group, i) => (
            <div key={group.heading ?? i} className="ps-group">
              {group.heading && <div className="ps-heading">{group.heading}</div>}
              {group.items.map((item) => {
                const active = isActive(item, pathname);
                return (
                  <a
                    key={item.href}
                    href={item.href}
                    className={`ps-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    title={item.label}
                    onClick={(e) => {
                      e.preventDefault();
                      go(item.href);
                    }}
                  >
                    <s-icon type={item.icon} />
                    <span className="ps-label">{item.label}</span>
                  </a>
                );
              })}
            </div>
          ))}
        </div>

        <div className="ps-footer">
          <a
            href="/app/settings"
            className={`ps-item${pathname.startsWith("/app/settings") ? " is-active" : ""}`}
            title="Settings"
            onClick={(e) => {
              e.preventDefault();
              go("/app/settings");
            }}
          >
            <s-icon type="settings" />
            <span className="ps-label">Settings</span>
          </a>
        </div>
      </nav>
    </>
  );
}
